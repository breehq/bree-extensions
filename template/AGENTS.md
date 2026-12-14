# AGENTS.md

This repository holds the organization's Bree extensions: TypeScript programs that react to events from GitHub, Slack, Bree itself and other systems, and act through Bree. Each directory under `extensions/` is one extension, named after it. A merge to the default branch deploys it: Bree builds the repository with `.bree/environments/extensions.yml` and runs each extension in a sandbox of its own. A new extension, or one that asks for more, goes live once an owner approves it; an upgrade that asks for nothing new goes live when a member pushed or merged it. Only extensions whose own directory changed get a new version; a change to the root `package.json`, `package-lock.json` or `tsconfig*.json` upgrades all of them. Keep code an extension needs inside its own directory, or in a package the lockfile pins.

## Read first

The SDK's documentation ships with it, written for you:

- `node_modules/@breehq/extension/docs/README.md`: what an extension is and how to think about one. Read it before writing code.
- `docs/api.md` (every `ctx` method), `docs/conditions.md`, `docs/events.md`, `docs/permissions.md`, `docs/testing.md`, `docs/cookbook.md`.
- `node_modules/@breehq/extension/fixtures/github/`: recorded webhook payloads.

Bree's platform tools also list the event types this organization receives, fetch redacted samples of recent events, and show installed extensions, their deliveries, parked workflow instances and logs. Use real samples as test events when you can.

## Make an extension

1. Copy `extensions/review-reminder` to `extensions/<name>`; set `name` in its `package.json` and in `extension({ name })`. Names are lowercase with dashes, and the directory's name must be the extension's.
2. Write `src/index.ts`. Its default export is `extension({...})`.
3. Write tests in `test/` with `@breehq/extension/testing`: one per branch of each handler, and `assertDeterministic` on every handler.
4. `npm install` at the root (commit `package-lock.json`), then `npm test`.
5. `npx bree-extension describe extensions/<name>/dist/src/index.js` prints the manifest: check the subscriptions and permissions are what you mean.
6. Open a pull request. Say what the extension does, what it would have done on the events you tested with (paste the dry-run calls), and which permissions it asks for and why.

## Rules

- **Handlers are deterministic.** The same event and state must make the same calls in the same order: Bree replays them from a journal when it retries. Use `ctx.now()`, never `Date.now()`, `new Date()` or `Math.random()`.
- **Declare the least you need.** Every permission is shown to an owner who must approve it; anything undeclared is refused.
- **Guard against loops.** Ignore events your own extension caused (`notCausedBySelf`) unless you mean to react to them.
- **End what you start.** Call `ctx.done()` when a workflow instance's work is over; for one per pull request or issue, `endOnClose("pull_request")` from `@breehq/github` ends it on close. One left idle is ended after the organization's idle expiry (30 days unless an owner changed it), or the type's own `idleExpiry`.
- **Keep state small** (256 KiB at most) and JSON. Raise `stateVersion` and write `migrate` when its shape changes.
- **No secrets in code.** Name organization secrets in `permissions.secrets`; Bree injects them.
- **No network in tests.** Script every action's answer; the defaults are empty successes.
- Dependencies install with scripts disabled. Prefer none beyond `@breehq/extension` and `@breehq/github`.
- Leave `.bree/environments/extensions.yml` alone unless the build needs to change: its `extension-worker` service is how Bree runs the extensions.
