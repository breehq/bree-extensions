# bree-extensions

Extensions are how a company programs [Bree](https://github.com/breehq/bree), its team's AI agent: TypeScript programs that react to events from GitHub, Slack, Linear or any system with a webhook, keep durable state per pull request or incident, start agents and tasks, and give those agents tools. An owner approves what each extension may do; Bree builds it from the company's extensions repository, runs it in a sandbox and enforces its permissions on every call.

This repository holds the SDK, the reference extensions and the template for that repository.

## What's here

| Path | What |
|---|---|
| [`packages/extension`](packages/extension) | `@breehq/extension`: defining extensions, the worker, dry runs for tests and the `bree-extension` CLI (`describe`, `serve`, `host`) |
| [`packages/github`](packages/github) | `@breehq/github`: types, guards and key helpers over raw GitHub webhook payloads |
| [`reference/`](reference) | Complete extensions for Bree's golden workflows: review loop, Linear issue to pull request, incident, upkeep, support and project. The core's golden tests run them |
| [`template/`](template) | The starting point for a company's extensions repository, with an example extension and the environment Bree builds it in |

## Start here

- [The SDK guide](packages/extension/docs/README.md): the mental model, with links to the API, events, conditions, permissions, cookbook and testing docs.
- [`reference/review-loop`](reference/review-loop/src/index.ts): the most complete extension. An agent reviews a pull request, a task fixes what it found, CI runs, and a person is pulled in when it doesn't settle.
- [`template/`](template): copy it to start your own extensions repository.

The wire contract between the core and a worker is [extension-protocol.md](https://github.com/breehq/bree/blob/main/docs/extension-protocol.md), and the design is [ADR 0030](https://github.com/breehq/bree/blob/main/docs/decisions/0030-extensions.md).

## Examples from elsewhere

Extensions kept in their own repositories, not maintained here.

- [natevick/bree-multi-model-review](https://github.com/natevick/bree-multi-model-review): several AI reviewers read a pull request, their findings are checked, and one GitHub review is posted; a person approves from Slack. `npx bree-multi-model-review init` adds it to an organization's extensions repository.

## Develop

Node 22.

```sh
npm ci
npm test        # builds every workspace, then runs node --test; no network
```

The SDK is on npm as [`@breehq/extension`](https://www.npmjs.com/package/@breehq/extension) and [`@breehq/github`](https://www.npmjs.com/package/@breehq/github). A release is a `v*` tag matching both packages' versions. The release workflow stages them on npm through trusted publishing, and a maintainer approves the release on npmjs.com with 2FA. [CHANGELOG.md](CHANGELOG.md) lists what changed in each release.
