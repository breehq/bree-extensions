import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { EmittedPayload, IdlePayload, SlackInteractionPayload, TaskEventKind, TaskEventPayload } from "./bree.js";
import type { AnyPayload, Causation, Envelope, Json, JsonObject, Principal, Resources, Source } from "./protocol.js";

export const DEFAULT_TIME = "2026-12-11T09:00:00.000Z";

const FIXTURES = fileURLToPath(new URL("../../fixtures/", import.meta.url));

/** Loads a recorded payload shipped with the SDK, e.g. fixture("github/pull_request.opened"). */
export function fixture<P = AnyPayload>(name: string): P {
  const file = path.join(FIXTURES, `${name}.json`);
  if (!existsSync(file)) throw new Error(`no fixture "${name}"; available: ${listFixtures().join(", ")}`);
  return JSON.parse(readFileSync(file, "utf8")) as P;
}

export function listFixtures(): string[] {
  const out: string[] = [];
  for (const dir of readdirSync(FIXTURES)) {
    for (const f of readdirSync(path.join(FIXTURES, dir))) if (f.endsWith(".json")) out.push(`${dir}/${f.slice(0, -5)}`);
  }
  return out.sort();
}

function isPlain(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Merges `patch` into `base`: objects recursively, arrays and scalars replaced. */
export function deepMerge<T>(base: T, patch: unknown): T {
  if (patch === undefined) return structuredClone(base);
  if (!isPlain(base) || !isPlain(patch)) return structuredClone(patch) as T;
  const out: Record<string, unknown> = structuredClone(base);
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    out[k] = isPlain(out[k]) && isPlain(v) ? deepMerge(out[k], v) : structuredClone(v);
  }
  return out as T;
}

export type DeepPartial<T> = T extends (infer U)[] ? U[] : T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;

export interface EventOptions {
  id?: string;
  seq?: number;
  at?: Date | string;
  deliveryId?: string;
  repository?: { id: string | number; path: string };
  channel?: string;
  /** The person who acted; for GitHub defaults to the payload's sender.login. */
  login?: string;
  /** Whether the person who acted is a member of the organization (default true). */
  member?: boolean;
  principal?: Partial<Principal> | null;
  causation?: Partial<Causation>;
  headers?: Record<string, string>;
}

let counter = 0;

function nextId(): { id: string; seq: number } {
  counter += 1;
  return { id: `0193f000-0000-7000-8000-${String(counter).padStart(12, "0")}`, seq: counter };
}

function time(at: Date | string | undefined): string {
  if (at === undefined) return DEFAULT_TIME;
  const d = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(d.getTime())) throw new Error(`not a time: ${JSON.stringify(at)}`);
  return d.toISOString();
}

function envelope<P>(source: Source, type: string, action: string | null, payload: P, resources: Resources, principal: Principal | null, o: EventOptions, extra: Partial<Envelope> = {}): Envelope<P> {
  const { id, seq } = nextId();
  const causation: Causation = {
    principal,
    external: null,
    task_id: null,
    extension: null,
    workflow_instance_id: null,
    event_id: null,
    hops: 0,
    ...extra.causation,
    ...o.causation,
  };
  if (o.causation?.extension && causation.hops === 0) causation.hops = 1;
  return {
    id: o.id ?? id,
    seq: o.seq ?? seq,
    version: 1,
    source,
    type,
    action,
    received_at: time(o.at),
    source_delivery_id: o.deliveryId ?? `delivery-${seq}`,
    connector: null,
    resources,
    causation,
    headers: o.headers ?? {},
    payload,
    ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== "causation")),
  } as Envelope<P>;
}

function person(login: string | undefined, o: EventOptions, fallback: Principal | null): Principal | null {
  if (o.principal === null) return null;
  const base: Principal | null = login ? { id: `principal-${login}`, kind: "human", handle: login, member: o.member ?? true } : fallback;
  if (!base && !o.principal) return null;
  return { ...(base ?? { id: "principal", kind: "human", member: o.member ?? true }), ...(o.principal ?? {}) } as Principal;
}

const BREE: Principal = { id: "bree", kind: "bree", handle: "bree", member: true };

function githubBase(type: string, action: string | null): AnyPayload {
  const names = [action ? `github/${type}.${action}` : undefined, `github/${type}`].filter((n): n is string => !!n);
  const all = listFixtures();
  for (const n of names) if (all.includes(n)) return fixture(n);
  const base = ["opened", "created", "submitted", "completed"].map((a) => `github/${type}.${a}`).find((n) => all.includes(n));
  const any = base ?? all.find((n) => n.startsWith(`github/${type}.`));
  return any ? fixture(any) : {};
}

/** Builders for full event envelopes, for tests and dry runs. */
export const events = {
  /** A GitHub webhook event, built on the SDK's recorded fixture for its type and action, with `payload` merged over it. */
  github<P = AnyPayload>(type: string, action: string | null, payload: DeepPartial<NoInfer<P>> | AnyPayload = {}, o: EventOptions = {}): Envelope<P> {
    const p = deepMerge(githubBase(type, action), payload) as AnyPayload;
    if (action !== null) p.action = action;
    if (o.repository) {
      const [owner, name] = o.repository.path.split("/");
      p.repository = deepMerge(p.repository ?? {}, {
        id: Number(o.repository.id),
        full_name: o.repository.path,
        name,
        owner: { login: owner },
      });
    }
    if (o.login) p.sender = deepMerge(p.sender ?? {}, { login: o.login });
    const resources: Resources = {};
    if (p.repository?.id !== undefined && p.repository?.full_name) {
      resources.repository = { id: String(p.repository.id), path: String(p.repository.full_name) };
    }
    const login: string | undefined = o.login ?? p.sender?.login;
    const principal = person(login, o, null);
    return envelope("github", type, action, p as P, resources, principal, o, {
      headers: { "x-github-event": type, ...(o.headers ?? {}) },
      causation: { external: login ? { provider: "github", login } : null } as Causation,
    });
  },

  /** One of Bree's own events, e.g. events.bree("task.ended", { id: "task-1", status: "succeeded" }). */
  bree<P = AnyPayload>(type: string, payload: P, o: EventOptions = {}): Envelope<P> {
    const resources: Resources = o.repository ? { repository: { id: String(o.repository.id), path: o.repository.path } } : {};
    return envelope("bree", type, null, payload, resources, person(o.login, o, BREE), o);
  },

  /** A Slack event, e.g. a message. */
  /**
   * A Slack event. For a message, `resources.thread` is keyed "<channel>:<thread_ts or ts>" and `action` is its subtype.
   * Pass `login` for a member linked to Bree; without it the person is an unlinked non-member.
   */
  slack<P = AnyPayload>(type: string, payload: P, o: EventOptions & { owner?: string | null } = {}): Envelope<P> {
    const p = payload as AnyPayload;
    const channel = o.channel ?? p.channel;
    const resources: Resources = channel ? { channel: { id: String(channel) } } : {};
    if (channel && type === "message" && p.ts) {
      const ts = String(p.thread_ts ?? p.ts);
      resources.thread = { key: `${channel}:${ts}`, ts, extension: o.owner ?? null };
    }
    const unlinked: Principal = { id: `slack:${p.user ?? "unknown"}`, kind: "human", handle: null, member: false };
    return envelope("slack", type, type === "message" ? (p.subtype ?? null) : null, payload, resources, person(o.login, o, unlinked), o);
  },

  /** A schedule firing. */
  schedule(id: string, o: EventOptions = {}): Envelope {
    return envelope("schedule", id, null, { schedule: id, at: time(o.at) }, {}, null, o);
  },

  /** An inbound connector's request body. */
  connector<P = AnyPayload>(name: string, type: string, action: string | null, payload: P, o: EventOptions = {}): Envelope<P> {
    return envelope("connector", type, action, payload, {}, person(o.login, o, null), o, { connector: name });
  },

  agentAnswered<A = Json>(run_id: string, name: string, answer: A, o: EventOptions = {}): Envelope<{ run_id: string; name: string; answer: A }> {
    return events.bree("agent_run.answered", { run_id, name, answer }, o);
  },

  agentFailed(run_id: string, name: string, error = "the agent failed", o: EventOptions = {}): Envelope<{ run_id: string; name: string; error: string }> {
    return events.bree("agent_run.failed", { run_id, name, error }, o);
  },

  /** A task event; the payload is the task. Fields not given get test defaults. */
  task(which: TaskEventKind, task: Partial<TaskEventPayload> & { id: string }, o: EventOptions = {}): Envelope<TaskEventPayload> {
    const base: TaskEventPayload = {
      id: task.id,
      title: null,
      status: which === "ended" ? "idle" : "running",
      repository: o.repository?.path ?? "acme/api",
      branch: `bree/${task.id}`,
      pull_request: null,
      pull_request_url: null,
      result: null,
    };
    const payload = { ...base, ...task } as TaskEventPayload;
    if (which === "pull_request_opened") {
      payload.pull_request ??= 43;
      payload.pull_request_url ??= `https://github.com/${payload.repository}/pull/${payload.pull_request}`;
      payload.number ??= payload.pull_request;
      payload.url ??= payload.pull_request_url;
    }
    return events.bree(`task.${which}`, payload, o);
  },

  /** task.ended; status "idle", "failed" or "cancelled". */
  taskEnded(task: Partial<TaskEventPayload> & { id: string }, o: EventOptions = {}): Envelope<TaskEventPayload> {
    return events.task("ended", task, o);
  },

  timerFired(timer: string, at: Date | string, o: EventOptions = {}): Envelope<{ timer: string }> {
    return events.bree("timer.fired", { timer }, { ...o, at });
  },

  waitExpired(wait: string, o: EventOptions = {}): Envelope<{ wait: string }> {
    return events.bree("wait.expired", { wait }, o);
  },

  /** A workflow instance's final delivery after `days` idle from `since`; received `days` after `since` unless `at` is given. */
  idle(since: Date | string = DEFAULT_TIME, days = 30, o: EventOptions = {}): Envelope<IdlePayload> {
    const start = time(since);
    const at = o.at ?? new Date(new Date(start).getTime() + days * 86_400_000);
    return events.bree("workflow_instance.idle", { idle_since: start, idle_days: days }, { ...o, at });
  },

  /** What workflow_instances.emit delivers: the sender and what it emitted. */
  emitted<P = Json>(payload: P, from: { type: string; key: string }, o: EventOptions = {}): Envelope<EmittedPayload<P>> {
    return events.bree("workflow_instance.emitted", { from, payload }, o);
  },

  /** A click on a button a workflow instance posted. Give the button and the person; the rest gets test defaults. */
  interaction(
    click: Partial<SlackInteractionPayload> & { button: string; person: SlackInteractionPayload["person"] },
    o: EventOptions = {},
  ): Envelope<SlackInteractionPayload> {
    const slackUser = click.slack_user ?? click.person?.slack_user ?? "U0CLICKER";
    const payload: SlackInteractionPayload = {
      label: click.button,
      value: null,
      slack_user: slackUser,
      channel: "C0123456789",
      ts: "1765443600.000001",
      intent: null,
      confirmed: false,
      ...click,
      person: click.person ? { name: null, slack_user: slackUser, ...click.person } : null,
    };
    if (payload.intent && click.confirmed === undefined) payload.confirmed = true;
    const login = click.person?.handle;
    return events.bree("slack.interaction", payload, { ...(login ? { login, member: click.person?.member ?? true } : { principal: null }), ...o });
  },
};
