import { AbortedError, ActionError, isEffect, makeActions, type ActionChecks, type Invoke } from "./actions.js";
import { DefinitionError, parsePath, validateWhere } from "./conditions.js";
import type { WorkflowInstanceView, Context, DeliveryView, TimerOptions, ToolContext, WaitOptions } from "./context.js";
import { RUN_NAME, type CompiledWorkflowInstance, type Extension, type Handler } from "./define.js";
import { parseDuration } from "./duration.js";
import type { WorkflowInstanceInfo, HandleRequest, HandleResponse, Json, JsonObject, ToolRequest, ToolResponse, WaitSpec, TimerSpec } from "./protocol.js";
import { PROTOCOL } from "./protocol.js";
import { checkValue, validateSchema } from "./schema.js";

export const MAX_STATE_BYTES = 256 * 1024;
export const DEFAULT_DEADLINE_MS = 60_000;

/** Sends one action to the core. Resolves with its result, throws ActionError for a refusal and anything else when unreachable. */
export type Caller = (action: string, args: JsonObject, seq: number | undefined, signal: AbortSignal) => Promise<Json | undefined>;

export interface ErrorBody {
  error: string;
  code?: string;
}

export interface Outcome<T> {
  status: number;
  body: T | ErrorBody;
}

/** A malformed request: answered 400. */
export class ProtocolError extends Error {
  override name = "ProtocolError";
}

/** The handler can't run or failed: answered 500 so the core retries, then parks the workflow instance. */
export class HandlerError extends Error {
  override name = "HandlerError";
}

class Run {
  private seq = 0;
  aborted: AbortedError | undefined;
  readonly controller = new AbortController();

  constructor(private readonly caller: Caller) {}

  abort(e: AbortedError) {
    if (this.aborted) return;
    this.aborted = e;
    this.controller.abort(e);
  }

  invoke: Invoke = async (action, args) => {
    if (this.aborted) throw this.aborted;
    const seq = isEffect(action, args) ? ++this.seq : undefined;
    try {
      return await this.caller(action, args, seq, this.controller.signal);
    } catch (e) {
      if (e instanceof ActionError) {
        if (e.code === "stale") this.abort(new AbortedError("stale", e.message));
        throw e;
      }
      if (this.aborted) throw this.aborted;
      const err = new AbortedError("transport", `${action}: the core couldn't be reached: ${(e as Error)?.message ?? e}`);
      this.abort(err);
      throw err;
    }
  };

  async race(deadlineMs: number, fn: () => unknown): Promise<{ error?: unknown; value?: unknown }> {
    const timer = setTimeout(() => this.abort(new AbortedError("deadline", `the handler passed its ${deadlineMs} ms deadline`)), deadlineMs);
    const aborted = new Promise<{ error: unknown }>((resolve) => {
      if (this.controller.signal.aborted) resolve({ error: this.aborted });
      this.controller.signal.addEventListener("abort", () => resolve({ error: this.aborted }), { once: true });
    });
    const work = Promise.resolve()
      .then(fn)
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
    try {
      return await Promise.race([work, aborted]);
    } finally {
      clearTimeout(timer);
    }
  }

  abortedOutcome(): Outcome<never> | undefined {
    const a = this.aborted;
    if (!a) return undefined;
    const status = a.reason === "stale" ? 409 : a.reason === "deadline" ? 504 : 502;
    return { status, body: { error: a.message, code: a.reason } };
  }
}

function errorOutcome(e: unknown): Outcome<never> {
  if (e instanceof ProtocolError) return { status: 400, body: { error: e.message, code: "invalid_request" } };
  if (e instanceof ActionError) return { status: 500, body: { error: e.message, code: e.code } };
  const message = e instanceof Error ? e.message : String(e);
  return { status: 500, body: { error: message || "the handler failed", code: "handler_failed" } };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function checkInstance(a: unknown, at: string): WorkflowInstanceInfo {
  if (!isObject(a)) throw new ProtocolError(`${at}: an object is required`);
  for (const f of ["id", "type", "key"] as const) if (typeof a[f] !== "string") throw new ProtocolError(`${at}.${f}: a string is required`);
  if (typeof a.new !== "boolean") throw new ProtocolError(`${at}.new: a boolean is required`);
  if (a.keys !== undefined && !Array.isArray(a.keys)) throw new ProtocolError(`${at}.keys: an array is required`);
  return a as unknown as WorkflowInstanceInfo;
}

function checkCommon(r: unknown): asserts r is Record<string, unknown> {
  if (!isObject(r)) throw new ProtocolError("the request body must be a JSON object");
  if (r.protocol !== PROTOCOL) throw new ProtocolError(`unsupported protocol ${JSON.stringify(r.protocol)}; this worker speaks ${PROTOCOL}`);
  if (typeof r.api !== "string") throw new ProtocolError(`"api" is required`);
  if (!isObject(r.extension)) throw new ProtocolError(`"extension" is required`);
}

export function checkHandleRequest(r: unknown): HandleRequest {
  checkCommon(r);
  const d = r.delivery;
  if (!isObject(d)) throw new ProtocolError(`"delivery" is required`);
  if (typeof d.id !== "string" || typeof d.token !== "string" || typeof d.kind !== "string") {
    throw new ProtocolError(`delivery.id, delivery.token and delivery.kind are required`);
  }
  checkInstance(r.workflow_instance, "workflow_instance");
  const e = r.event;
  if (!isObject(e) || typeof e.source !== "string" || typeof e.type !== "string" || typeof e.received_at !== "string") {
    throw new ProtocolError(`"event" with source, type and received_at is required`);
  }
  if (Number.isNaN(Date.parse(e.received_at))) throw new ProtocolError(`event.received_at is not a time`);
  return r as unknown as HandleRequest;
}

export function checkToolRequest(r: unknown): ToolRequest {
  checkCommon(r);
  const c = r.call;
  if (!isObject(c) || typeof c.id !== "string" || typeof c.token !== "string") throw new ProtocolError(`call.id and call.token are required`);
  if (typeof r.tool !== "string") throw new ProtocolError(`"tool" is required`);
  if (r.arguments !== undefined && !isObject(r.arguments)) throw new ProtocolError(`"arguments" must be an object`);
  if (r.workflow_instance !== undefined && r.workflow_instance !== null) checkInstance(r.workflow_instance, "workflow_instance");
  return r as unknown as ToolRequest;
}

/** The handler for a delivery; null for a task outcome or an idle delivery the workflow instance doesn't handle. */
function route(a: CompiledWorkflowInstance, req: HandleRequest): Handler<any> | null {
  const d = req.delivery;
  const known = (m: Map<string, unknown>) => (m.size ? [...m.keys()].join(", ") : "none");
  const type = a.def.type;
  switch (d.kind) {
    case "event": {
      if (req.event.source === "schedule") {
        const id = d.subscription?.startsWith("schedule:") ? d.subscription.slice("schedule:".length) : (d.subscription ?? req.event.type);
        const h = a.schedules.get(id) ?? a.subscriptions.get(id);
        if (!h) throw new HandlerError(`workflow instance type "${type}" has no on.schedule("${id}") (schedules: ${known(a.schedules)})`);
        return h;
      }
      const h = d.subscription ? a.subscriptions.get(d.subscription) : undefined;
      if (!h) throw new HandlerError(`workflow instance type "${type}" has no subscription "${d.subscription}" (subscriptions: ${known(a.subscriptions)})`);
      return h;
    }
    case "wait": {
      const h = d.wait ? a.waits.get(d.wait) : undefined;
      if (!h) throw new HandlerError(`workflow instance type "${type}" has no on.wait("${d.wait}") (waits: ${known(a.waits)})`);
      return h;
    }
    case "wait_expired": {
      const h = d.wait ? a.waitsExpired.get(d.wait) : undefined;
      if (!h) throw new HandlerError(`workflow instance type "${type}" has no on.waitExpired("${d.wait}") (expired waits: ${known(a.waitsExpired)})`);
      return h;
    }
    case "timer": {
      const h = d.timer ? a.timers.get(d.timer) : undefined;
      if (!h) throw new HandlerError(`workflow instance type "${type}" has no on.timer("${d.timer}") (timers: ${known(a.timers)})`);
      return h;
    }
    case "task": {
      const which = req.event.type.startsWith("task.") ? req.event.type.slice("task.".length) : req.event.type;
      return a.tasks.get(which) ?? null;
    }
    case "idle":
      return a.idle ?? null;
    case "agent_run": {
      const name = (req.event.payload as { name?: unknown } | null)?.name;
      const h = typeof name === "string" ? a.agentRuns.get(name) : undefined;
      if (!h) throw new HandlerError(`workflow instance type "${type}" has no on.agentRun(${JSON.stringify(name)}) (agent runs: ${known(a.agentRuns)})`);
      return h;
    }
    case "emitted":
    case "interaction":
    case "installed": {
      const h = a[d.kind];
      if (!h) throw new HandlerError(`workflow instance type "${type}" has no on.${d.kind}(handler)`);
      return h;
    }
    default:
      throw new HandlerError(`unknown delivery kind "${d.kind}"`);
  }
}

interface PreparedState {
  state: unknown;
  original: string | undefined;
}

function prepareState(ext: Extension, a: CompiledWorkflowInstance, info: WorkflowInstanceInfo): PreparedState {
  const initial = () => (a.def.initial ? a.def.initial() : {});
  if (info.new) return { state: initial(), original: undefined };
  const version = info.state_version ?? ext.stateVersion;
  if (!Number.isInteger(version) || version < 1) throw new ProtocolError(`workflow_instance.state_version must be a positive integer`);
  if (version > ext.stateVersion) {
    throw new HandlerError(
      `workflow instance "${info.key}" has state version ${version}, written by a newer version of "${ext.name}" (this one reads up to ${ext.stateVersion}); refusing to read it`,
    );
  }
  const raw = info.state ?? null;
  const original = version === ext.stateVersion && raw !== null ? JSON.stringify(raw) : undefined;
  if (raw === null) return { state: initial(), original };
  if (version < ext.stateVersion) {
    if (!a.def.migrate) {
      throw new HandlerError(`workflow instance "${info.key}" has state version ${version}, but workflow instance type "${a.def.type}" has no migrate() to reach ${ext.stateVersion}`);
    }
    return { state: a.def.migrate(structuredClone(raw), version), original };
  }
  return { state: structuredClone(raw), original };
}

function serializeState(state: unknown, key: string): { json: Json; text: string } {
  let text: string | undefined;
  try {
    text = JSON.stringify(state);
  } catch (e) {
    throw new HandlerError(`workflow instance "${key}": state isn't JSON: ${(e as Error).message}`);
  }
  if (text === undefined) throw new HandlerError(`workflow instance "${key}": state must be a JSON value, not ${typeof state}`);
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_STATE_BYTES) throw new HandlerError(`workflow instance "${key}": state is ${bytes} bytes, over the ${MAX_STATE_BYTES}-byte limit`);
  return { json: JSON.parse(text) as Json, text };
}

function toIso(v: Date | string, what: string): string {
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) throw new DefinitionError(`${what}: not a valid time: ${JSON.stringify(v)}`);
  return d.toISOString();
}

function instanceView(info: WorkflowInstanceInfo): WorkflowInstanceView {
  return { id: info.id, type: info.type, key: info.key, keys: [...(info.keys ?? [info.key])], new: info.new };
}

function checksFor(ext: Extension, instance: CompiledWorkflowInstance | undefined): ActionChecks {
  const tools = (action: string, names: string[] | undefined) => {
    for (const name of names ?? []) {
      const t = ext.tools.get(name);
      if (!t) throw new DefinitionError(`${action}: tool "${name}" isn't defined by this extension`);
      if (t.workflowInstance === undefined) throw new DefinitionError(`${action}: tool "${name}" is an organization tool; only provenance tools are offered to agents this extension starts`);
      if (instance && t.workflowInstance !== instance.def.type) {
        throw new DefinitionError(`${action}: tool "${name}" belongs to workflow instance type "${t.workflowInstance}", not "${instance.def.type}"`);
      }
    }
  };
  return {
    tasksStart: (names) => tools("tasks.start", names),
    agentsRun: (args) => {
      if (!args || typeof args.name !== "string" || !RUN_NAME.test(args.name)) throw new DefinitionError(`agents.run: name ${JSON.stringify(args?.name)} must match ${RUN_NAME}`);
      if (instance && !instance.agentRuns.has(args.name)) {
        throw new DefinitionError(`agents.run: workflow instance type "${instance.def.type}" has no on.agentRun("${args.name}") to receive the answer`);
      }
      if (!args.answer_schema || typeof args.answer_schema !== "object") throw new DefinitionError(`agents.run: answer_schema (a JSON schema object) is required`);
      validateSchema(args.answer_schema, "agents.run answer_schema");
      tools("agents.run", args.tools);
    },
  };
}

export interface RunOptions {
  /** Overrides the request's deadline_ms. */
  deadlineMs?: number;
}

/** Runs one /handle delivery. Never throws: every failure is an outcome with a status. */
export async function runHandle(ext: Extension, body: unknown, caller: Caller, options: RunOptions = {}): Promise<Outcome<HandleResponse>> {
  let req: HandleRequest;
  let compiled: CompiledWorkflowInstance;
  let handler: Handler<any> | null;
  let prepared: PreparedState;
  try {
    req = checkHandleRequest(body);
    const a = ext.workflowInstances.get(req.workflow_instance.type);
    if (!a) throw new HandlerError(`no workflow instance type "${req.workflow_instance.type}" in "${ext.name}" (types: ${[...ext.workflowInstances.keys()].join(", ")})`);
    compiled = a;
    handler = route(a, req);
    prepared = prepareState(ext, a, req.workflow_instance);
  } catch (e) {
    return errorOutcome(e);
  }

  const run = new Run(caller);
  const waits = new Map<string, WaitSpec>();
  const cancelWaits = new Set<string>();
  const timers = new Map<string, TimerSpec>();
  const cancelTimers = new Set<string>();
  let done = false;
  let declined = false;
  let state = prepared.state;
  const now = () => new Date(req.event.received_at);
  const d = req.delivery;
  const delivery: DeliveryView = {
    id: d.id,
    attempt: d.attempt ?? 1,
    kind: d.kind,
    subscription: d.subscription ?? null,
    wait: d.wait ?? null,
    timer: d.timer ?? null,
    replay: d.replay === true,
  };

  const ctx: Context = {
    ...makeActions(run.invoke, checksFor(ext, compiled)),
    event: req.event,
    get state() {
      return state;
    },
    set state(v) {
      state = v;
    },
    instance: instanceView(req.workflow_instance),
    delivery,
    extension: { id: String(req.extension.id ?? ""), name: String(req.extension.name ?? ext.name), version: String(req.extension.version ?? "") },
    signal: run.controller.signal,
    now,
    wait(o: WaitOptions) {
      const at = `ctx.wait(${JSON.stringify(o?.name)})`;
      if (!o || typeof o.name !== "string" || o.name === "") throw new DefinitionError(`ctx.wait: a name is required`);
      if (!compiled.waits.has(o.name)) {
        throw new DefinitionError(`${at}: workflow instance type "${compiled.def.type}" has no on.wait("${o.name}") to receive it`);
      }
      if (typeof o.source !== "string" || typeof o.type !== "string") throw new DefinitionError(`${at}: source and type are required`);
      if (!isObject(o.match) || Object.keys(o.match).length === 0) {
        throw new DefinitionError(`${at}: "match" needs at least one equality, e.g. {"check_suite.head_sha": sha}`);
      }
      for (const [path, v] of Object.entries(o.match)) {
        parsePath(path, `${at} match["${path}"]`);
        if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
          throw new DefinitionError(`${at}: match["${path}"] must be a string, number or boolean; got ${JSON.stringify(v)}`);
        }
      }
      validateWhere(o.where, `${at} where`);
      if (o.deadline !== undefined && o.after !== undefined) throw new DefinitionError(`${at}: give "deadline" or "after", not both`);
      if ((o.deadline !== undefined || o.after !== undefined) && !compiled.waitsExpired.has(o.name)) {
        throw new DefinitionError(`${at}: a deadline needs on.waitExpired("${o.name}") to receive the expiry`);
      }
      const spec: WaitSpec = { name: o.name, source: o.source, type: o.type, match: { ...o.match } };
      if (o.actions) spec.actions = [...o.actions];
      if (o.where && Object.keys(o.where).length > 0) spec.where = structuredClone(o.where);
      if (o.deadline !== undefined) spec.deadline = toIso(o.deadline, `${at} deadline`);
      if (o.after !== undefined) spec.deadline = new Date(now().getTime() + parseDuration(o.after)).toISOString();
      waits.set(o.name, spec);
      cancelWaits.delete(o.name);
    },
    cancelWait(name: string) {
      waits.delete(name);
      cancelWaits.add(name);
    },
    timer(name: string, o: TimerOptions) {
      const at = `ctx.timer(${JSON.stringify(name)})`;
      if (typeof name !== "string" || name === "") throw new DefinitionError(`ctx.timer: a name is required`);
      if (!compiled.timers.has(name)) throw new DefinitionError(`${at}: workflow instance type "${compiled.def.type}" has no on.timer("${name}") to receive it`);
      if (!o || (o.at === undefined) === (o.after === undefined)) throw new DefinitionError(`${at}: give exactly one of {at} or {after}`);
      const iso = o.at !== undefined ? toIso(o.at, at) : new Date(now().getTime() + parseDuration(o.after!)).toISOString();
      timers.set(name, { name, at: iso });
      cancelTimers.delete(name);
    },
    cancelTimer(name: string) {
      timers.delete(name);
      cancelTimers.add(name);
    },
    done() {
      done = true;
    },
    decline() {
      if (!req.workflow_instance.new) throw new DefinitionError(`ctx.decline() is only for a new workflow instance's first delivery; use ctx.done() to end a workflow instance`);
      declined = true;
    },
  };

  const deadline = options.deadlineMs ?? d.deadline_ms ?? DEFAULT_DEADLINE_MS;
  const r = await run.race(deadline, () => handler?.(ctx));
  const aborted = run.abortedOutcome();
  if (aborted) return aborted;
  if ("error" in r) return errorOutcome(r.error);

  try {
    const response: HandleResponse = {
      state_version: ext.stateVersion,
      decline: declined,
      waits: declined ? [] : [...waits.values()],
      cancel_waits: declined ? [] : [...cancelWaits],
      timers: declined ? [] : [...timers.values()],
      cancel_timers: declined ? [] : [...cancelTimers],
      done: declined ? false : done,
    };
    if (!declined) {
      const s = serializeState(state, req.workflow_instance.key);
      if (s.text !== prepared.original) response.state = s.json;
    }
    return { status: 200, body: response };
  } catch (e) {
    return errorOutcome(e);
  }
}

/** Runs one /tool call. Never throws. A tool's own failure is answered 200 with {error}, which goes to the agent. */
export async function runTool(ext: Extension, body: unknown, caller: Caller, options: RunOptions = {}): Promise<Outcome<ToolResponse>> {
  let req: ToolRequest;
  try {
    req = checkToolRequest(body);
  } catch (e) {
    return errorOutcome(e);
  }
  const t = ext.tools.get(req.tool);
  if (!t) return { status: 200, body: { error: `"${ext.name}" has no tool "${req.tool}"` } };
  const args = (req.arguments ?? {}) as JsonObject;
  const problems = checkValue(t.input, args);
  if (problems.length > 0) return { status: 200, body: { error: `invalid arguments: ${problems.join("; ")}` } };

  let prepared: PreparedState = { state: null, original: undefined };
  let instanceInfo: WorkflowInstanceInfo | null = null;
  if (t.workflowInstance !== undefined) {
    if (!req.workflow_instance) return { status: 200, body: { error: `tool "${t.name}" needs the calling workflow instance, and none was given` } };
    if (req.workflow_instance.type !== t.workflowInstance) return { status: 200, body: { error: `tool "${t.name}" belongs to workflow instance type "${t.workflowInstance}", not "${req.workflow_instance.type}"` } };
    try {
      prepared = prepareState(ext, ext.workflowInstances.get(t.workflowInstance)!, req.workflow_instance);
    } catch (e) {
      return errorOutcome(e);
    }
    instanceInfo = req.workflow_instance;
  }

  const run = new Run(caller);
  let state = prepared.state;
  const ctx: ToolContext = {
    ...makeActions(run.invoke, checksFor(ext, t.workflowInstance !== undefined ? ext.workflowInstances.get(t.workflowInstance) : undefined)),
    get state() {
      return state;
    },
    set state(v) {
      state = v;
    },
    instance: instanceInfo ? instanceView(instanceInfo) : null,
    call: { id: req.call.id },
    caller: req.caller,
    tool: t.name,
    extension: { id: String(req.extension.id ?? ""), name: String(req.extension.name ?? ext.name), version: String(req.extension.version ?? "") },
    now: () => new Date(),
    signal: run.controller.signal,
  };

  const r = await run.race(options.deadlineMs ?? req.call.deadline_ms ?? 30_000, () => t.handler(ctx, args));
  const aborted = run.abortedOutcome();
  if (aborted) return aborted;
  if ("error" in r) {
    const e = r.error;
    return { status: 200, body: { error: e instanceof Error ? e.message : String(e) } };
  }
  try {
    const result = (r.value === undefined ? "ok" : r.value) as Json;
    const resultText = JSON.stringify(result);
    if (resultText === undefined) throw new HandlerError(`tool "${t.name}" returned a value that isn't JSON`);
    const response: ToolResponse = { result: JSON.parse(resultText) as Json };
    if (instanceInfo) {
      const s = serializeState(state, instanceInfo.key);
      if (s.text !== prepared.original) {
        response.state = s.json;
        response.state_version = ext.stateVersion;
      }
    }
    return { status: 200, body: response };
  } catch (e) {
    return { status: 200, body: { error: e instanceof Error ? e.message : String(e) } };
  }
}
