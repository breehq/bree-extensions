# Conditions, keys and paths

Subscriptions and waits are data the core matches without running your code. This is the whole language.

## Paths

- A dotted path into the payload: `pull_request.head.sha`.
- A path starting with `$` goes into the envelope: `$causation.principal.kind`, `$resources.repository.path`, `$causation.extension`, `$connector`.
- `[]` means "any element" of an array: `pull_request.labels[].name`.
- A number segment indexes an array: `commits.0.id`.

## `where`

An object of path → condition. **All** must hold.

| Condition | Holds when | Helper |
|---|---|---|
| a scalar (`"x"`, `42`, `true`, `null`) | the value equals it | |
| `{ "in": [a, b] }` | the value equals one of them | `is.in(a, b)` |
| `{ "prefix": "refs/heads/" }` | the value is a string starting with it | `is.prefix(s)` |
| `{ "exists": true }` | the value is present and not null | `is.exists()` |
| `{ "exists": false }` | the value is missing or null | `is.missing()` |
| `{ "contains": x }` | the value is an array containing `x`; with a `[]` path, any element equals `x` | `is.contains(x)` |
| `{ "not": condition }` | the condition doesn't hold | `is.not(c)` |

- Through a `[]` path, a condition holds when it holds for **any** element.
- A scalar against a missing path doesn't hold; `{ "not": … }` against a missing path does. Test presence with `exists`.
- `"$self"` as a value is this extension's name.
- There's nothing else: no ranges, regexes or "or" across paths. Use two subscriptions, or filter in the handler.

```ts
import { is, notCausedBySelf } from "@breehq/extension";

where: {
  "pull_request.draft": false,
  "pull_request.base.ref": is.in("main", "release"),
  "pull_request.labels[].name": is.not(is.contains("wip")),
  "$causation.principal.member": true,
  ...notCausedBySelf,                       // { "$causation.extension": { "not": "$self" } }
}
```

Helpers: `notCausedBySelf` (the loop guard), `causedBySelf` (only events this extension caused, e.g. its task's push) and `byMember` (`$causation.principal.member: true`). `@breehq/github` adds `notDraft`, `merged`, `onPullRequest` (issue comments on pull requests) and `branchPush`.

Invalid conditions throw a `DefinitionError` when the extension is defined, naming the subscription and path.

## Key templates

A key template interpolates `{path}` with the same path rules: `pr:{repository.id}#{pull_request.number}`.

- A path through `[]` yields one key per element: `pr:{repository.id}#{check_suite.pull_requests[].number}` delivers a check suite to every pull request it belongs to.
- A missing value yields no key, and the event isn't delivered for that subscription.
- A template without placeholders is one fixed key (`"upkeep"`): a singleton workflow instance.
- Keys are per extension and workflow instance type.
- Prefer stable ids to names: `repository.id` survives a rename, `full_name` doesn't. `@breehq/github` exports `prKeys` with the right template for each event type, and `prKey(repositoryId, number)` to build the same key in code; `issueKeys` and `issueKey` do the same for issues.

## Wait `match`

A wait's `match` is an object of path → scalar, all of which must be equal. At least one is required: it's how the core finds the waiting workflow instance among thousands. The first path, sorted alphabetically, is the indexed correlation; a single equality is clearest. A wait's `where` takes the conditions above.
