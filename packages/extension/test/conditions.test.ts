import assert from "node:assert/strict";
import { test } from "node:test";
import { DefinitionError, evaluate, matchesWhere, parsePath, renderKeys, resolvePath, validateWhere } from "../src/conditions.js";
import { is, notCausedBySelf, parseDuration } from "../src/index.js";
import { events } from "../src/testing.js";

const pr = events.github("pull_request", "opened", {
  pull_request: { labels: [{ name: "bug" }, { name: "urgent" }], draft: false },
});

test("parses payload and envelope paths, with [] for any element", () => {
  assert.deepEqual(parsePath("pull_request.labels[].name"), { envelope: false, segments: ["pull_request", "labels", "[]", "name"], many: true });
  assert.deepEqual(parsePath("$causation.principal.kind"), { envelope: true, segments: ["causation", "principal", "kind"], many: false });
  assert.deepEqual(parsePath("tags[]").segments, ["tags", "[]"]);
  for (const bad of ["", "a..b", "$", "a.b c", "a[0]", ".a"]) assert.throws(() => parsePath(bad), DefinitionError, bad);
});

test("resolves values through arrays", () => {
  assert.deepEqual(resolvePath(pr, parsePath("pull_request.labels[].name")), ["bug", "urgent"]);
  assert.deepEqual(resolvePath(pr, parsePath("$resources.repository.path")), ["acme/api"]);
  assert.deepEqual(resolvePath(pr, parsePath("pull_request.nothing.here")), []);
});

test("evaluates every operator", () => {
  const w = (where: Record<string, unknown>) => matchesWhere(pr, where as never, "me");
  assert.equal(w({ "pull_request.draft": false }), true);
  assert.equal(w({ "pull_request.draft": true }), false);
  assert.equal(w({ "pull_request.base.ref": is.in("main", "release") }), true);
  assert.equal(w({ "pull_request.base.ref": is.in("develop") }), false);
  assert.equal(w({ "pull_request.head.ref": is.prefix("rate-") }), true);
  assert.equal(w({ "pull_request.merged_at": is.exists() }), false, "null doesn't exist");
  assert.equal(w({ "pull_request.merged_at": is.missing() }), true);
  assert.equal(w({ "pull_request.title": is.exists() }), true);
  assert.equal(w({ "pull_request.labels[].name": is.contains("bug") }), true);
  assert.equal(w({ "pull_request.labels[].name": "urgent" }), true, "any element equals");
  assert.equal(w({ "pull_request.labels[].name": is.not(is.contains("bug")) }), false);
  assert.equal(w({ "pull_request.requested_reviewers": is.contains({ login: "x" }) }), false);
  assert.equal(w({ "pull_request.draft": false, "pull_request.number": 41 }), false, "all must hold");
  assert.equal(w({ "$causation.principal.member": true }), true);
});

test("$self is the extension's own name, for the loop guard", () => {
  const mine = events.github("pull_request", "synchronize", {}, { causation: { extension: "me" } });
  assert.equal(matchesWhere(mine, notCausedBySelf, "me"), false);
  assert.equal(matchesWhere(mine, notCausedBySelf, "other"), true);
  assert.equal(matchesWhere(pr, notCausedBySelf, "me"), true, "null isn't self");
  assert.equal(matchesWhere(mine, { "$causation.extension": "$self" }, "me"), true);
});

test("contains on a plain array path", () => {
  const e = events.github("push", null, { head_commit: { modified: ["a.ex", "b.ex"] } });
  assert.equal(evaluate({ contains: "a.ex" }, resolvePath(e, parsePath("head_commit.modified")), false, "x"), true);
  assert.equal(evaluate({ contains: "c.ex" }, resolvePath(e, parsePath("head_commit.modified")), false, "x"), false);
});

test("validates conditions with clear errors", () => {
  assert.throws(() => validateWhere({ a: { in: [] } }, "where"), /\{in\} takes a non-empty array/);
  assert.throws(() => validateWhere({ a: { regex: "x" } }, "where"), /exactly one of in, prefix, exists, contains, not/);
  assert.throws(() => validateWhere({ a: { in: [1], prefix: "x" } }, "where"), /exactly one/);
  assert.throws(() => validateWhere({ a: { exists: "yes" } }, "where"), /true or false/);
  assert.throws(() => validateWhere({ a: { not: { gt: 1 } } }, "where"), /where\["a"\]\.not/);
  assert.throws(() => validateWhere({ "a..b": 1 }, "where"), /malformed segment/);
  assert.throws(() => validateWhere([], "where"), /object of path/);
  assert.doesNotThrow(() => validateWhere({ a: null, b: { not: { in: ["x", 1, true] } } }, "where"));
});

test("key templates yield one key per element, none when missing", () => {
  assert.deepEqual(renderKeys("pr:{repository.id}#{pull_request.number}", pr), ["pr:123456#42"]);
  const suite = events.github("check_suite", "completed", {
    check_suite: { pull_requests: [{ number: 1 }, { number: 2 }, { number: 2 }] },
  });
  assert.deepEqual(renderKeys("pr:{repository.id}#{check_suite.pull_requests[].number}", suite), ["pr:123456#1", "pr:123456#2"]);
  const none = events.github("check_suite", "completed", { check_suite: { pull_requests: [] } });
  assert.deepEqual(renderKeys("pr:{repository.id}#{check_suite.pull_requests[].number}", none), []);
  assert.deepEqual(renderKeys("repo:{$resources.repository.path}", pr), ["repo:acme/api"]);
  assert.deepEqual(renderKeys("upkeep", pr), ["upkeep"]);
});

test("durations", () => {
  assert.equal(parseDuration("2d"), 172_800_000);
  assert.equal(parseDuration("3h"), 10_800_000);
  assert.equal(parseDuration("30m"), 1_800_000);
  assert.equal(parseDuration("45s"), 45_000);
  assert.equal(parseDuration("1h30m"), 5_400_000);
  for (const bad of ["", "2", "d", "2w", "1.5h", " 2d", "0s", "2d 3h"]) assert.throws(() => parseDuration(bad), DefinitionError, bad);
});
