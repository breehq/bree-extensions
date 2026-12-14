# API

```ts
import { extension, workflowInstance, on, tool, schedule, connector, is, notCausedBySelf, causedBySelf, runResult, ActionError } from "@breehq/extension";
import { serve } from "@breehq/extension/worker";
import { testExtension, events } from "@breehq/extension/testing";
```

Every definition is validated when `extension()` runs, and a mistake throws a `DefinitionError` naming the field (`workflow instance type "pull_request" on[2] where["pull_request.draft"]: ...`).

## `extension(options)`

| Option | |
|---|---|
| `name` | 2 to 40 lowercase letters, digits and dashes, starting with a letter. Tools are offered as `<name>__<tool>`. Workflow instance types and connector names are lowercase letters, digits and underscores. |
| `stateVersion` | The shape version of workflow instances' state, default 1. Raise it when the shape changes, with `migrate` on each workflow instance. A worker refuses state from a higher version. |
| `permissions` | What the extension may do. See [permissions.md](permissions.md). |
| `workflowInstances` | `workflowInstance(...)` definitions. |
| `tools` | `tool(...)` definitions. |
| `schedules` | `schedule(...)` definitions. |
| `connectors` | `connector(...)` definitions. |

The result's `describe()` returns the manifest: pure and the same on every call.

## `workflowInstance<State>(options)`

| Option | |
|---|---|
| `type` | The workflow instance type, e.g. `"pull_request"`. Keys are per extension and type. |
| `initial` | `() => State` for a new workflow instance. Without it, a new workflow instance's state is `{}`. |
| `on` | Handlers: `on.*(...)`. |
| `migrate` | `(old, fromVersion) => State`, for state written with a lower `stateVersion`. Runs before the handler; the new state is saved with the current version. |
| `idleExpiry` | How long an idle workflow instance of this type is kept: whole days from `"1d"` to `"365d"`, e.g. `"90d"`. Omit it for the organization's default. Owners see it when they approve the extension. See [Ending and retention](#ending-and-retention). |

## Handlers: `on.*`

Subscriptions (compiled to the manifest):

```ts
on.github<Payload, State>(type, options, handler)   // GitHub's x-github-event type: "pull_request", "check_suite", ...
on.slack<Payload, State>(type, options, handler)    // "message"
on.bree<Payload, State>(type, options, handler)     // "task.ended", "task.pull_request_opened", ...
on.connector<Payload, State>(name, type, options, handler)
```

| Option | |
|---|---|
| `key` | Required. A key template: `"pr:{repository.id}#{pull_request.number}"`. See [conditions.md](conditions.md). |
| `actions` | Only these actions (GitHub's `payload.action`). Omit for all. |
| `where` | Conditions over the payload and the envelope. |
| `start` | `true` for a starter: may create the workflow instance. |
| `non_members` | A starter also fires for events caused by non-members, or by no known person. |
| `id` | The subscription's id. Derived from source, type and actions when omitted (`github.pull_request:opened+reopened`); give one when two subscriptions would collide, and keep it stable: a pending delivery names it. |

Deliveries to a workflow instance (not subscriptions):

```ts
on.wait(name, handler)          // a wait set with ctx.wait({ name }) matched; ctx.event is the matching event
on.waitExpired(name, handler)   // its deadline passed first; ctx.event is a "wait.expired" event
on.timer(name, handler)         // ctx.timer(name) fired; ctx.event is a "timer.fired" event at the timer's time
on.agentRun(name, handler)      // the outcome of ctx.agents.run({ name }); see runResult below
on.task(which, handler)         // a task this workflow instance started: "started", "pull_request_opened" or "ended"; payload: the task
on.schedule(id, handler)        // a schedule in `schedules` fired; the workflow instance and key are the schedule's
on.emitted(handler)             // another workflow instance sent ctx.instances.emit(...); payload { from: { type, key }, payload }
on.interaction(handler)         // someone clicked a button this workflow instance posted: { button, label, value, person, slack_user, channel, ts, intent, confirmed }
on.installed(handler)           // the extension was installed
on.idle(handler)                // the final delivery after the workflow instance was idle for its idle expiry; payload { idle_since, idle_days }
```

A delivery for a name with no handler fails loudly (except task outcomes and the idle delivery, which a workflow instance may ignore), so the SDK checks when you set a wait, timer or agent run that the workflow instance has its handler.

Typing: annotate the generics to type both the payload and the state, `on.github<PullRequestEvent, State>(...)`, or annotate the handler, `async (ctx: Context<State, PullRequestEvent>) => {}`. Without generics, `ctx.state` takes the workflow instance's `State` and the payload is untyped.

## The handler's `ctx`

| | |
|---|---|
| `ctx.event` | The event envelope; `ctx.event.payload` is the source's payload. |
| `ctx.state` | A mutable copy of the workflow instance's state. Change it or assign a new value; it's saved when the handler returns. Unchanged state isn't rewritten. |
| `ctx.instance` | `{ id, type, key, keys, new }`. `key` is the key this delivery arrived on; `new` is true on the delivery that creates the workflow instance. |
| `ctx.delivery` | `{ id, attempt, kind, subscription, wait, timer, replay }`. `replay` is true when an earlier attempt already made journaled calls. |
| `ctx.extension` | `{ id, name, version }`. |
| `ctx.now()` | The event's `received_at` as a `Date`: the same on every attempt. |
| `ctx.signal` | Aborted when the delivery can no longer succeed. |

### Waits and timers

```ts
ctx.wait({
  name: "ci",
  source: "github",
  type: "check_suite",
  actions: ["completed"],                        // optional
  match: { "check_suite.head_sha": sha },        // required: at least one equality, the correlation
  where: { "check_suite.app.slug": "ci-app" },   // optional, as in subscriptions
  after: "3h",                                   // or deadline: Date | ISO string; needs on.waitExpired("ci")
});
ctx.cancelWait("ci");
ctx.timer("nudge", { after: "2d" });             // or { at: Date | ISO string }
ctx.cancelTimer("nudge");
```

- Durations: `"45s"`, `"30m"`, `"3h"`, `"2d"`, or combined `"1h30m"`. Relative to `ctx.now()`.
- Setting a wait or timer with an existing name replaces it. The last operation on a name in a handler wins.
- A wait is consumed when it matches. Its correlation index is its first `match` path, sorted alphabetically; a single equality is clearest.
- A wait matches events from the one being handled onward, so an event that arrives while the handler runs still counts.

### Ending and retention

- `ctx.done()`: end the workflow instance. Its waits and timers are dropped and its keys freed; a later starter creates a new workflow instance.
- `ctx.decline()`: on a new workflow instance's first delivery only: don't create it. Decline before making calls.

End a workflow instance when its work is over. For one per pull request or issue, `endOnClose("pull_request")` or `endOnClose("issues")` from `@breehq/github` does it when the pull request or issue closes.

A workflow instance that never ends is ended for you once it has been **idle** long enough. It's idle when it has nothing to wait for (no pending delivery, wait, timer or running handler, and it isn't parked), counted from its last delivery. The period is the type's `idleExpiry`, or else the organization's default: 30 days unless an owner changed it.

When the period passes, the core sends one final delivery of kind `"idle"` to `on.idle`. Its event has source `bree`, type `workflow_instance.idle` and payload `{ idle_since, idle_days }` (`IdlePayload`). The handler can:

- do nothing, or say a last word: the workflow instance is done when the handler returns, and state it changed is still saved;
- set a wait or a timer to keep it: it's idle again once those are gone;
- call `ctx.done()`, which ends it as usual.

A type without `on.idle` just ends. A failing `on.idle` is retried and parks like any other handler.

A done workflow instance is deleted 30 days after it ended.

Each extension also has ceilings, which owners can change: by default 10,000 live (not done) workflow instances and 100 MB of state in total. At 100%, new workflow instances are refused and existing ones keep working. Owners can end idle ones early with `bree extensions prune <extension> --idle-over <duration>`.

## Actions

Each is one call to the core and returns a promise. Effects (marked ✱) are numbered and journaled; the others are reads. A refusal throws `ActionError`.

### `ctx.github.request({ method, path, body, accept })` (✱ unless GET)

GitHub's REST API with an installation token narrowed to the extension's repositories and GitHub permissions. Returns `{ status, headers, body }`; a non-2xx answer throws `ActionError` `failed` with `status` and `body`. GraphQL, `/git/` refs and blobs, and contents writes are refused: code changes go through tasks.

```ts
const { body: files } = await ctx.github.request<{ filename: string }[]>({ path: `/repos/${repo}/pulls/${n}/files` });
await ctx.github.request({ method: "POST", path: `/repos/${repo}/issues/${n}/comments`, body: { body: "Thanks!" } });
```

### `ctx.http.request({ method, url, headers, body, secret })` (✱ unless GET)

Another HTTPS API. `secret` names a granted organization secret; the core injects it for the hosts it was granted for. No redirects, no private addresses, bodies capped.

### Tasks

```ts
const { task } = await ctx.tasks.start({
  repository: "acme/api",          // required
  instructions: "…",               // required
  title, base, environment,        // optional
  pull_request: 42,                // work on this pull request's branch
  new: false,                      // refuse with conflict if open tasks could continue the work
  tools: ["report_fixup"],         // this extension's provenance tools for the task's agent
}); // ✱ — `task`: { id, title, status, repository, branch, pull_request, pull_request_url, result }
// at tasks.max_concurrent it throws ActionError "limited" with retryAfter (seconds)
await ctx.tasks.message({ task_id, text }); // ✱ steer a running task
await ctx.tasks.stop({ task_id });          // ✱
await ctx.tasks.cancel({ task_id });        // ✱
const { task } = await ctx.tasks.get({ task_id });
```

A task the workflow instance started reports to it through `on.task("started" | "pull_request_opened" | "ended", handler)`; the payload is the task, and after `ended` its `status` is `idle`, `failed` or `cancelled`. Outcomes without a handler are ignored. See the cookbook.

### `ctx.agents.run(args)` ✱

A short-lived agent for a judgment: no task, no branch. It answers by calling `respond` once with JSON matching `answer_schema`, and the outcome is delivered to `on.agentRun(name)`.

```ts
const { run_id } = await ctx.agents.run({
  name: "review",                  // lowercase identifier; on.agentRun("review") must exist
  instructions: "…",
  context: { diff_url, findings },  // text or JSON
  answer_schema: { type: "object", required: ["verdict"], properties: { verdict: { enum: ["approve", "changes"] } } },
  model, tools,                    // optional; tools are this extension's provenance tools
  repository: "acme/api", ref: sha, // optional read-only checkout
  supersede: true,                 // replace an earlier run with this name for this workflow instance
});

on.agentRun<{ verdict: string }, State>("review", async (ctx) => {
  const r = runResult(ctx.event);   // { answered: true, runId, name, answer } | { answered: false, runId, name, error }
  if (r.runId !== ctx.state.reviewRun) return; // a superseded run
  if (!r.answered) throw new Error(r.error);
  // r.answer.verdict ...
});
```

### Slack

```ts
const msg = await ctx.slack.post({
  channel: "C0123456789",          // or thread: { channel, ts }
  text: "…",
  buttons: [{ id: "approve", label: "Approve", style: "primary", intent: { action: "github.request", arguments: { … } } }],
  own_thread: true,                // this workflow instance owns the thread: replies come to it
}); // ✱ { channel, ts }
await ctx.slack.update({ channel, ts, text, buttons }); // ✱
await ctx.slack.dm({ person: "ada", text });            // ✱ or slack_user: "U…"
await ctx.slack.handoff({ channel, ts });                // ✱ give the thread to Bree's default agent from this message on
```

Replies in a thread the workflow instance owns (`own_thread: true`) come to the workflow instance, even outside channels it listens to or routes. `slack.handoff` ends that ownership.

Posting in a thread the extension owns, or started with its own post (a direct message included), needs no `slack.post` grant for its channel; anywhere else it does.

A click is delivered to `on.interaction`; see the cookbook for buttons with intents.

### People, workflow instances, keys, activity, logs

```ts
const { person } = await ctx.people.lookup({ github_login: "ada" }); // or slack_user, or handle; throws not_found
// person: { handle, name, github_login, slack_user, member }
await ctx.instances.emit({ type: "repository", key: "repo:123", payload: { … }, create: true }); // ✱
await ctx.keys.claim({ key: "linear:ENG-1" });   // ✱ add a key to this workflow instance; throws conflict if another workflow instance holds it
await ctx.keys.release({ key: "linear:ENG-1" }); // ✱
await ctx.activity.publish({ text: "Merged after 2 rounds", data: { rounds: 2 } }); // ✱ the organization's activity page
await ctx.log.info("message", { any: "json" });  // also ctx.log(...), .debug, .warn, .error; structured and queryable
```

### Acting for a person: `ctx.actAs(intent)`

In an `on.interaction` handler for a button that carried an `intent`, `ctx.actAs(ctx.event.payload.intent)` replays exactly that action and arguments with `as: "person"` and the intent's id. The core checks it matches, hasn't been used, and that the person who clicked is a member with the rights; it runs with both the person's and the extension's rights. Any other effect as a person is refused.

## Errors

`ActionError` has `code`, `action`, `message`, and for some codes `status`, `body` (`failed`) or `retryAfter` (`limited`).

| Code | Meaning | What to do |
|---|---|---|
| `denied` | Not declared or not granted. | Fix the permissions; don't catch it. |
| `invalid` | Bad arguments. | Fix the call. |
| `not_found` | Nothing there. | Handle it when it's expected (`people.lookup`). |
| `conflict` | A key another workflow instance holds, or, with `new: false`, open tasks that could continue the work. | Decide in the handler. |
| `stale` | The lease moved on. | Nothing: the worker stops the handler and discards its result. |
| `unknown_outcome` | An earlier attempt sent this effect and never heard back. | Read the current state (e.g. GET the review) and continue from it. |
| `nondeterministic` | This call differs from the one journaled at its position. | Fix the handler so it makes the same calls for the same input. |
| `limited` | A budget or rate limit. | Let it fail (the core retries) or wait with a timer. |
| `failed` | The effect failed; `status` and `body` for HTTP. | Inspect, or let it fail. |

`isActionError(e, "not_found")` checks the class and code. Any other error thrown from a handler fails the delivery, which is retried, then parks the workflow instance.

## Tools

```ts
tool<State, { addressed: string[] }>({
  name: "report_fixup",                       // lowercase with underscores; offered as "<extension>__report_fixup"
  description: "…",                           // the agent reads it, and the owner approves it
  input: { type: "object", properties: { addressed: { type: "array", items: { type: "string" } } }, required: ["addressed"] },
  workflowInstance: "pull_request",                      // provenance-scoped to this workflow instance type; omit for an organization tool
  handler: async (ctx, args) => {
    ctx.state.addressed.push(...args.addressed);
    return "Recorded.";                       // a string or JSON; undefined answers "ok"
  },
});
```

- Arguments are checked against `input` (type, properties, required, additionalProperties, items, enum, const, lengths, bounds) before the handler runs; a mismatch goes back to the agent as an error.
- The tool's `ctx` has `state` (the calling workflow instance's, mutable), `instance`, `caller` (`{ agent_id, kind: "task" | "run", task_id }`), `call` (`{ id }`), `now()` (the real time: tool calls aren't retried) and every action. It has no waits, timers or `done`.
- Throwing returns the message to the agent as an error. Tool calls aren't retried.

## Schedules

```ts
schedule({ id: "weekly", cron: "0 9 * * 1", timezone: "America/Los_Angeles", workflowInstance: "upkeep", key: "upkeep" })
// and in the "upkeep" workflow instance:
on.schedule("weekly", async (ctx) => { … })
```

Cron has five fields. `timezone` is an IANA name, default `UTC`. The event has source `schedule`, type the schedule's id, payload `{ schedule, at }`.

## Connectors

```ts
connector({
  name: "linear",
  secret: "linear-webhook",                       // the organization secret that signs requests
  verify: { algorithm: "sha256", encoding: "hex", header: "linear-signature", prefix: "", signed: "{body}", tolerance_s: 300 },
  // signed: "{timestamp}.{body}", "{timestamp}:{body}" or "v0:{timestamp}:{body}" need timestamp_header
  deliveryId: { header: "linear-delivery" },      // or { path: "webhookId" }, for dedupe
  type: { path: "type" },                         // the event's type
  action: { path: "action" },                     // optional
  maxBytes: 1048576,
})
// subscribe:
on.connector("linear", "Issue", { actions: ["update"], key: "linear:{data.identifier}", start: true, non_members: true }, handler)
```

The connector's `secret` must also be in `permissions.secrets` (no hosts needed). The header may carry several signatures, separated by commas or spaces, each with the `prefix`; one matching is enough. The core exposes the endpoint at `/hooks/<org>/<extension>/<name>`, verifies and records each request as an event with source `connector`. Connector events rarely name a member, so a connector starter usually needs `non_members: true`.

## The worker

```ts
import { serve } from "@breehq/extension/worker";
import ext from "./index.js";
await serve(ext, { port: 8080, secret: process.env.BREE_WORKER_SECRET, handleSignals: true });
```

It answers `POST /describe`, `/handle` and `/tool`, verifies `bree-signature` (HMAC-SHA256, 5 minutes' tolerance, constant-time), caps request bodies, honors each delivery's `deadline_ms`, logs one JSON line per request, and closes gracefully on SIGTERM. You rarely need it directly: `bree-extension serve` does this.

`host(extensions)` is how Bree runs them: `GET /` lists them, and `POST /<name>/describe`, `/handle` and `/tool` reach one. It listens on localhost only and checks no signature, because in Bree's sandbox the runner, which verifies Bree's token, is the only way in. Calls to Bree carry the delivery's token in `bree-token` and leave `Authorization` to the sandbox's egress gateway, which puts the sandbox's identity there. `bree-extension host` does this.
