import assert from "node:assert/strict";
import { test } from "node:test";
import { events, fail, testExtension, type WorkflowInstanceSim, type Responses } from "@breehq/extension/testing";
import ext, { MAX_DECISIONS, type State } from "../src/index.js";

const t = testExtension(ext);
const KEY = "project:123456#42";
const SHA = "c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00";
const REF = "acme/api#43";
const PR_KEY = "pr:123456#43";

const request = () =>
  events.github("issue_comment", "created", {
    issue: { title: "Per-plan rate limits", body: "Limits should depend on the customer's plan.", pull_request: null },
    comment: { body: "/bree project make the limits configurable per plan", user: { login: "grace" } },
  });

/** Answers GitHub reads like a repository with one pull request at `sha`. */
function github(sha = SHA, lines: [number, number] = [120, 30], files = ["lib/rate_limit.ex", "test/rate_limit_test.exs"]): Responses {
  return {
    "github.request": (args: { method: string; path: string }) => {
      if (args.method !== "GET") return undefined;
      if (args.path.endsWith("/files")) return { status: 200, headers: {}, body: files.map((filename) => ({ filename })) };
      if (/\/pulls\/\d+$/.test(args.path)) return { status: 200, headers: {}, body: { head: { sha }, additions: lines[0], deletions: lines[1] } };
      return { status: 200, headers: {}, body: { id: 654321 } };
    },
  };
}

const run = { caller: { kind: "run" } };
const ci = (conclusion = "success", sha = SHA) =>
  events.github("check_suite", "completed", { check_suite: { head_sha: sha, conclusion, pull_requests: [{ number: 43, head: { ref: "x", sha, repo: { id: 123456 } }, base: { ref: "main", sha: "0", repo: { id: 123456 } } }] } });

async function started(): Promise<WorkflowInstanceSim<State>> {
  const a = t.instance<State>("project", KEY);
  await a.deliver(request());
  return a;
}

/** The orchestrator decides to start the task; the task opens a pull request, which the gate checks. */
async function withPullRequest(responses: Responses = github()) {
  const a = await started();
  const tool = await a.tool("start_task", { repository: "acme/api", instructions: "Make limits configurable per plan.", note: "start in the API" }, run);
  assert.equal(tool.error, undefined, tool.error);
  await a.task("pull_request_opened", { repository: "acme/api", number: 43, url: "https://github.com/acme/api/pull/43" }, { responses });
  return a;
}

async function gated() {
  const a = await withPullRequest();
  await a.agentRun(events.agentAnswered(a.state!.prs[REF]!.gate!.run!, "gate", { verdict: "pass", reason: "does what was asked" }));
  return a;
}

async function reviewed(verdict: "approve" | "changes" = "approve") {
  const a = await gated();
  a.state!.decided = false;
  assert.equal((await a.tool("request_review", { pr: REF, note: "gate passed" }, run)).error, undefined);
  const runs = a.state!.prs[REF]!.review!.runs;
  await a.agentRun(events.agentAnswered(runs.seat_a, "seat_a", { verdict: "approve", findings: [] }));
  await a.agentRun(events.agentAnswered(runs.seat_b, "seat_b", { verdict, findings: verdict === "changes" ? ["off by one"] : [] }));
  await a.agentRun(events.agentAnswered(a.state!.prs[REF]!.review!.runs.lead!, "lead", { verdict, summary: verdict === "approve" ? "Looks right." : "Fix the off-by-one." }));
  return a;
}

test("the manifest asks for merge and the decision tools", () => {
  const m = t.describe();
  assert.deepEqual(m.permissions.github, { pull_requests: "write", issues: "write", checks: "read", contents: "read", metadata: "read", merge: "write" });
  assert.deepEqual(m.tools.map((x) => [x.name, x.scope, x.workflow_instance_type]), [
    ["start_task", "provenance", "project"],
    ["request_review", "provenance", "project"],
    ["merge", "provenance", "project"],
    ["wait", "provenance", "project"],
    ["finish", "provenance", "project"],
  ]);
  for (const tl of m.tools) assert.ok((tl.input_schema.required as string[]).includes("note"), `${tl.name} requires a note`);
});

test("a member's /bree project comment starts a project and its first decision", async () => {
  assert.deepEqual(t.route(events.github("issue_comment", "created", { comment: { body: "nice" } })).map((r) => [r.subscription, r.start]), [["discussed", false]]);
  await assert.rejects(t.deliver({ event: events.github("issue_comment", "created", { comment: { body: "/bree project x" } }, { member: false }) }), /wasn't caused by a member/);
  const r = await t.deliver({ event: request() });
  assert.equal(r.instance.key, KEY);
  assert.deepEqual(r.effects.map((c) => c.action), ["activity.publish", "agents.run"]);
  const orch = r.effects[1]!.args;
  assert.equal(orch.name, "orchestrate");
  assert.deepEqual(orch.tools, ["start_task", "request_review", "merge", "wait", "finish"]);
  assert.equal(orch.supersede, true);
  assert.match((orch.context as { request: string }).request, /^Per-plan rate limits\n\nLimits should depend .*\n\nmake the limits configurable per plan$/s);
  assert.equal(r.state.orchestrator, "run-2");
  assert.equal(r.state.requester, "grace");
});

test("start_task starts the implementer and records the note; one decision per turn", async () => {
  const a = await started();
  const r = await a.tool("start_task", { repository: "acme/api", instructions: "Do it.", note: "start in the API" }, run);
  assert.equal(r.result, "Started task task-1 in acme/api.");
  assert.deepEqual(r.effects.map((c) => c.action), ["tasks.start", "activity.publish"]);
  assert.deepEqual(r.effects[0]!.args, { repository: "acme/api", title: "acme/api#42: implementation", instructions: "Do it." });
  assert.deepEqual(a.state!.notes, [{ decision: "start_task", note: "start in the API" }]);
  const again = await a.tool("wait", { note: "x" }, run);
  assert.equal(again.error, "one decision per turn: you already made this turn's decision");
});

test("start_task refuses a second task in a repository, other repositories, and a missing note", async () => {
  const a = await started();
  await a.tool("start_task", { repository: "acme/api", instructions: "Do it.", note: "n" }, run);
  a.state!.decided = false;
  assert.equal((await a.tool("start_task", { repository: "acme/api", instructions: "More.", note: "n" }, run)).error, "one task per repository at a time: task task-1 is still working in acme/api");
  assert.equal((await a.tool("start_task", { repository: "acme/other", instructions: "x", note: "n" }, run)).error, "this project works only in acme/api, acme/web");
  assert.match((await a.tool("start_task", { repository: "acme/web", instructions: "x" }, run)).error!, /arguments.note: required/);
  const busy = await a.tool("start_task", { repository: "acme/web", instructions: "x", note: "n" }, { ...run, responses: { "tasks.start": fail("limited", "full", { retryAfter: 60 }) } });
  assert.equal(busy.error, "the task budget is full; try again after 60 seconds, or wait");
  assert.equal(a.state!.decided, false, "a refused decision doesn't use the turn");
});

test("an ended task can be continued for fixups on its pull request", async () => {
  const a = await withPullRequest();
  await a.task("ended", { status: "idle" });
  a.state!.decided = false;
  const r = await a.tool("start_task", { repository: "acme/api", instructions: "Fix the review findings.", note: "fixups" }, run);
  assert.deepEqual(r.effects[0]!.args, { repository: "acme/api", title: "acme/api#42: fixups", instructions: "Fix the review findings.", pull_request: 43 });
});

test("the task's pull request is claimed and gated: size, protected paths, then an agent", async () => {
  const a = await withPullRequest();
  const r = a.history.at(-1)!;
  assert.deepEqual(r.calls.map((c) => [c.action, c.args.path ?? c.args.key ?? c.args.name ?? null]), [
    ["keys.claim", PR_KEY],
    ["activity.publish", null],
    ["github.request", "/repos/acme/api/pulls/43"],
    ["github.request", "/repos/acme/api/pulls/43/files"],
    ["agents.run", "gate"],
  ]);
  const gate = r.calls[4]!.args;
  assert.equal(gate.repository, "acme/api");
  assert.equal(gate.ref, SHA);
  assert.deepEqual(a.state!.prs[REF]!.gate, { sha: SHA, verdict: "pending", reason: "an agent is reading the diff", run: "run-5" });
  assert.deepEqual(a.keys, [KEY, PR_KEY]);
});

test("a pull request over 800 lines fails the gate without an agent", async () => {
  const a = await withPullRequest(github(SHA, [700, 101]));
  const r = a.history.at(-1)!;
  assert.deepEqual(r.effects.map((c) => c.action), ["keys.claim", "activity.publish", "agents.run"]);
  assert.equal(r.effects[2]!.args.name, "orchestrate");
  assert.deepEqual(a.state!.prs[REF]!.gate, { sha: SHA, verdict: "fail", reason: "801 changed lines; the limit is 800" });
});

test("a pull request touching protected paths needs a person", async () => {
  const a = await withPullRequest(github(SHA, [10, 0], ["lib/a.ex", "migrations/20261211_add_plan.exs"]));
  assert.deepEqual(a.state!.prs[REF]!.gate, { sha: SHA, verdict: "needs_human", reason: "changes protected paths: migrations/20261211_add_plan.exs" });
  const effects = a.history.at(-1)!.effects.map((c) => c.action);
  assert.deepEqual(effects, ["keys.claim", "activity.publish", "activity.publish", "agents.run"]);
});

test("the gate's answer leads to the next decision", async () => {
  const a = await gated();
  assert.deepEqual(a.state!.prs[REF]!.gate, { sha: SHA, verdict: "pass", reason: "does what was asked" });
  const r = a.history.at(-1)!;
  assert.deepEqual(r.effects.map((c) => c.action), ["agents.run"]);
  assert.match(JSON.stringify(r.effects[0]!.args.context), /the gate passed acme\/api#43: does what was asked/);
});

test("request_review needs a passed gate, then runs a briefed seat and a diff-only seat", async () => {
  const a = await withPullRequest();
  a.state!.decided = false;
  assert.match((await a.tool("request_review", { pr: REF, note: "n" }, run)).error!, /review needs the gate to pass the latest commit of acme\/api#43; the gate is pending/);
  assert.match((await a.tool("request_review", { pr: "acme/api#99", note: "n" }, run)).error!, /no pull request acme\/api#99 in this project/);
  const b = await gated();
  b.state!.decided = false;
  const r = await b.tool("request_review", { pr: REF, note: "gate passed" }, run);
  assert.deepEqual(r.effects.map((c) => [c.action, c.args.name ?? null]), [["agents.run", "seat_a"], ["agents.run", "seat_b"], ["activity.publish", null]]);
  assert.deepEqual(r.effects[1]!.args.context, { pull_request: REF, commit: SHA }, "seat_b sees only the diff");
  assert.ok((r.effects[0]!.args.context as { request?: string }).request, "seat_a is briefed");
});

test("the lead consolidates both seats and posts one review", async () => {
  const a = await reviewed("changes");
  const leadStart = a.history.at(-2)!;
  assert.deepEqual(leadStart.effects.map((c) => c.args.name), ["lead"]);
  assert.deepEqual((leadStart.effects[0]!.args.context as { seat_b: unknown }).seat_b, { verdict: "changes", findings: ["off by one"] });
  const r = a.history.at(-1)!;
  assert.deepEqual(r.effects.map((c) => c.action), ["github.request", "agents.run"]);
  assert.deepEqual(r.effects[0]!.args, {
    method: "POST",
    path: "/repos/acme/api/pulls/43/reviews",
    body: { event: "REQUEST_CHANGES", body: "Fix the off-by-one.", comments: [], commit_id: SHA },
  });
  assert.equal(a.state!.prs[REF]!.review!.verdict, "changes");
});

test("merge refuses until the gate, the review and CI all pass on the latest commit, then merges", async () => {
  const a = await reviewed("approve");
  a.state!.decided = false;
  const early = await a.tool("merge", { pr: REF, note: "n" }, run);
  assert.equal(early.error, "merge only when the gate passed, the review approved and CI is green on the latest commit: CI isn't green on the latest commit");
  await a.deliver(ci("failure"));
  a.state!.decided = false;
  assert.match((await a.tool("merge", { pr: REF, note: "n" }, run)).error!, /CI isn't green/);
  const green = await a.deliver(ci("success"));
  assert.deepEqual(green.effects.map((c) => c.action), ["agents.run"]);
  a.state!.decided = false;
  const r = await a.tool("merge", { pr: REF, note: "all green" }, run);
  assert.equal(r.result, "Merged acme/api#43.");
  assert.deepEqual(r.effects[0]!.args, { method: "PUT", path: "/repos/acme/api/pulls/43/merge", body: { merge_method: "squash", sha: SHA } });
  assert.equal(a.state!.prs[REF]!.merged, true);
});

test("GitHub closing a pull request the project merged leads to the next decision, once", async () => {
  const a = await reviewed("approve");
  await a.deliver(ci("success"));
  a.state!.decided = false;
  await a.tool("merge", { pr: REF, note: "all green" }, run);
  const closed = await a.deliver(events.github("pull_request", "closed", { pull_request: { number: 43, merged: true, head: { sha: SHA } } }));
  assert.deepEqual(closed.effects.map((c) => c.args.name), ["orchestrate"]);
  assert.equal(a.state!.prs[REF]!.closed, true);
  const again = await a.deliver(events.github("pull_request", "closed", { pull_request: { number: 43, merged: true, head: { sha: SHA } } }));
  assert.deepEqual(again.effects, []);
});

test("a new push re-runs the gate and makes earlier approvals stale", async () => {
  const a = await reviewed("approve");
  await a.deliver(ci("success"));
  const next = "d00dfeedd00dfeedd00dfeedd00dfeedd00dfeed";
  const push = await a.deliver(events.github("pull_request", "synchronize", { pull_request: { number: 43, head: { sha: next } } }), { responses: github(next) });
  assert.deepEqual(push.effects.map((c) => c.args.name), ["gate"]);
  a.state!.decided = false;
  const r = await a.tool("merge", { pr: REF, note: "n" }, run);
  assert.equal(r.error, "merge only when the gate passed, the review approved and CI is green on the latest commit: the gate hasn't passed the latest commit; the review panel hasn't approved the latest commit; CI isn't green on the latest commit");
});

test("finish needs every pull request merged, then comments on the issue and ends", async () => {
  const a = await started();
  assert.equal((await a.tool("finish", { summary: "s", note: "n" }, run)).error, "finish needs merged pull requests: there are none yet");
  const b = await reviewed("approve");
  await b.deliver(ci("success"));
  b.state!.decided = false;
  assert.equal((await b.tool("finish", { summary: "s", note: "n" }, run)).error, "finish needs every pull request merged: acme/api#43 isn't");
  await b.tool("merge", { pr: REF, note: "green" }, run);
  b.state!.decided = false;
  const fin = await b.tool("finish", { summary: "Limits are configurable per plan.", note: "done" }, run);
  assert.equal(fin.result, "Finished.");
  const r = await b.answer("orchestrate", { decision: "finish" });
  assert.deepEqual(r.effects.map((c) => c.action), ["github.request"]);
  assert.deepEqual(r.effects[0]!.args, { method: "POST", path: "/repos/acme/api/issues/42/comments", body: { body: "Project finished.\n\nLimits are configurable per plan." } });
  assert.equal(r.result.done, true);
});

test("someone writing in the issue leads to a decision with their message", async () => {
  const a = await started();
  const r = await a.deliver(events.github("issue_comment", "created", { comment: { body: "Please keep the free plan's limit as is.", user: { login: "lin" } } }));
  assert.equal(r.request.delivery.subscription, "discussed");
  assert.deepEqual((r.effects[0]!.args.context as { messages: string[] }).messages, ["lin: Please keep the free plan's limit as is."]);
});

test("an orchestrator that answers without a tool, or fails, is published", async () => {
  const a = await started();
  const r = await a.answer("orchestrate", { decision: "wait" });
  assert.match(String(r.effects[0]!.args.text), /answered wait without calling a tool/);
  const b = await started();
  const f = await b.runFailed("orchestrate", "overloaded");
  assert.match(String(f.effects[0]!.args.text), /the orchestrator failed: overloaded/);
});

test("decisions are capped", async () => {
  const a = t.instance<State>("project", KEY, { ...(await started()).state!, decisions: MAX_DECISIONS });
  const r = await a.deliver(events.github("issue_comment", "created", { comment: { body: "status?" } }));
  assert.deepEqual(r.effects.map((c) => c.action), ["activity.publish"]);
  assert.equal(a.state!.phase, "stopped");
});

test("deterministic", async () => {
  const a = await withPullRequest();
  const at = (s: State, key = KEY) => ({ type: "project", key, state: s });
  await t.assertDeterministic({ event: request() });
  await t.assertDeterministic({ event: events.agentAnswered(a.state!.prs[REF]!.gate!.run!, "gate", { verdict: "pass", reason: "ok" }), kind: "agent_run", instance: at(a.state!) });
  const b = await reviewed("approve");
  await t.assertDeterministic({ event: ci("success"), instance: at(b.state!, PR_KEY) });
  await t.assertDeterministic({ event: events.github("pull_request", "synchronize", { pull_request: { number: 43, head: { sha: "f".repeat(40) } } }), instance: at(b.state!, PR_KEY), responses: github("f".repeat(40)) });
});
