import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { workflowInstance, connector, DefinitionError, extension, on, schedule, SDK_VERSION, tool } from "../src/index.js";
import { sample } from "./sample.js";

const noop = () => {};
const minimal = (instances: ReturnType<typeof workflowInstance>[], extra: Record<string, unknown> = {}) =>
  extension({ name: "xx-ext", permissions: {}, workflowInstances: instances, ...extra });

test("describe compiles subscriptions, tools, schedules and connectors to the protocol's manifest", () => {
  const m = sample.describe();
  assert.equal(m.protocol, 2);
  assert.equal(m.name, "sample");
  assert.deepEqual(m.sdk, { name: "@breehq/extension", version: SDK_VERSION });
  assert.equal(m.state_version, 2);
  const pr = m.workflow_instances.find((a) => a.type === "pull_request")!;
  assert.deepEqual(pr.subscriptions[0], {
    id: "opened",
    source: "github",
    type: "pull_request",
    actions: ["opened", "ready_for_review"],
    where: { "pull_request.draft": false, "$causation.extension": { not: "$self" } },
    key: "pr:{repository.id}#{pull_request.number}",
    start: true,
    non_members: false,
  });
  assert.deepEqual(pr.subscriptions[1], {
    id: "github.pull_request:closed",
    source: "github",
    type: "pull_request",
    actions: ["closed"],
    key: "pr:{repository.id}#{pull_request.number}",
  });
  assert.equal(pr.subscriptions[2]!.id, "github.check_suite:completed");
  assert.equal(pr.subscriptions.length, 3, "waits, timers and emitted aren't subscriptions");
  const upkeep = m.workflow_instances.find((a) => a.type === "upkeep")!;
  assert.deepEqual(upkeep.subscriptions[0], {
    id: "connector.linear.Issue:create",
    source: "connector",
    type: "Issue",
    actions: ["create"],
    where: { $connector: "linear" },
    key: "linear:{data.identifier}",
    start: true,
    non_members: true,
  });
  assert.deepEqual(m.schedules, [{ id: "weekly", cron: "0 9 * * 1", timezone: "America/Los_Angeles", workflow_instance_type: "upkeep", key: "upkeep" }]);
  assert.deepEqual(m.tools, [
    {
      name: "report",
      description: "Report what you did.",
      input_schema: { type: "object", properties: { summary: { type: "string", minLength: 1 } }, required: ["summary"], additionalProperties: false },
      scope: "provenance",
      workflow_instance_type: "pull_request",
    },
  ]);
  assert.deepEqual(m.connectors, [
    {
      name: "linear",
      secret: "linear-webhook",
      verify: { algorithm: "sha256", encoding: "hex", header: "linear-signature", prefix: "", signed: "{body}", timestamp_header: null, tolerance_s: 300 },
      delivery_id: { header: "linear-delivery" },
      type: { path: "type" },
      action: { path: "action" },
      max_bytes: 1048576,
    },
  ]);
  assert.deepEqual(m.hooks, []);
  assert.deepEqual(m.permissions.github, { pull_requests: "write", checks: "read" });
});

test("describe is pure: equal output every time, and callers can't mutate it", () => {
  const a = sample.describe();
  a.workflow_instances.length = 0;
  assert.deepEqual(sample.describe(), sample.describe());
  assert.notEqual(sample.describe().workflow_instances.length, 0);
  assert.equal(JSON.stringify(sample.describe()), JSON.stringify(sample.describe()));
});

test("SDK_VERSION matches package.json", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
  assert.equal(SDK_VERSION, pkg.version);
});

test("rejects colliding subscription ids and asks for an explicit one", () => {
  assert.throws(
    () =>
      minimal([
        workflowInstance({
          type: "a",
          on: [on.github("push", { key: "k" }, noop), on.github("push", { key: "k", where: { ref: "refs/heads/main" } }, noop)],
        }),
      ]),
    /subscription id "github.push" is used twice.*explicit "id"/,
  );
});

test("validates definitions with errors that name the field", () => {
  const cases: [() => unknown, RegExp][] = [
    [() => extension({ name: "Bad Name", permissions: {}, workflowInstances: [] }), /extension name/],
    [() => minimal([workflowInstance({ type: "a", on: [on.github("push", { key: "k", where: { ref: { regex: "x" } as never } }, noop)] })]), /workflow instance type "a" on\[0\] where\["ref"\]/],
    [() => minimal([workflowInstance({ type: "a", on: [on.github("push", { key: "k{" }, noop)] })]), /unmatched "\{"/],
    [() => minimal([workflowInstance({ type: "a", on: [on.github("push", { key: "k", actions: [] }, noop)] })]), /non-empty array/],
    [() => minimal([workflowInstance({ type: "a", on: [on.github("push", { key: "k", non_members: true }, noop)] })]), /only applies to a starter/],
    [() => minimal([workflowInstance({ type: "a", on: [on.timer("t", noop), on.timer("t", noop)] })]), /two handlers for timer "t"/],
    [() => minimal([workflowInstance({ type: "a", on: [] }), workflowInstance({ type: "a", on: [] })]), /defined twice/],
    [() => extension({ name: "xx-ext", permissions: { github: { admin: "write" } } as never, workflowInstances: [workflowInstance({ type: "a", on: [] })] }), /permissions.github.admin: unknown/],
    [() => extension({ name: "xx-ext", permissions: { github: { checks: "admin" } } as never, workflowInstances: [workflowInstance({ type: "a", on: [] })] }), /one of "read", "write"/],
    [() => extension({ name: "xx-ext", permissions: { rockets: true } as never, workflowInstances: [workflowInstance({ type: "a", on: [] })] }), /permissions.rockets: unknown/],
    [() => extension({ name: "xx-ext", permissions: { repositories: ["api"] }, workflowInstances: [workflowInstance({ type: "a", on: [] })] }), /owner\/name/],
    [() => minimal([workflowInstance({ type: "a", on: [] })], { schedules: [schedule({ id: "w", cron: "0 9 * * 1", workflowInstance: "a", key: "k" })] }), /needs on.schedule\("w"/],
    [() => minimal([workflowInstance({ type: "a", on: [on.schedule("w", noop)] })], { schedules: [schedule({ id: "w", cron: "0 9 * *", workflowInstance: "a", key: "k" })] }), /five fields/],
    [() => minimal([workflowInstance({ type: "a", on: [on.schedule("w", noop)] })], { schedules: [schedule({ id: "w", cron: "0 9 * * 1", timezone: "Mars/Base", workflowInstance: "a", key: "k" })] }), /unknown timezone/],
    [() => minimal([workflowInstance({ type: "a", on: [on.schedule("w", noop)] })]), /no schedule with that id/],
    [() => minimal([workflowInstance({ type: "a", on: [] })], { tools: [tool({ name: "tt", description: "d", input: { type: "string" }, handler: noop })] }), /type "object"/],
    [() => minimal([workflowInstance({ type: "a", on: [] })], { tools: [tool({ name: "tt", description: "", input: { type: "object" }, handler: noop })] }), /description is required/],
    [() => minimal([workflowInstance({ type: "a", on: [] })], { tools: [tool({ name: "tt", description: "d", input: { type: "object" }, workflowInstance: "b", handler: noop })] }), /workflow instance type "b" isn't defined/],
    [() => minimal([workflowInstance({ type: "a", on: [on.connector("linear", "Issue", { key: "k" }, noop)] })]), /no connector with that name/],
  ];
  for (const [fn, re] of cases) assert.throws(fn, (e: unknown) => e instanceof DefinitionError && re.test(e.message), re.source);
});

test("an organization tool has no workflow instance", () => {
  const ext = minimal([workflowInstance({ type: "a", on: [] })], {
    tools: [tool({ name: "lookup_customer", description: "Find a customer.", input: { type: "object" }, handler: () => "x" })],
  });
  assert.deepEqual(ext.describe().tools[0], { name: "lookup_customer", description: "Find a customer.", input_schema: { type: "object" }, scope: "organization" });
});

test("matches the core's limits: names, channel ids, GitHub levels, connector secrets", () => {
  const a = () => [workflowInstance({ type: "a", on: [] })];
  const cases: [() => unknown, RegExp][] = [
    [() => extension({ name: "x", permissions: {}, workflowInstances: a() }), /extension name/],
    [() => extension({ name: "ok-name", permissions: {}, workflowInstances: [workflowInstance({ type: "has-dash", on: [] })] }), /must match/],
    [() => extension({ name: "ok-name", permissions: { slack: { post: ["general"] } }, workflowInstances: a() }), /Slack channel ids/],
    [() => extension({ name: "ok-name", permissions: { github: { contents: "write" } } as never, workflowInstances: a() }), /contents: one of "read"/],
    [() => extension({ name: "ok-name", permissions: { secrets: [{ name: "s", hosts: ["not a host"] }] }, workflowInstances: a() }), /permissions.secrets/],
    [
      () =>
        extension({
          name: "ok-name",
          permissions: {},
          workflowInstances: a(),
          connectors: [connector({ name: "hook", secret: "hook-secret", verify: { algorithm: "sha256", encoding: "hex", header: "x-sig" }, deliveryId: { header: "x-id" }, type: { path: "type" } })],
        }),
      /secret "hook-secret" must be in permissions.secrets/,
    ],
  ];
  for (const [fn, re] of cases) assert.throws(fn, (e: unknown) => e instanceof DefinitionError && re.test(e.message), re.source);
  const ok = extension({
    name: "ok-name",
    permissions: { github: { merge: "write", checks: "write" }, secrets: [{ name: "hook-secret" }] },
    workflowInstances: a(),
    connectors: [connector({ name: "hook", secret: "hook-secret", verify: { algorithm: "sha256", encoding: "hex", header: "x-sig", signed: "v0:{timestamp}:{body}", timestamp_header: "x-ts" }, deliveryId: { header: "x-id" }, type: { path: "type" } })],
  });
  assert.equal(ok.describe().connectors[0]!.verify.signed, "v0:{timestamp}:{body}");
});
