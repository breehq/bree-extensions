# Changelog

`@breehq/extension` and `@breehq/github` are released together, at the same version.

## 0.2.1

Workflow instances that are left alone now end. Bree ends a workflow instance once it has been idle for its idle expiry (the organization's default, 30 days unless an owner changed it), after one final delivery it can use to stay alive.

### Added

- `workflowInstance({ idleExpiry: "90d" })`: the idle expiry for this type, in whole days from 1 to 365. The manifest carries it as `idle_expiry_days`; omitted, the organization's default applies.
- `on.idle(handler)`: the final delivery (kind `idle`, event `workflow_instance.idle`, payload `IdlePayload` `{ idle_since, idle_days }`). Set a wait or a timer to keep the workflow instance; otherwise it's done when the handler returns. A type without `on.idle` just ends.
- `"idle"` in `DeliveryKind`.
- Testing: `events.idle(since, days)`, `kind: "idle"` in `deliver`, and `WorkflowInstanceSim.idle()`.
- `@breehq/github`: `endOnClose("pull_request" | "issues", { key?, then? })`, a continuation that ends the workflow instance when its pull request or issue closes, with the subscription id `github.<type>:closed:end`. Also `issueKey`, `issueKeys`, `IssuesEvent` and `isIssuesEvent`.
- Docs: idle expiry, the final delivery, deletion of done workflow instances after 30 days, and the per-extension ceilings.

### Changed

- The template's `review-reminder` ends on close with `endOnClose`, and converting a pull request to a draft cancels its reminder.
- `@breehq/github` takes `@breehq/extension` `^0.2.1` as its peer.

## 0.2.0

0.2.0 was never published to npm. Its changes first shipped in 0.2.1.

What an extension keeps per pull request, issue or incident is now called a **workflow instance**. The API, the testing utilities, error messages and the extension protocol use the new name. There are no aliases for the old names.

### Breaking changes

- `actor()` is `workflowInstance()`, and `extension({ actors })` is `extension({ workflowInstances })`.
- `ctx.actor` is `ctx.instance`, in handlers and in tools.
- `ctx.actors.emit()` is `ctx.instances.emit()`. The action is `workflow_instances.emit`, and what it delivers has the event type `workflow_instance.emitted`.
- The `actor` option of `tool()` and `schedule()` is `workflowInstance`.
- Types: `ActorDefinition`, `ActorOptions`, `ActorView`, `ActorsEmitArgs`, `ActorInfo` and `ActorManifest` are `WorkflowInstanceDefinition`, `WorkflowInstanceOptions`, `WorkflowInstanceView`, `WorkflowInstancesEmitArgs`, `WorkflowInstanceInfo` and `WorkflowInstanceManifest`.
- Testing: `t.actor(type, key, state?)` is `t.instance(type, key, state?)` and returns a `WorkflowInstanceSim`. The `actor` input of `deliver`, `attempt`, `tool` and `assertDeterministic` is `instance`, and so is the field in their results. `route()` and `explain()` return `workflowInstanceType` in place of `actorType`.
- Protocol 2. The manifest lists `workflow_instances`, schedules and tools name a `workflow_instance_type`, `/handle` and `/tool` bodies carry `workflow_instance`, and `causation.actor_id` is `causation.workflow_instance_id`. A worker built with 0.2.0 needs a Bree core that speaks protocol 2, and refuses requests for protocol 1.
- `@breehq/github` takes `@breehq/extension` `^0.2.0` as its peer.

### Migrating

Before:

```ts
import { actor, extension, on, schedule, tool } from "@breehq/extension";

export default extension({
  name: "review-loop",
  permissions: { /* … */ },
  actors: [
    actor<State>({
      type: "pull_request",
      on: [
        on.github("pull_request", { key: "pr:{repository.id}#{pull_request.number}", start: true }, async (ctx) => {
          if (ctx.actor.new) await ctx.actors.emit({ type: "repository", key: "repo:1", payload: {} });
        }),
      ],
    }),
  ],
  tools: [tool({ name: "report", description: "…", input: { type: "object" }, actor: "pull_request", handler })],
  schedules: [schedule({ id: "weekly", cron: "0 9 * * 1", actor: "upkeep", key: "upkeep" })],
});

const pr = t.actor<State>("pull_request", "pr:123456#42");
await t.deliver({ event, actor: { key, state } });
```

After:

```ts
import { extension, on, schedule, tool, workflowInstance } from "@breehq/extension";

export default extension({
  name: "review-loop",
  permissions: { /* … */ },
  workflowInstances: [
    workflowInstance<State>({
      type: "pull_request",
      on: [
        on.github("pull_request", { key: "pr:{repository.id}#{pull_request.number}", start: true }, async (ctx) => {
          if (ctx.instance.new) await ctx.instances.emit({ type: "repository", key: "repo:1", payload: {} });
        }),
      ],
    }),
  ],
  tools: [tool({ name: "report", description: "…", input: { type: "object" }, workflowInstance: "pull_request", handler })],
  schedules: [schedule({ id: "weekly", cron: "0 9 * * 1", workflowInstance: "upkeep", key: "upkeep" })],
});

const pr = t.instance<State>("pull_request", "pr:123456#42");
await t.deliver({ event, instance: { key, state } });
```

Event filters that check `causation.actor_id` should check `causation.workflow_instance_id`, and subscriptions or tests that use the event type `actor.emitted` should use `workflow_instance.emitted`.

## 0.1.1

The first release published through the release workflow.
