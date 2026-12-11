import { isDeepStrictEqual } from "node:util";
import { ActionError, isEffect } from "./actions.js";
import { explainWhere, matchesWhere, parsePath, renderKeys, resolvePath } from "./conditions.js";
import type { Extension } from "./define.js";
import { events } from "./events.js";
import type {
  ActorInfo,
  DeliveryKind,
  Envelope,
  HandleRequest,
  HandleResponse,
  Json,
  JsonObject,
  Manifest,
  SubscriptionManifest,
  TimerSpec,
  ToolCaller,
  ToolRequest,
  WaitSpec,
} from "./protocol.js";
import { runHandle, runTool, type Caller, type ErrorBody } from "./runtime.js";

export { events, fixture, listFixtures, deepMerge, DEFAULT_TIME } from "./events.js";
export type { EventOptions, DeepPartial } from "./events.js";
import type { TaskEventKind, TaskEventPayload } from "./bree.js";

export interface CallInfo {
  action: string;
  /** Position among this delivery's effect calls, from 1; undefined for reads. */
  seq: number | undefined;
  /** How many calls to this action came before, in this delivery. */
  index: number;
}

export type Responder = Json | ActionError | ((args: any, call: CallInfo) => unknown);

/** Scripted answers per action: a value, a function of the call's arguments, an ActionError (see fail()), or sequence(...) for successive calls. */
export type Responses = Record<string, Responder | Responder[]>;

export interface Call {
  action: string;
  args: JsonObject;
  seq: number | undefined;
  effect: boolean;
  result?: Json;
  error?: { code: string; message: string };
}

export interface ActorInput<S = any> {
  type?: string;
  key?: string;
  keys?: string[];
  id?: string;
  /** Existing state. Omit for an actor that doesn't exist yet. */
  state?: S;
  state_version?: number;
  new?: boolean;
}

export interface DeliverInput<S = any> {
  event: Envelope<any>;
  kind?: DeliveryKind;
  /** The subscription id; found by matching the event when omitted. */
  subscription?: string;
  wait?: string;
  timer?: string;
  actor?: ActorInput<S>;
  responses?: Responses;
  attempt?: number;
  replay?: boolean;
  deadlineMs?: number;
}

export interface DeliverResult<S = any> {
  status: number;
  /** The /handle response the core would receive. */
  result: HandleResponse;
  /** Every call the handler made, in order. */
  calls: Call[];
  /** The effect calls only: what the journal would record. */
  effects: Call[];
  /** The actor's state after the delivery. */
  state: S;
  actor: ActorInfo;
  request: HandleRequest;
}

export interface AttemptResult<S = any> extends Omit<DeliverResult<S>, "result" | "state"> {
  result?: HandleResponse;
  state?: S;
  error?: ErrorBody;
}

export interface Route {
  actorType: string;
  subscription: string;
  keys: string[];
  start: boolean;
}

export interface Explanation extends Route {
  matched: boolean;
  reasons: string[];
}

export interface ToolInput<S = any> {
  actor?: ActorInput<S>;
  caller?: Partial<ToolCaller>;
  responses?: Responses;
  deadlineMs?: number;
}

export interface ToolResult<S = any> {
  status: number;
  result?: Json;
  error?: string;
  state?: S;
  calls: Call[];
  effects: Call[];
}

function defaultResult(action: string, args: JsonObject, n: number): Json {
  const method = String(args.method ?? "GET").toUpperCase();
  switch (action) {
    case "github.request":
      return { status: method === "POST" ? 201 : method === "DELETE" ? 204 : 200, headers: {}, body: method === "DELETE" ? null : {} };
    case "http.request":
      return { status: 200, headers: {}, body: null };
    case "tasks.start":
      return {
        task: {
          id: `task-${n}`,
          title: (args.title as string) ?? null,
          status: "running",
          repository: (args.repository as string) ?? null,
          branch: `bree/task-${n}`,
          pull_request: (args.pull_request as number) ?? null,
          pull_request_url: null,
          result: null,
        },
      };
    case "tasks.get":
      return { task: { id: String(args.task_id), status: "running" } };
    case "agents.run":
      return { run_id: `run-${n}`, agent_id: `agent-run-${n}` };
    case "slack.post": {
      const thread = args.thread as JsonObject | undefined;
      return { channel: String(args.channel ?? thread?.channel ?? "C0000000000"), ts: `1765443600.${String(n).padStart(6, "0")}` };
    }
    case "slack.dm":
      return { channel: "D0000000000", ts: `1765443600.${String(n).padStart(6, "0")}` };
    case "people.lookup": {
      const login = (args.github_login ?? args.handle ?? args.slack_user) as string;
      return {
        person: {
          handle: String(args.handle ?? login),
          name: String(login),
          github_login: String(args.github_login ?? login),
          slack_user: String(args.slack_user ?? `U${String(login).toUpperCase()}`),
          member: true,
        },
      };
    }
    case "keys.claim":
      return { claimed: true };
    default:
      return null;
  }
}

class Script {
  readonly calls: Call[] = [];
  private seen = new Map<string, number>();
  private total = 0;

  constructor(
    private readonly responses: Responses = {},
    private readonly journal?: Call[],
  ) {}

  caller: Caller = async (action, args, seq) => {
    const index = this.seen.get(action) ?? 0;
    this.seen.set(action, index + 1);
    this.total += 1;
    const call: Call = { action, args: structuredClone(args), seq, effect: seq !== undefined };
    this.calls.push(call);
    try {
      let result: Json | undefined;
      const journaled = seq !== undefined ? this.journal?.[seq - 1] : undefined;
      if (this.journal && seq !== undefined) {
        if (!journaled || journaled.action !== action || !isDeepStrictEqual(journaled.args, call.args)) {
          throw new ActionError(
            "nondeterministic",
            `effect #${seq} is ${action} ${JSON.stringify(call.args)}, but the first attempt made ${journaled ? `${journaled.action} ${JSON.stringify(journaled.args)}` : "no such call"}`,
            { action },
          );
        }
        if (journaled.error) throw new ActionError(journaled.error.code, journaled.error.message, { action });
        result = journaled.result;
      } else {
        result = await this.answer(action, args, { action, seq, index });
      }
      call.result = result === undefined ? null : structuredClone(result);
      return result;
    } catch (e) {
      let err: ActionError;
      if (e instanceof ActionError) {
        const extra: ConstructorParameters<typeof ActionError>[2] = { action, details: e.details };
        if (e.retryAfter !== undefined) extra.retryAfter = e.retryAfter;
        if (e.status !== undefined) extra.status = e.status;
        if (e.body !== undefined) extra.body = e.body;
        err = e.action ? e : new ActionError(e.code, e.reason, extra);
      } else {
        err = new ActionError("failed", (e as Error)?.message ?? String(e), { action });
      }
      call.error = { code: err.code, message: err.message };
      throw err;
    }
  };

  private async answer(action: string, args: JsonObject, info: CallInfo): Promise<Json | undefined> {
    const given = this.responses[action];
    let r: Responder | undefined;
    if (isScriptArray(given)) r = given.length === 0 ? undefined : given[Math.min(info.index, given.length - 1)];
    else r = given as Responder | undefined;
    if (r === undefined) return defaultResult(action, args, this.total);
    if (r instanceof ActionError) throw r;
    if (typeof r === "function") {
      const v = (await r(structuredClone(args), info)) as Json | undefined;
      return v === undefined ? defaultResult(action, args, this.total) : v;
    }
    return structuredClone(r as Json);
  }
}

const SCRIPT = Symbol("script");

function isScriptArray(r: unknown): r is Responder[] {
  return Array.isArray(r) && (r as { [SCRIPT]?: boolean })[SCRIPT] === true;
}

/** Answers successive calls to an action in order; the last answer repeats. */
export function sequence(...answers: Responder[]): Responder[] {
  const a = [...answers] as Responder[] & { [SCRIPT]?: boolean };
  a[SCRIPT] = true;
  return a;
}

/** A scripted refusal: respond with fail("conflict") to make the action throw. */
export function fail(code: string, message = code, extra: { status?: number; body?: Json; retryAfter?: number } = {}): ActionError {
  return new ActionError(code, message, extra);
}

/** Whether a wait the handler set would match an event, with the reasons it wouldn't. */
export function waitMatches(wait: WaitSpec, event: Envelope<any>, extension: string): { matched: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (wait.source !== event.source) reasons.push(`source is ${event.source}, the wait wants ${wait.source}`);
  if (wait.type !== event.type) reasons.push(`type is ${event.type}, the wait wants ${wait.type}`);
  if (wait.actions && !wait.actions.includes(event.action ?? "")) reasons.push(`action is ${event.action}, the wait wants ${wait.actions.join(" or ")}`);
  for (const [path, value] of Object.entries(wait.match)) {
    const parsed = parsePath(path);
    const found = resolvePath(event, parsed);
    if (!found.some((v) => v === value)) reasons.push(`match ${path} = ${JSON.stringify(value)} (found ${found.length ? JSON.stringify(parsed.many ? found : found[0]) : "nothing"})`);
  }
  reasons.push(...explainWhere(event, wait.where, extension).map((r) => `where ${r}`));
  return { matched: reasons.length === 0, reasons };
}

function startAllowed(event: Envelope<any>): boolean {
  const p = event.causation?.principal;
  if (!p) return false;
  if (p.kind === "bree" || p.kind === "extension") return true;
  return p.member === true;
}

export class TestExtension {
  readonly manifest: Manifest;

  constructor(readonly ext: Extension) {
    this.manifest = ext.describe();
  }

  /** The manifest the worker answers to /describe. */
  describe(): Manifest {
    return this.ext.describe();
  }

  /** Every subscription with the event's source and type, and whether (and why not) it matches. */
  explain(event: Envelope<any>): Explanation[] {
    const out: Explanation[] = [];
    for (const a of this.manifest.actors) {
      for (const s of a.subscriptions) {
        if (s.source !== event.source || s.type !== event.type) continue;
        out.push({ actorType: a.type, ...this.check(s, event) });
      }
    }
    return out;
  }

  /** The subscriptions the core would deliver this event to, with the keys it yields. */
  route(event: Envelope<any>): Route[] {
    return this.explain(event)
      .filter((e) => e.matched)
      .map(({ actorType, subscription, keys, start }) => ({ actorType, subscription, keys, start }));
  }

  private check(s: SubscriptionManifest, event: Envelope<any>): Omit<Explanation, "actorType"> {
    const reasons: string[] = [];
    if (s.actions && !s.actions.includes(event.action ?? "")) reasons.push(`action is ${JSON.stringify(event.action)}, not one of ${s.actions.join(", ")}`);
    if (!matchesWhere(event, s.where, this.ext.name)) reasons.push(...explainWhere(event, s.where, this.ext.name).map((r) => `where ${r}`));
    const keys = renderKeys(s.key, event);
    if (keys.length === 0) reasons.push(`key ${s.key} yields no key for this event`);
    return { subscription: s.id, keys, start: s.start === true, matched: reasons.length === 0, reasons };
  }

  private actorTypeFor(input: DeliverInput, kind: DeliveryKind): string {
    if (input.actor?.type) return input.actor.type;
    const types = [...this.ext.actors.values()];
    const has = types.filter((a) => {
      switch (kind) {
        case "wait":
          return input.wait !== undefined && a.waits.has(input.wait);
        case "wait_expired":
          return input.wait !== undefined && a.waitsExpired.has(input.wait);
        case "timer":
          return input.timer !== undefined && a.timers.has(input.timer);
        case "task":
          return a.tasks.size > 0;
        case "agent_run":
          return a.agentRuns.has(String((input.event.payload as { name?: unknown })?.name));
        case "emitted":
        case "interaction":
        case "installed":
          return a[kind] !== undefined;
        default:
          return input.subscription !== undefined && a.subscriptions.has(input.subscription);
      }
    });
    if (has.length === 1) return has[0]!.def.type;
    if (types.length === 1) return types[0]!.def.type;
    throw new Error(`deliver(): say which actor type with actor.type (${has.length} candidates)`);
  }

  private request(input: DeliverInput): HandleRequest {
    const kind = input.kind ?? "event";
    const event = input.event;
    let subscription: string | null = null;
    let type: string;
    let keys: string[] = [];
    let start = false;
    if (kind === "event" && event.source === "schedule") {
      const wanted = input.subscription?.replace(/^schedule:/, "") ?? event.type;
      const s = this.manifest.schedules.find((x) => x.id === wanted);
      if (!s) throw new Error(`deliver(): no schedule "${wanted}"`);
      subscription = `schedule:${s.id}`;
      type = s.actor_type;
      keys = renderKeys(s.key, event);
      if (keys.length === 0) keys = [s.key];
      start = true;
    } else if (kind === "event") {
      let routes = input.subscription
        ? this.explain(event).filter((r) => r.subscription === input.subscription)
        : this.route(event);
      if (input.actor?.type) routes = routes.filter((r) => r.actorType === input.actor!.type);
      const held = input.actor?.keys ?? (input.actor?.key ? [input.actor.key] : undefined);
      if (held && !input.subscription) routes = routes.filter((r) => r.keys.some((k) => held.includes(k)));
      if (routes.length === 0) {
        const why = this.explain(event)
          .map((e) => `  ${e.actorType}/${e.subscription}: ${e.reasons.join("; ") || "matched"}`)
          .join("\n");
        throw new Error(`deliver(): no subscription matches ${event.source}/${event.type}${event.action ? `/${event.action}` : ""}\n${why || "  (no subscription for this source and type)"}`);
      }
      if (routes.length > 1) {
        throw new Error(`deliver(): ${routes.length} subscriptions match (${routes.map((r) => `${r.actorType}/${r.subscription}`).join(", ")}); pass subscription or actor.type`);
      }
      const r = routes[0]!;
      if (input.subscription && "matched" in r && !(r as Explanation).matched) {
        throw new Error(`deliver(): subscription "${input.subscription}" doesn't match this event: ${(r as Explanation).reasons.join("; ")}`);
      }
      subscription = r.subscription;
      type = r.actorType;
      keys = r.keys;
      start = r.start;
    } else {
      type = this.actorTypeFor(input, kind);
    }
    const held = input.actor?.keys ?? (input.actor?.key ? [input.actor.key] : []);
    const key = keys.find((k) => held.includes(k)) ?? input.actor?.key ?? keys[0];
    if (!key) throw new Error(`deliver(): pass actor.key for a ${kind} delivery`);
    const exists = input.actor?.state !== undefined;
    const isNew = input.actor?.new ?? !exists;
    if (isNew && kind === "event" && !start) {
      throw new Error(`deliver(): "${subscription}" isn't a starter, so it only reaches an existing actor; pass actor.state`);
    }
    if (isNew && kind === "event" && start && event.source !== "schedule" && !startAllowed(event)) {
      const s = this.manifest.actors.find((a) => a.type === type)?.subscriptions.find((x) => x.id === subscription);
      if (!s?.non_members) throw new Error(`deliver(): "${subscription}" wouldn't start an actor: the event wasn't caused by a member (set non_members: true to allow it)`);
    }
    if (!isNew && kind === "event" && subscription && !start && !exists) {
      throw new Error(`deliver(): pass actor.state for an existing actor`);
    }
    const actor: ActorInfo = {
      id: input.actor?.id ?? `actor:${type}:${key}`,
      type,
      key,
      keys: input.actor?.keys ?? [...new Set([key, ...(input.actor?.key ? [input.actor.key] : []), ...keys])],
      new: isNew,
      state: isNew ? null : ((structuredClone(input.actor?.state) ?? null) as Json),
      state_version: input.actor?.state_version ?? this.ext.stateVersion,
      written_by: "sha256:test",
    };
    return {
      protocol: 1,
      api: "http://core.invalid/ext/v1",
      delivery: {
        id: `delivery:${event.id}:${type}:${key}`,
        attempt: input.attempt ?? 1,
        token: "test-token",
        deadline_ms: input.deadlineMs ?? 60_000,
        kind,
        subscription: kind === "event" ? subscription : null,
        wait: kind === "wait" || kind === "wait_expired" ? (input.wait ?? null) : null,
        timer: kind === "timer" ? (input.timer ?? null) : null,
        replay: input.replay ?? false,
      },
      extension: { id: `ext:${this.ext.name}`, name: this.ext.name, version: "sha256:test" },
      actor,
      event,
    };
  }

  /** Runs a delivery and returns what happened, failed or not. */
  async attempt<S = any>(input: DeliverInput<S>, journal?: Call[]): Promise<AttemptResult<S>> {
    const request = this.request(input);
    const script = new Script(input.responses, journal);
    const outcome = await runHandle(this.ext, request, script.caller, input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {});
    const base = { status: outcome.status, calls: script.calls, effects: script.calls.filter((c) => c.effect), actor: request.actor, request };
    if (outcome.status !== 200) return { ...base, error: outcome.body as ErrorBody };
    const result = outcome.body as HandleResponse;
    const state = (result.state !== undefined ? result.state : input.actor?.state) as S;
    return { ...base, result, state };
  }

  /** Runs a delivery like the core would, with every call answered from `responses`. Throws if the handler fails. */
  async deliver<S = any>(input: DeliverInput<S>): Promise<DeliverResult<S>> {
    const r = await this.attempt(input);
    if (r.status !== 200 || !r.result) {
      const calls = r.calls.map((c) => `  ${c.seq ?? "-"} ${c.action}${c.error ? ` -> ${c.error.code}` : ""}`).join("\n");
      throw new Error(`delivery failed with ${r.status}: ${r.error?.error}${calls ? `\ncalls:\n${calls}` : ""}`);
    }
    return r as DeliverResult<S>;
  }

  /**
   * Delivers twice, the second time as a retry answered from the first one's journal, as the core does.
   * Throws if the effect calls or the result differ.
   */
  async assertDeterministic<S = any>(input: DeliverInput<S>): Promise<DeliverResult<S>> {
    const first = await this.deliver(input);
    const second = await this.attempt({ ...input, attempt: (input.attempt ?? 1) + 1, replay: first.effects.length > 0 }, first.effects);
    if (second.status !== 200) throw new Error(`not deterministic: the retry failed with ${second.status}: ${second.error?.error}`);
    const strip = (cs: Call[]) => cs.map(({ action, args, seq }) => ({ action, args, seq }));
    const a = strip(first.effects);
    const b = strip(second.effects);
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (!isDeepStrictEqual(a[i], b[i])) {
        throw new Error(`not deterministic: effect #${i + 1} was ${JSON.stringify(a[i])} then ${JSON.stringify(b[i])}`);
      }
    }
    if (!isDeepStrictEqual(first.result, second.result)) {
      throw new Error(`not deterministic: the result differs between attempts:\n${JSON.stringify(first.result)}\n${JSON.stringify(second.result)}`);
    }
    return first;
  }

  /** Calls a tool as an agent would. */
  async tool<S = any>(name: string, args: JsonObject, input: ToolInput<S> = {}): Promise<ToolResult<S>> {
    const def = this.ext.tools.get(name);
    let actor: ActorInfo | null = null;
    if (def?.actor !== undefined) {
      const key = input.actor?.key;
      if (!key) throw new Error(`tool(): "${name}" is provenance-scoped; pass actor.key and actor.state`);
      actor = {
        id: input.actor?.id ?? `actor:${def.actor}:${key}`,
        type: input.actor?.type ?? def.actor,
        key,
        keys: input.actor?.keys ?? [key],
        new: input.actor?.new ?? false,
        state: (structuredClone(input.actor?.state) ?? null) as Json,
        state_version: input.actor?.state_version ?? this.ext.stateVersion,
        written_by: "sha256:test",
      };
    }
    const request: ToolRequest = {
      protocol: 1,
      api: "http://core.invalid/ext/v1",
      call: { id: `call:${name}`, token: "test-token", deadline_ms: input.deadlineMs ?? 30_000 },
      extension: { id: `ext:${this.ext.name}`, name: this.ext.name, version: "sha256:test" },
      tool: name,
      arguments: args,
      caller: { agent_id: "agent-1", kind: "task", task_id: "task-1", ...input.caller },
      actor,
    };
    const script = new Script(input.responses);
    const outcome = await runTool(this.ext, request, script.caller, input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {});
    const body = outcome.body as { result?: Json; state?: Json; error?: string };
    const out: ToolResult<S> = { status: outcome.status, calls: script.calls, effects: script.calls.filter((c) => c.effect) };
    if (body.error !== undefined) out.error = body.error;
    if (body.result !== undefined) out.result = body.result;
    if (actor) out.state = (body.state !== undefined ? body.state : input.actor?.state) as S;
    return out;
  }

  /** A simulated actor that carries its state, keys, waits and timers from one delivery to the next. */
  actor<S = any>(type: string, key: string, state?: S): ActorSim<S> {
    return new ActorSim<S>(this, type, key, state);
  }
}

/** One actor across several deliveries, the way the core keeps it. */
export class ActorSim<S = any> {
  state: S | undefined;
  exists: boolean;
  keys: string[];
  readonly waits = new Map<string, WaitSpec>();
  readonly timers = new Map<string, TimerSpec>();
  finished = false;
  /** Every delivery's result, in order. */
  readonly history: DeliverResult<S>[] = [];
  /** Every effect call this actor made, in deliveries and tool calls, in order. */
  readonly effects: Call[] = [];

  constructor(
    private readonly t: TestExtension,
    readonly type: string,
    readonly key: string,
    state?: S,
  ) {
    this.state = state;
    this.exists = state !== undefined;
    this.keys = [key];
  }

  private async run(input: DeliverInput<S>): Promise<DeliverResult<S>> {
    if (this.finished) throw new Error(`actor ${this.key} is done; a later starter would create a new actor`);
    const actor: ActorInput<S> = { type: this.type, key: this.key, keys: this.keys, new: !this.exists };
    if (this.exists) actor.state = this.state as S;
    const r = await this.t.deliver({ ...input, actor });
    const res = r.result;
    if (res.decline) return r;
    this.exists = true;
    this.state = r.state;
    for (const name of res.cancel_waits) this.waits.delete(name);
    for (const w of res.waits) this.waits.set(w.name, w);
    for (const name of res.cancel_timers) this.timers.delete(name);
    for (const tm of res.timers) this.timers.set(tm.name, tm);
    for (const c of r.effects) {
      if (c.action === "keys.claim" && !c.error) this.keys = [...new Set([...this.keys, String(c.args.key)])];
      if (c.action === "keys.release" && !c.error) this.keys = this.keys.filter((k) => k !== c.args.key);
    }
    if (res.done) {
      this.finished = true;
      this.waits.clear();
      this.timers.clear();
    }
    this.history.push(r);
    this.effects.push(...r.effects);
    return r;
  }

  /** Delivers an event through the subscription it matches. */
  deliver(event: Envelope<any>, options: Omit<DeliverInput<S>, "event" | "actor" | "kind"> = {}): Promise<DeliverResult<S>> {
    return this.run({ ...options, event });
  }

  /** Delivers an event to a wait this actor set, checking that the wait would match it. */
  async wake(wait: string, event: Envelope<any>, options: Omit<DeliverInput<S>, "event" | "actor" | "kind" | "wait"> = {}): Promise<DeliverResult<S>> {
    const w = this.waits.get(wait);
    if (!w) throw new Error(`actor ${this.key} has no wait "${wait}" (waits: ${[...this.waits.keys()].join(", ") || "none"})`);
    const m = waitMatches(w, event, this.t.ext.name);
    if (!m.matched) throw new Error(`wait "${wait}" wouldn't match this event: ${m.reasons.join("; ")}`);
    this.waits.delete(wait);
    return this.run({ ...options, event, kind: "wait", wait });
  }

  /** Lets a wait's deadline pass. */
  async expire(wait: string, options: Omit<DeliverInput<S>, "event" | "actor" | "kind" | "wait"> = {}): Promise<DeliverResult<S>> {
    const w = this.waits.get(wait);
    if (!w) throw new Error(`actor ${this.key} has no wait "${wait}"`);
    if (!w.deadline) throw new Error(`wait "${wait}" has no deadline, so it never expires`);
    this.waits.delete(wait);
    return this.run({ ...options, event: events.waitExpired(wait, { at: w.deadline }), kind: "wait_expired", wait });
  }

  /** Fires a timer this actor set, at its time. */
  async fire(timer: string, options: Omit<DeliverInput<S>, "event" | "actor" | "kind" | "timer"> = {}): Promise<DeliverResult<S>> {
    const tm = this.timers.get(timer);
    if (!tm) throw new Error(`actor ${this.key} has no timer "${timer}" (timers: ${[...this.timers.keys()].join(", ") || "none"})`);
    this.timers.delete(timer);
    return this.run({ ...options, event: events.timerFired(timer, tm.at), kind: "timer", timer });
  }

  /** Delivers the answer to this actor's latest agents.run with this name. */
  async answer(name: string, answer: unknown, options: Omit<DeliverInput<S>, "event" | "actor" | "kind"> = {}): Promise<DeliverResult<S>> {
    return this.run({ ...options, event: events.agentAnswered(this.runId(name), name, answer as Json), kind: "agent_run" });
  }

  /** Delivers an agent run event as built, e.g. one with an old run_id. */
  async agentRun(event: Envelope<any>, options: Omit<DeliverInput<S>, "event" | "actor" | "kind"> = {}): Promise<DeliverResult<S>> {
    return this.run({ ...options, event, kind: "agent_run" });
  }

  /** Delivers the failure of this actor's latest agents.run with this name. */
  async runFailed(name: string, error = "the agent failed", options: Omit<DeliverInput<S>, "event" | "actor" | "kind"> = {}): Promise<DeliverResult<S>> {
    return this.run({ ...options, event: events.agentFailed(this.runId(name), name, error), kind: "agent_run" });
  }

  /** The run_id of the latest agents.run this actor made with this name. */
  runId(name: string): string {
    for (const c of [...this.effects].reverse()) {
      if (c.action === "agents.run" && c.args.name === name && !c.error) return String((c.result as { run_id?: unknown })?.run_id);
    }
    throw new Error(`actor ${this.key} hasn't run an agent named "${name}"`);
  }

  /** Delivers an event about a task this actor started (by default, its latest). */
  async task(which: TaskEventKind, task: Partial<TaskEventPayload> = {}, options: Omit<DeliverInput<S>, "event" | "actor" | "kind"> = {}): Promise<DeliverResult<S>> {
    const id = task.id ?? this.taskId();
    return this.run({ ...options, event: events.task(which, { ...task, id }), kind: "task" });
  }

  /** The id of the latest task this actor started. */
  taskId(): string {
    for (const c of [...this.effects].reverse()) {
      if (c.action === "tasks.start" && !c.error) return String((c.result as { task?: { id?: unknown } })?.task?.id);
    }
    throw new Error(`actor ${this.key} hasn't started a task`);
  }

  /** Delivers an actors.emit event from another actor. */
  emitted(payload: Json, from: { type: string; key: string } = { type: this.type, key: "sender" }, options: Omit<DeliverInput<S>, "event" | "actor" | "kind"> = {}): Promise<DeliverResult<S>> {
    return this.run({ ...options, event: events.emitted(payload, from), kind: "emitted" });
  }

  /** Delivers a button click. */
  interaction(event: Envelope<any>, options: Omit<DeliverInput<S>, "event" | "actor" | "kind"> = {}): Promise<DeliverResult<S>> {
    return this.run({ ...options, event, kind: "interaction" });
  }

  /** Calls one of this actor's provenance tools, keeping the state it returns. */
  async tool(name: string, args: JsonObject, input: Omit<ToolInput<S>, "actor"> = {}): Promise<ToolResult<S>> {
    if (!this.exists) throw new Error(`actor ${this.key} doesn't exist yet`);
    const r = await this.t.tool<S>(name, args, { ...input, actor: { type: this.type, key: this.key, keys: this.keys, state: this.state as S } });
    if (r.error === undefined && r.state !== undefined) this.state = r.state;
    this.effects.push(...r.effects);
    return r;
  }
}

export function testExtension(ext: Extension): TestExtension {
  return new TestExtension(ext);
}
