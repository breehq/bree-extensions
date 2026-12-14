# incident

Golden workflow 3: a PagerDuty incident is posted in Slack and investigated by an agent; the on-call engineer rolls back with a button, as themselves.

## Flow

1. **PagerDuty webhook** (connector `pagerduty`) of type `incident.triggered` starts an `incident` workflow instance keyed `incident:{event.data.id}`. It posts what it knows in `C0INCIDENT`, owning the thread, and runs the `investigate` agent (answer `{cause: string, rollback: boolean}`).
2. **The answer** is posted in the thread with two buttons: **Roll back**, whose intent is `http.request POST https://deploy.acme.test/rollback` with the secret `deploy-api` and body `{service, reason}`, and **Ignore**. A failed investigation is posted in the thread; the incident stays open.
3. **A click**:
   - from someone not linked to Bree (`person: null`): a thread reply asking them to link; nothing else;
   - **Roll back**: `ctx.actAs(intent)` replays the intent as the person who clicked, then a thread reply with the deploy service's status, then `done`. If the core refuses it, the refusal is posted and the incident stays open;
   - **Ignore**: a thread reply, then `done`.
4. **`incident.resolved`**: a thread reply, then `done`.

## Calls

| When | Action | Details |
|---|---|---|
| triggered | `slack.post` | `channel: "C0INCIDENT"`, `own_thread: true`, text with title, service and urgency |
| | `agents.run` | `name: "investigate"`, `context: {incident: event.data}`, `answer_schema` |
| answered | `slack.post` | `thread: {channel, ts}`, `buttons: [{id: "rollback", intent: {action: "http.request", arguments: {method: "POST", url: "https://deploy.acme.test/rollback", secret: "deploy-api", body: {service, reason}}}}, {id: "ignore"}]` |
| Roll back clicked | `http.request` | exactly the intent's arguments plus `as: "person"`, `intent: <intent id>` |
| | `slack.post` | thread: `"<name> rolled back <service> (deploy service answered <status>)."` |
| Ignore clicked | `slack.post` | thread: `"<name> chose not to roll back."` |
| unlinked click | `slack.post` | thread: `"<@slack_user>, link your Slack account to Bree to act on incidents."` |
| resolved | `slack.post` | thread: `"Resolved in PagerDuty."` |

## Connector

`/hooks/<org>/incident/pagerduty`: HMAC-SHA256 of the body, hex, in `x-pagerduty-signature` as `v1=<hex>` (several comma-separated signatures allowed), with the organization secret `pagerduty-webhook`; delivery id from `event.id`; type from `event.event_type`.

## Permissions

`agents.run`; Slack `post` in `C0INCIDENT`; secrets `pagerduty-webhook` and `deploy-api` (for `deploy.acme.test`). No repositories.

## Run

```sh
npm run build
BREE_WORKER_SECRET=<32+ bytes> PORT=8080 npx bree-extension serve dist/src/index.js
```
