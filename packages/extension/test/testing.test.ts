import assert from "node:assert/strict";
import { test } from "node:test";
import { workflowInstance, extension, on } from "../src/index.js";
import { events, fixture, listFixtures, testExtension, waitMatches } from "../src/testing.js";
import { sample } from "./sample.js";

const t = testExtension(sample);

test("ships recorded GitHub payloads", () => {
  assert.deepEqual(listFixtures(), [
    "github/check_run.completed",
    "github/check_suite.completed",
    "github/issue_comment.created",
    "github/pull_request.closed",
    "github/pull_request.opened",
    "github/pull_request.synchronize",
    "github/pull_request_review.submitted",
    "github/push",
  ]);
  const p = fixture<{ pull_request: { number: number; head: { sha: string } } }>("github/pull_request.opened");
  assert.equal(p.pull_request.number, 42);
  assert.match(p.pull_request.head.sha, /^[0-9a-f]{40}$/);
});

test("events.github builds a full envelope over the fixture", () => {
  const e = events.github("pull_request", "opened", { pull_request: { number: 7, draft: true } }, { repository: { id: 99, path: "acme/web" }, login: "lin" });
  assert.equal(e.source, "github");
  assert.equal(e.type, "pull_request");
  assert.equal(e.action, "opened");
  assert.equal(e.payload.action, "opened");
  assert.equal(e.payload.pull_request.number, 7);
  assert.equal(e.payload.pull_request.draft, true);
  assert.equal(e.payload.pull_request.title, "Add rate limiting to the public endpoints", "the rest comes from the fixture");
  assert.equal(e.payload.repository.full_name, "acme/web");
  assert.equal(e.payload.repository.id, 99);
  assert.deepEqual(e.resources.repository, { id: "99", path: "acme/web" });
  assert.deepEqual(e.causation.principal, { id: "principal-lin", kind: "human", handle: "lin", member: true });
  assert.deepEqual(e.causation.external, { provider: "github", login: "lin" });
  assert.equal(e.headers["x-github-event"], "pull_request");
  assert.equal(e.received_at, "2026-12-11T09:00:00.000Z");
  const caused = events.github("pull_request", "synchronize", {}, { causation: { extension: "sample", task_id: "task-1" } });
  assert.equal(caused.causation.extension, "sample");
  assert.equal(caused.causation.hops, 1);
  const outsider = events.github("pull_request", "opened", {}, { member: false });
  assert.equal(outsider.causation.principal?.member, false);
});

test("route and explain show what the core would deliver, and why not", () => {
  assert.deepEqual(t.route(events.github("pull_request", "opened")), [{ workflowInstanceType: "pull_request", subscription: "opened", keys: ["pr:123456#42"], start: true }]);
  assert.deepEqual(t.route(events.github("pull_request", "opened", { pull_request: { draft: true } })), []);
  const why = t.explain(events.github("pull_request", "opened", { pull_request: { draft: true } }, { causation: { extension: "sample" } }));
  assert.deepEqual(why[0]!.reasons, [
    'where pull_request.draft false (found true)',
    'where $causation.extension {"not":"$self"} (found "sample")',
  ]);
  const suite = events.github("check_suite", "completed", { check_suite: { conclusion: "failure", pull_requests: [{ number: 1 }, { number: 2 }] } });
  assert.deepEqual(t.route(suite)[0]!.keys, ["pr:123456#1", "pr:123456#2"]);
});

test("deliver explains a non-match", async () => {
  await assert.rejects(t.deliver({ event: events.github("pull_request", "edited") }), /no subscription matches github\/pull_request\/edited\n.*action is "edited"/);
});

test("non-members don't start workflow instances unless the starter opts in", async () => {
  await assert.rejects(t.deliver({ event: events.github("pull_request", "opened", {}, { member: false }) }), /wasn't caused by a member/);
});

test("assertDeterministic replays from the journal and passes for a deterministic handler", async () => {
  const r = await t.assertDeterministic({ event: events.github("pull_request", "opened") });
  assert.equal(r.effects.length, 2);
});

test("assertDeterministic catches handlers that depend on the clock or randomness", async () => {
  const ext = extension({
    name: "flaky",
    permissions: {},
    workflowInstances: [
      workflowInstance({
        type: "a",
        on: [
          on.github("push", { key: "k", start: true }, async (ctx) => {
            await ctx.slack.post({ channel: "C1", text: `now ${Math.random()}` });
          }),
        ],
      }),
    ],
  });
  await assert.rejects(testExtension(ext).assertDeterministic({ event: events.github("push", null) }), /not deterministic: the retry failed with 500: slack.post: nondeterministic: effect #1/);

  const stateful = extension({
    name: "stateful",
    permissions: {},
    workflowInstances: [workflowInstance({ type: "a", on: [on.github("push", { key: "k", start: true }, (ctx) => { ctx.state = { at: Date.now() + Math.random() }; })] })],
  });
  await assert.rejects(testExtension(stateful).assertDeterministic({ event: events.github("push", null) }), /the result differs/);
});

test("a workflow instance simulation carries state, waits and timers across deliveries", async () => {
  const pr = t.instance("pull_request", "pr:123456#42");
  await pr.deliver(events.github("pull_request", "opened"));
  assert.deepEqual([...pr.waits.keys()], ["ci"]);
  assert.deepEqual([...pr.timers.keys()], ["nudge"]);

  const wrong = events.github("check_suite", "completed", { check_suite: { head_sha: "zzz" } });
  await assert.rejects(pr.wake("ci", wrong), /match check_suite.head_sha = "abc" \(found "zzz"\)/);

  await pr.wake("ci", events.github("check_suite", "completed", { check_suite: { head_sha: "abc" } }));
  assert.deepEqual(pr.state?.notes, ["run-2", "ci done"]);
  assert.equal(pr.timers.size, 0, "the handler cancelled the nudge");
  await assert.rejects(pr.fire("nudge"), /no timer "nudge"/);

  await pr.emitted({ hello: true }, { type: "upkeep", key: "upkeep" });
  assert.equal(pr.state?.notes.at(-1), 'emitted {"hello":true} from upkeep');

  const tool = await pr.tool("report", { summary: "done" });
  assert.equal(tool.error, undefined);
  assert.equal(pr.state?.notes.at(-1), "done");

  await pr.deliver(events.github("pull_request", "closed"));
  assert.equal(pr.finished, true);
  await assert.rejects(pr.deliver(events.github("pull_request", "closed")), /is done/);
});

test("expire and fire use the wait's deadline and the timer's time", async () => {
  const pr = t.instance("pull_request", "pr:123456#42");
  await pr.deliver(events.github("pull_request", "opened"));
  const f = await pr.fire("nudge");
  assert.equal(f.request.event.received_at, "2026-12-11T10:00:00.000Z");
  assert.deepEqual(f.effects.map((c) => c.action), ["slack.dm"]);
  const e = await pr.expire("ci");
  assert.equal(e.request.event.type, "wait.expired");
  assert.equal(pr.state?.notes.at(-1), "ci expired");
});

test("schedules and connectors route to their workflow instances", async () => {
  const s = await t.deliver({ event: events.schedule("weekly") });
  assert.equal(s.instance.type, "upkeep");
  assert.equal(s.instance.key, "upkeep");
  assert.equal(s.request.delivery.subscription, "schedule:weekly");
  assert.deepEqual(s.request.event.payload, { schedule: "weekly", at: "2026-12-11T09:00:00.000Z" });
  assert.deepEqual(s.effects[0]!.args, { type: "pull_request", key: "pr:123456#42", payload: { hello: true } });
  const c = await t.deliver({ event: events.connector("linear", "Issue", "create", { data: { identifier: "ENG-1" } }) });
  assert.equal(c.instance.key, "linear:ENG-1");
  assert.deepEqual(t.route(events.connector("other", "Issue", "create", { data: { identifier: "ENG-1" } })), []);
});

test("waitMatches checks source, type, actions, match and where", () => {
  const w = { name: "ci", source: "github" as const, type: "check_suite", actions: ["completed"], match: { "check_suite.head_sha": "abc" }, where: { "check_suite.conclusion": "success" } };
  const e = events.github("check_suite", "completed", { check_suite: { head_sha: "abc", conclusion: "failure" } });
  assert.deepEqual(waitMatches(w, e, "x").reasons, ['where check_suite.conclusion "success" (found "failure")']);
});

test("agent runs: the outcome goes to on.agentRun by name, answered or failed", async () => {
  const pr = t.instance("pull_request", "pr:123456#42");
  await pr.deliver(events.github("pull_request", "opened"));
  assert.equal(pr.runId("review"), "run-2");
  const a = await pr.answer("review", { ok: true });
  assert.equal(a.request.delivery.kind, "agent_run");
  assert.equal(a.request.event.type, "agent_run.answered");
  assert.equal(pr.state?.notes.at(-1), "answered true");
  await pr.runFailed("review", "overloaded");
  assert.equal(pr.state?.notes.at(-1), "failed overloaded");
  assert.throws(() => pr.runId("other"), /hasn't run an agent named "other"/);
});

test("a simulated workflow instance receives events on keys it claimed, with the key they arrived on", async () => {
  const ext = extension({
    name: "claims",
    permissions: {},
    workflowInstances: [
      workflowInstance<{ seen: string[] }>({
        type: "a",
        initial: () => ({ seen: [] }),
        on: [
          on.github("push", { key: "repo:{repository.id}", start: true }, async (ctx) => {
            await ctx.keys.claim({ key: "pr:123456#42" });
          }),
          on.github("pull_request", { key: "pr:{repository.id}#{pull_request.number}" }, (ctx) => {
            ctx.state.seen.push(ctx.instance.key);
          }),
        ],
      }),
    ],
  });
  const a = testExtension(ext).instance<{ seen: string[] }>("a", "repo:123456");
  await a.deliver(events.github("push", null));
  assert.deepEqual(a.keys, ["repo:123456", "pr:123456#42"]);
  const r = await a.deliver(events.github("pull_request", "closed"));
  assert.equal(r.instance.key, "pr:123456#42");
  assert.deepEqual(a.state?.seen, ["pr:123456#42"]);
});

test("events.slack builds a message with its thread and the person's link", () => {
  const top = events.slack("message", { user: "U0CUST", text: "hi", ts: "1765443600.000100", channel: "C0SUPPORT1" });
  assert.deepEqual(top.resources, { channel: { id: "C0SUPPORT1" }, thread: { key: "C0SUPPORT1:1765443600.000100", ts: "1765443600.000100", extension: null } });
  assert.equal(top.action, null);
  assert.deepEqual(top.causation.principal, { id: "slack:U0CUST", kind: "human", handle: null, member: false });
  const reply = events.slack("message", { user: "U0ADA", text: "more", ts: "1765443700.000100", thread_ts: "1765443600.000100", channel: "C0SUPPORT1", subtype: "thread_broadcast" }, { login: "ada", owner: "support" });
  assert.equal(reply.resources.thread?.key, "C0SUPPORT1:1765443600.000100");
  assert.equal(reply.resources.thread?.extension, "support");
  assert.equal(reply.action, "thread_broadcast");
  assert.equal(reply.causation.principal?.member, true);
});
