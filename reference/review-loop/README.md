# review-loop

Golden workflow 1: Bree reviews a pull request, a task fixes what the review found, CI runs, and Bree reviews again, until the pull request is approved and green or a person is needed.

## Flow

1. **GitHub `pull_request`** opened, ready for review or reopened, not a draft and not caused by this extension, starts a `pull_request` workflow instance keyed `pr:{repository.id}#{pull_request.number}`. It sets a `ci` wait on the head commit, arms the `nudge` timer and starts a review.
2. **Review**: `agents.run` named `review` at the head commit, with `REVIEW_SCHEMA` as its answer schema and `supersede: true`, and a `review-timeout` timer. Past `maxRounds` (3) it escalates instead.
3. **`agent_run` `review`**: the answer is posted as a GitHub review (`REQUEST_CHANGES` with findings as line comments, otherwise `COMMENT`) and its findings are recorded. With changes requested, or open findings from a person, a fixup starts; otherwise the pull request is `approved`.
4. **Fixup**: `tasks.start` on the pull request's branch with the open findings and the tools `report_fixup` and `ready_for_review`. At the task budget (`limited`) it retries with a `fixup-retry` timer.
5. **Tools**: the fixup task reports each finding as addressed or declined (`report_fixup`), then says it's done (`ready_for_review`), which refuses while findings are open.
6. **`task.ended`**: if the task said it was ready, the workflow instance waits for CI on the new head and reviews again; otherwise it escalates.
7. **CI** (`check_suite` completed for the head commit, or the wait expiring): approved and green, or with no CI result, publishes to the activity page; a failure reviews again.
8. **People**: a person's push waits for CI and, during a fixup, is passed to the task; a `changes_requested` review becomes findings; a quiet author is DMed after `quiet` (2 days). An escalation posts to `channel` with a **Take a look** button; a member's click requests their review and updates the message.
9. **Closed**: cancels a running fixup, publishes a merge to the activity page, and ends the workflow instance.

## Calls

| When | Action | Details |
|---|---|---|
| review | `agents.run` | `name: "review"`, `answer_schema: REVIEW_SCHEMA`, `repository`, `ref: <head sha>`, `supersede: true` |
| review answered | `github.request` | `POST /repos/{repo}/pulls/{n}/reviews`, the verdict's event, summary and line comments at the reviewed commit |
| fixup | `tasks.start` | `repository`, `pull_request: <n>`, `instructions` (open findings), `tools: ["report_fixup", "ready_for_review"]` |
| push during a fixup, person's review | `tasks.message` | the new commit, or the person's findings |
| person's review | `github.request` | `GET /repos/{repo}/pulls/{n}/reviews/{id}/comments` |
| escalation | `slack.post` | `channel`, a `take-a-look` button, `own_thread: true` |
| click | `people.lookup`, `github.request`, `slack.update` | `POST /repos/{repo}/pulls/{n}/requested_reviewers`; the message loses its button |
| nudge | `people.lookup`, `slack.dm` | by the author's GitHub login; no Bree person means no nudge |
| green, merged | `activity.publish` | with the round count |
| closed with a fixup running | `tasks.cancel` | |

## Permissions

`acme/api` events; GitHub `pull_requests: write`, `checks: read`, `contents: read`; `tasks.start` (3 at a time); `agents.run` (2 at a time, 200 a day); Slack posts to `channel` and DMs; `people.lookup`.

## Run

```sh
npm run build
BREE_WORKER_SECRET=<32+ bytes> PORT=8080 npx bree-extension serve dist/src/index.js
```
