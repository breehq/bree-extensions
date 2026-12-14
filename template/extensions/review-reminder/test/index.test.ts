import assert from "node:assert/strict";
import { test } from "node:test";
import { events, fail, testExtension } from "@breehq/extension/testing";
import reminder from "../src/index.js";

const t = testExtension(reminder);

test("an opened pull request with reviewers sets a reminder for a day later", async () => {
  const r = await t.deliver({ event: events.github("pull_request", "opened") });
  assert.deepEqual(r.result.timers, [{ name: "remind", at: "2026-12-12T09:00:00.000Z" }]);
  assert.deepEqual(r.state.reviewers, ["grace"]);
  assert.deepEqual(r.calls, []);
});

test("drafts and pull requests nobody was asked to review are left alone", async () => {
  assert.deepEqual(t.route(events.github("pull_request", "opened", { pull_request: { draft: true } })), []);
  const r = await t.deliver({ event: events.github("pull_request", "opened", { pull_request: { requested_reviewers: [] } }) });
  assert.deepEqual(r.result.timers, []);
});

test("the reminder mentions reviewers in Slack, by login when Bree doesn't know them", async () => {
  const pr = t.instance("pull_request", "pr:123456#42");
  await pr.deliver(events.github("pull_request", "opened", { pull_request: { requested_reviewers: [{ login: "grace" }, { login: "lin" }] } }));
  const r = await pr.fire("remind", {
    responses: {
      "people.lookup": (args: { github_login: string }) => {
        if (args.github_login === "lin") throw fail("not_found");
        return { person: { handle: "grace", slack_user: "U0GRACE", member: true } };
      },
    },
  });
  assert.deepEqual(r.effects.map((c) => c.action), ["slack.post"]);
  assert.match(String(r.effects[0]!.args.text), /^<@U0GRACE>, lin: .*has waited a day for your review\.$/);
});

test("a review cancels the reminder; closing ends the workflow instance", async () => {
  const pr = t.instance("pull_request", "pr:123456#42");
  await pr.deliver(events.github("pull_request", "opened"));
  await pr.deliver(events.github("pull_request_review", "submitted"));
  assert.equal(pr.timers.size, 0);
  const closed = await pr.deliver(events.github("pull_request", "closed"));
  assert.equal(closed.result.done, true);
  assert.equal(pr.finished, true);
});

test("converting to a draft cancels the reminder; ready for review sets it again", async () => {
  const pr = t.instance("pull_request", "pr:123456#42");
  await pr.deliver(events.github("pull_request", "opened"));
  await pr.deliver(events.github("pull_request", "converted_to_draft"));
  assert.equal(pr.timers.size, 0);
  await pr.deliver(events.github("pull_request", "ready_for_review"));
  assert.deepEqual([...pr.timers.keys()], ["remind"]);
});

test("a pull request left alone ends when it has been idle long enough", async () => {
  const pr = t.instance("pull_request", "pr:123456#42");
  await pr.deliver(events.github("pull_request", "opened"));
  await pr.fire("remind");
  const r = await pr.idle();
  assert.deepEqual(r.calls, []);
  assert.equal(pr.finished, true);
});

test("deterministic", async () => {
  await t.assertDeterministic({ event: events.timerFired("remind", "2026-12-12T09:00:00Z"), kind: "timer", timer: "remind", instance: { type: "pull_request", key: "pr:123456#42", state: { repository: "acme/api", number: 42, title: "x", reviewers: ["grace"], reminded: false } } });
});
