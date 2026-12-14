import { workflowInstance, causedBySelf, extension, isActionError, notCausedBySelf, on, runResult, tool, type Context } from "@breehq/extension";
import type { JsonObject } from "@breehq/extension";
import {
  notDraft,
  onPullRequest,
  paths,
  prKeys,
  reviewBody,
  type CheckSuiteEvent,
  type IssueCommentEvent,
  type PullRequestEvent,
  type PullRequestReviewEvent,
} from "@breehq/github";
import { fixupInstructions, REVIEW_INSTRUCTIONS, reviewContext } from "./prompts.js";
import type { Finding, ReviewAnswer, State } from "./state.js";

export type { Finding, ReviewAnswer, State } from "./state.js";

export const config = {
  repositories: ["acme/api"],
  /** Where to ask a person for help. */
  channel: "C0123456789",
  maxRounds: 3,
  /** How long the author may be quiet before a nudge. */
  quiet: "2d",
  reviewTimeout: "1h",
  ciTimeout: "3h",
};

type Ctx<P = any> = Context<State, P>;

export const REVIEW_SCHEMA: JsonObject = {
  type: "object",
  required: ["verdict", "summary", "findings"],
  properties: {
    verdict: { enum: ["approve", "changes"] },
    summary: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        required: ["path", "line", "body", "severity"],
        properties: {
          path: { type: "string" },
          line: { type: "integer", minimum: 1 },
          body: { type: "string" },
          severity: { enum: ["blocker", "major", "minor", "nit"] },
        },
      },
    },
  },
};

const openFindings = (s: State) => s.findings.filter((f) => f.status === "open");

async function startReview(ctx: Ctx, why: string) {
  const s = ctx.state;
  if (s.round >= config.maxRounds) return escalate(ctx, `${s.round} review rounds haven't settled it`);
  s.round += 1;
  s.phase = "reviewing";
  s.reviewedSha = s.headSha;
  const { run_id } = await ctx.agents.run({
    name: "review",
    instructions: REVIEW_INSTRUCTIONS,
    context: reviewContext(s, why),
    answer_schema: REVIEW_SCHEMA,
    repository: s.repository,
    ref: s.headSha,
    supersede: true,
  });
  s.reviewRun = run_id;
  ctx.timer("review-timeout", { after: config.reviewTimeout });
}

async function startFixup(ctx: Ctx) {
  const s = ctx.state;
  const open = openFindings(s);
  s.phase = "fixing";
  s.fixupReady = false;
  delete s.fixupSummary;
  delete s.fixupTask;
  ctx.cancelTimer("nudge");
  try {
    const { task } = await ctx.tasks.start({
      repository: s.repository,
      pull_request: s.number,
      title: `Address review findings on #${s.number}`,
      instructions: fixupInstructions(s, open),
      tools: ["report_fixup", "ready_for_review"],
    });
    s.fixupTask = task.id;
  } catch (e) {
    if (!isActionError(e, "limited")) throw e;
    ctx.timer("fixup-retry", { after: `${Math.max(1, Math.ceil(e.retryAfter ?? 300))}s` });
  }
}

function waitForCi(ctx: Ctx, sha: string) {
  ctx.wait({
    name: "ci",
    source: "github",
    type: "check_suite",
    actions: ["completed"],
    match: { "check_suite.head_sha": sha },
    after: config.ciTimeout,
  });
}

function armNudge(ctx: Ctx) {
  ctx.state.nudged = false;
  ctx.timer("nudge", { after: config.quiet });
}

async function escalate(ctx: Ctx, reason: string) {
  const s = ctx.state;
  const text = `Bree needs a person on <https://github.com/${s.repository}/pull/${s.number}|${s.repository}#${s.number}> (${s.title}): ${reason}. ${openFindings(s).length} findings are still open.`;
  const msg = await ctx.slack.post({
    channel: config.channel,
    text,
    buttons: [{ id: "take-a-look", label: "Take a look", style: "primary" }],
    own_thread: true,
  });
  s.phase = "escalated";
  s.escalation = { channel: msg.channel, ts: msg.ts, reason };
  ctx.cancelTimer("review-timeout");
  delete s.reviewRun;
  armNudge(ctx);
}

function recordCi(s: State, sha: string, conclusion: string) {
  s.ci[sha] = conclusion;
  const shas = Object.keys(s.ci);
  for (const old of shas.slice(0, Math.max(0, shas.length - 10))) delete s.ci[old];
}

/** What to do once CI has spoken for the head commit. */
async function afterCi(ctx: Ctx) {
  const s = ctx.state;
  const conclusion = s.ci[s.headSha];
  if (s.phase === "approved") {
    if (conclusion === "success" || conclusion === undefined) {
      s.phase = "green";
      const ci = conclusion ? "green" : "has no CI result";
      await ctx.activity.publish({ text: `${s.repository}#${s.number} is approved by Bree and ${ci}.`, data: { round: s.round } });
      armNudge(ctx);
    } else {
      await startReview(ctx, `CI concluded ${conclusion}`);
    }
  } else if (s.phase === "awaiting_ci") {
    await startReview(ctx, conclusion ? `new commits; CI concluded ${conclusion}` : "new commits; CI didn't report in time");
  }
}

export default extension({
  name: "review-loop",
  stateVersion: 1,
  permissions: {
    repositories: config.repositories,
    github: { pull_requests: "write", checks: "read", contents: "read" },
    tasks: { start: true, max_concurrent: 3 },
    agents: { run: true, max_concurrent: 2, per_day: 200 },
    slack: { post: [config.channel], dm: true },
    people: { lookup: true },
  },
  workflowInstances: [
    workflowInstance<State>({
      type: "pull_request",
      on: [
        on.github<PullRequestEvent, State>(
          "pull_request",
          { id: "opened", actions: ["opened", "ready_for_review", "reopened"], where: { ...notDraft, ...notCausedBySelf }, key: prKeys.pull_request, start: true },
          async (ctx) => {
            const p = ctx.event.payload;
            if (ctx.instance.new) {
              ctx.state = {
                repository: p.repository.full_name,
                repositoryId: p.repository.id,
                number: p.pull_request.number,
                title: p.pull_request.title,
                author: p.pull_request.user.login,
                headSha: p.pull_request.head.sha,
                phase: "reviewing",
                round: 0,
                ci: {},
                findings: [],
              };
            } else {
              ctx.state.headSha = p.pull_request.head.sha;
              if (ctx.state.phase === "reviewing" || ctx.state.phase === "fixing") return;
            }
            waitForCi(ctx, ctx.state.headSha);
            armNudge(ctx);
            await startReview(ctx, `pull request ${p.action}`);
          },
        ),

        on.agentRun<ReviewAnswer, State>("review", async (ctx) => {
          const s = ctx.state;
          const outcome = runResult(ctx.event);
          if (outcome.runId !== s.reviewRun) return;
          ctx.cancelTimer("review-timeout");
          if (!outcome.answered) {
            await escalate(ctx, `the review agent failed: ${outcome.error}`);
            return;
          }
          const answer = outcome.answer;
          const sha = s.reviewedSha ?? s.headSha;
          const comments = answer.findings.map((f) => ({ path: f.path, line: f.line, body: `**${f.severity}**: ${f.body}` }));
          const changes = answer.verdict === "changes" && answer.findings.length > 0;
          await ctx.github.request({
            method: "POST",
            path: paths.pullReviews(s.repository, s.number),
            body: reviewBody(changes ? "REQUEST_CHANGES" : "COMMENT", answer.summary, comments, sha),
          });
          answer.findings.forEach((f, i) => {
            s.findings.push({ id: `r${s.round}-${i + 1}`, source: "bree", path: f.path, line: f.line, body: f.body, severity: f.severity, status: "open" });
          });
          s.lastVerdict = changes ? "changes" : "approve";
          delete s.reviewRun;
          if (changes || openFindings(s).some((f) => f.source === "human")) {
            await startFixup(ctx);
            return;
          }
          s.phase = "approved";
          if (s.ci[s.headSha]) await afterCi(ctx);
        }),

        on.timer<State>("review-timeout", async (ctx) => {
          if (ctx.state.phase === "reviewing") await escalate(ctx, `the review agent didn't answer within ${config.reviewTimeout}`);
        }),

        on.github<PullRequestEvent, State>(
          "pull_request",
          { id: "pushed-by-bree", actions: ["synchronize"], where: causedBySelf, key: prKeys.pull_request },
          (ctx) => {
            ctx.state.headSha = ctx.event.payload.pull_request.head.sha;
            waitForCi(ctx, ctx.state.headSha);
          },
        ),

        on.github<PullRequestEvent, State>(
          "pull_request",
          { id: "pushed-by-person", actions: ["synchronize"], where: notCausedBySelf, key: prKeys.pull_request },
          async (ctx) => {
            const s = ctx.state;
            s.headSha = ctx.event.payload.pull_request.head.sha;
            waitForCi(ctx, s.headSha);
            if (ctx.event.payload.sender.login === s.author) armNudge(ctx);
            if (s.phase === "fixing" && s.fixupTask) {
              await ctx.tasks.message({ task_id: s.fixupTask, text: `${ctx.event.payload.sender.login} pushed ${s.headSha.slice(0, 7)} to the branch. Pull it before you continue.` });
            } else if (s.phase === "approved" || s.phase === "green") {
              s.phase = "awaiting_ci";
            }
          },
        ),

        on.wait<CheckSuiteEvent, State>("ci", async (ctx) => {
          const suite = ctx.event.payload.check_suite;
          recordCi(ctx.state, suite.head_sha, suite.conclusion ?? "unknown");
          if (suite.head_sha === ctx.state.headSha) await afterCi(ctx);
        }),

        on.waitExpired<State>("ci", async (ctx) => {
          await afterCi(ctx);
        }),

        on.timer<State>("fixup-retry", async (ctx) => {
          if (ctx.state.phase === "fixing" && !ctx.state.fixupTask) await startFixup(ctx);
        }),

        on.task<State>("ended", async (ctx) => {
          const s = ctx.state;
          const task = ctx.event.payload;
          if (task.id !== s.fixupTask) return;
          delete s.fixupTask;
          if (s.phase !== "fixing") return;
          if (task.status !== "idle" || !s.fixupReady) {
            await escalate(ctx, `the fixup task ended (${task.status}) without reporting it was ready for review`);
            return;
          }
          s.phase = "awaiting_ci";
          armNudge(ctx);
          if (s.ci[s.headSha]) await afterCi(ctx);
          else waitForCi(ctx, s.headSha);
        }),

        on.github<PullRequestReviewEvent, State>(
          "pull_request_review",
          { id: "human-review", actions: ["submitted"], where: notCausedBySelf, key: prKeys.pull_request_review },
          async (ctx) => {
            const s = ctx.state;
            const review = ctx.event.payload.review;
            if (review.state !== "changes_requested") return;
            const found: Finding[] = [];
            const prefix = `h${review.id}`;
            const { body: comments } = await ctx.github.request<{ path: string; line: number | null; body: string }[]>({
              path: `${paths.pullReviews(s.repository, s.number)}/${review.id}/comments`,
            });
            if (review.body) found.push({ id: `${prefix}-0`, source: "human", author: review.user.login, body: review.body, severity: "major", status: "open" });
            (Array.isArray(comments) ? comments : []).forEach((c, i) => {
              const f: Finding = { id: `${prefix}-${i + 1}`, source: "human", author: review.user.login, path: c.path, body: c.body, severity: "major", status: "open" };
              if (c.line) f.line = c.line;
              found.push(f);
            });
            s.findings.push(...found);
            if (s.phase === "fixing" && s.fixupTask) {
              await ctx.tasks.message({
                task_id: s.fixupTask,
                text: `${review.user.login} requested changes too. Address these as well:\n${found.map((f) => `- [${f.id}] ${f.path ? `${f.path}:${f.line ?? ""} ` : ""}${f.body}`).join("\n")}`,
              });
            } else if (s.phase !== "reviewing") {
              await startFixup(ctx);
            }
          },
        ),

        on.github<IssueCommentEvent, State>(
          "issue_comment",
          { id: "comment", actions: ["created"], where: { ...onPullRequest, ...notCausedBySelf }, key: prKeys.issue_comment },
          (ctx) => {
            if (ctx.event.payload.comment.user.login === ctx.state.author) armNudge(ctx);
          },
        ),

        on.timer<State>("nudge", async (ctx) => {
          const s = ctx.state;
          if (s.phase === "fixing" || s.phase === "reviewing" || s.nudged) return;
          let handle: string;
          try {
            handle = (await ctx.people.lookup({ github_login: s.author })).person.handle;
          } catch (e) {
            if (isActionError(e, "not_found")) {
              await ctx.log.warn("no Bree person for the pull request's author; not nudging", { github_login: s.author });
              return;
            }
            throw e;
          }
          await ctx.slack.dm({
            person: handle,
            text: `<https://github.com/${s.repository}/pull/${s.number}|${s.repository}#${s.number}> has been quiet for ${config.quiet}. ${
              s.phase === "green" ? "It's approved and green, ready for you to merge." : `${openFindings(s).length} review findings are open.`
            }`,
          });
          s.nudged = true;
        }),

        on.interaction<State>(async (ctx) => {
          const s = ctx.state;
          const click = ctx.event.payload;
          if (click.button !== "take-a-look" || !s.escalation || !click.person?.member) return;
          const { person } = await ctx.people.lookup({ handle: click.person.handle });
          if (person.github_login) {
            await ctx.github.request({
              method: "POST",
              path: paths.requestedReviewers(s.repository, s.number),
              body: { reviewers: [person.github_login] },
            });
          }
          await ctx.slack.update({
            channel: s.escalation.channel,
            ts: s.escalation.ts,
            text: `${person.name ?? person.handle} is taking a look at ${s.repository}#${s.number}.`,
            buttons: [],
          });
        }),

        on.github<PullRequestEvent, State>("pull_request", { id: "closed", actions: ["closed"], key: prKeys.pull_request }, async (ctx) => {
          const s = ctx.state;
          if (s.fixupTask) await ctx.tasks.cancel({ task_id: s.fixupTask });
          if (ctx.event.payload.pull_request.merged) {
            await ctx.activity.publish({ text: `${s.repository}#${s.number} merged after ${s.round} review rounds.`, data: { rounds: s.round } });
          }
          ctx.done();
        }),
      ],
    }),
  ],
  tools: [
    tool<State, { addressed?: { finding: string; note: string }[]; declined?: { finding: string; reason: string }[] }>({
      name: "report_fixup",
      description:
        "Report which review findings you addressed and which you declined, by finding id. Call it before ready_for_review. Declining needs a reason the reviewer will read.",
      input: {
        type: "object",
        properties: {
          addressed: {
            type: "array",
            items: { type: "object", required: ["finding", "note"], properties: { finding: { type: "string" }, note: { type: "string" } }, additionalProperties: false },
          },
          declined: {
            type: "array",
            items: { type: "object", required: ["finding", "reason"], properties: { finding: { type: "string" }, reason: { type: "string", minLength: 1 } }, additionalProperties: false },
          },
        },
        additionalProperties: false,
      },
      workflowInstance: "pull_request",
      handler: (ctx, args) => {
        const s = ctx.state;
        const byId = new Map(s.findings.map((f) => [f.id, f]));
        const ids = [...(args.addressed ?? []).map((a) => a.finding), ...(args.declined ?? []).map((d) => d.finding)];
        const unknown = ids.filter((id) => !byId.has(id));
        if (unknown.length) throw new Error(`unknown findings ${unknown.join(", ")}; open findings are ${openFindings(s).map((f) => f.id).join(", ") || "none"}`);
        for (const a of args.addressed ?? []) Object.assign(byId.get(a.finding)!, { status: "addressed", note: a.note });
        for (const d of args.declined ?? []) Object.assign(byId.get(d.finding)!, { status: "declined", note: d.reason });
        const open = openFindings(s);
        return open.length ? `Recorded. Still open: ${open.map((f) => f.id).join(", ")}.` : "Recorded. No findings are open.";
      },
    }),
    tool<State, { summary: string }>({
      name: "ready_for_review",
      description: "Say the fixup is pushed and ready for Bree's next review. Report every finding with report_fixup first.",
      input: { type: "object", required: ["summary"], properties: { summary: { type: "string", minLength: 1 } }, additionalProperties: false },
      workflowInstance: "pull_request",
      handler: (ctx, args) => {
        const s = ctx.state;
        if (s.phase !== "fixing") throw new Error(`this pull request isn't being fixed up (it's ${s.phase})`);
        const open = openFindings(s);
        if (open.length) throw new Error(`report these findings with report_fixup first: ${open.map((f) => f.id).join(", ")}`);
        s.fixupReady = true;
        s.fixupSummary = args.summary;
        return "Thanks. Bree reviews again once CI has run on your push.";
      },
    }),
  ],
});
