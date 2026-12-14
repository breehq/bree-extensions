# linear-to-pr

Golden workflow 2: a Linear issue labeled `bree` becomes a task; the task's pull request is linked on the issue, which moves to In Review, and merging moves it to Done.

## Flow

1. **Linear webhook** (connector `linear`) for an `Issue` created or updated with a label named `bree` starts an `issue` workflow instance keyed `linear:{data.id}`. The issue's team key picks the repository from `TEAMS` (`ENG` → `acme/api`); an unmapped team is declined.
2. **`tasks.start`** in that repository, titled `<identifier>: <title>`, with the issue's description. At the task budget (`limited`) it retries with a `retry` timer after `retry_after`.
3. **`task.pull_request_opened`**: `GET /repos/{path}` for the repository id, `keys.claim` of `pr:{repository.id}#{number}`, then one Linear GraphQL call moving the issue to In Review and attaching the pull request.
4. **GitHub `pull_request` closed with `merged: true`** on the claimed key: one Linear call moving the issue to Done, then `done`.
5. A task that ends without a pull request is published to the activity page and ends the workflow instance.

## Calls

| When | Action | Details |
|---|---|---|
| labeled issue | `tasks.start` | `repository: "acme/api"`, `title: "ENG-123: …"`, `instructions` (title, description) |
| pull request opened | `github.request` | `GET /repos/acme/api` → `body.id` |
| | `keys.claim` | `key: "pr:<repo id>#<number>"` |
| | `http.request` | `POST https://api.linear.app/graphql`, `secret: "linear-api"`, body `{query: IN_REVIEW_MUTATION, variables: {issueId, stateId: "state-eng-in-review", url, title: "acme/api#<n>"}}` |
| merged | `http.request` | same URL and secret, body `{query: DONE_MUTATION, variables: {issueId, stateId: "state-eng-done"}}` |

`IN_REVIEW_MUTATION` calls `issueUpdate(id, input: {stateId})` and `attachmentLinkURL(issueId, url, title)`; `DONE_MUTATION` calls `issueUpdate`. A response with GraphQL `errors` fails the delivery.

## Connector

`/hooks/<org>/linear-to-pr/linear`: HMAC-SHA256 of the body, hex, in `linear-signature`, with the organization secret `linear-webhook`; delivery id from the `linear-delivery` header; type from `type`, action from `action`.

## Permissions

`acme/api` events; GitHub `pull_requests: read`, `metadata: read`; `tasks.start`; secrets `linear-api` (for `api.linear.app`) and `linear-webhook`.

## Run

```sh
npm run build
BREE_WORKER_SECRET=<32+ bytes> PORT=8080 npx bree-extension serve dist/src/index.js
```
