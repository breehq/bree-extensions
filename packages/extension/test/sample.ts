import { workflowInstance, connector, extension, is, notCausedBySelf, on, runResult, schedule, tool } from "../src/index.js";

export type PrState = { round: number; notes: string[]; reviewer?: string };

export const sample = extension({
  name: "sample",
  stateVersion: 2,
  permissions: {
    repositories: ["acme/api"],
    github: { pull_requests: "write", checks: "read" },
    tasks: { start: true, max_concurrent: 3 },
    agents: { run: true },
    slack: { post: ["C0123ABC"] },
    secrets: [{ name: "linear-webhook" }],
  },
  workflowInstances: [
    workflowInstance<PrState>({
      type: "pull_request",
      initial: () => ({ round: 0, notes: [] }),
      migrate: (old: { round: number }, from) => ({ round: old.round, notes: [`migrated from ${from}`] }),
      on: [
        on.github(
          "pull_request",
          {
            id: "opened",
            actions: ["opened", "ready_for_review"],
            where: { "pull_request.draft": false, ...notCausedBySelf },
            key: "pr:{repository.id}#{pull_request.number}",
            start: true,
          },
          async (ctx) => {
            ctx.state.round += 1;
            await ctx.log.info("opened");
            const { run_id } = await ctx.agents.run({ name: "review", instructions: "review it", answer_schema: { type: "object" } });
            ctx.state.notes.push(run_id);
            await ctx.github.request({ path: `/repos/acme/api/pulls/${ctx.event.payload.number}` });
            await ctx.slack.post({ channel: "C0123ABC", text: "reviewing" });
            ctx.wait({ name: "ci", source: "github", type: "check_suite", actions: ["completed"], match: { "check_suite.head_sha": "abc" }, after: "2d" });
            ctx.timer("nudge", { after: "1h" });
          },
        ),
        on.github("pull_request", { actions: ["closed"], key: "pr:{repository.id}#{pull_request.number}" }, (ctx) => ctx.done()),
        on.github(
          "check_suite",
          { actions: ["completed"], where: { "check_suite.conclusion": is.in("failure", "timed_out") }, key: "pr:{repository.id}#{check_suite.pull_requests[].number}" },
          (ctx) => {
            ctx.state.notes.push("ci failed");
          },
        ),
        on.wait("ci", (ctx) => {
          ctx.state.notes.push("ci done");
          ctx.cancelTimer("nudge");
        }),
        on.waitExpired("ci", (ctx) => {
          ctx.state.notes.push("ci expired");
        }),
        on.timer("nudge", async (ctx) => {
          await ctx.slack.dm({ person: "ada", text: "nudge" });
        }),
        on.agentRun<{ ok: boolean }>("review", (ctx) => {
          const r = runResult(ctx.event);
          ctx.state.notes.push(r.answered ? `answered ${r.answer.ok}` : `failed ${r.error}`);
        }),
        on.emitted((ctx) => {
          ctx.state.notes.push(`emitted ${JSON.stringify(ctx.event.payload.payload)} from ${ctx.event.payload.from.key}`);
        }),
      ],
    }),
    workflowInstance<{ runs: number }>({
      type: "upkeep",
      initial: () => ({ runs: 0 }),
      on: [
        on.schedule("weekly", async (ctx) => {
          ctx.state.runs += 1;
          await ctx.instances.emit({ type: "pull_request", key: "pr:123456#42", payload: { hello: true } });
        }),
        on.connector("linear", "Issue", { actions: ["create"], key: "linear:{data.identifier}", start: true, non_members: true }, (ctx) => {
          ctx.state.runs += 10;
        }),
      ],
    }),
  ],
  tools: [
    tool<PrState, { summary: string }>({
      name: "report",
      description: "Report what you did.",
      input: { type: "object", properties: { summary: { type: "string", minLength: 1 } }, required: ["summary"], additionalProperties: false },
      workflowInstance: "pull_request",
      handler: async (ctx, args) => {
        ctx.state.notes.push(args.summary);
        await ctx.activity.publish({ text: args.summary });
        return { recorded: ctx.state.notes.length };
      },
    }),
  ],
  schedules: [schedule({ id: "weekly", cron: "0 9 * * 1", timezone: "America/Los_Angeles", workflowInstance: "upkeep", key: "upkeep" })],
  connectors: [
    connector({
      name: "linear",
      secret: "linear-webhook",
      verify: { algorithm: "sha256", encoding: "hex", header: "Linear-Signature" },
      deliveryId: { header: "Linear-Delivery" },
      type: { path: "type" },
      action: { path: "action" },
    }),
  ],
});

export default sample;
