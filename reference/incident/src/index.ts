import { workflowInstance, connector, extension, isActionError, on, runResult, type Context, type JsonObject } from "@breehq/extension";

export const CHANNEL = "C0INCIDENT";
export const ROLLBACK_URL = "https://deploy.acme.test/rollback";

export const INVESTIGATE_SCHEMA: JsonObject = {
  type: "object",
  required: ["cause", "rollback"],
  properties: {
    cause: { type: "string" },
    rollback: { type: "boolean" },
  },
};

/** The parts of a PagerDuty v3 webhook this extension reads. */
export interface PagerDutyWebhook {
  event: {
    id: string;
    event_type: "incident.triggered" | "incident.resolved" | string;
    occurred_at?: string;
    data: {
      id: string;
      number?: number;
      title: string;
      html_url?: string;
      urgency?: string;
      status?: string;
      service: { id: string; summary: string };
    };
  };
}

export interface State {
  incidentId: string;
  title: string;
  service: string;
  url: string | null;
  urgency: string | null;
  thread: { channel: string; ts: string };
  run?: string;
  cause?: string;
}

type Ctx<P = any> = Context<State, P>;

const reply = (ctx: Ctx, text: string) => ctx.slack.post({ thread: ctx.state.thread, text });

export default extension({
  name: "incident",
  permissions: {
    agents: { run: true, max_concurrent: 2, per_day: 100 },
    slack: { post: [CHANNEL] },
    secrets: [{ name: "pagerduty-webhook" }, { name: "deploy-api", hosts: ["deploy.acme.test"] }],
  },
  connectors: [
    connector({
      name: "pagerduty",
      secret: "pagerduty-webhook",
      verify: { algorithm: "sha256", encoding: "hex", header: "x-pagerduty-signature", prefix: "v1=" },
      deliveryId: { path: "event.id" },
      type: { path: "event.event_type" },
    }),
  ],
  workflowInstances: [
    workflowInstance<State>({
      type: "incident",
      on: [
        on.connector<PagerDutyWebhook, State>(
          "pagerduty",
          "incident.triggered",
          { id: "triggered", key: "incident:{event.data.id}", start: true, non_members: true },
          async (ctx) => {
            if (!ctx.instance.new) return;
            const d = ctx.event.payload.event.data;
            const msg = await ctx.slack.post({
              channel: CHANNEL,
              own_thread: true,
              text: `:rotating_light: ${d.title}\nService: ${d.service.summary}${d.urgency ? ` (${d.urgency} urgency)` : ""}${d.html_url ? `\n${d.html_url}` : ""}\nBree is investigating.`,
            });
            const { run_id } = await ctx.agents.run({
              name: "investigate",
              instructions:
                "Investigate this incident. Find the most likely cause from what you can read, and say whether rolling back the service's latest deploy is likely to fix it. Answer with respond, once.",
              context: { incident: d },
              answer_schema: INVESTIGATE_SCHEMA,
            });
            ctx.state = {
              incidentId: d.id,
              title: d.title,
              service: d.service.summary,
              url: d.html_url ?? null,
              urgency: d.urgency ?? null,
              thread: { channel: msg.channel, ts: msg.ts },
              run: run_id,
            };
          },
        ),

        on.agentRun<{ cause: string; rollback: boolean }, State>("investigate", async (ctx) => {
          const s = ctx.state;
          const r = runResult(ctx.event);
          if (r.runId !== s.run) return;
          if (!r.answered) {
            await reply(ctx, `The investigation failed: ${r.error}. Over to the on-call engineer.`);
            return;
          }
          s.cause = r.answer.cause;
          await ctx.slack.post({
            thread: s.thread,
            text: `Likely cause: ${r.answer.cause}\n${r.answer.rollback ? "Rolling back the latest deploy should fix it." : "A rollback probably won't help."}`,
            buttons: [
              {
                id: "rollback",
                label: "Roll back",
                style: "danger",
                intent: {
                  action: "http.request",
                  arguments: { method: "POST", url: ROLLBACK_URL, secret: "deploy-api", body: { service: s.service, reason: r.answer.cause } },
                },
              },
              { id: "ignore", label: "Ignore" },
            ],
          });
        }),

        on.interaction<State>(async (ctx) => {
          const click = ctx.event.payload;
          if (!click.person) {
            await reply(ctx, `<@${click.slack_user}>, link your Slack account to Bree to act on incidents.`);
            return;
          }
          const who = click.person.name ?? click.person.handle;
          if (click.button === "ignore") {
            await reply(ctx, `${who} chose not to roll back.`);
            ctx.done();
            return;
          }
          if (click.button !== "rollback" || !click.intent) return;
          try {
            const res = (await ctx.actAs(click.intent)) as { status?: number } | undefined;
            await reply(ctx, `${who} rolled back ${ctx.state.service} (deploy service answered ${res?.status ?? "ok"}).`);
            ctx.done();
          } catch (e) {
            if (!isActionError(e) || e.code === "stale" || e.code === "nondeterministic") throw e;
            await reply(ctx, `${who} couldn't roll back: ${e.message}`);
          }
        }),

        on.connector<PagerDutyWebhook, State>("pagerduty", "incident.resolved", { id: "resolved", key: "incident:{event.data.id}" }, async (ctx) => {
          await reply(ctx, "Resolved in PagerDuty.");
          ctx.done();
        }),
      ],
    }),
  ],
});
