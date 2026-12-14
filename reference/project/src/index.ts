import { workflowInstance, extension, is, isActionError, notCausedBySelf, on, runResult, tool, type Actions, type Context, type ToolContext } from "@breehq/extension";
import { paths, prKey, prKeys, reviewBody, type CheckSuiteEvent, type IssueCommentEvent, type PullRequestEvent } from "@breehq/github";
import {
  GATE_INSTRUCTIONS,
  GATE_SCHEMA,
  LEAD_INSTRUCTIONS,
  LEAD_SCHEMA,
  ORCHESTRATE_INSTRUCTIONS,
  ORCHESTRATE_SCHEMA,
  orchestrateContext,
  SEAT_A_INSTRUCTIONS,
  SEAT_B_INSTRUCTIONS,
  SEAT_SCHEMA,
} from "./prompts.js";
import type { PullRequest, Seat, State } from "./state.js";

export type { PullRequest, State } from "./state.js";

export const REPOSITORIES = ["acme/api", "acme/web"];
export const MAX_LINES = 800;
export const PROTECTED_PATHS = ["auth/", "payments/", "migrations/"];
export const MAX_DECISIONS = 40;
const TOOLS = ["start_task", "request_review", "merge", "wait", "finish"];

type Ctx<P = any> = Context<State, P>;
/** What both handlers and tools can use. */
type Any = Actions & { state: State };

const refOf = (repository: string, number: number) => `${repository}#${number}`;

async function publish(ctx: Any, text: string, data: Record<string, string | number | boolean | null> = {}) {
  const s = ctx.state;
  await ctx.activity.publish({ text: `${s.repository}#${s.issue}: ${text}`, data: { project: `${s.repository}#${s.issue}`, ...data } });
}

/** Runs the orchestrator for one decision. */
async function decide(ctx: Ctx, why: string) {
  const s = ctx.state;
  if (s.phase !== "active") return;
  if (s.decisions >= MAX_DECISIONS) {
    s.phase = "stopped";
    await publish(ctx, `stopped after ${s.decisions} decisions; over to people.`);
    return;
  }
  s.decisions += 1;
  s.decided = false;
  const { run_id } = await ctx.agents.run({
    name: "orchestrate",
    instructions: ORCHESTRATE_INSTRUCTIONS,
    context: orchestrateContext(s, why),
    answer_schema: ORCHESTRATE_SCHEMA,
    tools: TOOLS,
    supersede: true,
  });
  s.orchestrator = run_id;
}

async function repositoryId(ctx: Any, repository: string): Promise<number> {
  const known = ctx.state.repoIds[repository];
  if (known !== undefined) return known;
  const { body } = await ctx.github.request<{ id: number }>({ path: `/repos/${repository}` });
  ctx.state.repoIds[repository] = body.id;
  return body.id;
}

function prByKey(s: State, repositoryId: number, number: number): PullRequest | undefined {
  return Object.values(s.prs).find((p) => p.repositoryId === repositoryId && p.number === number);
}

/** Deterministic checks first, then an agent reading the diff. */
async function gate(ctx: Ctx, pr: PullRequest) {
  const ref = refOf(pr.repository, pr.number);
  const { body } = await ctx.github.request<{ head: { sha: string }; additions: number; deletions: number }>({ path: paths.pull(pr.repository, pr.number) });
  const sha = body.head.sha;
  pr.headSha = sha;
  if (pr.gate?.sha === sha && pr.gate.verdict !== "pending") return;
  const size = body.additions + body.deletions;
  if (size > MAX_LINES) {
    pr.gate = { sha, verdict: "fail", reason: `${size} changed lines; the limit is ${MAX_LINES}` };
    return decide(ctx, `the gate failed ${ref}: ${pr.gate.reason}`);
  }
  const { body: files } = await ctx.github.request<{ filename: string }[]>({ path: paths.pullFiles(pr.repository, pr.number) });
  const touched = (Array.isArray(files) ? files : []).map((f) => f.filename).filter((f) => PROTECTED_PATHS.some((p) => f.startsWith(p)));
  if (touched.length > 0) {
    pr.gate = { sha, verdict: "needs_human", reason: `changes protected paths: ${touched.join(", ")}` };
    await publish(ctx, `${ref} needs a person: it ${pr.gate.reason}.`, { pull_request: ref });
    return decide(ctx, `the gate needs a person for ${ref}: ${pr.gate.reason}`);
  }
  const { run_id } = await ctx.agents.run({
    name: "gate",
    instructions: GATE_INSTRUCTIONS,
    context: { request: ctx.state.request, pull_request: ref, size },
    answer_schema: GATE_SCHEMA,
    repository: pr.repository,
    ref: sha,
  });
  pr.gate = { sha, verdict: "pending", reason: "an agent is reading the diff", run: run_id };
}

function note(ctx: ToolContext<State>, decision: string, text: string) {
  const s = ctx.state;
  if (s.phase !== "active") throw new Error(`the project is ${s.phase}; there's nothing to decide`);
  if (s.decided) throw new Error("one decision per turn: you already made this turn's decision");
  s.decided = true;
  s.notes = [...s.notes, { decision, note: text }].slice(-20);
}

function pullRequest(s: State, ref: string): PullRequest {
  const pr = s.prs[ref];
  if (!pr) throw new Error(`no pull request ${ref} in this project; its pull requests are ${Object.keys(s.prs).join(", ") || "none yet"}`);
  if (pr.merged) throw new Error(`${ref} is already merged`);
  return pr;
}

const noteProp = { type: "string", minLength: 1, description: "For your next decision: what you decided, why, and what you expect next." };
const prProp = { type: "string", description: 'The pull request, as "owner/name#number".' };

async function seatAnswered(ctx: Ctx, seat: "seat_a" | "seat_b") {
  const s = ctx.state;
  const r = runResult<Seat>(ctx.event);
  const pr = Object.values(s.prs).find((p) => p.review?.runs[seat] === r.runId);
  if (!pr || !pr.review || pr.review.verdict !== "pending") return;
  pr.review.seats[seat] = r.answered ? r.answer : { verdict: "changes", findings: [`the ${seat} reviewer failed: ${r.error}`] };
  const { seat_a, seat_b } = pr.review.seats;
  if (!seat_a || !seat_b) return;
  const { run_id } = await ctx.agents.run({
    name: "lead",
    instructions: LEAD_INSTRUCTIONS,
    context: { request: s.request, pull_request: refOf(pr.repository, pr.number), seat_a: { ...seat_a }, seat_b: { ...seat_b } },
    answer_schema: LEAD_SCHEMA,
    repository: pr.repository,
    ref: pr.review.sha,
  });
  pr.review.runs.lead = run_id;
}

export default extension({
  name: "project",
  permissions: {
    repositories: REPOSITORIES,
    github: { pull_requests: "write", issues: "write", checks: "read", contents: "read", metadata: "read", merge: "write" },
    tasks: { start: true, max_concurrent: 2 },
    agents: { run: true, max_concurrent: 4, per_day: 500 },
  },
  workflowInstances: [
    workflowInstance<State>({
      type: "project",
      on: [
        on.github<IssueCommentEvent, State>(
          "issue_comment",
          { id: "requested", actions: ["created"], where: { "comment.body": is.prefix("/bree project"), ...notCausedBySelf }, key: "project:{repository.id}#{issue.number}", start: true },
          async (ctx) => {
            const p = ctx.event.payload;
            if (!ctx.instance.new) {
              await ctx.log.info("a project is already running for this issue");
              return;
            }
            const asked = p.comment.body.slice("/bree project".length).trim();
            ctx.state = {
              repository: p.repository.full_name,
              repositoryId: p.repository.id,
              issue: p.issue.number,
              request: [p.issue.title, p.issue.body?.trim(), asked].filter((x) => x).join("\n\n"),
              requester: p.comment.user.login,
              phase: "active",
              decisions: 0,
              decided: false,
              notes: [],
              messages: [],
              tasks: {},
              prs: {},
              repoIds: { [p.repository.full_name]: p.repository.id },
            };
            await publish(ctx, `project started by ${p.comment.user.login}.`);
            await decide(ctx, "the project was requested");
          },
        ),

        on.github<IssueCommentEvent, State>(
          "issue_comment",
          {
            id: "discussed",
            actions: ["created"],
            where: { "comment.body": is.not(is.prefix("/bree project")), ...notCausedBySelf },
            key: "project:{repository.id}#{issue.number}",
          },
          async (ctx) => {
            const c = ctx.event.payload.comment;
            ctx.state.messages = [...ctx.state.messages, `${c.user.login}: ${c.body}`].slice(-10);
            await decide(ctx, `${c.user.login} wrote in the issue`);
          },
        ),

        on.agentRun<{ decision: string }, State>("orchestrate", async (ctx) => {
          const s = ctx.state;
          const r = runResult(ctx.event);
          if (r.runId !== s.orchestrator) return;
          if (!r.answered) {
            await publish(ctx, `the orchestrator failed: ${r.error}. Waiting for the next event.`);
            return;
          }
          if (!s.decided) await publish(ctx, `the orchestrator answered ${r.answer.decision} without calling a tool.`);
          if (s.phase === "finished") {
            await ctx.github.request({ method: "POST", path: paths.issueComments(s.repository, s.issue), body: { body: `Project finished.\n\n${s.summary ?? ""}` } });
            ctx.done();
          }
        }),

        on.task<State>("pull_request_opened", async (ctx) => {
          const s = ctx.state;
          const t = ctx.event.payload;
          const repository = t.repository ?? Object.keys(s.tasks).find((r) => s.tasks[r]!.id === t.id);
          if (!repository || s.tasks[repository]?.id !== t.id) return;
          const number = t.number ?? t.pull_request!;
          const id = await repositoryId(ctx, repository);
          await ctx.keys.claim({ key: prKey(id, number) });
          const ref = refOf(repository, number);
          const pr: PullRequest = { repository, repositoryId: id, number, url: t.url ?? t.pull_request_url ?? "", merged: false };
          s.prs[ref] = pr;
          await publish(ctx, `${ref} opened.`, { pull_request: ref });
          await gate(ctx, pr);
        }),

        on.task<State>("ended", async (ctx) => {
          const s = ctx.state;
          const t = ctx.event.payload;
          const repository = Object.keys(s.tasks).find((r) => s.tasks[r]!.id === t.id);
          if (!repository) return;
          s.tasks[repository] = { id: t.id, status: t.status };
          await decide(ctx, `the task in ${repository} ended (${t.status})`);
        }),

        on.github<PullRequestEvent, State>(
          "pull_request",
          { id: "pushed", actions: ["opened", "synchronize", "reopened"], key: prKeys.pull_request },
          async (ctx) => {
            const p = ctx.event.payload;
            const pr = prByKey(ctx.state, p.repository.id, p.pull_request.number);
            if (!pr || pr.merged || pr.gate?.sha === p.pull_request.head.sha) return;
            await gate(ctx, pr);
          },
        ),

        on.github<PullRequestEvent, State>("pull_request", { id: "closed", actions: ["closed"], key: prKeys.pull_request }, async (ctx) => {
          const p = ctx.event.payload;
          const pr = prByKey(ctx.state, p.repository.id, p.pull_request.number);
          if (!pr || pr.closed) return;
          pr.closed = true;
          pr.merged = pr.merged || p.pull_request.merged === true;
          await decide(ctx, `${refOf(pr.repository, pr.number)} was ${pr.merged ? "merged" : "closed"} by ${p.sender.login}`);
        }),

        on.github<CheckSuiteEvent, State>("check_suite", { id: "ci", actions: ["completed"], key: prKeys.check_suite }, async (ctx) => {
          const suite = ctx.event.payload.check_suite;
          const s = ctx.state;
          for (const pr of Object.values(s.prs)) {
            if (pr.repositoryId !== ctx.event.payload.repository.id || pr.merged || pr.headSha !== suite.head_sha) continue;
            pr.ci = { sha: suite.head_sha, conclusion: suite.conclusion ?? "unknown" };
            await decide(ctx, `CI concluded ${pr.ci.conclusion} on ${refOf(pr.repository, pr.number)}`);
          }
        }),

        on.agentRun<{ verdict: "pass" | "fail"; reason: string }, State>("gate", async (ctx) => {
          const r = runResult(ctx.event);
          const pr = Object.values(ctx.state.prs).find((p) => p.gate?.run === r.runId);
          if (!pr || !pr.gate) return;
          pr.gate = r.answered ? { sha: pr.gate.sha, verdict: r.answer.verdict, reason: r.answer.reason } : { sha: pr.gate.sha, verdict: "fail", reason: `the gate agent failed: ${r.error}` };
          await decide(ctx, `the gate ${pr.gate.verdict === "pass" ? "passed" : "failed"} ${refOf(pr.repository, pr.number)}: ${pr.gate.reason}`);
        }),

        on.agentRun<Seat, State>("seat_a", (ctx) => seatAnswered(ctx, "seat_a")),
        on.agentRun<Seat, State>("seat_b", (ctx) => seatAnswered(ctx, "seat_b")),

        on.agentRun<{ verdict: "approve" | "changes"; summary: string }, State>("lead", async (ctx) => {
          const r = runResult(ctx.event);
          const pr = Object.values(ctx.state.prs).find((p) => p.review?.runs.lead === r.runId);
          if (!pr || !pr.review) return;
          const ref = refOf(pr.repository, pr.number);
          if (!r.answered) {
            pr.review.verdict = "changes";
            pr.review.summary = `the lead reviewer failed: ${r.error}`;
            return decide(ctx, `the review of ${ref} failed`);
          }
          pr.review.verdict = r.answer.verdict;
          pr.review.summary = r.answer.summary;
          await ctx.github.request({
            method: "POST",
            path: paths.pullReviews(pr.repository, pr.number),
            body: reviewBody(r.answer.verdict === "approve" ? "COMMENT" : "REQUEST_CHANGES", r.answer.summary, [], pr.review.sha),
          });
          await decide(ctx, `the review panel ${r.answer.verdict === "approve" ? "approved" : "asked for changes on"} ${ref}`);
        }),
      ],
    }),
  ],
  tools: [
    tool<State, { repository: string; instructions: string; note: string }>({
      name: "start_task",
      description: "Start the implementer task in a repository, or continue it with new instructions for fixups. One task per repository at a time.",
      input: {
        type: "object",
        required: ["repository", "instructions", "note"],
        properties: { repository: { type: "string" }, instructions: { type: "string", minLength: 1 }, note: noteProp },
        additionalProperties: false,
      },
      workflowInstance: "project",
      handler: async (ctx, args) => {
        const s = ctx.state;
        if (!REPOSITORIES.includes(args.repository)) throw new Error(`this project works only in ${REPOSITORIES.join(", ")}`);
        const current = s.tasks[args.repository];
        if (current && current.status !== "idle" && current.status !== "failed" && current.status !== "cancelled") {
          throw new Error(`one task per repository at a time: task ${current.id} is still working in ${args.repository}`);
        }
        note(ctx, "start_task", args.note);
        const open = Object.values(s.prs).find((p) => p.repository === args.repository && !p.merged);
        let task;
        try {
          ({ task } = await ctx.tasks.start({
            repository: args.repository,
            title: `${s.repository}#${s.issue}: ${open ? "fixups" : "implementation"}`,
            instructions: args.instructions,
            ...(open ? { pull_request: open.number } : {}),
          }));
        } catch (e) {
          if (!isActionError(e, "limited")) throw e;
          s.decided = false;
          s.notes = s.notes.slice(0, -1);
          throw new Error(`the task budget is full; try again after ${e.retryAfter ?? 300} seconds, or wait`);
        }
        s.tasks[args.repository] = { id: task.id, status: "running" };
        await publish(ctx, `decided to ${open ? `continue ${refOf(open.repository, open.number)}` : "start a task"} in ${args.repository}: ${args.note}`, { decision: "start_task" });
        return `Started task ${task.id} in ${args.repository}.`;
      },
    }),
    tool<State, { pr: string; note: string }>({
      name: "request_review",
      description: "Ask the review panel to review a pull request at its latest commit. The gate must have passed that commit.",
      input: { type: "object", required: ["pr", "note"], properties: { pr: prProp, note: noteProp }, additionalProperties: false },
      workflowInstance: "project",
      handler: async (ctx, args) => {
        const s = ctx.state;
        const pr = pullRequest(s, args.pr);
        if (!pr.headSha || pr.gate?.sha !== pr.headSha || pr.gate.verdict !== "pass") {
          throw new Error(`review needs the gate to pass the latest commit of ${args.pr}; the gate is ${pr.gate?.sha === pr.headSha ? pr.gate?.verdict : "not run on it"}`);
        }
        if (pr.review?.sha === pr.headSha && pr.review.verdict === "pending") throw new Error(`a review of ${args.pr} at this commit is already running`);
        note(ctx, "request_review", args.note);
        const sha = pr.headSha;
        const a = await ctx.agents.run({
          name: "seat_a",
          instructions: SEAT_A_INSTRUCTIONS,
          context: { request: s.request, notes: s.notes.map((n) => n.note), pull_request: args.pr },
          answer_schema: SEAT_SCHEMA,
          repository: pr.repository,
          ref: sha,
        });
        const b = await ctx.agents.run({
          name: "seat_b",
          instructions: SEAT_B_INSTRUCTIONS,
          context: { pull_request: args.pr, commit: sha },
          answer_schema: SEAT_SCHEMA,
          repository: pr.repository,
          ref: sha,
        });
        pr.review = { sha, verdict: "pending", runs: { seat_a: a.run_id, seat_b: b.run_id }, seats: {} };
        await publish(ctx, `decided to review ${args.pr}: ${args.note}`, { decision: "request_review", pull_request: args.pr });
        return `The review panel is reviewing ${args.pr}.`;
      },
    }),
    tool<State, { pr: string; note: string }>({
      name: "merge",
      description: "Merge a pull request. Only when the gate passed its latest commit, the review panel approved it and CI is green on it.",
      input: { type: "object", required: ["pr", "note"], properties: { pr: prProp, note: noteProp }, additionalProperties: false },
      workflowInstance: "project",
      handler: async (ctx, args) => {
        const s = ctx.state;
        const pr = pullRequest(s, args.pr);
        const sha = pr.headSha;
        const missing: string[] = [];
        if (!sha || pr.gate?.sha !== sha || pr.gate.verdict !== "pass") missing.push("the gate hasn't passed the latest commit");
        if (!sha || pr.review?.sha !== sha || pr.review.verdict !== "approve") missing.push("the review panel hasn't approved the latest commit");
        if (!sha || pr.ci?.sha !== sha || pr.ci.conclusion !== "success") missing.push("CI isn't green on the latest commit");
        if (missing.length) throw new Error(`merge only when the gate passed, the review approved and CI is green on the latest commit: ${missing.join("; ")}`);
        note(ctx, "merge", args.note);
        await ctx.github.request({ method: "PUT", path: `${paths.pull(pr.repository, pr.number)}/merge`, body: { merge_method: "squash", sha: sha! } });
        pr.merged = true;
        await publish(ctx, `merged ${args.pr}: ${args.note}`, { decision: "merge", pull_request: args.pr });
        return `Merged ${args.pr}.`;
      },
    }),
    tool<State, { note: string }>({
      name: "wait",
      description: "Do nothing until the next event: a task ending, a review, CI, the gate, or someone writing in the issue.",
      input: { type: "object", required: ["note"], properties: { note: noteProp }, additionalProperties: false },
      workflowInstance: "project",
      handler: async (ctx, args) => {
        note(ctx, "wait", args.note);
        await publish(ctx, `decided to wait: ${args.note}`, { decision: "wait" });
        return "Waiting for the next event.";
      },
    }),
    tool<State, { summary: string; note: string }>({
      name: "finish",
      description: "Finish the project with a summary for the person who asked. Every pull request must be merged.",
      input: {
        type: "object",
        required: ["summary", "note"],
        properties: { summary: { type: "string", minLength: 1 }, note: noteProp },
        additionalProperties: false,
      },
      workflowInstance: "project",
      handler: async (ctx, args) => {
        const s = ctx.state;
        const refs = Object.keys(s.prs);
        const open = refs.filter((r) => !s.prs[r]!.merged);
        if (refs.length === 0) throw new Error("finish needs merged pull requests: there are none yet");
        if (open.length) throw new Error(`finish needs every pull request merged: ${open.join(", ")} isn't`);
        note(ctx, "finish", args.note);
        s.phase = "finished";
        s.summary = args.summary;
        await publish(ctx, `finished: ${args.summary}`, { decision: "finish" });
        return "Finished.";
      },
    }),
  ],
});
