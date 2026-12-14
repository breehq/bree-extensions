import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { httpCaller } from "./client.js";
import type { Extension } from "./define.js";
import type { HandleRequest, ToolRequest } from "./protocol.js";
import { PROTOCOL } from "./protocol.js";
import { runHandle, runTool, type Outcome } from "./runtime.js";

export const SIGNATURE_HEADER = "bree-signature";
export const DEFAULT_TOLERANCE_S = 300;
export const DEFAULT_MAX_BODY_BYTES = 32 * 1024 * 1024;
export const MIN_SECRET_BYTES = 32;

/** Builds a `bree-signature` header value for a body, as the core does. */
export function sign(secret: string, body: string, timestamp = Math.floor(Date.now() / 1000)): string {
  const mac = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

export type SignatureCheck = { ok: true } | { ok: false; reason: string };

/** Verifies a `bree-signature` header: any v1 may match; the timestamp must be within the tolerance either way. */
export function verifySignature(
  secret: string,
  header: string | undefined,
  body: string | Buffer,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = DEFAULT_TOLERANCE_S,
): SignatureCheck {
  if (!header) return { ok: false, reason: "missing signature" };
  let t: number | undefined;
  const sigs: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t" && /^\d+$/.test(v)) t = Number(v);
    else if (k === "v1" && /^[0-9a-f]{64}$/i.test(v)) sigs.push(v.toLowerCase());
  }
  if (t === undefined || sigs.length === 0) return { ok: false, reason: "malformed signature" };
  if (Math.abs(nowSeconds - t) > toleranceSeconds) return { ok: false, reason: "signature timestamp outside tolerance" };
  const expected = createHmac("sha256", secret)
    .update(`${t}.`)
    .update(body)
    .digest();
  let ok = false;
  for (const s of sigs) {
    const given = Buffer.from(s, "hex");
    if (given.length === expected.length && timingSafeEqual(given, expected)) ok = true;
  }
  return ok ? { ok: true } : { ok: false, reason: "signature mismatch" };
}

export interface ServeOptions {
  /** Defaults to $PORT, then 8080. 0 picks a free port. */
  port?: number;
  host?: string;
  /** Defaults to $BREE_WORKER_SECRET. Required. */
  secret?: string;
  maxBodyBytes?: number;
  toleranceSeconds?: number;
  /** Close gracefully on SIGTERM and SIGINT, then exit. */
  handleSignals?: boolean;
  /** How long close() waits for requests in flight. */
  shutdownGraceMs?: number;
  /** Receives one structured line per request; defaults to JSON on stdout. */
  log?: (line: Record<string, unknown>) => void;
  fetch?: typeof fetch;
}

export interface Worker {
  readonly server: Server;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      reject(new HttpError(413, `body over ${limit} bytes`));
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    req.on("data", (c: Buffer) => {
      if (failed) return;
      size += c.length;
      if (size > limit) {
        failed = true;
        reject(new HttpError(413, `body over ${limit} bytes`));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => !failed && resolve(Buffer.concat(chunks)));
    req.on("error", (e) => !failed && reject(e));
  });
}

function send(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

type Op = "describe" | "handle" | "tool";

interface Dispatch {
  /** The extension and operation a path names, or null for none. */
  route(path: string): { ext: Extension; manifest: unknown; op: Op } | null;
  /** Answers to GET requests, by path. */
  index?(path: string): unknown;
  /** Checks a POST body; throws an HttpError to refuse it. */
  verify(req: IncomingMessage, raw: Buffer): void;
  hosted: boolean;
}

interface Listening {
  server: Server;
  port: number;
  url: string;
  close(): Promise<void>;
}

async function listen(dispatch: Dispatch, label: Record<string, unknown>, options: ServeOptions, defaultHost: string): Promise<Listening> {
  const envPort = process.env.PORT ? Number(process.env.PORT) : undefined;
  const port = options.port ?? (envPort !== undefined && Number.isInteger(envPort) ? envPort : 8080);
  const limit = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const log = options.log ?? ((line) => process.stdout.write(JSON.stringify(line) + "\n"));
  const inflight = new Set<Promise<void>>();
  let closing = false;

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const started = Date.now();
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    const line: Record<string, unknown> = { level: "info", msg: "request", ...label, path };
    try {
      if (closing) throw new HttpError(503, "shutting down");
      if (req.method === "GET" && dispatch.index) {
        const answer = dispatch.index(path);
        if (answer === undefined) throw new HttpError(404, `no route ${path}`);
        line.status = 200;
        send(res, 200, answer);
        return;
      }
      const route = dispatch.route(path);
      if (!route) throw new HttpError(404, `no route ${path}`);
      line.extension = route.ext.name;
      if (req.method !== "POST") throw new HttpError(405, `${req.method} isn't allowed; use POST`);
      const raw = await readBody(req, limit);
      dispatch.verify(req, raw);
      let body: unknown;
      try {
        body = JSON.parse(raw.toString("utf8"));
      } catch {
        throw new HttpError(400, "the body isn't JSON");
      }
      let outcome: Outcome<unknown>;
      if (route.op === "describe") {
        const p = (body as { protocol?: unknown })?.protocol;
        if (p !== PROTOCOL) throw new HttpError(400, `unsupported protocol ${JSON.stringify(p)}; this worker speaks ${PROTOCOL}`);
        outcome = { status: 200, body: route.manifest };
      } else if (route.op === "handle") {
        const r = body as Partial<HandleRequest>;
        Object.assign(line, {
          delivery: r.delivery?.id,
          attempt: r.delivery?.attempt,
          kind: r.delivery?.kind,
          workflow_instance_id: r.workflow_instance?.id,
          workflow_instance_type: r.workflow_instance?.type,
          key: r.workflow_instance?.key,
          event: r.event?.id,
          version: r.extension?.version,
        });
        const caller = httpCaller(String(r.api ?? ""), String(r.delivery?.token ?? ""), { fetch: options.fetch, hosted: dispatch.hosted });
        outcome = await runHandle(route.ext, body, caller);
      } else {
        const r = body as Partial<ToolRequest>;
        Object.assign(line, { call: r.call?.id, tool: r.tool, workflow_instance_id: r.workflow_instance?.id, key: r.workflow_instance?.key, version: r.extension?.version });
        const caller = httpCaller(String(r.api ?? ""), String(r.call?.token ?? ""), { fetch: options.fetch, hosted: dispatch.hosted });
        outcome = await runTool(route.ext, body, caller);
      }
      line.status = outcome.status;
      const err = (outcome.body as { error?: unknown }).error;
      if (outcome.status !== 200) {
        line.level = outcome.status === 409 ? "warn" : "error";
        line.error = err;
      } else if (route.op === "tool" && err !== undefined) {
        line.tool_error = err;
      }
      send(res, outcome.status, outcome.body);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      const message = e instanceof Error ? e.message : String(e);
      Object.assign(line, { level: status >= 500 ? "error" : "warn", status, error: message });
      if (!res.headersSent) send(res, status, { error: message });
    } finally {
      line.ms = Date.now() - started;
      log(line);
    }
  };

  const server = createServer((req, res) => {
    const p = handle(req, res);
    inflight.add(p);
    void p.finally(() => inflight.delete(p));
  });
  server.requestTimeout = 0;
  const bind = options.host ?? defaultHost;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bind, () => resolve());
  });
  const address = server.address() as AddressInfo;
  const host = bind !== "0.0.0.0" ? bind : "127.0.0.1";

  let closed: Promise<void> | undefined;
  const close = () => {
    closed ??= (async () => {
      closing = true;
      const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      const grace = options.shutdownGraceMs ?? 30_000;
      await Promise.race([Promise.allSettled([...inflight]), new Promise((r) => setTimeout(r, grace).unref())]);
      server.closeAllConnections();
      await stopped;
    })();
    return closed;
  };

  if (options.handleSignals) {
    const stop = (signal: string) => {
      log({ level: "info", msg: "shutting down", ...label, signal });
      void close().then(() => process.exit(0));
    };
    process.once("SIGTERM", () => stop("SIGTERM"));
    process.once("SIGINT", () => stop("SIGINT"));
  }

  log({ level: "info", msg: "listening", ...label, port: address.port });
  return { server, port: address.port, url: `http://${host}:${address.port}`, close };
}

/** Serves an extension's worker: POST /describe, /handle and /tool, signed by the core. */
export async function serve(ext: Extension, options: ServeOptions = {}): Promise<Worker> {
  const secret = options.secret ?? process.env.BREE_WORKER_SECRET;
  if (!secret) throw new Error("serve(): a secret is required (options.secret or BREE_WORKER_SECRET)");
  if (Buffer.byteLength(secret) < MIN_SECRET_BYTES) throw new Error(`serve(): the secret must be at least ${MIN_SECRET_BYTES} bytes`);
  const tolerance = options.toleranceSeconds ?? DEFAULT_TOLERANCE_S;
  const manifest = ext.describe();
  return listen(
    {
      route: (path) => (path === "/describe" || path === "/handle" || path === "/tool" ? { ext, manifest, op: path.slice(1) as Op } : null),
      verify: (req, raw) => {
        const check = verifySignature(secret, req.headers[SIGNATURE_HEADER] as string | undefined, raw, undefined, tolerance);
        if (!check.ok) throw new HttpError(401, check.reason);
      },
      hosted: false,
    },
    { extension: ext.name },
    options,
    "0.0.0.0",
  );
}

export interface HostOptions extends Omit<ServeOptions, "secret" | "toleranceSeconds"> {}

/**
 * Serves every extension of a repository from one process, as Bree hosts
 * them: GET / lists them, and POST /<name>/describe, /handle and /tool reach
 * one. It listens on localhost only and checks no signature: in a hosted
 * sandbox the runner, which verifies the core's token, is the only way in.
 * Calls to the core carry the delivery's token in `bree-token`, and leave
 * `Authorization` to the sandbox's egress gateway, which puts the sandbox's
 * own identity there.
 */
export async function host(exts: Extension[], options: HostOptions = {}): Promise<Worker> {
  const byName = new Map<string, { ext: Extension; manifest: unknown }>();
  for (const ext of exts) {
    if (byName.has(ext.name)) throw new Error(`host(): two extensions are named ${ext.name}`);
    byName.set(ext.name, { ext, manifest: ext.describe() });
  }
  return listen(
    {
      index: (path) => (path === "/" ? { protocol: PROTOCOL, extensions: [...byName.keys()].sort() } : undefined),
      route: (path) => {
        const m = /^\/([a-z0-9][a-z0-9-]*)\/(describe|handle|tool)$/.exec(path);
        const found = m && byName.get(m[1]!);
        return found ? { ...found, op: m![2] as Op } : null;
      },
      verify: () => {},
      hosted: true,
    },
    { extensions: byName.size },
    options,
    "127.0.0.1",
  );
}
