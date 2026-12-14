# Cookbook

Patterns that come up again and again. The reference extension `review-loop` uses most of them together.

## Loop guard

Your own effects produce events: a task you started pushes, and GitHub sends `pull_request.synchronize`; your review produces `pull_request_review.submitted`. Spread `notCausedBySelf` into `where` so you don't react to yourself, and use `causedBySelf` when you mean to:

```ts
on.github("pull_request", { id: "pushed-by-person", actions: ["synchronize"], where: notCausedBySelf, key: prKeys.pull_request }, onHumanPush),
on.github("pull_request", { id: "pushed-by-bree", actions: ["synchronize"], where: causedBySelf, key: prKeys.pull_request }, onOwnPush),
```

The core also limits chains of extensions reacting to each other (`causation.hops`) and rate-limits each workflow instance; both park it rather than spin.

## Waiting for CI

Wait for the check suite on the exact commit, with a deadline, and remember results that arrive while you're busy:

```ts
function waitForCi(ctx: Ctx, sha: string) {
  ctx.wait({ name: "ci", source: "github", type: "check_suite", actions: ["completed"], match: { "check_suite.head_sha": sha }, after: "3h" });
}

on.wait<CheckSuiteEvent, State>("ci", async (ctx) => {
  const suite = ctx.event.payload.check_suite;
  ctx.state.ci[suite.head_sha] = suite.conclusion ?? "unknown";
  if (suite.head_sha === ctx.state.headSha) await next(ctx);
}),
on.waitExpired<State>("ci", (ctx) => next(ctx)),   // CI never reported: decide anyway
```

Set the wait when you learn the commit (on `opened` and `synchronize`), not after the work that follows: a wait only matches events from the one being handled onward. A repository with several CI apps sends one check suite each; add `where: { "check_suite.app.slug": "…" }` to wait for the one that matters.

## Asking an agent for a judgment

```ts
const { run_id } = await ctx.agents.run({ name: "review", instructions, context, answer_schema, repository, ref: sha, supersede: true });
ctx.state.reviewRun = run_id;
ctx.timer("review-timeout", { after: "1h" });

on.agentRun<ReviewAnswer, State>("review", async (ctx) => {
  const r = runResult(ctx.event);
  if (r.runId !== ctx.state.reviewRun) return;      // superseded
  ctx.cancelTimer("review-timeout");
  if (!r.answered) return escalate(ctx, r.error);
  …
}),
```

Keep `answer_schema` tight (enums, required fields): it's the contract between the agent and your code.

## Starting and following a task

A task the workflow instance starts reports back to it: `on.task("started" | "pull_request_opened" | "ended")`. The payload is the task. Keep its id in state, since a workflow instance may hear about older tasks too.

```ts
try {
  const { task } = await ctx.tasks.start({ repository, pull_request: n, instructions, tools: ["report_fixup", "ready_for_review"] });
  ctx.state.fixupTask = task.id;
} catch (e) {
  if (!isActionError(e, "limited")) throw e;
  ctx.timer("fixup-retry", { after: `${Math.ceil(e.retryAfter ?? 300)}s` });   // at the task budget: try again later
}

on.task<State>("ended", async (ctx) => {
  const task = ctx.event.payload;                       // status: "idle", "failed" or "cancelled"
  if (task.id !== ctx.state.fixupTask) return;
  …
}),
```

Steer it while it runs with `ctx.tasks.message({ task_id, text })`; cancel it when the pull request closes. For tasks your extension didn't start, subscribe to the stream: `on.bree("task.ended", { key: …, where: … }, handler)`.

## Tool reporting from tasks

Provenance tools are how an agent you started tells your workflow what it did, in structured form, against the workflow instance's state:

```ts
tool<State, { addressed: { finding: string; note: string }[] }>({
  name: "report_fixup",
  description: "Report which findings you addressed, by id. Call it before ready_for_review.",
  input: { type: "object", properties: { addressed: { type: "array", items: { type: "object", required: ["finding", "note"], properties: { finding: { type: "string" }, note: { type: "string" } } } } } },
  workflowInstance: "pull_request",
  handler: (ctx, args) => {
    const unknown = args.addressed.filter((a) => !ctx.state.findings.some((f) => f.id === a.finding));
    if (unknown.length) throw new Error(`unknown findings: ${unknown.map((a) => a.finding).join(", ")}`); // the agent reads this
    …
    return "Recorded.";
  },
}),
```

Refuse with the rule stated ("report every finding first"): the agent reads the error and corrects itself. Offer the tools in `tasks.start({ tools })` or `agents.run({ tools })`.

## Multi-key workflow instances across systems

One workflow instance can own an entity in several systems. A Linear issue's workflow instance starts a task, and once the pull request exists, claims its key so GitHub events reach the same workflow instance:

```ts
on.connector("linear", "Issue", { actions: ["update"], where: { "data.labels[].name": "bree" }, key: "linear:{data.identifier}", start: true, non_members: true }, startWork),
on.task("pull_request_opened", claimPullRequest),   // the task startWork started; payload.number and payload.url
on.github("pull_request", { actions: ["closed"], where: merged, key: prKeys.pull_request }, markDone),

// in claimPullRequest, once the pull request is known:
try {
  await ctx.keys.claim({ key: prKey(repositoryId, number) });
} catch (e) {
  if (isActionError(e, "conflict")) return ctx.log.warn("another workflow instance owns this pull request");
  throw e;
}
```

A claim catches up on events for the new key that already arrived. `keys.release` gives one up; `done()` frees them all.

## Fan-out with `workflow_instances.emit`

A schedule wakes one workflow instance, which emits to one workflow instance per item:

```ts
schedule({ id: "weekly", cron: "0 9 * * 1", timezone: "America/Los_Angeles", workflowInstance: "upkeep", key: "upkeep" }),

workflowInstance({ type: "upkeep", on: [on.schedule("weekly", async (ctx) => {
  for (const repo of REPOSITORIES) {
    await ctx.instances.emit({ type: "repository", key: `repo:${repo.id}`, payload: { week: ctx.now().toISOString().slice(0, 10) }, create: true });
  }
})] }),

workflowInstance<RepoState>({ type: "repository", initial: () => ({ runs: 0 }), on: [on.emitted<{ week: string }, RepoState>(async (ctx) => {
  const { from, payload } = ctx.event.payload;   // from: { type: "upkeep", key: "upkeep" }
  …
})] }),
```

Iterate in a fixed order (a sorted list, not object keys of unknown origin) so the emits are deterministic. Budgets apply: past `tasks.max_concurrent`, `tasks.start` throws `limited` with `retryAfter`, so a fan-out of 40 task starts needs a retry timer in each workflow instance.

## Buttons with intents

A button can carry the exact action a click authorizes, which the core shows on confirmation:

```ts
await ctx.slack.post({
  channel: "C0INCIDENTS",
  text: "Likely cause: deploy 812. Roll back?",
  own_thread: true,
  buttons: [
    { id: "rollback", label: "Roll back", style: "danger", intent: { action: "http.request", arguments: { method: "POST", url: "https://deploy.example.com/rollback", body: { deploy: 812 }, secret: "deploy-api" } } },
    { id: "ignore", label: "Ignore" },
  ],
});

on.interaction<State>(async (ctx) => {
  const click = ctx.event.payload;   // button, person (null if not linked to Bree), intent, confirmed, channel, ts
  if (click.button === "rollback" && click.intent && click.confirmed) await ctx.actAs(click.intent); // as the person who clicked
  if (click.button === "ignore") ctx.done();
}),
```

`ctx.actAs(intent)` calls the intent's action with exactly its arguments plus `as: "person"` and the intent's id. The core allows it once, during that click's delivery, only if the clicker is a member with the rights, and with both the person's and the extension's rights. A button without an intent just tells the workflow instance who clicked.

## Nudging someone who went quiet

```ts
ctx.timer("nudge", { after: "2d" });     // re-set on every sign of life: replaces the old one

on.timer<State>("nudge", async (ctx) => {
  let person;
  try {
    ({ person } = await ctx.people.lookup({ github_login: ctx.state.author }));
  } catch (e) {
    if (isActionError(e, "not_found")) return ctx.log.warn("no Bree person for the author");
    throw e;
  }
  await ctx.slack.dm({ person: person.handle, text: "…" });
}),
```

## Ending a pull request's workflow instance on close

A workflow instance per pull request should end when the pull request does. `endOnClose` from `@breehq/github` is a continuation on `pull_request` `closed`, merged or not, that calls `ctx.done()`:

```ts
import { endOnClose, notDraft, prKeys, type PullRequestEvent } from "@breehq/github";

workflowInstance<State>({
  type: "pull_request",
  on: [
    on.github<PullRequestEvent, State>("pull_request", { actions: ["opened"], where: notDraft, key: prKeys.pull_request, start: true }, onOpened),
    endOnClose("pull_request"),
  ],
}),
```

For a last word before it ends, pass `then`; it runs before `ctx.done()`:

```ts
endOnClose<State>("pull_request", {
  then: async (ctx) => {
    if (ctx.state.fixupTask) await ctx.tasks.cancel({ task_id: ctx.state.fixupTask });
  },
}),
```

`endOnClose("issues")` does the same for an issue's workflow instance, keyed with `issueKeys.issues` (`issue:{repository.id}#{issue.number}`). Pass `key` when yours is keyed differently. Its subscription id is `github.pull_request:closed:end` (or `github.issues:closed:end`), so a `closed` subscription of your own can sit beside it.

## Staying alive when idle

A workflow instance that never ends is ended after it has been idle for its idle expiry: nothing pending, no wait, no timer, from its last delivery. Set `idleExpiry` on the type to change the period, and handle `on.idle` to decide at the end:

```ts
workflowInstance<State>({
  type: "repository",
  idleExpiry: "90d",
  on: [
    …,
    on.idle<State>((ctx) => {
      if (ctx.state.openPullRequests > 0) ctx.timer("check", { after: "30d" });   // keep it: a timer means it isn't idle
    }),
    on.timer<State>("check", async (ctx) => { … }),
  ],
}),
```

Without a wait or a timer, the workflow instance is done when `on.idle` returns, and state it changed is still saved. Without `on.idle` it just ends. Don't keep workflow instances alive by habit: each extension has a ceiling on live workflow instances (10,000 by default), and at the ceiling new ones are refused.

## Changing the state's shape

Raise `stateVersion` and give each workflow instance a `migrate`:

```ts
extension({ name: "review-loop", stateVersion: 2, … workflowInstances: [workflowInstance<StateV2>({ …, migrate: (old: StateV1, from) => ({ ...old, ci: {} }) })] })
```

Each workflow instance is migrated at its next delivery. A worker of an older version refuses state from a newer one, so a rollback parks rather than corrupts.

## When something can't go on

Throw. The delivery is retried, then the workflow instance parks and owners are told, with the error. Don't catch and continue with a guess: a workflow that skipped a step silently is worse than one that stopped.
