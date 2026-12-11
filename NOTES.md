# Notes

Interpretations of the extension protocol (docs/extension-protocol.md in the home repo) where it is ambiguous or silent. Each is the most robust reading the SDK could take; the core should agree or the protocol should say otherwise.

## Protocol interpretations

- **Waits and cancels in one response.** A response may name the same wait in `waits` and `cancel_waits`; the protocol doesn't say which applies first. The SDK keeps the last operation per name, so a name appears in at most one list (same for timers).
- **Stale and other aborted deliveries.** After an action answers `stale`, the worker makes no further calls and answers `/handle` with 409 (`{"error", "code": "stale"}`), even if the handler caught the error. A deadline passed answers 504 and an unreachable core 502. All are non-200, so failed attempts.
- **Agent runs** come back to the actor that started them as `kind: "agent_run"` (answered or failed), routed by the run's `name` to `on.agentRun(name)`. The SDK refuses `agents.run` for a name the actor has no handler for, and the reference extension ignores an answer whose `run_id` isn't the latest (a superseded run). Its timeout is the extension's own timer.
- **Task outcomes have no direct delivery.** `task.ended` carries no actor key, so the SDK and docs correlate it with a wait: `match: {"id": taskId}`, or `{"$causation.actor_id": actorId}` when `tasks.start` answered `queued` without an id. The payload is taken to be the task itself (`id`, `status`, ...). A `kind: "task"` delivery like `agent_run` would be simpler.
- **Interactions.** The delivery `kind` list has no `interaction`. The SDK accepts `kind: "interaction"`, and also routes `kind: "event"` with no subscription and a `bree`/`slack.interaction` event to `on.interaction`.
- **Schedules.** A schedule names its actor type and key, so the protocol doesn't say how its tick is delivered. The core sends `kind: "event"`, `subscription: "schedule:<id>"` and an event `{source: "schedule", type: "<id>", payload: {schedule, at}}`; the SDK routes it to `on.schedule(id)`, and each schedule must have that handler, checked at describe time. The protocol doc should say this.
- **Emitted, timer and expiry payloads** (from the core, not in the protocol doc): `actor.emitted` carries `{from: {type, key}, payload}`; `timer.fired` carries `{timer}`; `wait.expired` carries `{wait}`.
- **Stale tokens** come back as HTTP 401 with `{ok: false, error: {code: "stale"}}`; the SDK reads an `{ok: false}` body whatever the status, so it aborts the same way.
- **Worker secrets** must be at least 32 bytes; `serve` refuses a shorter one, and `bree-extension serve` generates and prints one when `BREE_WORKER_SECRET` is unset.
- **Wait correlation.** The core uses the first `match` equality, sorted by path, as the indexed correlation key. Put the most selective equality first alphabetically, or give just one.
- **Connector subscriptions.** The subscription shape has no connector name, so `on.connector(name, ...)` adds `"$connector": name` to `where`.
- **Non-members and unknown principals.** A starter fires only for a member, unless `non_members: true`. When `causation.principal` is null (common for connectors) the SDK's dry run treats it as not a member, failing closed, so connector starters usually need `non_members: true`. Principals of kind `bree` or `extension` count as members.
- **`exists`.** `{"exists": true}` holds for a present, non-null value; GitHub sends many `null` fields (`merged_at`), and a null is not a value worth matching.
- **Scalar equality with a missing path** is false; `{"not": x}` over a missing path is true. Use `exists` to test presence.
- **State version missing.** An existing actor whose `state_version` is absent is read as the extension's current version; an existing actor with null state gets `initial()`.
- **`written_by`** is a digest, which can't be ordered, so "refuse state written by a later version" uses `state_version` only.
- **Tool responses** also carry `state_version` when they return state; the protocol's tool response omits it, and unknown fields are ignored.
- **Deadlines on waits** require an `on.waitExpired(name)` handler, checked when the wait is set; otherwise the expiry would fail its delivery and park the actor.
- **Tool argument validation.** The worker checks a tool's arguments against its input schema (type, properties, required, additionalProperties, items, enum, const, lengths, bounds) and answers `{error}` before running the handler.
- **The manifest doesn't list waits, timers or emitted/interaction handlers**, so the core can't check that an actor can receive what it asks for. The SDK checks waits and timers when they're set; a manifest field for them would let the core refuse a bad version at describe time.
