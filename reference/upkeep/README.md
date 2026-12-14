# upkeep

Golden workflow 4: every Monday, a dependency update task for each repository. When CI fails on its pull request, the task is asked to split it. Review is left to other extensions (such as review-loop) and people.

## Flow

1. **Schedule `weekly`** (`0 9 * * 1`, UTC) wakes the `upkeep` workflow instance (key `upkeep`), which `workflow_instances.emit`s to a `repo_upkeep` workflow instance per repository in `REPOSITORIES`, sorted: key `repo:<owner/name>`, payload `{repository, week}`, `create: true`.
2. **`repo_upkeep`**, on the emit: if last week's update is still open, it logs and skips. Otherwise it starts a task titled `Update dependencies`. At the task budget (`tasks.max_concurrent: 1`, so the second repository usually waits) it retries with a `retry` timer after `retry_after`.
3. **`task.pull_request_opened`**: `GET /repos/{path}` for the repository id, then `keys.claim` of `pr:{repository.id}#{number}`.
4. **`task.ended`**: with a pull request, publishes it to the activity page; without one, publishes that and frees the repository for next week.
5. **`pull_request` synchronize** on the claimed key records the head commit; **`check_suite` completed** with `failure` or `timed_out` for that commit messages the task to split the pull request, at most `MAX_SPLITS` (2) times, then publishes that it's left to people.
6. **`pull_request` closed** (merged or not): publishes, then `done`. The next Monday creates a new workflow instance.

## Calls

| When | Action | Details |
|---|---|---|
| tick | `workflow_instances.emit` ×2 | `{type: "repo_upkeep", key: "repo:acme/api", payload: {repository: "acme/api", week: "YYYY-MM-DD"}, create: true}`, then `acme/web` |
| emit | `tasks.start` | `{repository, title: "Update dependencies", instructions: INSTRUCTIONS}` |
| pull request opened | `github.request` | `GET /repos/{path}` → `body.id` |
| | `keys.claim` | `pr:<repo id>#<number>` |
| task ended | `activity.publish` | `"Dependency update for <repo>: <url> (<status>)."` |
| CI failed | `tasks.message` | `{task_id, text: "CI concluded failure on <sha7>. Split the pull request: …"}` |
| closed | `activity.publish` | `"Dependency update for <repo> merged."` / `"… closed."` |

## Permissions

`acme/api` and `acme/web`; GitHub `pull_requests: read`, `checks: read`, `metadata: read`; `tasks.start` with `max_concurrent: 1`.

## Run

```sh
npm run build
BREE_WORKER_SECRET=<32+ bytes> PORT=8080 npx bree-extension serve dist/src/index.js
```
