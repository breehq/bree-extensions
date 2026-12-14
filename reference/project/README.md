# project

Golden workflow 6: a project carried from request to merge. An orchestrator agent makes one decision per event, as one tool call; the tools enforce the project's rules and refuse with the rule. Every push is gated, reviews come from a panel, and merging needs all three signals.

## Flow

1. **Start**: a member comments `/bree project <what>` on an issue (`issue_comment` created). The `project` workflow instance is keyed `project:{repository.id}#{issue.number}`; the request is the issue's title and body plus the comment.
2. **Decide**: at each event the workflow instance runs `agents.run "orchestrate"` (superseding the last) with the request, the notes from earlier decisions, messages in the issue, tasks and pull requests, and the tools below. Each event that triggers a decision: the start, a task ending, the gate's answer, the review panel's verdict, CI completing on a pull request's head, someone writing in the issue (`issue_comment` without `/bree project`), a pull request closed by someone else. At most `MAX_DECISIONS` (40), then it stops and publishes that.
3. **Tools** (provenance-scoped to the workflow instance; every one requires `note`, recorded for the next decision; one decision per orchestrator run):
   - `start_task {repository, instructions, note}`: only in `acme/api` or `acme/web`; one task per repository at a time (refused while the last isn't `idle`, `failed` or `cancelled`); continues on the open pull request for fixups (`pull_request` set). At the task budget it refuses with the retry time.
   - `request_review {pr, note}`: needs the gate to have passed the pull request's latest commit; runs `seat_a` (briefed with the request and notes) and `seat_b` (diff only), both with a read-only checkout at the commit.
   - `merge {pr, note}`: only when the gate passed, the review panel approved and CI is `success`, all on the latest commit; otherwise it lists what's missing.
   - `wait {note}`.
   - `finish {summary, note}`: needs at least one pull request and all of them merged. The workflow instance then comments the summary on the issue and ends when the orchestrator answers.
4. **Gate**, when the task opens a pull request (`task.pull_request_opened`, after claiming `pr:{repository.id}#{number}`) and on every `opened`/`synchronize`/`reopened` push for a new head: `GET` the pull request; over 800 changed lines (additions + deletions) fails; files under `auth/`, `payments/` or `migrations/` need a person; otherwise `agents.run "gate"` reads the diff (`{verdict: pass|fail, reason}`).
5. **Review panel**: when both seats answer, `agents.run "lead"` consolidates them (`{verdict: approve|changes, summary}`) and the workflow instance posts one review.

Every decision is published to the activity page.

## Calls

| When | Action | Details |
|---|---|---|
| start | `activity.publish` | `"<repo>#<issue>: project started by <login>."` |
| each decision | `agents.run` | `name: "orchestrate"`, `tools: ["start_task", "request_review", "merge", "wait", "finish"]`, `supersede: true`, `answer_schema {decision}` |
| `start_task` | `tasks.start` | `{repository, title: "<repo>#<issue>: implementation" \| "…: fixups", instructions, pull_request?}` |
| pull request opened | `github.request` | `GET /repos/{path}` only for a repository other than the issue's (for its id) |
| | `keys.claim` | `pr:<repo id>#<number>` |
| gate | `github.request` | `GET /repos/{path}/pulls/{n}` (`head.sha`, `additions`, `deletions`), then `GET /repos/{path}/pulls/{n}/files` (`filename`) |
| | `agents.run` | `name: "gate"`, `repository`, `ref: <head sha>` |
| `request_review` | `agents.run` ×2 | `seat_a`, `seat_b` with `repository`, `ref` |
| both seats in | `agents.run` | `name: "lead"`, `context: {request, pull_request, seat_a, seat_b}` |
| lead answered | `github.request` | `POST /repos/{path}/pulls/{n}/reviews` `{event: "COMMENT" \| "REQUEST_CHANGES", body: summary, comments: [], commit_id}` |
| `merge` | `github.request` | `PUT /repos/{path}/pulls/{n}/merge` `{merge_method: "squash", sha: <head sha>}` |
| finished | `github.request` | `POST /repos/{path}/issues/{issue}/comments` `{body: "Project finished.\n\n<summary>"}` |
| decisions | `activity.publish` | `"<repo>#<issue>: decided to …: <note>"`, `data.decision` |

## Permissions

`acme/api`, `acme/web`; GitHub `pull_requests: write`, `issues: write`, `checks: read`, `metadata: read`, `merge: write`; `tasks.start` (`max_concurrent: 2`); `agents.run` (`max_concurrent: 4`, `per_day: 500`).

## Run

```sh
npm run build
BREE_WORKER_SECRET=<32+ bytes> PORT=8080 npx bree-extension serve dist/src/index.js
```
