# Testing and dry runs

`@breehq/extension/testing` runs your handlers exactly as the worker does, with every call to the core answered from a script and recorded. Nothing touches the network, so tests run in a sandbox, and their output is what the extension *would have done*: show it in your pull request.

```ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { events, fail, sequence, testExtension } from "@breehq/extension/testing";
import ext from "../src/index.js";

const t = testExtension(ext);

test("a new pull request gets a review", async () => {
  const r = await t.deliver({ event: events.github("pull_request", "opened") });
  assert.deepEqual(r.effects.map((c) => c.action), ["agents.run"]);
  assert.equal(r.state.round, 1);
});
```

Run with `npm test`, or `bree-extension test` (builds with `tsc`, then `node --test "dist/**/*.test.js"`).

## Events

`events.*` builds full envelopes. GitHub events start from the SDK's recorded fixture for the type and action (`fixtures/github/`), with your partial payload merged over it (objects merged, arrays replaced):

```ts
events.github("pull_request", "opened", { pull_request: { draft: true } })
events.github("pull_request", "synchronize", {}, { causation: { extension: "review-loop" } }) // caused by this extension
events.github("pull_request", "opened", {}, { member: false })        // a non-member opened it
events.github("check_suite", "completed", { check_suite: { head_sha: sha, conclusion: "failure" } })
events.github("push", null, { ref: "refs/heads/main" }, { repository: { id: 99, path: "acme/web" }, at: "2026-12-12T10:00:00Z" })
events.task("ended", { id: "task-1", status: "failed" })     // also "started", "pull_request_opened"; other fields get defaults
events.taskEnded({ id: "task-1" })                          // status "idle"
events.agentAnswered(runId, "review", answer)    events.agentFailed(runId, "review", "error")
events.timerFired("nudge", at)                   events.waitExpired("ci")
events.emitted(payload, { type, key })           events.schedule("weekly")
events.idle("2026-09-01T00:00:00Z", 90)          // workflow_instance.idle; received 90 days after idle_since unless `at` is given
events.slack("message", { channel: "C1", text: "hi", user: "U1" })
events.connector("linear", "Issue", "update", body)
events.interaction({ button: "approve", person: { handle: "ada", member: true }, intent: { id: "i1", action, arguments } }) // person: null for someone not linked
```

Options for every builder: `at` (received_at; default `2026-12-11T09:00:00.000Z`), `login`, `member`, `principal`, `causation`, `repository`, `channel`, `id`, `seq`. `fixture("github/push")` loads a raw payload; `listFixtures()` lists them. Real samples from Bree's platform tools are envelopes too: pass them as `event`.

## `t.deliver(input)`

Routes the event like the core: it finds the subscription that matches (or uses `subscription`), computes the key, and checks starters, members and continuations.

| Input | |
|---|---|
| `event` | The envelope. |
| `instance` | `{ key, state, type, keys }`. Omit `state` for a workflow instance that doesn't exist yet (only a starter can create it). |
| `kind` | `event` (default), `wait`, `wait_expired`, `timer`, `agent_run`, `task`, `emitted`, `interaction`, `installed`, `idle`. With `wait` or `timer`, give the name. |
| `subscription` | Force a subscription id. |
| `responses` | Scripted answers, below. |
| `deadlineMs` | A shorter deadline, to test timeouts. |

It returns `{ result, calls, effects, state, instance, request }`: `result` is the `/handle` response (waits, timers, done, decline), `calls` every call in order with `{ action, args, seq, effect, result | error }`, `effects` only those the journal would record. It throws, with the calls made, if the handler fails; `t.attempt(input)` returns the failure instead (`status`, `error`).

`t.route(event)` lists the subscriptions an event would reach, with their keys; `t.explain(event)` also lists those it wouldn't, and why. `t.describe()` is the manifest.

## Scripted responses

Every action answers a sensible empty success by default: `tasks.start` gives `task-<n>`, `agents.run` gives `run-<n>` (numbered within each delivery, so script ids when a workflow instance must tell runs from different deliveries apart), `slack.post` a channel and ts, `people.lookup` a member built from the login, `keys.claim` `{ claimed: true }`, GitHub `200` (`201` for POST) with `{}`.

```ts
responses: {
  "github.request": (args) => args.path.endsWith("/files") ? { status: 200, headers: {}, body: [{ filename: "a.ex" }] } : undefined, // undefined: the default
  "people.lookup": fail("not_found"),                    // the action throws ActionError not_found
  "tasks.get": sequence({ task: { id: "t", status: "running" } }, { task: { id: "t", status: "ended" } }), // successive calls; the last repeats
  "slack.post": fail("stale"),                           // the worker aborts: status 409, no further calls
}
```

## Workflow instances across deliveries

`t.instance(type, key, state?)` keeps state, keys, waits and timers between deliveries the way the core does, and checks that what you deliver is something the workflow instance asked for:

```ts
const pr = t.instance<State>("pull_request", "pr:123456#42");
await pr.deliver(events.github("pull_request", "opened"));   // creates it
await pr.answer("review", { verdict: "changes", … });         // the latest agents.run named "review" answers
await pr.runFailed("review", "overloaded");
await pr.wake("ci", events.github("check_suite", "completed", { check_suite: { head_sha: sha } })); // fails if the wait wouldn't match
await pr.expire("ci");                                       // the wait's deadline passes
await pr.fire("nudge");                                      // the timer fires at its time
await pr.task("ended", { status: "failed" });                // the latest task this workflow instance started reports; pr.taskId()
await pr.tool("report_fixup", { addressed: [...] });         // an agent calls a provenance tool
await pr.emitted({ hello: true }, { type: "repo", key: "repo:1" });
await pr.interaction(events.interaction({ button: "take-a-look", person: { handle: "ada", member: true } }));
await pr.idle();                                             // the final idle delivery; fails if a wait or timer is pending
                                                             // since: the last delivery's time, days: the type's idleExpiry or 30
pr.state; pr.waits; pr.timers; pr.keys; pr.finished; pr.history; pr.effects; // effects include tool calls
pr.runId("review"); pr.taskId();                            // the latest run or task it started, in a delivery or a tool
```

After `pr.idle()`, `pr.finished` is true unless the handler set a wait or a timer, as in the core.

## Determinism

```ts
await t.assertDeterministic({ event, instance: { key, state } });
```

Delivers once, then again as a retry answered from the first attempt's journal, as the core does. It fails if an effect call differs at any position (`Date.now()`, `Math.random()`, iteration over something unordered) or if the result differs. Run it on every handler.

## Tools

```ts
const r = await t.tool("report_fixup", { addressed: ["r1-1"] }, { instance: { key, state }, caller: { kind: "task" } });
// { status, result | error, state, calls, effects }
```

## What to test

- Each branch of each handler, including the ones that do nothing.
- How the workflow instance ends: on close, on `ctx.done()`, and on `pr.idle()` if it has `on.idle`.
- That events you mean to ignore don't route: `assert.deepEqual(t.route(event), [])` (drafts, your own pushes, non-members).
- Action errors you handle (`not_found`, `conflict`), and that `stale` stops the handler.
- Waits match the events you expect (`pr.wake` checks) and expire sensibly.
- `assertDeterministic` on every handler.
