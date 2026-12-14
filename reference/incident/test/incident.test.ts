import assert from "node:assert/strict";
import { test } from "node:test";
import { events, fail, testExtension } from "@breehq/extension/testing";
import ext, { CHANNEL, INVESTIGATE_SCHEMA, ROLLBACK_URL, type PagerDutyWebhook, type State } from "../src/index.js";

const t = testExtension(ext);
const KEY = "incident:PT4KHLK";

function pd(type: string, patch: Partial<PagerDutyWebhook["event"]["data"]> = {}): PagerDutyWebhook {
  return {
    event: {
      id: `01DEN${type === "incident.triggered" ? "TRIG" : "RESO"}`,
      event_type: type,
      occurred_at: "2026-12-11T09:00:00.000Z",
      data: {
        id: "PT4KHLK",
        number: 812,
        title: "Checkout API error rate above 5%",
        html_url: "https://acme.pagerduty.com/incidents/PT4KHLK",
        urgency: "high",
        status: type === "incident.triggered" ? "triggered" : "resolved",
        service: { id: "PSVC01", summary: "checkout-api" },
        ...patch,
      },
    },
  };
}
const pdEvent = (type: string) => events.connector("pagerduty", type, null, pd(type));
const intent = { id: "intent-1", action: "http.request", arguments: { method: "POST", url: ROLLBACK_URL, secret: "deploy-api", body: { service: "checkout-api", reason: "deploy 812 broke the payment client" } } };
const oncall = { handle: "ada", name: "Ada", member: true, slack_user: "U0ADA" };

async function triggered() {
  const a = t.instance<State>("incident", KEY);
  await a.deliver(pdEvent("incident.triggered"));
  return a;
}

async function answered() {
  const a = await triggered();
  await a.answer("investigate", { cause: "deploy 812 broke the payment client", rollback: true });
  return a;
}

test("the manifest declares the PagerDuty connector", () => {
  const m = t.describe();
  assert.deepEqual(m.connectors[0], {
    name: "pagerduty",
    secret: "pagerduty-webhook",
    verify: { algorithm: "sha256", encoding: "hex", header: "x-pagerduty-signature", prefix: "v1=", signed: "{body}", timestamp_header: null, tolerance_s: 300 },
    delivery_id: { path: "event.id" },
    type: { path: "event.event_type" },
    action: null,
    max_bytes: 1048576,
  });
  assert.deepEqual(m.permissions.slack, { post: [CHANNEL] });
});

test("a triggered incident is posted and investigated", async () => {
  const r = await t.deliver({ event: pdEvent("incident.triggered") });
  assert.equal(r.instance.key, KEY);
  assert.deepEqual(r.effects.map((c) => c.action), ["slack.post", "agents.run"]);
  const post = r.effects[0]!.args;
  assert.equal(post.channel, CHANNEL);
  assert.equal(post.own_thread, true);
  assert.match(String(post.text), /Checkout API error rate above 5%\nService: checkout-api \(high urgency\)/);
  const run = r.effects[1]!.args;
  assert.equal(run.name, "investigate");
  assert.deepEqual(run.answer_schema, INVESTIGATE_SCHEMA);
  assert.equal((run.context as { incident: { id: string } }).incident.id, "PT4KHLK");
  assert.deepEqual(r.state.thread, { channel: CHANNEL, ts: "1765443600.000001" });
});

test("the answer is posted in the thread with Roll back and Ignore buttons", async () => {
  const a = await triggered();
  const r = await a.answer("investigate", { cause: "deploy 812 broke the payment client", rollback: true });
  assert.deepEqual(r.effects.map((c) => c.action), ["slack.post"]);
  const post = r.effects[0]!.args;
  assert.deepEqual(post.thread, { channel: CHANNEL, ts: "1765443600.000001" });
  assert.match(String(post.text), /Likely cause: deploy 812 broke the payment client\nRolling back/);
  assert.deepEqual(post.buttons, [
    { id: "rollback", label: "Roll back", style: "danger", intent: { action: intent.action, arguments: intent.arguments } },
    { id: "ignore", label: "Ignore" },
  ]);
});

test("a failed investigation says so in the thread and waits for people", async () => {
  const a = await triggered();
  const r = await a.runFailed("investigate", "no logs available");
  assert.match(String(r.effects[0]!.args.text), /The investigation failed: no logs available/);
  assert.equal(r.result.done, false);
});

test("Roll back runs the intent as the person who clicked, reports, and ends", async () => {
  const a = await answered();
  const r = await a.interaction(events.interaction({ button: "rollback", person: oncall, intent }), {
    responses: { "http.request": { status: 202, headers: {}, body: { rollback: "started" } } },
  });
  assert.deepEqual(r.effects.map((c) => [c.action, c.seq]), [["http.request", 1], ["slack.post", 2]]);
  assert.deepEqual(r.effects[0]!.args, { ...intent.arguments, as: "person", intent: "intent-1" });
  assert.equal(r.effects[1]!.args.text, "Ada rolled back checkout-api (deploy service answered 202).");
  assert.equal(r.result.done, true);
});

test("a refused rollback is reported and the incident stays open", async () => {
  const a = await answered();
  const r = await a.interaction(events.interaction({ button: "rollback", person: oncall, intent }), { responses: { "http.request": fail("denied", "the intent was already used") } });
  assert.match(String(r.effects.at(-1)!.args.text), /Ada couldn't roll back: http.request: denied: the intent was already used/);
  assert.equal(r.result.done, false);
});

test("Ignore acknowledges and ends", async () => {
  const a = await answered();
  const r = await a.interaction(events.interaction({ button: "ignore", person: oncall }));
  assert.deepEqual(r.effects.map((c) => c.action), ["slack.post"]);
  assert.equal(r.effects[0]!.args.text, "Ada chose not to roll back.");
  assert.equal(r.result.done, true);
});

test("a click from someone not linked to Bree asks them to link, and does nothing else", async () => {
  const a = await answered();
  for (const button of ["rollback", "ignore"]) {
    const r = await a.interaction(events.interaction({ button, person: null, slack_user: "U0STRANGER", intent: button === "rollback" ? intent : null }));
    assert.deepEqual(r.effects.map((c) => c.action), ["slack.post"]);
    assert.equal(r.effects[0]!.args.text, "<@U0STRANGER>, link your Slack account to Bree to act on incidents.");
    assert.equal(r.result.done, false);
  }
});

test("a resolved incident is noted and ends the workflow instance", async () => {
  const a = await answered();
  const r = await a.deliver(pdEvent("incident.resolved"));
  assert.equal(r.effects[0]!.args.text, "Resolved in PagerDuty.");
  assert.equal(r.result.done, true);
});

test("a resolved incident nobody started doesn't create a workflow instance", async () => {
  await assert.rejects(t.deliver({ event: pdEvent("incident.resolved") }), /isn't a starter/);
});

test("deterministic", async () => {
  const a = await answered();
  const instanceAt = { type: "incident", key: KEY, state: a.state! };
  await t.assertDeterministic({ event: pdEvent("incident.triggered") });
  await t.assertDeterministic({ event: events.agentAnswered(a.state!.run!, "investigate", { cause: "x", rollback: true }), kind: "agent_run", instance: instanceAt });
  await t.assertDeterministic({ event: events.interaction({ button: "rollback", person: oncall, intent }), kind: "interaction", instance: instanceAt });
  await t.assertDeterministic({ event: events.interaction({ button: "ignore", person: null }), kind: "interaction", instance: instanceAt });
});
