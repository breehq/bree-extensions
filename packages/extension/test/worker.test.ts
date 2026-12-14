import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { host, serve, sign, verifySignature, type Worker } from "../src/worker.js";
import { workflowInstance, extension, on, schedule } from "../src/index.js";
import { events } from "../src/testing.js";
import { sample } from "./sample.js";

const SECRET = "test-secret-that-is-at-least-32-bytes-long";
let worker: Worker;
let core: Server;
let coreUrl: string;
const received: { action: string; auth?: string; token?: string; seq?: string; body: unknown }[] = [];
let answer: (action: string) => unknown = () => ({ ok: true, result: null });

before(async () => {
  core = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const action = (req.url ?? "").replace("/ext/v1/", "");
      const entry: (typeof received)[number] = { action, body: JSON.parse(body) };
      if (req.headers.authorization) entry.auth = req.headers.authorization;
      if (req.headers["bree-token"]) entry.token = String(req.headers["bree-token"]);
      if (req.headers["bree-call-seq"]) entry.seq = String(req.headers["bree-call-seq"]);
      received.push(entry);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer(action)));
    });
  });
  await new Promise<void>((r) => core.listen(0, "127.0.0.1", r));
  coreUrl = `http://127.0.0.1:${(core.address() as AddressInfo).port}/ext/v1`;
  worker = await serve(sample, { port: 0, host: "127.0.0.1", secret: SECRET, maxBodyBytes: 64 * 1024, log: () => {} });
});

after(async () => {
  await worker.close();
  await new Promise((r) => core.close(r));
});

async function post(path: string, body: unknown, headers: Record<string, string> = {}, raw?: string) {
  const text = raw ?? JSON.stringify(body);
  const res = await fetch(`${worker.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "bree-signature": sign(SECRET, text), ...headers },
    body: text,
  });
  return { status: res.status, body: (await res.json()) as any };
}

function handleRequest(overrides: Record<string, unknown> = {}) {
  return {
    protocol: 2,
    api: coreUrl,
    delivery: { id: "d1", attempt: 1, token: "tok-1", deadline_ms: 5000, kind: "event", subscription: "opened", wait: null, timer: null, replay: false },
    extension: { id: "e1", name: "sample", version: "sha256:abc" },
    workflow_instance: { id: "a1", type: "pull_request", key: "pr:123456#42", keys: ["pr:123456#42"], new: true, state: null, state_version: null, written_by: null },
    event: events.github("pull_request", "opened"),
    ...overrides,
  };
}

test("signatures: valid, any of several v1, stale, future, tampered, malformed", () => {
  const body = '{"a":1}';
  const now = 1_800_000_000;
  const good = sign(SECRET, body, now);
  assert.deepEqual(verifySignature(SECRET, good, body, now), { ok: true });
  const other = sign("old-secret", body, now).split(",")[1];
  assert.deepEqual(verifySignature(SECRET, `${good},${other}`, body, now), { ok: true });
  assert.deepEqual(verifySignature(SECRET, `t=${now},${other},${good.split(",")[1]}`, body, now), { ok: true });
  assert.equal(verifySignature(SECRET, good, body, now + 301).ok, false);
  assert.equal(verifySignature(SECRET, good, body, now - 301).ok, false);
  assert.equal(verifySignature(SECRET, good, body, now + 300).ok, true);
  assert.equal(verifySignature(SECRET, good, '{"a":2}', now).ok, false);
  assert.equal(verifySignature("wrong", good, body, now).ok, false);
  assert.equal(verifySignature(SECRET, undefined, body, now).ok, false);
  assert.equal(verifySignature(SECRET, "v1=abc", body, now).ok, false);
  assert.equal(verifySignature(SECRET, `t=${now},v1=zz`, body, now).ok, false);
});

test("POST /describe answers the manifest", async () => {
  const r = await post("/describe", { protocol: 2 });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, sample.describe());
  assert.equal((await post("/describe", { protocol: 9 })).status, 400);
});

test("refuses unsigned, badly signed and stale requests", async () => {
  const text = JSON.stringify({ protocol: 2 });
  const unsigned = await fetch(`${worker.url}/describe`, { method: "POST", body: text });
  assert.equal(unsigned.status, 401);
  assert.equal((await post("/describe", { protocol: 2 }, { "bree-signature": sign("nope", text) })).status, 401);
  const old = await post("/describe", { protocol: 2 }, { "bree-signature": sign(SECRET, text, Math.floor(Date.now() / 1000) - 600) });
  assert.equal(old.status, 401);
  assert.match(old.body.error, /outside tolerance/);
});

test("routes, methods, size and JSON errors", async () => {
  assert.equal((await post("/nope", {})).status, 404);
  assert.equal((await fetch(`${worker.url}/describe`)).status, 405);
  assert.equal((await post("/handle", null, {}, "{not json")).status, 400);
  const big = await post("/handle", { pad: "x".repeat(70 * 1024) });
  assert.equal(big.status, 413);
});

test("POST /handle runs the handler and calls the core with the token and call sequence", async () => {
  received.length = 0;
  answer = (action) => (action === "agents.run" ? { ok: true, result: { run_id: "run-77" } } : { ok: true, result: { channel: "C123", ts: "1.2" } });
  const r = await post("/handle", handleRequest());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.state, { round: 1, notes: ["run-77"] });
  assert.deepEqual(
    received.map((c) => [c.action, c.seq, c.token, c.auth]),
    [
      ["log", undefined, "tok-1", undefined],
      ["agents.run", "1", "tok-1", undefined],
      ["github.request", undefined, "tok-1", undefined],
      ["slack.post", "2", "tok-1", undefined],
    ],
  );
  assert.deepEqual(received[0]!.body, { level: "info", message: "opened" });
  assert.deepEqual(received[2]!.body, { path: "/repos/acme/api/pulls/42", method: "GET" });
});

test("an action error from the core reaches the handler as ActionError; stale answers 409", async () => {
  received.length = 0;
  answer = () => ({ ok: false, error: { code: "stale", message: "lease moved on" } });
  const r = await post("/handle", handleRequest());
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "stale");
  assert.equal(received.length, 1);
});

test("a 401 with code stale from the core aborts the delivery", async () => {
  received.length = 0;
  const stale = createServer((_req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: { code: "stale", message: "token isn't current" } }));
  });
  await new Promise<void>((r) => stale.listen(0, "127.0.0.1", r));
  const api = `http://127.0.0.1:${(stale.address() as AddressInfo).port}/ext/v1`;
  const r = await post("/handle", handleRequest({ api }));
  await new Promise((r) => stale.close(r));
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "stale");
});

test("a handler failure answers 500 with the message", async () => {
  answer = () => ({ ok: false, error: { code: "denied", message: "agents.run isn't granted" } });
  const r = await post("/handle", handleRequest());
  assert.equal(r.status, 500);
  assert.match(r.body.error, /denied: agents.run isn't granted/);
});

test("POST /tool answers {result, state}", async () => {
  answer = () => ({ ok: true, result: null });
  const r = await post("/tool", {
    protocol: 2,
    api: coreUrl,
    call: { id: "c1", token: "tok-2", deadline_ms: 5000 },
    extension: { id: "e1", name: "sample", version: "sha256:abc" },
    tool: "report",
    arguments: { summary: "fixed" },
    caller: { agent_id: "ag1", kind: "task", task_id: "t1" },
    workflow_instance: { id: "a1", type: "pull_request", key: "pr:123456#42", keys: ["pr:123456#42"], new: false, state: { round: 1, notes: [] }, state_version: 2 },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { result: { recorded: 1 }, state: { round: 1, notes: ["fixed"] }, state_version: 2 });
});

test("serve requires a secret of at least 32 bytes", async () => {
  const saved = process.env.BREE_WORKER_SECRET;
  delete process.env.BREE_WORKER_SECRET;
  await assert.rejects(serve(sample, { port: 0 }), /a secret is required/);
  await assert.rejects(serve(sample, { port: 0, secret: "short" }), /at least 32 bytes/);
  if (saved !== undefined) process.env.BREE_WORKER_SECRET = saved;
});

test("close waits for requests in flight, then refuses new ones", async () => {
  const w = await serve(sample, { port: 0, host: "127.0.0.1", secret: SECRET, log: () => {} });
  answer = () => ({ ok: true, result: { run_id: "r" } });
  const text = JSON.stringify({ protocol: 2 });
  const pending = fetch(`${w.url}/describe`, { method: "POST", headers: { "bree-signature": sign(SECRET, text) }, body: text });
  const res = await pending;
  await w.close();
  assert.equal(res.status, 200);
  await assert.rejects(fetch(`${w.url}/describe`, { method: "POST", body: text }));
});

test("the CLI describes an extension", () => {
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const entry = fileURLToPath(new URL("./sample.js", import.meta.url));
  const r = spawnSync(process.execPath, [cli, "describe", entry], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), sample.describe());
  const bad = spawnSync(process.execPath, [cli, "describe", "missing.js"], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /doesn't exist/);
});

test("the CLI generates and prints a secret when none is set", async () => {
  const { spawn } = await import("node:child_process");
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const entry = fileURLToPath(new URL("./sample.js", import.meta.url));
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: "0" };
  delete env.BREE_WORKER_SECRET;
  const child = spawn(process.execPath, [cli, "serve", entry], { env });
  let stderr = "";
  let stdout = "";
  child.stderr.on("data", (c) => (stderr += c));
  await new Promise<void>((resolve) => child.stdout.on("data", (c) => {
    stdout += c;
    if (stdout.includes("listening")) resolve();
  }));
  child.kill("SIGTERM");
  const code = await new Promise((r) => child.on("exit", r));
  assert.match(stderr, /BREE_WORKER_SECRET=[0-9a-f]{64}\n/);
  assert.equal(code, 0);
});

test("host serves every extension on localhost, unsigned, and its calls carry a placeholder for the sandbox's identity", async () => {
  const other = extension({
    name: "other",
    permissions: {},
    workflowInstances: [workflowInstance({ type: "t", initial: () => ({}), on: [on.schedule("tick", async () => {})] })],
    schedules: [schedule({ id: "tick", cron: "0 * * * *", workflowInstance: "t", key: "t" })],
  });
  await assert.rejects(host([sample, sample], { port: 0, log: () => {} }), /two extensions are named sample/);
  const hosted = await host([sample, other], { port: 0, log: () => {} });
  try {
    assert.match(hosted.url, /^http:\/\/127\.0\.0\.1:/);
    assert.equal((hosted.server.address() as AddressInfo).address, "127.0.0.1");
    const index = await fetch(`${hosted.url}/`);
    assert.deepEqual(await index.json(), { protocol: 2, extensions: ["other", "sample"] });
    assert.equal((await fetch(`${hosted.url}/nope`)).status, 404);

    const call = (path: string, body: unknown) =>
      fetch(`${hosted.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const described = await call("/sample/describe", { protocol: 2 });
    assert.equal(described.status, 200);
    assert.deepEqual(await described.json(), sample.describe());
    assert.equal((await call("/missing/describe", { protocol: 2 })).status, 404);
    assert.equal((await call("/sample/other", {})).status, 404);

    received.length = 0;
    answer = (action) => (action === "agents.run" ? { ok: true, result: { run_id: "run-1" } } : { ok: true, result: {} });
    const handled = await call("/sample/handle", handleRequest());
    assert.equal(handled.status, 200);
    assert.ok(received.length > 0);
    for (const c of received) {
      assert.equal(c.token, "tok-1");
      assert.equal(c.auth, "Bearer placeholder");
    }
  } finally {
    await hosted.close();
  }
});
