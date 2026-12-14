# support

Golden workflow 5: messages in #support go to a cheap support agent instead of Bree's default agent. It can look up customers in the company's admin API, turns bugs into tasks, and hands a thread back to Bree when someone asks.

## Flow

1. **Routing**: the extension is granted `slack.route: ["C0SUPPORT1"]`, so every message there comes to it, and Bree's default agent stays out. Replies in threads the workflow instance owns come to it too.
2. **A message** (`source: "slack"`, `type: "message"`, subtype none, `thread_broadcast` or `file_share`, not caused by this extension) reaches the `conversation` workflow instance keyed `{$resources.thread.key}` (`<channel>:<thread ts>`). It's a starter with `non_members: true`: customers who haven't linked to Bree are answered too.
3. The workflow instance keeps the last 20 messages (`{user, text, ts}`) and runs `agents.run "support"` with model `claude-haiku-4-5`, the thread as context, `answer_schema {reply}`, the tools `lookup_customer` and `report_bug`, and `supersede: true`.
4. **The answer** is posted in the thread with `own_thread: true`. A failed run posts a fallback. An answer from a superseded run is ignored.
5. **"talk to Bree"** (any case) in a message: `slack.handoff` from that message, and the workflow instance ignores the thread from then on.

## Tools (provenance-scoped to `conversation`)

- `lookup_customer {email}`: `GET https://admin.acme.test/customers?email=<urlencoded>` with the secret `admin-api`; returns `{plan, status, since}`, or `"no such customer"` on a 404. Other failures go to the agent as errors.
- `report_bug {summary, details}`: `tasks.start` in `acme/api` titled `Support: <summary>`, with the details and the thread's last 10 messages; records the task id; returns `"Reported; a task is looking into it."`. At the task budget it refuses with the retry time.

## Calls

| When | Action | Details |
|---|---|---|
| message | `agents.run` | `{name: "support", model: "claude-haiku-4-5", instructions, context: {thread: [{user, text, ts}], from_member}, answer_schema: {reply}, tools: ["lookup_customer", "report_bug"], supersede: true}` |
| answered | `slack.post` | `{thread: {channel: "C0SUPPORT1", ts: <thread ts>}, text: <reply>, own_thread: true}` |
| "talk to Bree" | `slack.handoff` | `{channel, ts: <that message's ts>}` |
| `lookup_customer` | `http.request` | `{method: "GET", url: "https://admin.acme.test/customers?email=<urlencoded>", secret: "admin-api"}` |
| `report_bug` | `tasks.start` | `{repository: "acme/api", title: "Support: <summary>", instructions}` |

## Permissions

`acme/api`; `tasks.start` (`max_concurrent: 2`); `agents.run` (`max_concurrent: 3`, `per_day: 1000`); Slack `post` and `route` in `C0SUPPORT1`; secret `admin-api` for `admin.acme.test`.

## Run

```sh
npm run build
BREE_WORKER_SECRET=<32+ bytes> PORT=8080 npx bree-extension serve dist/src/index.js
```
