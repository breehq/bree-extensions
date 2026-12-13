# AGENTS.md: bree-extensions

The TypeScript SDK for Bree extensions, the libraries over it, the reference extensions and the template for an organization's extensions repository.

## Read first

This repo is one project of Bree. The rules that apply to every Bree repo are in the home repo:

- `../AGENTS.md` when this repo is checked out inside the home repo, or [breehq/bree/AGENTS.md](https://github.com/breehq/bree/blob/main/AGENTS.md)
- [docs/extension-protocol.md](https://github.com/breehq/bree/blob/main/docs/extension-protocol.md): the wire contract this SDK implements
- [docs/decisions/0030-extensions.md](https://github.com/breehq/bree/blob/main/docs/decisions/0030-extensions.md) and [docs/golden-workflows.md](https://github.com/breehq/bree/blob/main/docs/golden-workflows.md)

## Layout

- `packages/extension` → `@breehq/extension`: definitions, the worker (`/worker`), dry runs (`/testing`), the `bree-extension` CLI, the docs agents read (`docs/`) and recorded GitHub payloads (`fixtures/`).
- `packages/github` → `@breehq/github`: types, guards, keys and accessors over raw GitHub webhook payloads.
- `reference/*`: the golden workflows written with the SDK (`review-loop` 1, `linear-to-pr` 2, `incident` 3, `upkeep` 4, `support` 5, `project` 6); the core's golden tests run them. Each README lists the calls it makes.
- `template/`: the starter extensions repository, with `review-reminder` as its example.
- `NOTES.md`: where the SDK interprets the protocol, and what's open.

## Working here

- `npm ci && npm run build && npm test`. Node 22, ESM, `node --test`; no network in tests.
- Runtime dependencies: none. Dev dependencies: `typescript` and `@types/node`.
- The protocol doc is the contract. When the SDK has to interpret it, add a bullet to `NOTES.md`.
- Keep `packages/extension/docs` accurate in the same commit as the behavior: agents write extensions from it.
- `describe()` stays pure and deterministic; handlers' journaled calls stay numbered exactly as the protocol says.
