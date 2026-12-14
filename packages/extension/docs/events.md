# Events

## The envelope

Every event a handler sees (`ctx.event`) is the source's payload in an envelope the core vouches for:

```json
{
  "id": "0193…",                       // UUIDv7
  "seq": 1042,                         // gap-free per organization, in the core's acceptance order
  "version": 1,
  "source": "github",                  // github | slack | bree | schedule | connector
  "type": "pull_request",              // the source's event type
  "action": "opened",                  // payload.action for GitHub; null when the source has none
  "received_at": "2026-12-11T09:00:00.123Z",
  "source_delivery_id": "a1b2-…",
  "connector": null,                   // the connector's name, for source=connector
  "resources": {
    "repository": { "id": "123456", "path": "acme/api" },
    "channel": { "id": "C0123" }
  },
  "causation": {
    "principal": { "id": "…", "kind": "human", "handle": "ada", "member": true },
    "external": { "provider": "github", "login": "ada" },
    "task_id": null, "extension": null, "workflow_instance_id": null, "event_id": null,
    "hops": 0
  },
  "headers": { "x-github-event": "pull_request" },
  "payload": { }
}
```

- **`payload` is verbatim**: GitHub's webhook body, a connector's request body. Read GitHub's webhook documentation for its shapes, or the recorded fixtures in `fixtures/github/`.
- **`resources`** is what the event concerns, as the core resolved it. An extension only sees events about resources it was granted.
- **`causation.principal`** is who's behind the event: `kind` is `human`, `bree` or `extension`; `member` is false for a person the source names who isn't in the organization. It's null when nobody is known.
- **`causation.extension`** is the extension's name when its workflow instance caused the event, directly or through a task it started; `task_id` and `workflow_instance_id` say which. `hops` counts the extension-caused steps that led here.
- **Order**: `seq` is the core's acceptance order. Sources don't promise order (GitHub doesn't), so read current state when order matters.
- Raw events are kept for 72 hours.

## Sources

| Source | Types | Notes |
|---|---|---|
| `github` | GitHub's event names: `pull_request`, `pull_request_review`, `pull_request_review_comment`, `issue_comment`, `check_suite`, `check_run`, `push`, `status`, `workflow_run`, … | `action` is `payload.action`. Only connected repositories. |
| `slack` | `message` | Mentions of Bree, messages in threads Bree or a workflow instance owns, and every message in channels the extension may `listen` to or `route`. `payload` is Slack's message event (`user`, `text`, `ts`, `thread_ts`, `channel`); `action` is its `subtype` or null; `resources.thread` is `{key: "<channel>:<thread_ts or ts>", ts, extension}` (the owning extension, or null). Key a workflow instance per thread with `{$resources.thread.key}`. People who haven't linked to Bree arrive with `principal.member: false`. |
| `bree` | see below | Bree's own facts. |
| `schedule` | the schedule's id | Payload `{ schedule, at }`. Delivered to `on.schedule(id)`. |
| `connector` | from the connector's `type` path | `connector` is its name. |

## Bree's own events (`source: "bree"`)

| Type | Payload | How it reaches a workflow instance |
|---|---|---|
| `task.started` | the task: `id`, `title`, `status`, `repository`, `branch`, `pull_request`, `pull_request_url`, `result` | `on.task("started")` of the workflow instance that started it; a subscription for other tasks |
| `task.pull_request_opened` | the task, plus `number` and `url` of its pull request | `on.task("pull_request_opened")` |
| `task.ended` | the task; `status` is `idle`, `failed` or `cancelled` | `on.task("ended")` |
| `agent_run.answered` | `run_id`, `name`, `answer` | `on.agentRun(name)` of the workflow instance that ran it |
| `agent_run.failed` | `run_id`, `name`, `error` | `on.agentRun(name)` |
| `wait.expired` | `wait` | `on.waitExpired(name)` |
| `timer.fired` | `timer` | `on.timer(name)`, at the timer's time |
| `workflow_instance.emitted` | `from` (`type`, `key`), `payload` | `on.emitted` of the target workflow instance |
| `extension.installed` | | `on.installed` |
| `workflow_instance.idle` | `idle_since` (RFC 3339), `idle_days` | `on.idle` of the workflow instance that has been idle for its idle expiry, as its final delivery (kind `idle`) |
| `slack.interaction` | `button` (its id), `label`, `value`, `person` (`handle`, `name`, `member`, `slack_user`; null when not linked), `slack_user`, `channel`, `ts`, `intent` (`id`, `action`, `arguments`, or null), `confirmed` | `on.interaction` of the workflow instance that posted it |

`@breehq/extension` exports their payload types: `TaskEventPayload`, `AgentRunPayload`, `EmittedPayload`, `TimerFiredPayload`, `WaitExpiredPayload`, `SlackInteractionPayload`, `IdlePayload`.

## Finding real events

Inside Bree, the platform tools list the event types your organization receives with their shapes, and fetch redacted samples of recent events you may see. Use them as test inputs: `t.deliver({ event: sample })` takes any envelope.
