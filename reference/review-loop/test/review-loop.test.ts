import assert from "node:assert/strict";
import { test } from "node:test";
import { events, fail, testExtension, type WorkflowInstanceSim } from "@breehq/extension/testing";
import reviewLoop, { config, type ReviewAnswer, type State } from "../src/index.js";

const t = testExtension(reviewLoop);
const KEY = "pr:123456#42";
const HEAD = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
const NEXT = "b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1";

const changes: ReviewAnswer = {
  verdict: "changes",
  summary: "The bucket refill races.",
  findings: [
    { path: "lib/rate_limit.ex", line: 12, body: "Refill isn't atomic.", severity: "blocker" },
    { path: "lib/rate_limit.ex", line: 30, body: "Name the magic number.", severity: "nit" },
  ],
};
const approve: ReviewAnswer = { verdict: "approve", summary: "Looks right.", findings: [] };

const ci = (sha: string, conclusion = "success") => events.github("check_suite", "completed", { check_suite: { head_sha: sha, conclusion } });
const pushedByBree = (sha: string) =>
  events.github("pull_request", "synchronize", { pull_request: { head: { sha } }, after: sha }, { causation: { extension: "review-loop", task_id: "task-x" } });

async function opened(): Promise<WorkflowInstanceSim<State>> {
  const pr = t.instance<State>("pull_request", KEY);
  await pr.deliver(events.github("pull_request", "opened"));
  return pr;
}

/** Runs the review the workflow instance is waiting for, with this answer. */
function answer(pr: WorkflowInstanceSim<State>, a: ReviewAnswer) {
  return pr.answer("review", a);
}

/** Plays a fixup task that addresses every open finding, pushes, and ends. */
async function fixup(pr: WorkflowInstanceSim<State>, sha: string) {
  const open = pr.state!.findings.filter((f) => f.status === "open").map((f) => ({ finding: f.id, note: "done" }));
  assert.equal((await pr.tool("report_fixup", { addressed: open })).error, undefined);
  await pr.deliver(pushedByBree(sha));
  assert.equal((await pr.tool("ready_for_review", { summary: "Fixed." })).error, undefined);
  return pr.task("ended");
}

test("the manifest declares what the workflow needs", () => {
  const m = t.describe();
  assert.equal(m.name, "review-loop");
  assert.deepEqual(m.workflow_instances[0]!.subscriptions.map((s) => s.id), ["opened", "pushed-by-bree", "pushed-by-person", "human-review", "comment", "closed"]);
  const openedSub = m.workflow_instances[0]!.subscriptions[0]!;
  assert.equal(openedSub.start, true);
  assert.equal(openedSub.non_members, false);
  assert.deepEqual(m.tools.map((x) => [x.name, x.scope, x.workflow_instance_type]), [
    ["report_fixup", "provenance", "pull_request"],
    ["ready_for_review", "provenance", "pull_request"],
  ]);
  assert.deepEqual(m.permissions.slack, { post: [config.channel], dm: true });
});

test("only a member's non-draft pull request starts the loop, and never Bree's own", () => {
  assert.equal(t.route(events.github("pull_request", "opened")).length, 1);
  assert.equal(t.route(events.github("pull_request", "opened", { pull_request: { draft: true } })).length, 0);
  assert.equal(t.route(events.github("pull_request", "opened", {}, { causation: { extension: "review-loop" } })).length, 0);
  return assert.rejects(t.deliver({ event: events.github("pull_request", "opened", {}, { member: false }) }), /wasn't caused by a member/);
});

test("opening runs a reviewer agent on the head commit and waits for it, CI and the author", async () => {
  const r = await t.deliver({ event: events.github("pull_request", "opened") });
  assert.deepEqual(r.effects.map((c) => c.action), ["agents.run"]);
  const run = r.effects[0]!.args;
  assert.equal(run.name, "review");
  assert.equal(run.repository, "acme/api");
  assert.equal(run.ref, HEAD);
  assert.equal(run.supersede, true);
  assert.deepEqual((run.answer_schema as { required: string[] }).required, ["verdict", "summary", "findings"]);
  assert.deepEqual(r.result.waits.map((w) => [w.name, w.type, w.match]), [["ci", "check_suite", { "check_suite.head_sha": HEAD }]]);
  assert.deepEqual(r.result.timers, [
    { name: "nudge", at: "2026-12-13T09:00:00.000Z" },
    { name: "review-timeout", at: "2026-12-11T10:00:00.000Z" },
  ]);
  assert.equal(r.state.reviewRun, "run-1");
  assert.equal(r.state.round, 1);
  assert.equal(r.state.author, "ada");
});

test("requested changes post a review and start a fixup task with the findings and provenance tools", async () => {
  const pr = await opened();
  const r = await answer(pr, changes);
  assert.deepEqual(r.effects.map((c) => c.action), ["github.request", "tasks.start"]);
  const review = r.effects[0]!.args;
  assert.equal(review.method, "POST");
  assert.equal(review.path, "/repos/acme/api/pulls/42/reviews");
  assert.deepEqual(review.body, {
    event: "REQUEST_CHANGES",
    body: "The bucket refill races.",
    comments: [
      { path: "lib/rate_limit.ex", line: 12, side: "RIGHT", body: "**blocker**: Refill isn't atomic." },
      { path: "lib/rate_limit.ex", line: 30, side: "RIGHT", body: "**nit**: Name the magic number." },
    ],
    commit_id: HEAD,
  });
  const task = r.effects[1]!.args;
  assert.equal(task.repository, "acme/api");
  assert.equal(task.pull_request, 42);
  assert.deepEqual(task.tools, ["report_fixup", "ready_for_review"]);
  assert.match(String(task.instructions), /\[r1-1\] lib\/rate_limit.ex:12 \(blocker\) Refill isn't atomic\./);
  assert.match(String(task.instructions), /\[r1-2\]/);
  assert.equal(pr.state!.phase, "fixing");
  assert.equal(pr.state!.fixupTask, "task-2");
  assert.equal(pr.timers.has("review-timeout"), false);
  assert.equal(pr.timers.has("nudge"), false, "nobody nudges the author while Bree is fixing");
});

test("an approving review comments (Bree can't approve its own app's pull request) and goes green with CI", async () => {
  const pr = await opened();
  const r = await answer(pr, approve);
  assert.equal((r.effects[0]!.args.body as { event: string }).event, "COMMENT");
  assert.equal(r.effects.length, 1);
  assert.equal(pr.state!.phase, "approved");
  const g = await pr.wake("ci", ci(HEAD));
  assert.deepEqual(g.effects.map((c) => c.action), ["activity.publish"]);
  assert.equal(pr.state!.phase, "green");
});

test("CI that finished during the review is remembered", async () => {
  const pr = await opened();
  await pr.wake("ci", ci(HEAD));
  assert.equal(pr.state!.ci[HEAD], "success");
  await answer(pr, approve);
  assert.equal(pr.state!.phase, "green");
});

test("approved but red CI is reviewed again", async () => {
  const pr = await opened();
  await answer(pr, approve);
  const r = await pr.wake("ci", ci(HEAD, "failure"));
  assert.deepEqual(r.effects.map((c) => c.action), ["agents.run"]);
  assert.equal(pr.state!.round, 2);
  assert.match(JSON.stringify(r.effects[0]!.args.context), /CI concluded failure/);
});

test("the fixup task reports through its tools, and unknown findings are refused", async () => {
  const pr = await opened();
  await answer(pr, changes);
  const early = await pr.tool("ready_for_review", { summary: "done" });
  assert.match(early.error!, /report these findings with report_fixup first: r1-1, r1-2/);
  const bad = await pr.tool("report_fixup", { addressed: [{ finding: "r9-9", note: "x" }] });
  assert.match(bad.error!, /unknown findings r9-9; open findings are r1-1, r1-2/);
  const ok = await pr.tool("report_fixup", { addressed: [{ finding: "r1-1", note: "used a compare-and-swap" }], declined: [{ finding: "r1-2", reason: "it's the documented default" }] });
  assert.equal(ok.result, "Recorded. No findings are open.");
  assert.deepEqual(pr.state!.findings.map((f) => [f.id, f.status, f.note]), [
    ["r1-1", "addressed", "used a compare-and-swap"],
    ["r1-2", "declined", "it's the documented default"],
  ]);
  const invalid = await pr.tool("report_fixup", { declined: [{ finding: "r1-2", reason: "" }] });
  assert.match(invalid.error!, /reason: shorter than 1/);
  const ready = await pr.tool("ready_for_review", { summary: "Made the refill atomic." });
  assert.equal(ready.error, undefined);
  assert.equal(pr.state!.fixupReady, true);
});

test("Bree's push waits for CI on the new commit, then the next round reviews it", async () => {
  const pr = await opened();
  await answer(pr, changes);
  const push = await pr.deliver(pushedByBree(NEXT));
  assert.equal(push.request.delivery.subscription, "pushed-by-bree");
  assert.deepEqual(push.result.waits[0]!.match, { "check_suite.head_sha": NEXT });
  const ended = await fixup(pr, NEXT);
  assert.deepEqual(ended.effects, [], "CI hasn't reported yet");
  assert.equal(pr.state!.phase, "awaiting_ci");
  await assert.rejects(pr.wake("ci", ci(HEAD)), /wouldn't match/, "the old commit's CI doesn't count");
  const r = await pr.wake("ci", ci(NEXT));
  assert.deepEqual(r.effects.map((c) => c.action), ["agents.run"]);
  assert.equal(r.effects[0]!.args.ref, NEXT);
  assert.equal(pr.state!.round, 2);
  assert.match(JSON.stringify(r.effects[0]!.args.context), /"fixup_summary":"Fixed\."/);
});

test("CI that finished before the task ended starts the next review at once", async () => {
  const pr = await opened();
  await answer(pr, changes);
  await pr.deliver(pushedByBree(NEXT));
  await pr.wake("ci", ci(NEXT));
  assert.equal(pr.state!.phase, "fixing");
  const open = pr.state!.findings.map((f) => ({ finding: f.id, note: "ok" }));
  await pr.tool("report_fixup", { addressed: open });
  await pr.tool("ready_for_review", { summary: "Fixed." });
  const r = await pr.task("ended");
  assert.deepEqual(r.effects.map((c) => c.action), ["agents.run"]);
});

test("after three rounds it asks a person in Slack with a Take a look button", async () => {
  const pr = await opened();
  const shas = ["c1".repeat(20), "c2".repeat(20), "c3".repeat(20)];
  for (const sha of shas) {
    await answer(pr, changes);
    await fixup(pr, sha);
    await pr.wake("ci", ci(sha));
    if (pr.state!.phase === "escalated") break;
  }
  assert.equal(pr.state!.round, 3);
  assert.equal(pr.state!.phase, "escalated");
  const last = pr.history.at(-1)!;
  assert.deepEqual(last.effects.map((c) => c.action), ["slack.post"]);
  const post = last.effects[0]!.args;
  assert.equal(post.channel, config.channel);
  assert.equal(post.own_thread, true);
  assert.deepEqual(post.buttons, [{ id: "take-a-look", label: "Take a look", style: "primary" }]);
  assert.match(String(post.text), /3 review rounds haven't settled it/);
  assert.equal(
    pr.history.flatMap((h) => h.effects).filter((c) => c.action === "agents.run").length,
    3,
    "no fourth review",
  );
});

test("clicking Take a look requests the clicker's review and updates the message", async () => {
  const pr = t.instance<State>("pull_request", KEY, {
    ...(await opened()).state!,
    phase: "escalated",
    escalation: { channel: config.channel, ts: "1765443600.000001", reason: "x" },
  });
  const r = await pr.interaction(events.interaction({ button: "take-a-look", person: { handle: "grace", member: true } }), {
    responses: { "people.lookup": { person: { handle: "grace", name: "Grace", github_login: "grace", slack_user: "U2", member: true } } },
  });
  assert.deepEqual(r.calls.map((c) => c.action), ["people.lookup", "github.request", "slack.update"]);
  assert.deepEqual(r.calls[1]!.args, { method: "POST", path: "/repos/acme/api/pulls/42/requested_reviewers", body: { reviewers: ["grace"] } });
  assert.equal(r.calls[2]!.args.text, "Grace is taking a look at acme/api#42.");
});

test("a person's requested changes start a fixup round with their comments", async () => {
  const pr = await opened();
  await answer(pr, approve);
  const review = events.github("pull_request_review", "submitted");
  const r = await pr.deliver(review, {
    responses: { "github.request": { status: 200, headers: {}, body: [{ path: "lib/rate_limit.ex", line: 8, body: "Lock this." }] } },
  });
  assert.deepEqual(r.calls.map((c) => [c.action, c.seq]), [
    ["github.request", undefined],
    ["tasks.start", 1],
  ]);
  assert.equal(r.calls[0]!.args.path, "/repos/acme/api/pulls/42/reviews/3100000001/comments");
  const instructions = String(r.calls[1]!.args.instructions);
  assert.match(instructions, /\[h3100000001-0\] \(major, from grace\) The bucket refill isn't thread-safe/);
  assert.match(instructions, /\[h3100000001-1\] lib\/rate_limit.ex:8 \(major, from grace\) Lock this\./);
  assert.equal(pr.state!.phase, "fixing");
});

test("a person's review during a fixup goes to the running task", async () => {
  const pr = await opened();
  await answer(pr, changes);
  const r = await pr.deliver(events.github("pull_request_review", "submitted"), { responses: { "github.request": { status: 200, headers: {}, body: [] } } });
  assert.deepEqual(r.effects.map((c) => c.action), ["tasks.message"]);
  assert.equal(r.effects[0]!.args.task_id, pr.state!.fixupTask);
});

test("approvals and comments from people don't start fixups; Bree's own reviews are ignored", async () => {
  const pr = await opened();
  const approved = await pr.deliver(events.github("pull_request_review", "submitted", { review: { state: "approved" } }));
  assert.deepEqual(approved.calls, []);
  assert.deepEqual(t.route(events.github("pull_request_review", "submitted", {}, { causation: { extension: "review-loop" } })), []);
});

test("the author's push and comments reset the nudge; others' don't", async () => {
  const pr = await opened();
  await answer(pr, approve);
  await pr.wake("ci", ci(HEAD));
  const later = "2026-12-12T09:00:00.000Z";
  await pr.deliver(events.github("issue_comment", "created", { comment: { user: { login: "ada" } } }, { at: later }));
  assert.equal(pr.timers.get("nudge")!.at, "2026-12-14T09:00:00.000Z");
  const other = await pr.deliver(events.github("issue_comment", "created", {}, { at: "2026-12-13T00:00:00.000Z" }));
  assert.deepEqual(other.result.timers, []);
  const push = await pr.deliver(events.github("pull_request", "synchronize", { pull_request: { head: { sha: NEXT } } }, { at: later }));
  assert.equal(push.request.delivery.subscription, "pushed-by-person");
  assert.equal(pr.state!.phase, "awaiting_ci", "new commits by a person need a new review");
});

test("a quiet author gets a Slack DM through their Bree identity", async () => {
  const pr = await opened();
  await answer(pr, approve);
  await pr.wake("ci", ci(HEAD));
  const r = await pr.fire("nudge", { responses: { "people.lookup": { person: { handle: "ada.l", github_login: "ada", member: true } } } });
  assert.deepEqual(r.calls.map((c) => c.action), ["people.lookup", "slack.dm"]);
  assert.deepEqual(r.calls[0]!.args, { github_login: "ada" });
  assert.equal(r.calls[1]!.args.person, "ada.l");
  assert.match(String(r.calls[1]!.args.text), /approved and green, ready for you to merge/);
  assert.equal(pr.state!.nudged, true);
});

test("no nudge for an author Bree doesn't know", async () => {
  const pr = await opened();
  await answer(pr, approve);
  const r = await pr.fire("nudge", { responses: { "people.lookup": fail("not_found") } });
  assert.deepEqual(r.calls.map((c) => c.action), ["people.lookup", "log"]);
  assert.equal(r.calls[1]!.args.level, "warn");
});

test("a failed or silent review agent escalates", async () => {
  const pr = await opened();
  const r = await pr.runFailed("review", "model overloaded");
  assert.match(String(r.effects[0]!.args.text), /the review agent failed: model overloaded/);
  assert.deepEqual(r.result.cancel_timers, ["review-timeout"]);

  const quiet = await opened();
  const e = await quiet.fire("review-timeout");
  assert.match(String(e.effects[0]!.args.text), /didn't answer within 1h/);
});

test("a superseded review's late answer is ignored", async () => {
  const pr = await opened();
  const stale = await pr.agentRun(events.agentAnswered("run-old", "review", approve));
  assert.deepEqual(stale.calls, []);
  assert.equal(pr.state!.phase, "reviewing");
});

test("a fixup task that ends without reporting ready escalates", async () => {
  const pr = await opened();
  await answer(pr, changes);
  const r = await pr.task("ended", { status: "failed" });
  assert.match(String(r.effects[0]!.args.text), /ended \(failed\) without reporting/);
  assert.equal(pr.state!.phase, "escalated");
});

test("CI that never reports still leads to the next review", async () => {
  const pr = await opened();
  await answer(pr, changes);
  await fixup(pr, NEXT);
  const r = await pr.expire("ci");
  assert.deepEqual(r.effects.map((c) => c.action), ["agents.run"]);
  assert.match(JSON.stringify(r.effects[0]!.args.context), /CI didn't report in time/);
});

test("at the task budget, the fixup retries after the core's retry_after", async () => {
  const pr = await opened();
  const r = await pr.answer("review", changes, { responses: { "tasks.start": fail("limited", "3 tasks running", { retryAfter: 120 }) } });
  assert.equal(r.status, 200);
  assert.equal(pr.state!.phase, "fixing");
  assert.equal(pr.state!.fixupTask, undefined);
  assert.equal(pr.timers.get("fixup-retry")!.at, "2026-12-11T09:02:00.000Z");
  const retry = await pr.fire("fixup-retry");
  assert.deepEqual(retry.effects.map((c) => c.action), ["tasks.start"]);
  assert.equal(pr.state!.fixupTask, pr.taskId());
});

test("events about other tasks of the workflow instance are ignored", async () => {
  const pr = await opened();
  await answer(pr, changes);
  const other = await pr.task("ended", { id: "task-old", status: "cancelled" });
  assert.deepEqual(other.calls, []);
  assert.equal(pr.state!.phase, "fixing");
  const started = await pr.task("started");
  assert.equal(started.result.state, undefined, "review-loop doesn't handle task.started");
});

test("a person who isn't linked to Bree can't take it", async () => {
  const pr = t.instance<State>("pull_request", KEY, { ...(await opened()).state!, phase: "escalated", escalation: { channel: config.channel, ts: "1.1", reason: "x" } });
  const r = await pr.interaction(events.interaction({ button: "take-a-look", person: null }));
  assert.deepEqual(r.calls, []);
});

test("closing cancels a running fixup and ends the workflow instance; merging publishes", async () => {
  const pr = await opened();
  await answer(pr, changes);
  const task = pr.state!.fixupTask!;
  const r = await pr.deliver(events.github("pull_request", "closed"));
  assert.deepEqual(r.effects.map((c) => [c.action, c.args.task_id ?? c.args.text]), [
    ["tasks.cancel", task],
    ["activity.publish", "acme/api#42 merged after 1 review rounds."],
  ]);
  assert.equal(r.result.done, true);
  assert.equal(pr.finished, true);
});

test("a stale lease stops the handler before the fixup starts", async () => {
  const pr = await opened();
  const r = await t.attempt({
    event: events.agentAnswered(pr.state!.reviewRun!, "review", changes),
    kind: "agent_run",
    instance: { type: "pull_request", key: KEY, state: pr.state! },
    responses: { "github.request": fail("stale") },
  });
  assert.equal(r.status, 409);
  assert.deepEqual(r.calls.map((c) => c.action), ["github.request"]);
});

test("every handler is deterministic under journal replay", async () => {
  const pr = await opened();
  const state = pr.state!;
  const instanceAt = (s: State) => ({ type: "pull_request", key: KEY, state: s });
  await t.assertDeterministic({ event: events.github("pull_request", "opened") });
  await t.assertDeterministic({ event: events.agentAnswered(state.reviewRun!, "review", changes), kind: "agent_run", instance: instanceAt(state) });
  await answer(pr, changes);
  await t.assertDeterministic({ event: events.github("pull_request_review", "submitted"), instance: instanceAt(pr.state!) });
  await t.assertDeterministic({ event: events.taskEnded({ id: pr.state!.fixupTask!, status: "failed" }), kind: "task", instance: instanceAt(pr.state!) });
  await t.assertDeterministic({ event: events.github("pull_request", "closed"), instance: instanceAt(pr.state!) });
  await t.assertDeterministic({ event: events.timerFired("nudge", "2026-12-13T09:00:00Z"), kind: "timer", timer: "nudge", instance: instanceAt({ ...pr.state!, phase: "green" }) });
});
