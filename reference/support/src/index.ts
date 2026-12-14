import { workflowInstance, extension, is, isActionError, notCausedBySelf, on, runResult, tool, type Context, type JsonObject } from "@breehq/extension";

export const CHANNEL = "C0SUPPORT1";
export const MODEL = "claude-haiku-4-5";
export const ADMIN_API = "https://admin.acme.test/customers";
export const BUG_REPOSITORY = "acme/api";
export const MAX_MESSAGES = 20;
const HANDOFF = /talk to bree/i;

export const SUPPORT_INSTRUCTIONS = `You answer customers' questions in a support thread, briefly and kindly.

- For anything about a customer's account (plan, status, since when), call lookup_customer with their email. Ask for the email if you don't have it.
- If what they describe is a bug in the product, call report_bug with a one-line summary and the details, then tell them it's being looked into.
- Never promise refunds or credits; say a person will follow up on billing.

Answer with respond: {"reply": <the message to post in the thread>}.`;

export const SUPPORT_SCHEMA: JsonObject = {
  type: "object",
  required: ["reply"],
  properties: { reply: { type: "string", minLength: 1 } },
};

/** The parts of Slack's message event this extension reads. */
export interface SlackMessage {
  user?: string;
  text?: string;
  ts: string;
  thread_ts?: string;
  channel: string;
  subtype?: string;
}

export interface Message {
  user: string;
  text: string;
  ts: string;
}

export interface State {
  channel: string;
  threadTs: string;
  messages: Message[];
  run?: string;
  bugs: string[];
  handedOff: boolean;
}

type Ctx<P = any> = Context<State, P>;

function remember(s: State, m: Message) {
  s.messages = [...s.messages, m].slice(-MAX_MESSAGES);
}

export default extension({
  name: "support",
  permissions: {
    repositories: [BUG_REPOSITORY],
    tasks: { start: true, max_concurrent: 2 },
    agents: { run: true, max_concurrent: 3, per_day: 1000 },
    slack: { post: [CHANNEL], route: [CHANNEL] },
    secrets: [{ name: "admin-api", hosts: ["admin.acme.test"] }],
  },
  workflowInstances: [
    workflowInstance<State>({
      type: "conversation",
      on: [
        on.slack<SlackMessage, State>(
          "message",
          {
            id: "message",
            where: { $action: is.in(null, "thread_broadcast", "file_share"), ...notCausedBySelf },
            key: "{$resources.thread.key}",
            start: true,
            non_members: true,
          },
          async (ctx: Ctx<SlackMessage>) => {
            const m = ctx.event.payload;
            if (ctx.instance.new) {
              ctx.state = { channel: m.channel, threadTs: ctx.event.resources.thread?.ts ?? m.thread_ts ?? m.ts, messages: [], bugs: [], handedOff: false };
            }
            const s = ctx.state;
            if (s.handedOff) return;
            remember(s, { user: m.user ?? "unknown", text: m.text ?? "", ts: m.ts });
            if (HANDOFF.test(m.text ?? "")) {
              await ctx.slack.handoff({ channel: m.channel, ts: m.ts });
              s.handedOff = true;
              delete s.run;
              return;
            }
            const { run_id } = await ctx.agents.run({
              name: "support",
              model: MODEL,
              instructions: SUPPORT_INSTRUCTIONS,
              context: { thread: s.messages.map((x) => ({ ...x })), from_member: ctx.event.causation.principal?.member === true },
              answer_schema: SUPPORT_SCHEMA,
              tools: ["lookup_customer", "report_bug"],
              supersede: true,
            });
            s.run = run_id;
          },
        ),

        on.agentRun<{ reply: string }, State>("support", async (ctx) => {
          const s = ctx.state;
          const r = runResult(ctx.event);
          if (s.handedOff || r.runId !== s.run) return;
          delete s.run;
          const text = r.answered ? r.answer.reply : "Sorry, I couldn't answer that. A person will follow up here.";
          const msg = await ctx.slack.post({ thread: { channel: s.channel, ts: s.threadTs }, text, own_thread: true });
          remember(s, { user: "bree", text, ts: msg.ts });
        }),
      ],
    }),
  ],
  tools: [
    tool<State, { email: string }>({
      name: "lookup_customer",
      description: "Look up a customer's account by email: their plan, status and since when they've been a customer.",
      input: { type: "object", required: ["email"], properties: { email: { type: "string", minLength: 3 } }, additionalProperties: false },
      workflowInstance: "conversation",
      handler: async (ctx, args) => {
        try {
          const { body } = await ctx.http.request<{ plan: string; status: string; since: string }>({
            method: "GET",
            url: `${ADMIN_API}?email=${encodeURIComponent(args.email)}`,
            secret: "admin-api",
          });
          return { plan: body.plan, status: body.status, since: body.since };
        } catch (e) {
          if (isActionError(e, "failed") && e.status === 404) return "no such customer";
          throw e;
        }
      },
    }),
    tool<State, { summary: string; details: string }>({
      name: "report_bug",
      description: "Report a bug the customer describes. Bree starts a task in the product's repository to look into it.",
      input: {
        type: "object",
        required: ["summary", "details"],
        properties: { summary: { type: "string", minLength: 1, maxLength: 120 }, details: { type: "string", minLength: 1 } },
        additionalProperties: false,
      },
      workflowInstance: "conversation",
      handler: async (ctx, args) => {
        const s = ctx.state;
        const thread = s.messages.slice(-10).map((m) => `${m.user}: ${m.text}`).join("\n");
        try {
          const { task } = await ctx.tasks.start({
            repository: BUG_REPOSITORY,
            title: `Support: ${args.summary}`,
            instructions: `A customer reported a bug in support.\n\n${args.details}\n\nThe conversation so far:\n${thread}\n\nFind the cause and open a pull request with a fix and a test.`,
          });
          s.bugs = [...s.bugs, task.id];
        } catch (e) {
          if (!isActionError(e, "limited")) throw e;
          throw new Error(`too many bug tasks are running; tell the customer a person will follow up (retry after ${e.retryAfter ?? 300} seconds)`);
        }
        return "Reported; a task is looking into it.";
      },
    }),
  ],
});
