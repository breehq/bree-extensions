# Permissions

An extension declares everything it may do in `permissions`, from a fixed vocabulary. The core renders the approval an owner sees from this vocabulary, never from text the extension supplies, and refuses any action outside what was declared and granted (`ActionError` `denied`). An unknown key is a `DefinitionError`.

```ts
permissions: {
  repositories: ["acme/api"],                         // or "all"
  github: { pull_requests: "write", checks: "read", contents: "read", issues: "write", statuses: "read" },
  tasks: { start: true, max_concurrent: 3 },
  agents: { run: true, max_concurrent: 2, per_day: 200 },
  slack: { post: ["C0123"], dm: true, listen: ["C0456"], route: [] },
  people: { lookup: true },
  secrets: [{ name: "linear-api", hosts: ["api.linear.app"] }],
}
```

| Key | Grants | The owner sees, roughly |
|---|---|---|
| `repositories` | Which connected repositories' events it sees and its GitHub token reaches. | "Read events from acme/api" |
| `github.<area>` | `read` or `write` on `pull_requests`, `checks`, `contents`, `issues`, `statuses`. The installation token is narrowed to exactly these, so GitHub enforces them too. Contents writes are always refused; code changes go through tasks. | "Write pull requests in acme/api" |
| `tasks.start` | Start, message, stop and read tasks in its repositories. `max_concurrent` caps running tasks; a start past it is refused as `limited` with `retry_after`. | "Start up to 3 tasks at a time" |
| `agents.run` | Run short-lived agents. `max_concurrent` and `per_day` cap them; excess runs are refused with the reason. | "Run up to 200 agents a day" |
| `slack.post` | Post and update in these channels, and in threads its actors own. | "Post in #eng" |
| `slack.dm` | Message members directly. | "Send direct messages" |
| `slack.listen` | Receive every message in these channels as events. | "Read all messages in #support" |
| `slack.route` | Decide where messages in these channels go (a decision hook). | "Route messages in #support" |
| `people.lookup` | Look up a person across Slack, GitHub and Bree. | "Look up people" |
| `secrets` | Use an organization secret for these hosts with `http.request`. The secret's value never reaches the extension. | "Use linear-api for api.linear.app" |

Some actions need no permission because they stay within the extension or Bree: `log`, `actors.emit` and `keys` (its own actors), `activity.publish`, and offering its own provenance tools to the agents it starts.

## Approval

- An owner approves an **exact build** (by its digest). Installing it, or upgrading to a version that needs more, asks the owner to approve exactly what's new. An upgrade that needs nothing new goes live when a member merges it.
- Approvals, grants and secrets can't be managed by any agent: not through MCP, an actor's token or a tool.
- Tool descriptions are part of what the owner approves, since agents read them as instructions.

Ask for the least that works. "Read pull requests in acme/api and post in #eng" is approved quickly; "write everything everywhere" isn't.
