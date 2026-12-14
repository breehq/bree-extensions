import assert from "node:assert/strict";
import { test } from "node:test";
import { workflowInstance, extension, on } from "@breehq/extension";
import { events, testExtension } from "@breehq/extension/testing";
import {
  actorLogin,
  endOnClose,
  isIssuesEvent,
  issueKey,
  issueKeys,
  branchKey,
  causedByAutomation,
  causedBySelf,
  headSha,
  isBot,
  isCheckSuiteEvent,
  isFromFork,
  isMerged,
  isPullRequestEvent,
  isPullRequestReviewEvent,
  onPullRequest,
  paths,
  payload,
  prAuthor,
  prKey,
  prKeys,
  prNumbers,
  prOf,
  repoKey,
  repositoryPath,
  reviewBody,
  type CheckRunEvent,
  type CheckSuiteEvent,
  type IssuesEvent,
  type PullRequestEvent,
} from "../src/index.js";

test("guards narrow by type and action", () => {
  const e = events.github("pull_request", "opened");
  assert.equal(isPullRequestEvent(e), true);
  assert.equal(isPullRequestEvent(e, "opened", "reopened"), true);
  assert.equal(isPullRequestEvent(e, "closed"), false);
  assert.equal(isPullRequestReviewEvent(e), false);
  if (isPullRequestEvent(e)) assert.equal(e.payload.pull_request.head.ref, "rate-limit");
  assert.equal(payload(e, "pull_request").number, 42);
  assert.throws(() => payload(e, "push"), /expected a github push event/);
});

test("keys use stable repository ids", () => {
  assert.equal(prKey(123456, 42), "pr:123456#42");
  assert.equal(repoKey("123456"), "repo:123456");
  assert.equal(branchKey(1, "refs/heads/main"), "branch:1:main");
});

test("every prKeys template yields prKey for its event type", () => {
  const ext = extension({
    name: "keys",
    permissions: {},
    workflowInstances: [
      workflowInstance({
        type: "pr",
        on: [
          on.github("pull_request", { key: prKeys.pull_request, start: true }, () => {}),
          on.github("pull_request_review", { key: prKeys.pull_request_review }, () => {}),
          on.github("check_suite", { key: prKeys.check_suite }, () => {}),
          on.github("check_run", { key: prKeys.check_run }, () => {}),
          on.github("issue_comment", { key: prKeys.issue_comment, where: onPullRequest }, () => {}),
        ],
      }),
    ],
  });
  const t = testExtension(ext);
  const want = prKey(123456, 42);
  for (const [type, action] of [
    ["pull_request", "opened"],
    ["pull_request_review", "submitted"],
    ["check_suite", "completed"],
    ["check_run", "completed"],
    ["issue_comment", "created"],
  ] as const) {
    assert.deepEqual(t.route(events.github(type, action)).map((r) => r.keys), [[want]], type);
  }
  const plainIssue = events.github("issue_comment", "created", { issue: { pull_request: null } });
  assert.deepEqual(t.route(plainIssue), [], "a comment on an issue isn't a pull request's");
});

test("prNumbers reads check suites and runs, ignoring other repositories", () => {
  const e = events.github<CheckSuiteEvent>("check_suite", "completed", {
    check_suite: {
      pull_requests: [
        { number: 42, head: { ref: "a", sha: "1", repo: { id: 123456 } }, base: { ref: "main", sha: "2", repo: { id: 123456 } } },
        { number: 7, head: { ref: "b", sha: "1", repo: { id: 999 } }, base: { ref: "main", sha: "2", repo: { id: 999 } } },
      ],
    },
  });
  assert.equal(isCheckSuiteEvent(e, "completed"), true);
  assert.deepEqual(prNumbers(e), [42]);
  assert.deepEqual(prNumbers(events.github<CheckRunEvent>("check_run", "completed")), [42]);
  assert.deepEqual(prNumbers(events.github<CheckSuiteEvent>("check_suite", "completed", { check_suite: { pull_requests: [] } })), []);
});

test("accessors", () => {
  const opened = events.github<PullRequestEvent>("pull_request", "opened");
  assert.equal(headSha(opened), "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0");
  assert.equal(headSha(events.github("push", null)), "b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1");
  assert.equal(headSha(events.github("check_suite", "completed")), "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0");
  assert.equal(prAuthor(opened), "ada");
  assert.equal(prAuthor(events.github("issue_comment", "created")), "ada");
  assert.deepEqual(prOf(events.github("pull_request_review", "submitted")), { repositoryId: 123456, repository: "acme/api", number: 42, key: "pr:123456#42" });
  assert.equal(prOf(events.github("push", null)), undefined);
  assert.equal(repositoryPath(opened), "acme/api");
  assert.equal(isMerged(events.github<PullRequestEvent>("pull_request", "closed")), true);
  assert.equal(isMerged(events.github<PullRequestEvent>("pull_request", "closed", { pull_request: { merged: false } })), false);
  assert.equal(isBot("github-actions[bot]"), true);
  assert.equal(isBot({ login: "ada", id: 1, type: "User" }), false);
  assert.equal(isFromFork(opened.payload.pull_request), false);
  assert.equal(actorLogin(opened), "ada");
});

test("causation helpers", () => {
  const mine = events.github("pull_request", "synchronize", {}, { causation: { extension: "review-loop" } });
  assert.equal(causedBySelf(mine, "review-loop"), true);
  assert.equal(causedBySelf(mine, "other"), false);
  assert.equal(causedByAutomation(mine), true);
  assert.equal(causedByAutomation(events.github("pull_request", "synchronize")), false);
});

test("paths and review bodies", () => {
  assert.equal(paths.pullReviews("acme/api", 42), "/repos/acme/api/pulls/42/reviews");
  assert.equal(paths.checkRuns("acme/api", "abc"), "/repos/acme/api/commits/abc/check-runs");
  assert.deepEqual(reviewBody("REQUEST_CHANGES", "two problems", [{ path: "a.ex", line: 3, body: "x" }], "abc"), {
    event: "REQUEST_CHANGES",
    body: "two problems",
    comments: [{ path: "a.ex", line: 3, side: "RIGHT", body: "x" }],
    commit_id: "abc",
  });
});

const issue = (action: string) =>
  events.github<IssuesEvent>("issues", action, {
    action,
    issue: { id: 9, number: 7, title: "Flaky test", body: null, state: action === "closed" ? "closed" : "open", user: { login: "ada", id: 1, type: "User" }, labels: [] },
    repository: { id: 123456, full_name: "acme/api", name: "api", owner: { login: "acme" } },
    sender: { login: "ada", id: 1, type: "User" },
  });

test("issue keys and the issues guard", () => {
  assert.equal(issueKey(123456, 7), "issue:123456#7");
  const t = testExtension(
    extension({
      name: "keys-test",
      permissions: {},
      workflowInstances: [workflowInstance({ type: "issue", on: [on.github("issues", { key: issueKeys.issues, start: true }, () => {})] })],
    }),
  );
  assert.deepEqual(t.route(issue("opened"))[0]!.keys, [issueKey(123456, 7)]);
  assert.equal(isIssuesEvent(issue("closed"), "closed"), true);
  assert.equal(isIssuesEvent(events.github("pull_request", "closed")), false);
});

type Counted = { n: number; last?: string };

const lifecycle = extension({
  name: "lifecycle-test",
  permissions: {},
  workflowInstances: [
    workflowInstance<Counted>({
      type: "pull_request",
      initial: () => ({ n: 0 }),
      on: [
        on.github<PullRequestEvent, Counted>("pull_request", { actions: ["opened"], key: prKeys.pull_request, start: true }, (ctx) => {
          ctx.state.n += 1;
        }),
        on.github<PullRequestEvent, Counted>("pull_request", { actions: ["closed"], key: prKeys.pull_request }, (ctx) => {
          ctx.state.last = "mine";
        }),
        endOnClose<Counted>("pull_request"),
      ],
    }),
    workflowInstance<Counted>({
      type: "issue",
      initial: () => ({ n: 0 }),
      on: [
        on.github<IssuesEvent, Counted>("issues", { actions: ["opened"], key: issueKeys.issues, start: true }, (ctx) => {
          ctx.state.n += 1;
        }),
        endOnClose<Counted>("issues", {
          then: async (ctx) => {
            ctx.state.last = ctx.event.payload.issue.title;
            await ctx.log.info("closed");
          },
        }),
      ],
    }),
  ],
});

test("endOnClose is a continuation on closed with its own subscription id", () => {
  const [pr, iss] = lifecycle.describe().workflow_instances;
  assert.deepEqual(pr!.subscriptions.at(-1), {
    id: "github.pull_request:closed:end",
    source: "github",
    type: "pull_request",
    actions: ["closed"],
    key: "pr:{repository.id}#{pull_request.number}",
  });
  assert.equal(pr!.subscriptions[1]!.id, "github.pull_request:closed", "a closed subscription of your own keeps its derived id");
  assert.deepEqual(iss!.subscriptions.at(-1), {
    id: "github.issues:closed:end",
    source: "github",
    type: "issues",
    actions: ["closed"],
    key: "issue:{repository.id}#{issue.number}",
  });
  const custom = endOnClose("pull_request", { key: "branch:{repository.id}:{pull_request.head.ref}" });
  assert.equal(custom.kind === "subscription" && custom.options.key, "branch:{repository.id}:{pull_request.head.ref}");
  assert.throws(() => endOnClose("push" as never), /endOnClose: "pull_request" or "issues"/);
});

test("endOnClose ends the pull request's workflow instance, merged or not", async () => {
  const t = testExtension(lifecycle);
  for (const merged of [true, false]) {
    const pr = t.instance<Counted>("pull_request", prKey(123456, 42));
    await pr.deliver(events.github("pull_request", "opened"));
    const r = await pr.deliver(events.github("pull_request", "closed", { pull_request: { merged } }), { subscription: "github.pull_request:closed:end" });
    assert.equal(r.result.done, true);
    assert.equal(pr.finished, true);
    assert.deepEqual(r.calls, []);
  }
  assert.deepEqual(t.route(events.github("pull_request", "closed")).map((r) => [r.subscription, r.start]), [
    ["github.pull_request:closed", false],
    ["github.pull_request:closed:end", false],
  ]);
});

test("endOnClose runs then before ending an issue's workflow instance", async () => {
  const t = testExtension(lifecycle);
  const it = t.instance<Counted>("issue", issueKey(123456, 7));
  await it.deliver(issue("opened"));
  const r = await it.deliver(issue("closed"));
  assert.equal(r.result.done, true);
  assert.deepEqual(r.state, { n: 1, last: "Flaky test" });
  assert.deepEqual(r.calls.map((c) => c.action), ["log"]);
  assert.deepEqual(t.route(issue("reopened")), []);
});
