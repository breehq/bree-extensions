# Notes

Interpretations of the extension protocol (docs/extension-protocol.md in the home repo) where it is ambiguous or silent. Each is the most robust reading the SDK could take; the core should agree or the protocol should say otherwise.

## Protocol interpretations

- **Waits and cancels in one response.** A response may name the same wait in `waits` and `cancel_waits`; the protocol doesn't say which applies first. The SDK keeps the last operation per name, so a name appears in at most one list (same for timers).
- **Stale and other aborted deliveries.** After an action answers `stale`, the worker makes no further calls and answers `/handle` with 409 (`{"error", "code": "stale"}`), even if the handler caught the error. A deadline passed answers 504 and an unreachable core 502. All are non-200, so failed attempts.
- **Agent runs** come back to the workflow instance that started them as `kind: "agent_run"` (answered or failed), routed by the run's `name` to `on.agentRun(name)`. The SDK refuses `agents.run` for a name the workflow instance has no handler for, and the reference extension ignores an answer whose `run_id` isn't the latest (a superseded run). Its timeout is the extension's own timer.
- **Task outcomes** for tasks a workflow instance started arrive as `kind: "task"` and go to `on.task("started" | "pull_request_opened" | "ended")`, routed by the event type. Unlike other kinds, an outcome the workflow instance has no handler for answers 200 with nothing changed: every task a workflow instance starts produces several outcomes, and making each workflow instance handle all of them (or park) would punish the common case. `tasks.start` never queues; at the budget it throws `limited` with `retryAfter`, and review-loop retries with a timer.
- **Idle deliveries** arrive as `kind: "idle"` with no subscription, wait or timer name, and go to `on.idle`. Like task outcomes, one without a handler answers 200 with an empty result, so the core ends the workflow instance. `idleExpiry` compiles to `idle_expiry_days` only when set; the SDK refuses anything but whole days from 1 to 365, which the core checks too. In dry runs, `WorkflowInstanceSim.idle()` refuses a workflow instance with a pending wait or timer and marks it finished unless the handler set one, as the core does.
- **Interactions** arrive as `kind: "interaction"` (confirmed by the core). `ctx.actAs(intent)` replays a clicked intent exactly, adding `as: "person"` and `intent: <id>`.
- **Schedules.** A schedule names its workflow instance type and key, so the protocol doesn't say how its tick is delivered. The core sends `kind: "event"`, `subscription: "schedule:<id>"` and an event `{source: "schedule", type: "<id>", payload: {schedule, at}}`; the SDK routes it to `on.schedule(id)`, and each schedule must have that handler, checked at describe time. The protocol doc should say this.
- **Emitted, timer and expiry payloads** (from the core, not in the protocol doc): `workflow_instance.emitted` carries `{from: {type, key}, payload}`; `timer.fired` carries `{timer}`; `wait.expired` carries `{wait}`.
- **Stale tokens** come back as HTTP 401 with `{ok: false, error: {code: "stale"}}`; the SDK reads an `{ok: false}` body whatever the status, so it aborts the same way.
- **Worker secrets** must be at least 32 bytes; `serve` refuses a shorter one, and `bree-extension serve` generates and prints one when `BREE_WORKER_SECRET` is unset.
- **Wait correlation.** The core uses the first `match` equality, sorted by path, as the indexed correlation key. Put the most selective equality first alphabetically, or give just one.
- **Connector subscriptions.** The subscription shape has no connector name, so `on.connector(name, ...)` adds `"$connector": name` to `where` (the core accepts this).
- **Non-members and unknown principals.** A starter fires only for a member, unless `non_members: true`. When `causation.principal` is null (common for connectors) the SDK's dry run treats it as not a member, failing closed, so connector starters usually need `non_members: true`. Principals of kind `bree` or `extension` count as members.
- **`exists`.** `{"exists": true}` holds for a present, non-null value; GitHub sends many `null` fields (`merged_at`), and a null is not a value worth matching.
- **Scalar equality with a missing path** is false; `{"not": x}` over a missing path is true. Use `exists` to test presence.
- **State version missing.** An existing workflow instance whose `state_version` is absent is read as the extension's current version; an existing workflow instance with null state gets `initial()`.
- **`written_by`** is a digest, which can't be ordered, so "refuse state written by a later version" uses `state_version` only.
- **Tool responses** also carry `state_version` when they return state; the protocol's tool response omits it, and unknown fields are ignored.
- **Deadlines on waits** require an `on.waitExpired(name)` handler, checked when the wait is set; otherwise the expiry would fail its delivery and park the workflow instance.
- **Tool argument validation.** The worker checks a tool's arguments against its input schema (type, properties, required, additionalProperties, items, enum, const, lengths, bounds) and answers `{error}` before running the handler.
- **GitHub permissions** follow the core's vocabulary, wider than the protocol doc's example: `pull_requests`, `issues`, `checks`, `statuses` (read/write), `contents`, `actions`, `metadata` (read) and `merge` (write, for `PUT /pulls/{n}/merge`). Connector secrets must be in `permissions.secrets`, where `hosts` is optional. The protocol doc should list these.
- **`slack.handoff`** (`{channel, ts}`, an effect) and the message envelope's `resources.thread` come from the core and aren't in the protocol doc yet.
- **The manifest doesn't list waits, timers or emitted/interaction handlers**, so the core can't check that a workflow instance can receive what it asks for. The SDK checks waits and timers when they're set; a manifest field for them would let the core refuse a bad version at describe time.

## Summary

Built, as npm workspaces (`npm run build && npm test` at the root):

- **`@breehq/extension`**: `extension`/`workflowInstance`/`on.*`/`tool`/`schedule`/`connector`, compiled to the manifest with validation at describe time (conditions, key templates, ids, permissions vocabulary, cron and timezones, cross-references between schedules, connectors, tools and workflow instances). The runtime runs `/handle` and `/tool` with `bree-call-seq` on effects only, typed `ActionError`s, stale/deadline/unreachable aborts (409/504/502), state migration, the 256 KiB cap and tool argument validation. `@breehq/extension/worker` serves the three endpoints with signature checks, body caps, deadlines, JSON logs and graceful shutdown. `@breehq/extension/testing` has event builders over recorded GitHub fixtures, routing and `explain`, scripted responses, workflow instance simulations across deliveries, and journal-replay determinism checks. The `bree-extension` CLI describes, serves and tests. Docs for agents are in `packages/extension/docs/`.
- **`@breehq/github`**: payload types, guards, `prKey`/`prKeys`, `prNumbers`, causation helpers, REST paths.
- **Reference extensions**, one per golden workflow, each with a README listing its exact calls: `reference/review-loop` (1), `reference/linear-to-pr` (2), `reference/incident` (3), `reference/upkeep` (4), `reference/support` (5), `reference/project` (6). Each has dry-run tests for every branch and determinism, and serves with `bree-extension serve dist/src/index.js`.
- **`template/`**: an extensions repository with `AGENTS.md` and the `review-reminder` example (golden workflow 0).

Tests: 176 (SDK 68, github 7, review-loop 28, linear-to-pr 13, incident 11, upkeep 12, support 13, project 19, template example 5), all passing with no network.

Not done:
- Decision hooks (message routing) have no SDK surface; the manifest's `hooks` is always empty, since the protocol doesn't define a hook's shape yet.
- No published packages; the workspaces link locally. The template depends on `@breehq/extension@0.1.0` from a registry once published.
- The tool argument validator covers a subset of JSON Schema; the core should validate too.
- The worker trusts the process clock for signature tolerance; a badly skewed host refuses every request (fail closed).
