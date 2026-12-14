import { workflowInstance, connector, extension, isActionError, on, type Context, type JsonObject } from "@breehq/extension";
import { merged, prKey, prKeys, type PullRequestEvent } from "@breehq/github";

/** Linear teams this extension works for: the repository their issues go to and the workflow states it moves them to. */
export const TEAMS: Record<string, { repository: string; states: { inReview: string; done: string } }> = {
  ENG: { repository: "acme/api", states: { inReview: "state-eng-in-review", done: "state-eng-done" } },
};

export const LINEAR_API = "https://api.linear.app/graphql";

export const IN_REVIEW_MUTATION = `mutation BreeInReview($issueId: String!, $stateId: String!, $url: String!, $title: String!) {
  issueUpdate(id: $issueId, input: { stateId: $stateId }) { success }
  attachmentLinkURL(issueId: $issueId, url: $url, title: $title) { success }
}`;

export const DONE_MUTATION = `mutation BreeDone($issueId: String!, $stateId: String!) {
  issueUpdate(id: $issueId, input: { stateId: $stateId }) { success }
}`;

/** The parts of a Linear Issue webhook this extension reads. */
export interface LinearIssueWebhook {
  action: "create" | "update" | "remove" | string;
  type: "Issue";
  url?: string;
  data: {
    id: string;
    identifier: string;
    title: string;
    description?: string | null;
    url?: string;
    team: { key: string };
    labels?: { name: string }[];
  };
}

export interface State {
  issueId: string;
  identifier: string;
  title: string;
  team: string;
  repository: string;
  phase: "starting" | "working" | "in_review" | "done";
  task?: string;
  pr?: { number: number; url: string; repositoryId: number };
}

type Ctx<P = any> = Context<State, P>;

function instructions(issue: LinearIssueWebhook["data"]): string {
  return `Resolve Linear issue ${issue.identifier}: ${issue.title}

${issue.description?.trim() || "(no description)"}

Open a pull request when you're done, and mention ${issue.identifier} in its title.`;
}

async function startTask(ctx: Ctx, issue: LinearIssueWebhook["data"]) {
  try {
    const { task } = await ctx.tasks.start({
      repository: ctx.state.repository,
      title: `${issue.identifier}: ${issue.title}`,
      instructions: instructions(issue),
    });
    ctx.state.task = task.id;
    ctx.state.phase = "working";
  } catch (e) {
    if (!isActionError(e, "limited")) throw e;
    ctx.state.phase = "starting";
    ctx.timer("retry", { after: `${Math.max(1, Math.ceil(e.retryAfter ?? 300))}s` });
  }
}

/** Calls Linear's GraphQL API with the granted secret; a GraphQL error fails the delivery. */
async function linear(ctx: Ctx, query: string, variables: JsonObject) {
  const res = await ctx.http.request<{ data?: unknown; errors?: { message: string }[] }>({
    method: "POST",
    url: LINEAR_API,
    secret: "linear-api",
    headers: { "content-type": "application/json" },
    body: { query, variables },
  });
  if (res.body?.errors?.length) throw new Error(`Linear: ${res.body.errors.map((e) => e.message).join("; ")}`);
}

export default extension({
  name: "linear-to-pr",
  permissions: {
    repositories: Object.values(TEAMS).map((t) => t.repository),
    github: { pull_requests: "read", metadata: "read" },
    tasks: { start: true, max_concurrent: 3 },
    secrets: [{ name: "linear-api", hosts: ["api.linear.app"] }, { name: "linear-webhook" }],
  },
  connectors: [
    connector({
      name: "linear",
      secret: "linear-webhook",
      verify: { algorithm: "sha256", encoding: "hex", header: "linear-signature" },
      deliveryId: { header: "linear-delivery" },
      type: { path: "type" },
      action: { path: "action" },
    }),
  ],
  workflowInstances: [
    workflowInstance<State>({
      type: "issue",
      on: [
        on.connector<LinearIssueWebhook, State>(
          "linear",
          "Issue",
          { id: "labeled", actions: ["create", "update"], where: { "data.labels[].name": "bree" }, key: "linear:{data.id}", start: true, non_members: true },
          async (ctx) => {
            const issue = ctx.event.payload.data;
            if (!ctx.instance.new) return;
            const team = TEAMS[issue.team.key];
            if (!team) {
              await ctx.log.warn("no repository for this Linear team; ignoring the issue", { team: issue.team.key, issue: issue.identifier });
              ctx.decline();
              return;
            }
            ctx.state = {
              issueId: issue.id,
              identifier: issue.identifier,
              title: issue.title,
              team: issue.team.key,
              repository: team.repository,
              phase: "starting",
            };
            await startTask(ctx, issue);
          },
        ),

        on.timer<State>("retry", async (ctx) => {
          if (ctx.state.phase !== "starting") return;
          await startTask(ctx, { id: ctx.state.issueId, identifier: ctx.state.identifier, title: ctx.state.title, team: { key: ctx.state.team } });
        }),

        on.task<State>("pull_request_opened", async (ctx) => {
          const s = ctx.state;
          const t = ctx.event.payload;
          if (t.id !== s.task || s.pr) return;
          const number = t.number ?? t.pull_request!;
          const url = t.url ?? t.pull_request_url!;
          const { body: repo } = await ctx.github.request<{ id: number }>({ path: `/repos/${s.repository}` });
          try {
            await ctx.keys.claim({ key: prKey(repo.id, number) });
          } catch (e) {
            if (!isActionError(e, "conflict")) throw e;
            await ctx.log.warn("another workflow instance already follows this pull request", { pull_request: number });
          }
          s.pr = { number, url, repositoryId: repo.id };
          s.phase = "in_review";
          await linear(ctx, IN_REVIEW_MUTATION, { issueId: s.issueId, stateId: TEAMS[s.team]!.states.inReview, url, title: `${s.repository}#${number}` });
        }),

        on.task<State>("ended", async (ctx) => {
          const s = ctx.state;
          if (ctx.event.payload.id !== s.task || s.pr) return;
          await ctx.activity.publish({ text: `${s.identifier}: the task ended (${ctx.event.payload.status}) without a pull request.`, data: { issue: s.identifier } });
          ctx.done();
        }),

        on.github<PullRequestEvent, State>("pull_request", { id: "merged", actions: ["closed"], where: merged, key: prKeys.pull_request }, async (ctx) => {
          const s = ctx.state;
          await linear(ctx, DONE_MUTATION, { issueId: s.issueId, stateId: TEAMS[s.team]!.states.done });
          s.phase = "done";
          ctx.done();
        }),
      ],
    }),
  ],
});
