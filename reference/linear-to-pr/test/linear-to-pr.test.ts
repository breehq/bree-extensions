import assert from "node:assert/strict";
import { test } from "node:test";
import { events, fail, testExtension } from "@breehq/extension/testing";
import ext, { DONE_MUTATION, IN_REVIEW_MUTATION, LINEAR_API, type LinearIssueWebhook, type State } from "../src/index.js";

const t = testExtension(ext);
const ISSUE_ID = "8f1c2a4e-1b2c-4d5e-8f90-123456789abc";
const KEY = `linear:${ISSUE_ID}`;

function issue(patch: Partial<LinearIssueWebhook["data"]> = {}, action = "update"): LinearIssueWebhook {
  return {
    action,
    type: "Issue",
    url: `https://linear.app/acme/issue/ENG-123`,
    data: {
      id: ISSUE_ID,
      identifier: "ENG-123",
      title: "Rate limit the public API",
      description: "Add a token bucket per API key.",
      team: { key: "ENG" },
      labels: [{ name: "backend" }, { name: "bree" }],
      ...patch,
    },
  };
}
const linearEvent = (p = issue()) => events.connector("linear", "Issue", p.action, p);

async function started() {
  const a = t.instance<State>("issue", KEY);
  await a.deliver(linearEvent());
  return a;
}

test("the manifest declares the Linear connector and its secrets", () => {
  const m = t.describe();
  assert.deepEqual(m.connectors[0], {
    name: "linear",
    secret: "linear-webhook",
    verify: { algorithm: "sha256", encoding: "hex", header: "linear-signature", prefix: "", signed: "{body}", timestamp_header: null, tolerance_s: 300 },
    delivery_id: { header: "linear-delivery" },
    type: { path: "type" },
    action: { path: "action" },
    max_bytes: 1048576,
  });
  assert.deepEqual(m.workflow_instances[0]!.subscriptions[0]!.where, { $connector: "linear", "data.labels[].name": "bree" });
  assert.deepEqual(m.permissions.secrets, [{ name: "linear-api", hosts: ["api.linear.app"] }, { name: "linear-webhook" }]);
});

test("only issues labeled bree start work", () => {
  assert.equal(t.route(linearEvent()).length, 1);
  assert.deepEqual(t.route(linearEvent(issue({ labels: [{ name: "backend" }] }))), []);
  assert.deepEqual(t.route(events.connector("other", "Issue", "update", issue())), []);
});

test("a labeled issue starts a task in its team's repository", async () => {
  const r = await t.deliver({ event: linearEvent() });
  assert.equal(r.instance.key, KEY);
  assert.deepEqual(r.effects.map((c) => c.action), ["tasks.start"]);
  const args = r.effects[0]!.args;
  assert.equal(args.repository, "acme/api");
  assert.equal(args.title, "ENG-123: Rate limit the public API");
  assert.match(String(args.instructions), /Add a token bucket per API key\./);
  assert.equal(r.state.phase, "working");
  assert.equal(r.state.task, "task-1");
});

test("an issue from an unmapped team is declined", async () => {
  const r = await t.deliver({ event: linearEvent(issue({ team: { key: "OPS" } })) });
  assert.equal(r.result.decline, true);
  assert.deepEqual(r.effects, []);
});

test("later updates to the issue don't start more tasks", async () => {
  const a = await started();
  const r = await a.deliver(linearEvent(issue({ title: "Renamed" })));
  assert.deepEqual(r.calls, []);
});

test("at the task budget it retries after retry_after", async () => {
  const a = t.instance<State>("issue", KEY);
  await a.deliver(linearEvent(), { responses: { "tasks.start": fail("limited", "busy", { retryAfter: 60 }) } });
  assert.equal(a.state!.phase, "starting");
  assert.equal(a.timers.get("retry")!.at, "2026-12-11T09:01:00.000Z");
  const r = await a.fire("retry");
  assert.deepEqual(r.effects.map((c) => c.action), ["tasks.start"]);
  assert.equal(a.state!.phase, "working");
});

test("the task's pull request is claimed and linked on the issue, which moves to In Review", async () => {
  const a = await started();
  const r = await a.task("pull_request_opened", { repository: "acme/api", pull_request: 42, pull_request_url: "https://github.com/acme/api/pull/42", number: 42, url: "https://github.com/acme/api/pull/42" }, {
    responses: { "github.request": { status: 200, headers: {}, body: { id: 123456, full_name: "acme/api" } } },
  });
  assert.deepEqual(
    r.calls.map((c) => [c.action, c.seq]),
    [
      ["github.request", undefined],
      ["keys.claim", 1],
      ["http.request", 2],
    ],
  );
  assert.deepEqual(r.calls[0]!.args, { path: "/repos/acme/api", method: "GET" });
  assert.deepEqual(r.calls[1]!.args, { key: "pr:123456#42" });
  assert.deepEqual(r.calls[2]!.args, {
    method: "POST",
    url: LINEAR_API,
    secret: "linear-api",
    headers: { "content-type": "application/json" },
    body: {
      query: IN_REVIEW_MUTATION,
      variables: { issueId: ISSUE_ID, stateId: "state-eng-in-review", url: "https://github.com/acme/api/pull/42", title: "acme/api#42" },
    },
  });
  assert.deepEqual(a.keys, [KEY, "pr:123456#42"]);
  assert.equal(a.state!.phase, "in_review");
});

test("a GraphQL error from Linear fails the delivery loudly", async () => {
  const a = await started();
  const r = await t.attempt({
    event: events.task("pull_request_opened", { id: "task-1", number: 42, url: "u" }),
    kind: "task",
    instance: { type: "issue", key: KEY, state: a.state! },
    responses: {
      "github.request": { status: 200, headers: {}, body: { id: 123456 } },
      "http.request": { status: 200, headers: {}, body: { errors: [{ message: "Entity not found" }] } },
    },
  });
  assert.equal(r.status, 500);
  assert.match(r.error!.error, /Linear: Entity not found/);
});

test("merging the pull request moves the issue to Done and ends the workflow instance", async () => {
  const a = await started();
  await a.task("pull_request_opened", { number: 42, url: "https://github.com/acme/api/pull/42" }, { responses: { "github.request": { status: 200, headers: {}, body: { id: 123456 } } } });
  const merge = events.github("pull_request", "closed");
  assert.deepEqual(t.route(merge), [{ workflowInstanceType: "issue", subscription: "merged", keys: ["pr:123456#42"], start: false }]);
  const r = await a.deliver(merge);
  assert.deepEqual(r.effects.map((c) => c.action), ["http.request"]);
  assert.deepEqual((r.effects[0]!.args.body as { variables: unknown }).variables, { issueId: ISSUE_ID, stateId: "state-eng-done" });
  assert.equal((r.effects[0]!.args.body as { query: string }).query, DONE_MUTATION);
  assert.equal(r.result.done, true);
});

test("a closed but unmerged pull request doesn't route", () => {
  assert.deepEqual(t.route(events.github("pull_request", "closed", { pull_request: { merged: false } })), []);
});

test("a task that ends without a pull request is reported and ends the workflow instance", async () => {
  const a = await started();
  const r = await a.task("ended", { status: "failed" });
  assert.deepEqual(r.effects.map((c) => c.action), ["activity.publish"]);
  assert.match(String(r.effects[0]!.args.text), /ENG-123: the task ended \(failed\) without a pull request/);
  assert.equal(r.result.done, true);
});

test("events about other tasks are ignored", async () => {
  const a = await started();
  const r = await a.task("pull_request_opened", { id: "task-other", number: 7 });
  assert.deepEqual(r.calls, []);
});

test("deterministic", async () => {
  const a = await started();
  const state = a.state!;
  await t.assertDeterministic({ event: linearEvent() });
  await t.assertDeterministic({
    event: events.task("pull_request_opened", { id: "task-1", number: 42, url: "https://github.com/acme/api/pull/42" }),
    kind: "task",
    instance: { type: "issue", key: KEY, state },
    responses: { "github.request": { status: 200, headers: {}, body: { id: 123456 } } },
  });
  await t.assertDeterministic({ event: events.github("pull_request", "closed"), instance: { type: "issue", key: "pr:123456#42", state: { ...state, phase: "in_review" } } });
});
