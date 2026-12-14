import assert from "node:assert/strict";
import { test } from "node:test";
import { DefinitionError, extension, on, workflowInstance, type IdlePayload } from "../src/index.js";
import { runHandle } from "../src/runtime.js";
import { events, testExtension } from "../src/testing.js";

type State = { n: number; idled?: number };

const starter = on.github<any, State>("push", { key: "repo:{repository.id}", start: true }, (ctx) => {
  ctx.state.n += 1;
});

const keeps = extension({
  name: "xx-ext",
  permissions: {},
  workflowInstances: [
    workflowInstance<State>({
      type: "repo",
      initial: () => ({ n: 0 }),
      idleExpiry: "90d",
      on: [
        starter,
        on.idle<State>((ctx) => {
          const p: IdlePayload = ctx.event.payload;
          ctx.state.idled = p.idle_days;
          if (ctx.state.n > 1) ctx.timer("check", { after: "7d" });
        }),
        on.timer<State>("check", () => {}),
      ],
    }),
    workflowInstance<State>({ type: "plain", initial: () => ({ n: 0 }), on: [on.github<any, State>("push", { id: "plain", key: "plain:{repository.id}", start: true }, () => {})] }),
  ],
});

const minimal = (opts: Record<string, unknown>) =>
  extension({ name: "xx-ext", permissions: {}, workflowInstances: [workflowInstance({ type: "a", on: [starter], ...opts })] });

test("idleExpiry compiles to idle_expiry_days; omitted, the manifest leaves it out", () => {
  const m = keeps.describe();
  assert.equal(m.workflow_instances[0]!.idle_expiry_days, 90);
  assert.equal("idle_expiry_days" in m.workflow_instances[1]!, false);
  assert.equal(minimal({ idleExpiry: "1d" }).describe().workflow_instances[0]!.idle_expiry_days, 1);
  assert.equal(minimal({ idleExpiry: "365d" }).describe().workflow_instances[0]!.idle_expiry_days, 365);
  assert.equal(minimal({ idleExpiry: "24h" }).describe().workflow_instances[0]!.idle_expiry_days, 1);
});

test("idleExpiry must be whole days from 1 to 365", () => {
  const cases: [string | number, RegExp][] = [
    ["36h", /workflow instance type "a": idleExpiry "36h" must be whole days, such as "30d"/],
    ["1d12h", /must be whole days/],
    ["30m", /must be whole days/],
    ["366d", /idleExpiry "366d" is 366 days; at most 365/],
    ["0d", /idleExpiry: duration "0d" must be greater than zero/],
    ["a month", /idleExpiry: invalid duration "a month"/],
    [30, /idleExpiry: a duration is a string/],
  ];
  for (const [idleExpiry, re] of cases) {
    assert.throws(() => minimal({ idleExpiry }), (e: unknown) => e instanceof DefinitionError && re.test(e.message), String(idleExpiry));
  }
});

test("a workflow instance type takes at most one on.idle", () => {
  assert.throws(() => minimal({ on: [starter, on.idle(() => {}), on.idle(() => {})] }), /two on.idle handlers/);
});

test("an idle delivery goes to on.idle with the idle payload", async () => {
  const r = await testExtension(keeps).deliver({
    event: events.idle("2026-09-01T00:00:00Z", 90),
    kind: "idle",
    instance: { type: "repo", key: "repo:1", state: { n: 1 } },
  });
  assert.equal(r.request.delivery.kind, "idle");
  assert.equal(r.request.delivery.subscription, null);
  assert.equal(r.request.event.source, "bree");
  assert.equal(r.request.event.type, "workflow_instance.idle");
  assert.deepEqual(r.request.event.payload, { idle_since: "2026-09-01T00:00:00.000Z", idle_days: 90 });
  assert.equal(r.request.event.received_at, "2026-11-30T00:00:00.000Z");
  assert.deepEqual(r.state, { n: 1, idled: 90 });
  assert.deepEqual(r.result.timers, []);
  assert.equal(r.result.done, false, "the core ends it; the handler didn't call done()");
});

test("without on.idle the idle delivery succeeds with an empty result", async () => {
  const r = await testExtension(keeps).deliver({ event: events.idle(), kind: "idle", instance: { type: "plain", key: "plain:1", state: { n: 3 } } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.calls, []);
  assert.deepEqual(r.result, { state_version: 1, decline: false, waits: [], cancel_waits: [], timers: [], cancel_timers: [], done: false });
});

test("the worker routes kind idle without a subscription, wait or timer name", async () => {
  const req = {
    protocol: 2,
    api: "http://core.invalid/ext/v1",
    delivery: { id: "d1", attempt: 1, token: "t", kind: "idle", subscription: null, wait: null, timer: null },
    extension: { id: "e", name: "xx-ext", version: "v" },
    workflow_instance: { id: "i", type: "plain", key: "plain:1", keys: ["plain:1"], new: false, state: { n: 1 }, state_version: 1 },
    event: events.idle(),
  };
  const out = await runHandle(keeps, req, async () => null);
  assert.equal(out.status, 200);
});

test("a simulated workflow instance ends after the idle delivery unless the handler sets a wait or a timer", async () => {
  const t = testExtension(keeps);
  const quiet = t.instance<State>("repo", "repo:123456");
  await quiet.deliver(events.github("push", null, {}, { at: "2026-10-01T00:00:00Z" }));
  const r = await quiet.idle();
  assert.deepEqual(r.request.event.payload, { idle_since: "2026-10-01T00:00:00.000Z", idle_days: 90 });
  assert.equal(quiet.finished, true);
  await assert.rejects(quiet.deliver(events.github("push", null)), /is done/);

  const busy = t.instance<State>("repo", "repo:123456");
  await busy.deliver(events.github("push", null));
  await busy.deliver(events.github("push", null));
  await busy.idle({ days: 30 });
  assert.equal(busy.state!.idled, 30);
  assert.equal(busy.finished, false);
  assert.deepEqual([...busy.timers.keys()], ["check"]);
  await assert.rejects(busy.idle(), /isn't idle: it has timer "check"/);
});

test("ctx.done() in on.idle ends the workflow instance too", async () => {
  const ext = extension({
    name: "xx-ext",
    permissions: {},
    workflowInstances: [workflowInstance({ type: "a", on: [starter, on.idle((ctx) => ctx.done())] })],
  });
  const r = await testExtension(ext).deliver({ event: events.idle(), kind: "idle", instance: { key: "repo:1", state: { n: 1 } } });
  assert.equal(r.result.done, true);
});
