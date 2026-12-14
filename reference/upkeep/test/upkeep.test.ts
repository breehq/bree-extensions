import assert from "node:assert/strict";
import { test } from "node:test";
import { events, fail, testExtension } from "@breehq/extension/testing";
import ext, { INSTRUCTIONS, MAX_SPLITS, type RepoState } from "../src/index.js";

const t = testExtension(ext);
const MONDAY = "2026-12-14T09:00:00.000Z";
const repoGet = { "github.request": { status: 200, headers: {}, body: { id: 123456, full_name: "acme/api" } } };
const failedCi = (sha = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0") =>
  events.github("check_suite", "completed", { check_suite: { conclusion: "failure", head_sha: sha } });

async function working() {
  const a = t.instance<RepoState>("repo_upkeep", "repo:acme/api");
  await a.emitted({ repository: "acme/api", week: "2026-12-14" }, { type: "upkeep", key: "upkeep" });
  return a;
}

async function inReview() {
  const a = await working();
  await a.task("pull_request_opened", { number: 42, url: "https://github.com/acme/api/pull/42" }, { responses: repoGet });
  return a;
}

test("the manifest has a weekly UTC schedule for the upkeep workflow instance", () => {
  assert.deepEqual(t.describe().schedules, [{ id: "weekly", cron: "0 9 * * 1", timezone: "UTC", workflow_instance_type: "upkeep", key: "upkeep" }]);
  assert.deepEqual(t.describe().permissions.tasks, { start: true, max_concurrent: 1 });
});

test("each Monday's tick fans out to one workflow instance per repository, in a fixed order", async () => {
  const r = await t.deliver({ event: events.schedule("weekly", { at: MONDAY }) });
  assert.equal(r.request.delivery.subscription, "schedule:weekly");
  assert.deepEqual(
    r.effects.map((c) => [c.action, c.seq, c.args]),
    [
      ["workflow_instances.emit", 1, { type: "repo_upkeep", key: "repo:acme/api", payload: { repository: "acme/api", week: "2026-12-14" }, create: true }],
      ["workflow_instances.emit", 2, { type: "repo_upkeep", key: "repo:acme/web", payload: { repository: "acme/web", week: "2026-12-14" }, create: true }],
    ],
  );
  assert.deepEqual(r.state, { ticks: 1 });
});

test("a repository's workflow instance starts an Update dependencies task", async () => {
  const a = await working();
  const start = a.history[0]!.effects[0]!;
  assert.deepEqual(start.args, { repository: "acme/api", title: "Update dependencies", instructions: INSTRUCTIONS });
  assert.equal(a.state!.phase, "working");
  assert.equal(a.state!.task, "task-1");
});

test("at the task budget it retries after retry_after", async () => {
  const a = t.instance<RepoState>("repo_upkeep", "repo:acme/web");
  await a.emitted({ repository: "acme/web", week: "2026-12-14" }, { type: "upkeep", key: "upkeep" }, { responses: { "tasks.start": fail("limited", "1 task running", { retryAfter: 900 }) } });
  assert.equal(a.state!.phase, "starting");
  assert.equal(a.timers.get("retry")!.at, "2026-12-11T09:15:00.000Z");
  const r = await a.fire("retry");
  assert.deepEqual(r.effects.map((c) => c.action), ["tasks.start"]);
  assert.equal(a.state!.phase, "working");
});

test("a week whose update is still open is skipped", async () => {
  const a = await inReview();
  const r = await a.emitted({ repository: "acme/api", week: "2026-12-21" }, { type: "upkeep", key: "upkeep" });
  assert.deepEqual(r.calls.map((c) => c.action), ["log"]);
  assert.equal(a.state!.week, "2026-12-14");
});

test("the task's pull request is claimed by its id-based key", async () => {
  const a = await inReview();
  const r = a.history.at(-1)!;
  assert.deepEqual(r.calls.map((c) => [c.action, c.args]), [
    ["github.request", { path: "/repos/acme/api", method: "GET" }],
    ["keys.claim", { key: "pr:123456#42" }],
  ]);
  assert.deepEqual(a.state!.pr, { number: 42, url: "https://github.com/acme/api/pull/42", repositoryId: 123456 });
  assert.equal(a.state!.phase, "in_review");
});

test("the task ending idle records its pull request", async () => {
  const a = await inReview();
  const r = await a.task("ended", { status: "idle", pull_request: 42, pull_request_url: "https://github.com/acme/api/pull/42" });
  assert.deepEqual(r.effects.map((c) => c.action), ["activity.publish"]);
  assert.equal(r.effects[0]!.args.text, "Dependency update for acme/api: https://github.com/acme/api/pull/42 (idle).");
  assert.equal(a.state!.phase, "in_review");
});

test("a task that ends without a pull request frees the repository for next week", async () => {
  const a = await working();
  await a.task("ended", { status: "failed" });
  assert.equal(a.state!.phase, "idle");
  assert.equal(a.state!.task, undefined);
});

test("failing CI on its pull request asks the task to split, up to a limit", async () => {
  const a = await inReview();
  await a.deliver(events.github("pull_request", "synchronize"));
  const head = a.state!.pr!.headSha!;
  assert.deepEqual(await a.deliver(failedCi("0000000000000000000000000000000000000000")).then((r) => r.calls), [], "CI for an older commit is ignored");
  for (let i = 1; i <= MAX_SPLITS; i++) {
    const r = await a.deliver(failedCi(head));
    assert.deepEqual(r.effects.map((c) => c.action), ["tasks.message"]);
    assert.equal(r.effects[0]!.args.task_id, "task-1");
    assert.match(String(r.effects[0]!.args.text), /^CI concluded failure on b2c3d4e\. Split the pull request/);
  }
  const r = await a.deliver(failedCi(head));
  assert.deepEqual(r.effects.map((c) => c.action), ["activity.publish"]);
  assert.match(String(r.effects[0]!.args.text), /after 2 splits; leaving it to people/);
});

test("passing CI doesn't route", () => {
  assert.deepEqual(t.route(events.github("check_suite", "completed")), []);
});

test("merging or closing the pull request ends the workflow instance", async () => {
  const a = await inReview();
  const r = await a.deliver(events.github("pull_request", "closed"));
  assert.equal(r.effects[0]!.args.text, "Dependency update for acme/api merged.");
  assert.equal(r.result.done, true);
  const b = await inReview();
  const c = await b.deliver(events.github("pull_request", "closed", { pull_request: { merged: false } }));
  assert.equal(c.effects[0]!.args.text, "Dependency update for acme/api closed.");
});

test("deterministic", async () => {
  const a = await inReview();
  await t.assertDeterministic({ event: events.schedule("weekly", { at: MONDAY }) });
  await t.assertDeterministic({ event: events.emitted({ repository: "acme/web", week: "2026-12-14" }, { type: "upkeep", key: "upkeep" }), kind: "emitted", instance: { type: "repo_upkeep", key: "repo:acme/web" } });
  await t.assertDeterministic({ event: failedCi(), instance: { type: "repo_upkeep", key: "pr:123456#42", state: a.state! } });
  await t.assertDeterministic({ event: events.task("pull_request_opened", { id: "task-1", number: 42 }), kind: "task", instance: { type: "repo_upkeep", key: "repo:acme/api", state: { ...a.state!, pr: undefined } }, responses: repoGet });
});
