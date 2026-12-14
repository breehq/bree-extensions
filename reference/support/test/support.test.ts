import assert from "node:assert/strict";
import { test } from "node:test";
import { events, fail, testExtension } from "@breehq/extension/testing";
import ext, { ADMIN_API, CHANNEL, MAX_MESSAGES, MODEL, SUPPORT_SCHEMA, type State } from "../src/index.js";

const t = testExtension(ext);
const ROOT = "1765443600.000100";
const KEY = `${CHANNEL}:${ROOT}`;

let clock = 0;
function message(text: string, o: { user?: string; login?: string; subtype?: string; root?: boolean } = {}) {
  clock += 1;
  const ts = o.root ? ROOT : `1765443600.${String(200 + clock).padStart(6, "0")}`;
  const payload: Record<string, string> = { user: o.user ?? "U0CUSTOMER", text, ts, channel: CHANNEL };
  if (!o.root) payload.thread_ts = ROOT;
  if (o.subtype) payload.subtype = o.subtype;
  return events.slack("message", payload, o.login ? { login: o.login } : {});
}

async function asked(text = "My dashboard is empty since this morning") {
  const a = t.instance<State>("conversation", KEY);
  await a.deliver(message(text, { root: true }));
  return a;
}

test("the manifest routes the support channel and declares the admin secret", () => {
  const m = t.describe();
  assert.deepEqual(m.permissions.slack, { post: [CHANNEL], route: [CHANNEL] });
  assert.deepEqual(m.permissions.secrets, [{ name: "admin-api", hosts: ["admin.acme.test"] }]);
  assert.deepEqual(m.workflow_instances[0]!.subscriptions[0], {
    id: "message",
    source: "slack",
    type: "message",
    where: { $action: { in: [null, "thread_broadcast", "file_share"] }, "$causation.extension": { not: "$self" } },
    key: "{$resources.thread.key}",
    start: true,
    non_members: true,
  });
  assert.deepEqual(m.tools.map((x) => [x.name, x.scope, x.workflow_instance_type]), [
    ["lookup_customer", "provenance", "conversation"],
    ["report_bug", "provenance", "conversation"],
  ]);
});

test("a message from someone not linked to Bree starts a conversation and a cheap support agent", async () => {
  const r = await t.deliver({ event: message("My dashboard is empty since this morning", { root: true }) });
  assert.equal(r.instance.key, KEY);
  assert.deepEqual(r.effects.map((c) => c.action), ["agents.run"]);
  const run = r.effects[0]!.args;
  assert.equal(run.name, "support");
  assert.equal(run.model, MODEL);
  assert.equal(run.supersede, true);
  assert.deepEqual(run.tools, ["lookup_customer", "report_bug"]);
  assert.deepEqual(run.answer_schema, SUPPORT_SCHEMA);
  assert.deepEqual(run.context, { thread: [{ user: "U0CUSTOMER", text: "My dashboard is empty since this morning", ts: ROOT }], from_member: false });
  assert.equal(r.state.threadTs, ROOT);
});

test("edits, joins and bot messages are ignored; broadcasts and files aren't; Bree's own posts are ignored", () => {
  assert.deepEqual(t.route(message("x", { subtype: "message_changed" })), []);
  assert.deepEqual(t.route(message("x", { subtype: "channel_join" })), []);
  assert.deepEqual(t.route(message("x", { subtype: "bot_message" })), []);
  assert.equal(t.route(message("x", { subtype: "thread_broadcast" })).length, 1);
  assert.equal(t.route(message("x", { subtype: "file_share" })).length, 1);
  const own = events.slack("message", { user: "U0BREE", text: "Here's what I found", ts: "1765443609.000001", thread_ts: ROOT, channel: CHANNEL }, { causation: { extension: "support" } });
  assert.deepEqual(t.route(own), []);
});

test("the answer is posted in the thread, owning it, and remembered", async () => {
  const a = await asked();
  const r = await a.answer("support", { reply: "Sorry about that! What's your account email?" });
  assert.deepEqual(r.effects.map((c) => c.action), ["slack.post"]);
  assert.deepEqual(r.effects[0]!.args, { thread: { channel: CHANNEL, ts: ROOT }, text: "Sorry about that! What's your account email?", own_thread: true });
  assert.deepEqual(a.state!.messages.at(-1), { user: "bree", text: "Sorry about that! What's your account email?", ts: "1765443600.000001" });
  assert.equal(a.state!.run, undefined);
});

test("each reply in the thread runs the agent again with the thread so far, superseding the last run", async () => {
  const a = await asked();
  await a.answer("support", { reply: "What's your email?" });
  const r = await a.deliver(message("it's pat@example.com", { login: "pat" }));
  const ctx = r.effects[0]!.args.context as { thread: { user: string; text: string }[]; from_member: boolean };
  assert.deepEqual(ctx.thread.map((m) => m.user), ["U0CUSTOMER", "bree", "U0CUSTOMER"]);
  assert.equal(ctx.from_member, true);
  assert.equal(a.state!.run, a.runId("support"));
});

test("a superseded run's answer is ignored", async () => {
  const a = await asked();
  const old = a.state!.run!;
  await a.deliver(message("hello?"), { responses: { "agents.run": { run_id: "run-newer", agent_id: "agent-2" } } });
  assert.equal(a.state!.run, "run-newer");
  const r = await a.agentRun(events.agentAnswered(old, "support", { reply: "late" }));
  assert.deepEqual(r.calls, []);
});

test("a failed run posts a fallback", async () => {
  const a = await asked();
  const r = await a.runFailed("support", "overloaded");
  assert.equal(r.effects[0]!.args.text, "Sorry, I couldn't answer that. A person will follow up here.");
});

test("the thread keeps the last 20 messages", async () => {
  const a = await asked();
  for (let i = 0; i < 25; i++) await a.deliver(message(`message ${i}`));
  assert.equal(a.state!.messages.length, MAX_MESSAGES);
  assert.equal(a.state!.messages.at(-1)!.text, "message 24");
});

test("lookup_customer calls the admin API with the secret", async () => {
  const a = await asked();
  const r = await a.tool("lookup_customer", { email: "pat+test@example.com" }, {
    caller: { kind: "run" },
    responses: { "http.request": { status: 200, headers: {}, body: { plan: "team", status: "active", since: "2024-03-01", internal_id: 9 } } },
  });
  assert.deepEqual(r.calls.map((c) => [c.action, c.seq, c.args]), [
    ["http.request", undefined, { method: "GET", url: `${ADMIN_API}?email=pat%2Btest%40example.com`, secret: "admin-api" }],
  ]);
  assert.deepEqual(r.result, { plan: "team", status: "active", since: "2024-03-01" });
});

test("lookup_customer answers no such customer on a 404, and fails on anything else", async () => {
  const a = await asked();
  const missing = await a.tool("lookup_customer", { email: "nobody@example.com" }, { responses: { "http.request": fail("failed", "HTTP 404", { status: 404, body: { error: "not found" } }) } });
  assert.equal(missing.result, "no such customer");
  const down = await a.tool("lookup_customer", { email: "pat@example.com" }, { responses: { "http.request": fail("failed", "HTTP 503", { status: 503 }) } });
  assert.match(down.error!, /http.request: failed: HTTP 503/);
});

test("report_bug starts a task with the details and the thread, and records it", async () => {
  const a = await asked();
  await a.deliver(message("It started after the 9am deploy"));
  const r = await a.tool("report_bug", { summary: "Dashboard empty after deploy", details: "Widgets render no data for team accounts." }, { caller: { kind: "run" } });
  assert.equal(r.result, "Reported; a task is looking into it.");
  const start = r.effects[0]!.args;
  assert.equal(start.repository, "acme/api");
  assert.equal(start.title, "Support: Dashboard empty after deploy");
  assert.match(String(start.instructions), /Widgets render no data for team accounts\.[\s\S]*U0CUSTOMER: My dashboard is empty since this morning\nU0CUSTOMER: It started after the 9am deploy/);
  assert.deepEqual(a.state!.bugs, ["task-1"]);
  const busy = await a.tool("report_bug", { summary: "x", details: "y" }, { responses: { "tasks.start": fail("limited", "2 running", { retryAfter: 30 }) } });
  assert.match(busy.error!, /too many bug tasks are running.*retry after 30 seconds/);
  assert.match((await a.tool("report_bug", { summary: "" , details: "y" })).error!, /summary: shorter than 1/);
});

test("'talk to Bree' hands the thread to Bree's default agent and the workflow instance stops answering", async () => {
  const a = await asked();
  const handoff = message("Can I talk to BREE directly?");
  const r = await a.deliver(handoff);
  assert.deepEqual(r.effects.map((c) => [c.action, c.args]), [["slack.handoff", { channel: CHANNEL, ts: handoff.payload.ts }]]);
  assert.equal(a.state!.handedOff, true);
  assert.deepEqual((await a.deliver(message("hello?"))).calls, []);
  assert.deepEqual((await a.answer("support", { reply: "late" })).calls, []);
});

test("deterministic", async () => {
  const a = await asked();
  const at = { type: "conversation", key: KEY, state: a.state! };
  await t.assertDeterministic({ event: message("first", { root: true }) });
  await t.assertDeterministic({ event: message("more"), instance: at });
  await t.assertDeterministic({ event: message("talk to bree"), instance: at });
  await t.assertDeterministic({ event: events.agentAnswered(a.state!.run!, "support", { reply: "hi" }), kind: "agent_run", instance: at });
});
