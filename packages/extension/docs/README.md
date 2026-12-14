# Bree extensions

An extension is a TypeScript program that reacts to events and acts through Bree. It's how an organization programs its own workflow: how pull requests are reviewed, who gets nudged, what starts work by itself. You write it with `@breehq/extension`, test it with dry runs, and propose it as a pull request to the organization's extensions repository. An owner approves the permissions it asks for, and Bree runs it in a sandbox.

```ts
import { workflowInstance, extension, notCausedBySelf, on } from "@breehq/extension";
import { prKeys, type PullRequestEvent } from "@breehq/github";

export default extension({
  name: "new-pr-announcer",
  permissions: { repositories: ["acme/api"], slack: { post: ["C0123456789"] } },
  workflowInstances: [
    workflowInstance({
      type: "pull_request",
      on: [
        on.github<PullRequestEvent>(
          "pull_request",
          { actions: ["opened"], where: notCausedBySelf, key: prKeys.pull_request, start: true },
          async (ctx) => {
            const pr = ctx.event.payload.pull_request;
            await ctx.slack.post({ channel: "C0123456789", text: `New: ${pr.title} by ${pr.user.login}` });
            ctx.done();
          },
        ),
      ],
    }),
  ],
});
```

## The mental model

**Events are raw.** An event's `payload` is exactly what the source sent: a GitHub webhook body, a connector's request body. Bree wraps it in an envelope it vouches for: `source`, `type`, `action`, `received_at`, the `resources` it concerns (the repository, the Slack channel) and its `causation` (who or what caused it: a member, a non-member, Bree, an extension). Domain meaning lives in libraries such as `@breehq/github`. See [events.md](events.md).

**Subscriptions are data.** `on.github(...)`, `on.bree(...)` and the others compile, when Bree calls `describe`, to a manifest the core matches by itself: a source, a type, actions, and `where` conditions (equals, in, prefix, exists, contains, not) over the payload and the envelope. There's no expression language; anything finer is your handler's job. See [conditions.md](conditions.md).

**State lives in workflow instances.** Each subscription names a **key template**, such as `pr:{repository.id}#{pull_request.number}`. Every event that yields the same key goes to the same workflow instance: one workflow instance per pull request, per incident, per Linear issue. A workflow instance has its own JSON state (256 KiB at most), sees one event at a time, in order, and lives until it calls `ctx.done()` or has been idle for its idle expiry (30 days by default; see [api.md](api.md#ending-and-retention)). Workflow instances are records in the core, not processes: your worker is called once per delivery and holds nothing between calls.

**Starters and continuations.** A subscription with `start: true` may create its workflow instance; one without only reaches a workflow instance that already exists. A starter for an existing workflow instance is delivered as a continuation. A new workflow instance's first handler may `ctx.decline()` it. By default a starter only fires for events caused by members of the organization (`non_members: true` opts in).

**Waits and timers wake a workflow instance later.** `ctx.wait({ name, source, type, match, after })` is a one-shot subscription for this workflow instance, correlated by equality (`match: { "check_suite.head_sha": sha }`), matched from the event being handled onward so nothing that arrives during the handler is missed. If its deadline passes first, `on.waitExpired(name)` runs instead. `ctx.timer(name, { after: "2d" })` fires `on.timer(name)`. Setting either again with the same name replaces it. An `agents.run` answers through `on.agentRun(name)`, a task it started reports through `on.task("started" | "pull_request_opened" | "ended")`, and a click on a button it posted arrives at `on.interaction`.

**Effects are journaled, so handlers must be deterministic.** Everything a handler does is a call to the core: post in Slack, start a task, call GitHub's API. Calls that change something are numbered in order (`bree-call-seq`) and journaled. Delivery is at least once: when a delivery fails and is retried, the core answers each effect from the journal instead of doing it again, and refuses a call that differs from the one journaled at that position (`nondeterministic`). So the same event and state must make the same calls in the same order:

- use `ctx.now()` (the event's `received_at`), never `Date.now()`, `new Date()` or `Math.random()`;
- derive ids from the event and state;
- await calls one at a time when their order matters.

`assertDeterministic` in the testing module replays a delivery from its journal to check this. See [testing.md](testing.md).

**Idempotency.** Bree's own effects (tasks, Slack, emits, activity) happen exactly once however often a handler is retried. Effects on other systems (a GitHub review) are journaled as pending before they're sent: if the core stopped between sending and recording, the retry gets `unknown_outcome` and should read the current state instead of guessing.

**Failures park the workflow instance.** A handler that throws fails its delivery (HTTP 500), and the core retries it with backoff, 8 attempts over 20 to 30 minutes. Then the workflow instance is **parked**: later events queue behind it and owners are told. Nothing skips an event silently. Throw when something is wrong; don't swallow it to keep going. An action error is an `ActionError` with a `code` you can catch (`not_found`, `conflict`, ...). `stale` means the workflow instance's lease moved on: the worker stops the handler and nothing it does after counts.

**Tools let agents report back.** `tool({ name, input, workflowInstance, handler })` defines a tool, offered to agents as `<extension>__<tool>`. A tool with a `workflowInstance` type is provenance-scoped: only agents this extension started (its tasks and `agents.run` agents) get it, and it runs against the calling workflow instance's state. It's how a fixup task says what it fixed.

**Permissions are declared, approved and enforced.** `permissions` names everything the extension may do, in a fixed vocabulary. An owner approves exactly that; anything undeclared is refused by the core. See [permissions.md](permissions.md).

## Where things are

- [api.md](api.md): `extension`, `workflowInstance`, `on.*`, every `ctx` method and option.
- [conditions.md](conditions.md): `where`, key templates and match paths.
- [events.md](events.md): the envelope, the sources, and Bree's own events.
- [permissions.md](permissions.md): the vocabulary and what an owner sees.
- [testing.md](testing.md): dry runs with no network.
- [cookbook.md](cookbook.md): patterns that come up again and again.
- `fixtures/github/`: recorded GitHub webhook payloads.

## Commands

- `bree-extension describe dist/src/index.js`: print the manifest.
- `bree-extension test`: build with `tsc` and run `node --test`.
- `bree-extension serve dist/src/index.js`: run the worker locally (`BREE_WORKER_SECRET`, at least 32 bytes, is generated and printed when unset; `PORT` defaults to 8080).
- `bree-extension host --root .`: serve every extension under `extensions/` on localhost, as Bree runs them. With `BREE_EXTENSION=<name>` it loads that one alone.

## How Bree runs your extensions

Your organization keeps its extensions in one repository that an owner names (`bree extensions hosting set <repository>`). Its `.bree/environments/extensions.yml` builds them and defines the `extension-worker` service, which runs `bree-extension host`. A merge to the default branch builds it, and Bree then:

1. lists and describes the extensions in a throwaway sandbox of the build, with no network;
2. records a version of each extension whose code or manifest changed, and starts a worker for it: a sandbox of its own, forked from the build, running that extension alone (`BREE_EXTENSION`), able to reach only Bree;
3. puts the version live once its worker is ready, if it upgrades a live version, asks for nothing that version wasn't approved for, and a member pushed or merged it. An install, a new permission, or a push by a bot, an agent or someone outside the organization waits for an owner's approval.

An extension removed from the repository is paused. Idle workers are suspended; the next delivery wakes them. Name each extension's directory after it: `extensions/<name>`.
