import { workflowInstance, extension, is, isActionError, on, schedule, type Context } from "@breehq/extension";
import { prKey, prKeys, type CheckSuiteEvent, type PullRequestEvent } from "@breehq/github";

export const REPOSITORIES = ["acme/api", "acme/web"];
/** How many times a failing pull request is split before it's left to people. */
export const MAX_SPLITS = 2;

export const INSTRUCTIONS = `Update this repository's dependencies to their latest compatible versions.

Open one pull request. Run the tests that cover what changed. If an update needs code changes you can't make safely, leave that dependency out and say so in the pull request.`;

export interface UpkeepState {
  ticks: number;
}

export interface RepoState {
  repository: string;
  phase: "idle" | "starting" | "working" | "in_review";
  week?: string;
  task?: string;
  pr?: { number: number; url: string; repositoryId: number; headSha?: string };
  splits: number;
}

type Ctx<P = any> = Context<RepoState, P>;

async function startTask(ctx: Ctx) {
  try {
    const { task } = await ctx.tasks.start({ repository: ctx.state.repository, title: "Update dependencies", instructions: INSTRUCTIONS });
    ctx.state.task = task.id;
    ctx.state.phase = "working";
  } catch (e) {
    if (!isActionError(e, "limited")) throw e;
    ctx.state.phase = "starting";
    ctx.timer("retry", { after: `${Math.max(1, Math.ceil(e.retryAfter ?? 300))}s` });
  }
}

export default extension({
  name: "upkeep",
  permissions: {
    repositories: REPOSITORIES,
    github: { pull_requests: "read", checks: "read", metadata: "read" },
    tasks: { start: true, max_concurrent: 1 },
  },
  schedules: [schedule({ id: "weekly", cron: "0 9 * * 1", timezone: "UTC", workflowInstance: "upkeep", key: "upkeep" })],
  workflowInstances: [
    workflowInstance<UpkeepState>({
      type: "upkeep",
      initial: () => ({ ticks: 0 }),
      on: [
        on.schedule("weekly", async (ctx) => {
          ctx.state.ticks += 1;
          const week = ctx.now().toISOString().slice(0, 10);
          for (const repository of [...REPOSITORIES].sort()) {
            await ctx.instances.emit({ type: "repo_upkeep", key: `repo:${repository}`, payload: { repository, week }, create: true });
          }
        }),
      ],
    }),

    workflowInstance<RepoState>({
      type: "repo_upkeep",
      initial: () => ({ repository: "", phase: "idle", splits: 0 }),
      on: [
        on.emitted<{ repository: string; week: string }, RepoState>(async (ctx) => {
          const s = ctx.state;
          const { repository, week } = ctx.event.payload.payload;
          s.repository = repository;
          if (s.phase !== "idle") {
            await ctx.log.info("last week's dependency update is still open; skipping", { repository, week: s.week ?? null });
            return;
          }
          s.week = week;
          s.splits = 0;
          await startTask(ctx);
        }),

        on.timer<RepoState>("retry", async (ctx) => {
          if (ctx.state.phase === "starting") await startTask(ctx);
        }),

        on.task<RepoState>("pull_request_opened", async (ctx) => {
          const s = ctx.state;
          const t = ctx.event.payload;
          if (t.id !== s.task || s.pr) return;
          const number = t.number ?? t.pull_request!;
          const { body: repo } = await ctx.github.request<{ id: number }>({ path: `/repos/${s.repository}` });
          await ctx.keys.claim({ key: prKey(repo.id, number) });
          s.pr = { number, url: t.url ?? t.pull_request_url ?? "", repositoryId: repo.id };
          s.phase = "in_review";
        }),

        on.task<RepoState>("ended", async (ctx) => {
          const s = ctx.state;
          const t = ctx.event.payload;
          if (t.id !== s.task) return;
          if (s.pr || t.pull_request) {
            await ctx.activity.publish({
              text: `Dependency update for ${s.repository}: ${t.pull_request_url ?? s.pr?.url ?? `#${t.pull_request}`} (${t.status}).`,
              data: { repository: s.repository, pull_request: s.pr?.number ?? t.pull_request ?? null, status: t.status },
            });
            return;
          }
          await ctx.activity.publish({ text: `Dependency update for ${s.repository} ended (${t.status}) without a pull request.`, data: { repository: s.repository, status: t.status } });
          s.phase = "idle";
          delete s.task;
        }),

        on.github<PullRequestEvent, RepoState>("pull_request", { id: "pushed", actions: ["synchronize"], key: prKeys.pull_request }, (ctx) => {
          if (ctx.state.pr) ctx.state.pr.headSha = ctx.event.payload.pull_request.head.sha;
        }),

        on.github<CheckSuiteEvent, RepoState>(
          "check_suite",
          { id: "ci-failed", actions: ["completed"], where: { "check_suite.conclusion": is.in("failure", "timed_out") }, key: prKeys.check_suite },
          async (ctx) => {
            const s = ctx.state;
            const suite = ctx.event.payload.check_suite;
            if (!s.pr || !s.task || (s.pr.headSha && suite.head_sha !== s.pr.headSha)) return;
            if (s.splits >= MAX_SPLITS) {
              await ctx.activity.publish({ text: `CI still fails on the dependency update for ${s.repository} after ${s.splits} splits; leaving it to people.`, data: { repository: s.repository } });
              return;
            }
            s.splits += 1;
            await ctx.tasks.message({
              task_id: s.task,
              text: `CI concluded ${suite.conclusion} on ${suite.head_sha.slice(0, 7)}. Split the pull request: keep the updates that pass in this one, and move the update that breaks CI to a new pull request.`,
            });
          },
        ),

        on.github<PullRequestEvent, RepoState>("pull_request", { id: "closed", actions: ["closed"], key: prKeys.pull_request }, async (ctx) => {
          const s = ctx.state;
          const merged = ctx.event.payload.pull_request.merged === true;
          await ctx.activity.publish({ text: `Dependency update for ${s.repository} ${merged ? "merged" : "closed"}.`, data: { repository: s.repository, merged } });
          ctx.done();
        }),
      ],
    }),
  ],
});
