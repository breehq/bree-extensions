# AGENTS.md

This repository holds the organization's Bree extensions: TypeScript programs that react to events from GitHub, Slack, Bree itself and other systems, and act through Bree. Each directory under `extensions/` is one extension. A merge to the default branch deploys it, once an owner approves the permissions it asks for.

## Read first

The SDK's documentation ships with it, written for you:

- `node_modules/@bree/extension/docs/README.md`: what an extension is and how to think about one. Read it before writing code.
- `docs/api.md` (every `ctx` method), `docs/conditions.md`, `docs/events.md`, `docs/permissions.md`, `docs/testing.md`, `docs/cookbook.md`.
- `node_modules/@bree/extension/fixtures/github/`: recorded webhook payloads.

Bree's platform tools also list the event types this organization receives, fetch redacted samples of recent events, and show installed extensions, their deliveries, parked actors and logs. Use real samples as test events when you can.

## Make an extension

1. Copy `extensions/review-reminder` to `extensions/<name>`; set `name` in its `package.json` and in `extension({ name })`. Names are lowercase with dashes.
2. Write `src/index.ts`. Its default export is `extension({...})`.
3. Write tests in `test/` with `@bree/extension/testing`: one per branch of each handler, and `assertDeterministic` on every handler.
4. `npm install` at the root (commit `package-lock.json`), then `npm test`.
5. `npx bree-extension describe extensions/<name>/dist/src/index.js` prints the manifest: check the subscriptions and permissions are what you mean.
6. Open a pull request. Say what the extension does, what it would have done on the events you tested with (paste the dry-run calls), and which permissions it asks for and why.

## Rules

- **Handlers are deterministic.** The same event and state must make the same calls in the same order: Bree replays them from a journal when it retries. Use `ctx.now()`, never `Date.now()`, `new Date()` or `Math.random()`.
- **Declare the least you need.** Every permission is shown to an owner who must approve it; anything undeclared is refused.
- **Guard against loops.** Ignore events your own extension caused (`notCausedBySelf`) unless you mean to react to them.
- **Keep state small** (256 KiB at most) and JSON. Raise `stateVersion` and write `migrate` when its shape changes.
- **No secrets in code.** Name organization secrets in `permissions.secrets`; Bree injects them.
- **No network in tests.** Script every action's answer; the defaults are empty successes.
- Dependencies install with scripts disabled. Prefer none beyond `@bree/extension` and `@bree/github`.
