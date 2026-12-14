import assert from "node:assert/strict";
import { test } from "node:test";
import { ActionError, workflowInstance, extension, on, tool } from "../src/index.js";
import { runHandle, type Caller } from "../src/runtime.js";
import { events, fail, sequence, testExtension } from "../src/testing.js";
import { sample, type PrState } from "./sample.js";

const t = testExtension(sample);
const opened = () => events.github("pull_request", "opened");

test("a starter creates the workflow instance with initial state; effects are numbered, reads aren't", async () => {
  const r = await t.deliver({ event: opened() });
  assert.equal(r.instance.new, true);
  assert.equal(r.instance.key, "pr:123456#42");
  assert.deepEqual(
    r.calls.map((c) => [c.action, c.seq]),
    [
      ["log", undefined],
      ["agents.run", 1],
      ["github.request", undefined],
      ["slack.post", 2],
    ],
  );
  assert.deepEqual(r.state, { round: 1, notes: ["run-2"] });
  assert.equal(r.result.state_version, 2);
  assert.deepEqual(r.result.waits, [
    {
      name: "ci",
      source: "github",
      type: "check_suite",
      actions: ["completed"],
      match: { "check_suite.head_sha": "abc" },
      deadline: "2026-12-13T09:00:00.000Z",
    },
  ]);
  assert.deepEqual(r.result.timers, [{ name: "nudge", at: "2026-12-11T10:00:00.000Z" }]);
  assert.equal(r.result.done, false);
  assert.equal(r.result.decline, false);
});

test("now() is the event's received_at, so deadlines are the same on every attempt", async () => {
  const at = "2026-12-20T00:00:00.000Z";
  const r = await t.deliver({ event: events.github("pull_request", "opened", {}, { at }) });
  assert.equal(r.result.timers[0]!.at, "2026-12-20T01:00:00.000Z");
});

test("unchanged state is omitted from the result", async () => {
  const state: PrState = { round: 1, notes: [] };
  const r = await t.deliver({ event: events.github("pull_request", "closed"), instance: { state } });
  assert.equal(r.result.done, true);
  assert.equal("state" in r.result, false);
  assert.deepEqual(r.state, state);
});

test("a continuation needs an existing workflow instance", async () => {
  await assert.rejects(t.deliver({ event: events.github("pull_request", "closed") }), /isn't a starter/);
});

test("stale aborts the handler: no further calls, and no success even if the handler catches it", async () => {
  const ext = extension({
    name: "stale",
    permissions: {},
    workflowInstances: [
      workflowInstance({
        type: "a",
        on: [
          on.github("push", { key: "k", start: true }, async (ctx) => {
            try {
              await ctx.slack.post({ channel: "C1", text: "one" });
            } catch {
              // swallowed on purpose
            }
            await ctx.slack.post({ channel: "C1", text: "two" });
          }),
        ],
      }),
    ],
  });
  const r = await testExtension(ext).attempt({ event: events.github("push", null), responses: { "slack.post": fail("stale", "lease moved on") } });
  assert.equal(r.status, 409);
  assert.equal(r.error?.code, "stale");
  assert.equal(r.calls.length, 1, "the second post never reached the core");
});

test("an unreachable core aborts the delivery with a failure", async () => {
  const caller: Caller = async () => {
    throw new TypeError("fetch failed");
  };
  const req = (await t.attempt({ event: opened() })).request;
  const out = await runHandle(sample, req, caller);
  assert.equal(out.status, 502);
  assert.match((out.body as { error: string }).error, /log: the core couldn't be reached: fetch failed/);
});

test("other action errors are typed and catchable", async () => {
  const ext = extension({
    name: "errs",
    permissions: {},
    workflowInstances: [
      workflowInstance<{ code?: string }>({
        type: "a",
        initial: () => ({}),
        on: [
          on.github("push", { key: "k", start: true }, async (ctx) => {
            try {
              await ctx.keys.claim({ key: "other" });
            } catch (e) {
              if (e instanceof ActionError) ctx.state.code = e.code;
            }
          }),
        ],
      }),
    ],
  });
  const r = await testExtension(ext).deliver({ event: events.github("push", null), responses: { "keys.claim": fail("conflict") } });
  assert.deepEqual(r.state, { code: "conflict" });
});

test("a handler that throws fails the attempt with its message", async () => {
  const ext = extension({
    name: "boom",
    permissions: {},
    workflowInstances: [workflowInstance({ type: "a", on: [on.github("push", { key: "k", start: true }, () => { throw new Error("kaboom"); })] })],
  });
  const r = await testExtension(ext).attempt({ event: events.github("push", null) });
  assert.equal(r.status, 500);
  assert.equal(r.error?.error, "kaboom");
});

test("a handler past its deadline is aborted", async () => {
  const ext = extension({
    name: "slow",
    permissions: {},
    workflowInstances: [
      workflowInstance({
        type: "a",
        on: [
          on.github("push", { key: "k", start: true }, async (ctx) => {
            await new Promise((r) => setTimeout(r, 200));
            await ctx.log("late");
          }),
        ],
      }),
    ],
  });
  const r = await testExtension(ext).attempt({ event: events.github("push", null), deadlineMs: 20 });
  assert.equal(r.status, 504);
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(r.calls.length, 0, "calls after the deadline are refused in the worker");
});

test("unknown subscription, wait or timer is a 500 with a clear message", async () => {
  const base = (await t.attempt({ event: opened() })).request;
  const caller: Caller = async () => null;
  const cases: [Partial<typeof base.delivery>, RegExp][] = [
    [{ kind: "event", subscription: "nope" }, /no subscription "nope" \(subscriptions: opened, /],
    [{ kind: "wait", wait: "nope" }, /no on.wait\("nope"\) \(waits: ci\)/],
    [{ kind: "wait_expired", wait: "nope" }, /no on.waitExpired\("nope"\)/],
    [{ kind: "timer", timer: "nope" }, /no on.timer\("nope"\) \(timers: nudge\)/],
    [{ kind: "installed" }, /no on.installed/],
    [{ kind: "bogus" as never }, /unknown delivery kind/],
  ];
  for (const [d, re] of cases) {
    const out = await runHandle(sample, { ...base, delivery: { ...base.delivery, ...d } }, caller);
    assert.equal(out.status, 500);
    assert.match((out.body as { error: string }).error, re);
  }
  const wrongType = await runHandle(sample, { ...base, workflow_instance: { ...base.workflow_instance, type: "ghost" } }, caller);
  assert.match((wrongType.body as { error: string }).error, /no workflow instance type "ghost"/);
});

test("malformed requests are a 400", async () => {
  const caller: Caller = async () => null;
  assert.equal((await runHandle(sample, { protocol: 2 }, caller)).status, 400);
  assert.equal((await runHandle(sample, null, caller)).status, 400);
  const base = (await t.attempt({ event: opened() })).request;
  assert.equal((await runHandle(sample, { ...base, event: { ...base.event, received_at: "soon" } }, caller)).status, 400);
});

test("state from a newer version is refused; older state is migrated", async () => {
  const newer = await t.attempt({ event: events.github("pull_request", "closed"), instance: { state: { round: 1 }, state_version: 3 } });
  assert.equal(newer.status, 500);
  assert.match(newer.error!.error, /state version 3, written by a newer version/);
  const older = await t.deliver({ event: events.github("check_suite", "completed", { check_suite: { conclusion: "failure" } }), instance: { state: { round: 4 }, state_version: 1 } });
  assert.deepEqual(older.state, { round: 4, notes: ["migrated from 1", "ci failed"] });
  assert.equal(older.result.state_version, 2);
});

test("older state without migrate fails loudly", async () => {
  const ext = extension({ name: "mm-ext", stateVersion: 2, permissions: {}, workflowInstances: [workflowInstance({ type: "a", on: [on.github("push", { key: "k" }, () => {})] })] });
  const r = await testExtension(ext).attempt({ event: events.github("push", null), instance: { state: {}, state_version: 1 } });
  assert.match(r.error!.error, /has no migrate\(\)/);
});

test("decline is only for a new workflow instance and drops everything else", async () => {
  const ext = extension({
    name: "dd-ext",
    permissions: {},
    workflowInstances: [
      workflowInstance({
        type: "a",
        on: [
          on.github("push", { key: "k", start: true }, (ctx) => {
            ctx.state = { x: 1 };
            ctx.decline();
          }),
        ],
      }),
    ],
  });
  const te = testExtension(ext);
  const r = await te.deliver({ event: events.github("push", null) });
  assert.equal(r.result.decline, true);
  assert.equal(r.result.state, undefined);
  const old = await te.attempt({ event: events.github("push", null), instance: { state: {} } });
  assert.match(old.error!.error, /only for a new workflow instance/);
});

test("the last wait or timer operation per name wins", async () => {
  const ext = extension({
    name: "ww-ext",
    permissions: {},
    workflowInstances: [
      workflowInstance({
        type: "a",
        on: [
          on.github("push", { key: "k", start: true }, (ctx) => {
            const w = { name: "x", source: "github" as const, type: "check_suite", match: { "check_suite.head_sha": "1" } };
            ctx.wait(w);
            ctx.cancelWait("x");
            ctx.cancelWait("y");
            ctx.wait({ ...w, name: "y", match: { "check_suite.head_sha": "2" } });
            ctx.timer("t", { at: "2027-01-01T00:00:00Z" });
            ctx.cancelTimer("t");
          }),
          on.wait("x", () => {}),
          on.wait("y", () => {}),
          on.timer("t", () => {}),
        ],
      }),
    ],
  });
  const r = await testExtension(ext).deliver({ event: events.github("push", null) });
  assert.deepEqual(r.result.waits.map((w) => w.name), ["y"]);
  assert.deepEqual(r.result.cancel_waits, ["x"]);
  assert.deepEqual(r.result.timers, []);
  assert.deepEqual(r.result.cancel_timers, ["t"]);
});

test("waits and timers are checked when set", async () => {
  const mk = (fn: (ctx: any) => void) =>
    testExtension(
      extension({
        name: "vv-ext",
        permissions: {},
        workflowInstances: [workflowInstance({ type: "a", on: [on.github("push", { key: "k", start: true }, fn), on.wait("ci", () => {}), on.timer("t", () => {})] })],
      }),
    ).attempt({ event: events.github("push", null) });
  const err = async (fn: (ctx: any) => void) => (await mk(fn)).error?.error ?? "";
  assert.match(await err((c) => c.wait({ name: "ci", source: "github", type: "check_suite", match: {} })), /at least one equality/);
  assert.match(await err((c) => c.wait({ name: "ci", source: "github", type: "check_suite", match: { a: { in: [1] } } })), /must be a string, number or boolean/);
  assert.match(await err((c) => c.wait({ name: "other", source: "github", type: "x", match: { a: 1 } })), /no on.wait\("other"\)/);
  assert.match(await err((c) => c.wait({ name: "ci", source: "github", type: "x", match: { a: 1 }, after: "2d" })), /needs on.waitExpired\("ci"\)/);
  assert.match(await err((c) => c.timer("t", {})), /exactly one of \{at\} or \{after\}/);
  assert.match(await err((c) => c.timer("t", { after: "soon" })), /invalid duration/);
  assert.match(await err((c) => c.timer("nope", { after: "1h" })), /no on.timer\("nope"\)/);
  assert.match(await err((c) => c.tasks.start({ repository: "acme/api", instructions: "x", tools: ["nope"] })), /tool "nope" isn't defined/);
});

test("state over 256 KiB fails before the core refuses it", async () => {
  const ext = extension({
    name: "big",
    permissions: {},
    workflowInstances: [workflowInstance({ type: "a", on: [on.github("push", { key: "k", start: true }, (ctx) => { ctx.state = { s: "x".repeat(300_000) }; })] })],
  });
  const r = await testExtension(ext).attempt({ event: events.github("push", null) });
  assert.match(r.error!.error, /over the 262144-byte limit/);
});

test("GET is a read and other methods are effects, for github and http", async () => {
  const ext = extension({
    name: "hh-ext",
    permissions: {},
    workflowInstances: [
      workflowInstance({
        type: "a",
        on: [
          on.github("push", { key: "k", start: true }, async (ctx) => {
            await ctx.github.request({ path: "/repos/acme/api" });
            await ctx.github.request({ method: "post" as "POST", path: "/repos/acme/api/issues", body: { title: "x" } });
            await ctx.http.request({ url: "https://api.example.com/a" });
            await ctx.http.request({ method: "PUT", url: "https://api.example.com/a", secret: "s" });
            await ctx.tasks.get({ task_id: "t" });
            await ctx.people.lookup({ github_login: "ada" });
            await ctx.tasks.message({ task_id: "t", text: "hi" });
          }),
        ],
      }),
    ],
  });
  const r = await testExtension(ext).deliver({ event: events.github("push", null) });
  assert.deepEqual(r.calls.map((c) => c.seq), [undefined, 1, undefined, 2, undefined, undefined, 3]);
  assert.equal(r.calls[1]!.args.method, "POST");
});

test("scripted responses: values, functions and sequences", async () => {
  const ext = extension({
    name: "ss-ext",
    permissions: {},
    workflowInstances: [
      workflowInstance<{ seen: unknown[] }>({
        type: "a",
        initial: () => ({ seen: [] }),
        on: [
          on.github("push", { key: "k", start: true }, async (ctx) => {
            for (let i = 0; i < 3; i++) ctx.state.seen.push((await ctx.tasks.get({ task_id: `t${i}` })).task.status);
            ctx.state.seen.push((await ctx.github.request({ path: "/x" })).body);
          }),
        ],
      }),
    ],
  });
  const r = await testExtension(ext).deliver({
    event: events.github("push", null),
    responses: {
      "tasks.get": sequence({ task: { id: "t0", status: "running" } }, (args: { task_id: string }) => ({ task: { id: args.task_id, status: "ended" } })),
      "github.request": { status: 200, headers: {}, body: [1, 2] },
    },
  });
  assert.deepEqual(r.state.seen, ["running", "ended", "ended", [1, 2]]);
});

test("tools run against the calling workflow instance's state and validate arguments", async () => {
  const state: PrState = { round: 1, notes: [] };
  const ok = await t.tool("report", { summary: "fixed two" }, { instance: { key: "pr:123456#42", state } });
  assert.deepEqual(ok.result, { recorded: 1 });
  assert.deepEqual(ok.state, { round: 1, notes: ["fixed two"] });
  assert.deepEqual(ok.effects.map((c) => [c.action, c.seq]), [["activity.publish", 1]]);
  const bad = await t.tool("report", { summary: "", extra: 1 }, { instance: { key: "pr:123456#42", state } });
  assert.match(bad.error!, /arguments.summary: shorter than 1; arguments.extra: not allowed/);
  const unknown = await t.tool("nope", {});
  assert.match(unknown.error!, /no tool "nope"/);
});

test("a tool's thrown error goes to the agent; stale doesn't count as success", async () => {
  const ext = extension({
    name: "tt",
    permissions: {},
    workflowInstances: [workflowInstance({ type: "a", on: [] })],
    tools: [
      tool({ name: "boom", description: "d", input: { type: "object" }, handler: () => { throw new Error("no such finding"); } }),
      tool({ name: "post", description: "d", input: { type: "object" }, handler: async (ctx) => { await ctx.slack.post({ channel: "C", text: "x" }); } }),
    ],
  });
  const te = testExtension(ext);
  const r = await te.tool("boom", {});
  assert.equal(r.status, 200);
  assert.equal(r.error, "no such finding");
  const s = await te.tool("post", {}, { responses: { "slack.post": fail("stale") } });
  assert.equal(s.status, 409);
});

test("agents.run is checked: name, a handler for its outcome, an answer schema and the tools it offers", async () => {
  const mk = (fn: (ctx: any) => Promise<unknown>) =>
    testExtension(
      extension({
        name: "ar",
        permissions: {},
        workflowInstances: [workflowInstance({ type: "a", on: [on.github("push", { key: "k", start: true }, fn), on.agentRun("judge", () => {})] })],
      }),
    ).attempt({ event: events.github("push", null) });
  const err = async (fn: (ctx: any) => Promise<unknown>) => (await mk(fn)).error?.error ?? "";
  assert.match(await err((c) => c.agents.run({ name: "Judge", instructions: "x", answer_schema: { type: "object" } })), /must match/);
  assert.match(await err((c) => c.agents.run({ name: "other", instructions: "x", answer_schema: { type: "object" } })), /no on.agentRun\("other"\)/);
  assert.match(await err((c) => c.agents.run({ name: "judge", instructions: "x" })), /answer_schema/);
  assert.match(await err((c) => c.agents.run({ name: "judge", instructions: "x", answer_schema: { type: "object" }, tools: ["nope"] })), /tool "nope" isn't defined/);
  const ok = await mk((c) => c.agents.run({ name: "judge", instructions: "x", context: "plain text", answer_schema: { type: "object" } }));
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.effects[0]!.args, { name: "judge", instructions: "x", context: "plain text", answer_schema: { type: "object" } });
});

test("an agent_run delivery for an unknown run name is a 500", async () => {
  const base = (await t.attempt({ event: opened() })).request;
  const out = await runHandle(sample, { ...base, delivery: { ...base.delivery, kind: "agent_run" }, event: events.agentAnswered("r", "nope", {}) }, async () => null);
  assert.equal(out.status, 500);
  assert.match((out.body as { error: string }).error, /no on.agentRun\("nope"\) \(agent runs: review\)/);
});

const taskExt = extension({
  name: "tasks",
  permissions: { tasks: { start: true } },
  workflowInstances: [
    workflowInstance<{ seen: string[]; task?: string }>({
      type: "a",
      initial: () => ({ seen: [] }),
      on: [
        on.github("push", { key: "k", start: true }, async (ctx) => {
          ctx.state.task = (await ctx.tasks.start({ repository: "acme/api", instructions: "x" })).task.id;
        }),
        on.task("ended", (ctx) => {
          ctx.state.seen.push(`${ctx.event.payload.id} ${ctx.event.payload.status}`);
        }),
        on.task("pull_request_opened", (ctx) => {
          ctx.state.seen.push(`pr ${ctx.event.payload.number}`);
        }),
        on.interaction(async (ctx) => {
          const click = ctx.event.payload;
          if (click.button === "go" && click.intent) await ctx.actAs(click.intent);
        }),
      ],
    }),
  ],
});

test("task outcomes route by type to on.task; ones without a handler are ignored", async () => {
  const pr = testExtension(taskExt).instance("a", "k");
  await pr.deliver(events.github("push", null));
  const started = await pr.task("started");
  assert.equal(started.request.delivery.kind, "task");
  assert.deepEqual(started.result.state, undefined, "no handler for task.started: nothing changes");
  await pr.task("pull_request_opened");
  await pr.task("ended", { status: "failed" });
  assert.deepEqual(pr.state!.seen, ["pr 43", "task-1 failed"]);
  assert.equal(pr.taskId(), "task-1");
});

test("on.task takes only started, pull_request_opened or ended", () => {
  assert.throws(
    () => extension({ name: "xx-ext", permissions: {}, workflowInstances: [workflowInstance({ type: "a", on: [on.task("finished" as never, () => {})] })] }),
    /on.task takes started, pull_request_opened, ended; got "finished"/,
  );
});

test("actAs replays the clicked intent exactly, as the person, with the intent's id", async () => {
  const intent = { id: "int-1", action: "github.request", arguments: { method: "POST", path: "/repos/acme/api/issues/1/comments", body: { body: "LGTM" } } };
  const pr = testExtension(taskExt).instance("a", "k", { seen: [] });
  const r = await pr.interaction(events.interaction({ button: "go", person: { handle: "ada", member: true }, intent }));
  assert.equal(r.request.delivery.kind, "interaction");
  assert.equal(r.request.event.payload.confirmed, true);
  assert.deepEqual(r.effects.map((c) => [c.action, c.seq, c.args]), [
    ["github.request", 1, { method: "POST", path: "/repos/acme/api/issues/1/comments", body: { body: "LGTM" }, as: "person", intent: "int-1" }],
  ]);
  const none = await pr.interaction(events.interaction({ button: "go", person: null }));
  assert.deepEqual(none.calls, []);
  assert.equal(none.request.event.causation.principal, null);
});
