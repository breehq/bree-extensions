import assert from "node:assert/strict";
import { test } from "node:test";
import { workflowInstance, extension, on } from "@breehq/extension";
import { events, testExtension } from "@breehq/extension/testing";
import {
  actorLogin,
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
