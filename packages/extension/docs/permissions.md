# Permissions

An extension declares everything it may do in `permissions`, from a fixed vocabulary. The core renders the approval an owner sees from this vocabulary, never from text the extension supplies, and refuses any action outside what was declared and granted (`ActionError` `denied`). An unknown key is a `DefinitionError`.

```ts
permissions: {
  repositories: ["acme/api"],                         // or "all"
  github: { pull_requests: "write", checks: "read", contents: "read", issues: "write", statuses: "read", merge: "write" },
  tasks: { start: true, max_concurrent: 3 },
  agents: { run: true, max_concurrent: 2, per_day: 200 },
  slack: { post: ["C0123"], dm: true, listen: ["C0456"], route: [] },
  people: { lookup: true },
  secrets: [{ name: "linear-api", hosts: ["api.linear.app"] }, { name: "linear-webhook" }],
}
```

| Key | Grants | The owner sees, roughly |
|---|---|---|
| `repositories` | Which connected repositories' events it sees and its GitHub token reaches. | "Read events from acme/api" |
| `github.<area>` | `pull_requests`, `issues`, `checks`, `statuses`: `read` or `write`; `contents`, `actions`, `metadata`: `read`; `merge`: `write`, which allows `PUT /repos/{repo}/pulls/{n}/merge` and nothing else that writes contents. The installation token is narrowed to exactly these, so GitHub enforces them too. Code changes go through tasks. | "Write pull requests in acme/api", "Merge pull requests in acme/api" |
| `tasks.start` | Start, message, stop and read tasks in its repositories. `max_concurrent` caps running tasks; a start past it is refused as `limited` with `retry_after`. | "Start up to 3 tasks at a time" |
| `agents.run` | Run short-lived agents. `max_concurrent` and `per_day` cap them; excess runs are refused with the reason. | "Run up to 200 agents a day" |
| `slack.post` | Post and update in these channels. Replying in a thread the extension owns (`own_thread`) or started with its own post needs no grant, in any channel. | "Post in #eng" |
| `slack.dm` | Message members directly. | "Send direct messages" |
| `slack.listen` | Receive every message in these channels as events. | "Read all messages in #support" |
| `slack.route` | Every message in these channels comes to the extension instead of Bree's default agent, which stays out; the extension answers (and can `slack.handoff` a thread back). | "Handle all messages in #support" |
| `people.lookup` | Look up a person across Slack, GitHub and Bree. | "Look up people" |
| `secrets` | Use an organization secret for these hosts with `http.request`, or (with no hosts) to verify a connector's webhooks. Every connector's `secret` must be listed. The secret's value never reaches the extension. | "Use linear-api for api.linear.app" |

Some actions need no permission because they stay within the extension or Bree: `log`, `workflow_instances.emit` and `keys` (its own workflow instances), `activity.publish`, and offering its own provenance tools to the agents it starts.

## Approval

- An owner approves an **exact version** (by its digest). A version Bree builds from your extensions repository is digested from that extension's directory, the files every extension shares (root `package.json`, `package-lock.json`, `tsconfig*.json`), the environment's definition, the SDK version and the manifest, so pushing a change to one extension asks about that one alone. Installing it, or upgrading to a version that needs more, asks the owner to approve exactly what's new. An upgrade that needs nothing new goes live when a member pushed or merged it.
- Approvals, grants and secrets can't be managed by any agent: not through MCP, a sandbox's token or a tool.
- Using a secret with `http.request` takes two decisions: an owner approves your permissions, and the secret's own grant must let extensions send it to that host, which also says how (a header with a prefix, or basic auth). For example `bree secrets grant linear-api --egress-host api.linear.app --header Authorization --prefix "Bearer " --for extensions`. Without it, the call fails with `denied` and says so; tell the person who asked for the extension.
- `github.request` with a checkout (`agents.run` with `repository`) needs `contents: read`.
- `own_thread` on `slack.post` works on threads the extension started, or in channels it may listen to or route.
- Tool descriptions are part of what the owner approves, since agents read them as instructions.

Ask for the least that works. "Read pull requests in acme/api and post in #eng" is approved quickly; "write everything everywhere" isn't.
