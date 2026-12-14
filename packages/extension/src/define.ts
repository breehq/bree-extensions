import type {
  WorkflowInstanceManifest,
  AnyPayload,
  ConnectorManifest,
  ConnectorVerify,
  Json,
  JsonObject,
  Manifest,
  PathOrHeader,
  Permissions,
  ScheduleManifest,
  Source,
  SubscriptionManifest,
  ToolManifest,
  Where,
} from "./protocol.js";
import { GITHUB_PERMISSIONS, PROTOCOL, SIGNED_TEMPLATES } from "./protocol.js";
import { DefinitionError, parseKeyTemplate, parsePath, validateWhere } from "./conditions.js";
import type { Context, ToolContext } from "./context.js";
import type { AgentRunPayload, EmittedPayload, IdlePayload, SlackInteractionPayload, TaskEventKind, TaskEventPayload } from "./bree.js";
import { validateSchema } from "./schema.js";
import { parseDuration, type Duration } from "./duration.js";

export const SDK_NAME = "@breehq/extension";
export const SDK_VERSION = "0.2.1";

export type Handler<S, P = AnyPayload> = (ctx: Context<S, P>) => unknown;

export interface SubscriptionOptions {
  /** Stable id for this subscription; derived from source, type and actions when omitted. */
  id?: string;
  actions?: string[];
  where?: Where;
  /** Key template, e.g. "pr:{repository.id}#{pull_request.number}". */
  key: string;
  /** A starter: may create the workflow instance. */
  start?: boolean;
  /** Let a starter fire for events caused by non-members. */
  non_members?: boolean;
}

export type On<S> =
  | { kind: "subscription"; source: Source; type: string; connector?: string; options: SubscriptionOptions; handler: Handler<S> }
  | { kind: "wait" | "wait_expired" | "timer" | "schedule" | "agent_run" | "task"; name: string; handler: Handler<S> }
  | { kind: "emitted" | "interaction" | "installed" | "idle"; handler: Handler<S> };

function sub<S, P>(source: Source, type: string, options: SubscriptionOptions, handler: Handler<S, P>, connector?: string): On<S> {
  return { kind: "subscription", source, type, options, handler: handler as Handler<S>, ...(connector ? { connector } : {}) };
}

export const on = {
  /** A raw GitHub webhook event, by its `x-github-event` type. */
  github: <P = AnyPayload, S = any>(type: string, options: SubscriptionOptions, handler: Handler<S, P>): On<S> => sub("github", type, options, handler),
  /** A Slack event recorded by Bree, e.g. "message". */
  slack: <P = AnyPayload, S = any>(type: string, options: SubscriptionOptions, handler: Handler<S, P>): On<S> => sub("slack", type, options, handler),
  /** One of Bree's own events, e.g. "task.ended". */
  bree: <P = AnyPayload, S = any>(type: string, options: SubscriptionOptions, handler: Handler<S, P>): On<S> => sub("bree", type, options, handler),
  /** An event from one of this extension's inbound connectors. */
  connector: <P = AnyPayload, S = any>(name: string, type: string, options: SubscriptionOptions, handler: Handler<S, P>): On<S> =>
    sub("connector", type, options, handler, name),
  /** A wait set with ctx.wait({ name }) matched an event. */
  wait: <P = AnyPayload, S = any>(name: string, handler: Handler<S, P>): On<S> => ({ kind: "wait", name, handler: handler as Handler<S> }),
  /** A wait's deadline passed before it matched. */
  waitExpired: <S = any>(name: string, handler: Handler<S>): On<S> => ({ kind: "wait_expired", name, handler }),
  /** A timer set with ctx.timer(name, ...) fired. */
  timer: <S = any>(name: string, handler: Handler<S>): On<S> => ({ kind: "timer", name, handler }),
  /** A schedule declared in `schedules` fired for this workflow instance. */
  schedule: <S = any>(id: string, handler: Handler<S>): On<S> => ({ kind: "schedule", name: id, handler }),
  /**
   * The outcome of an agents.run this workflow instance started with this name: event type "agent_run.answered"
   * (payload run_id, name, answer) or "agent_run.failed" (run_id, name, error). runResult(ctx.event) tells them apart.
   */
  agentRun: <A = any, S = any>(name: string, handler: Handler<S, AgentRunPayload<A>>): On<S> => ({ kind: "agent_run", name, handler: handler as Handler<S> }),
  /**
   * A task this workflow instance started: "started", "pull_request_opened" or "ended". The payload is the task;
   * after "ended" its status is "idle", "failed" or "cancelled". Outcomes without a handler are ignored.
   */
  task: <S = any>(which: TaskEventKind, handler: Handler<S, TaskEventPayload>): On<S> => ({ kind: "task", name: which, handler: handler as Handler<S> }),
  /** Another workflow instance of this extension sent this workflow instance an event with ctx.instances.emit. */
  emitted: <P = any, S = any>(handler: Handler<S, EmittedPayload<P>>): On<S> => ({ kind: "emitted", handler: handler as Handler<S> }),
  /** Someone clicked a button this workflow instance posted. */
  interaction: <S = any>(handler: Handler<S, SlackInteractionPayload>): On<S> => ({ kind: "interaction", handler: handler as Handler<S> }),
  /** The extension was installed; delivered to the workflow instance the core chooses. */
  installed: <P = AnyPayload, S = any>(handler: Handler<S, P>): On<S> => ({ kind: "installed", handler: handler as Handler<S> }),
  /**
   * The workflow instance has been idle for its idle expiry: its final delivery. Set a wait or a timer to keep it;
   * otherwise it's done when the handler returns. Without this handler an idle workflow instance just ends.
   */
  idle: <S = any>(handler: Handler<S, IdlePayload>): On<S> => ({ kind: "idle", handler: handler as Handler<S> }),
};

export interface WorkflowInstanceOptions<S> {
  type: string;
  /** A new workflow instance's state. */
  initial?: () => S;
  on: On<S>[];
  /** Upgrades state written with an older `stateVersion`. */
  migrate?: (old: any, fromVersion: number) => S;
  /** How long an idle workflow instance is kept, in whole days from "1d" to "365d". Omit for the organization's default. */
  idleExpiry?: Duration;
}

export interface WorkflowInstanceDefinition<S = any> extends WorkflowInstanceOptions<S> {
  readonly __workflowInstance: true;
}

export function workflowInstance<S = any>(options: WorkflowInstanceOptions<S>): WorkflowInstanceDefinition<S> {
  return { ...options, __workflowInstance: true };
}

export type ToolHandler<S, A> = (ctx: ToolContext<S>, args: A) => Json | void | Promise<Json | void>;

export interface ToolOptions<S, A> {
  name: string;
  description: string;
  /** JSON schema of the arguments, an object schema. */
  input: JsonObject;
  /** The workflow instance type whose agents may call it (a provenance-scoped tool). Omit for an organization tool. */
  workflowInstance?: string;
  handler: ToolHandler<S, A>;
}

export interface ToolDefinition<S = any, A = any> extends ToolOptions<S, A> {
  readonly __tool: true;
}

export function tool<S = any, A = any>(options: ToolOptions<S, A>): ToolDefinition<S, A> {
  return { ...options, __tool: true };
}

export interface ScheduleOptions {
  id: string;
  cron: string;
  timezone?: string;
  workflowInstance: string;
  key: string;
}

export function schedule(options: ScheduleOptions): ScheduleOptions {
  return { ...options };
}

export interface ConnectorOptions {
  name: string;
  /** The name of the organization secret used to verify requests. */
  secret: string;
  verify: ConnectorVerify;
  deliveryId: PathOrHeader;
  type: PathOrHeader;
  action?: PathOrHeader;
  maxBytes?: number;
}

export function connector(options: ConnectorOptions): ConnectorOptions {
  return { ...options };
}

export interface ExtensionOptions {
  name: string;
  /** The version of the state's shape. Raise it when the shape changes, with `migrate` on each workflow instance. */
  stateVersion?: number;
  permissions: Permissions;
  workflowInstances: WorkflowInstanceDefinition<any>[];
  tools?: ToolDefinition<any, any>[];
  schedules?: ScheduleOptions[];
  connectors?: ConnectorOptions[];
}

export interface CompiledWorkflowInstance {
  def: WorkflowInstanceDefinition<any>;
  subscriptions: Map<string, Handler<any>>;
  waits: Map<string, Handler<any>>;
  waitsExpired: Map<string, Handler<any>>;
  timers: Map<string, Handler<any>>;
  schedules: Map<string, Handler<any>>;
  agentRuns: Map<string, Handler<any>>;
  tasks: Map<string, Handler<any>>;
  emitted?: Handler<any>;
  interaction?: Handler<any>;
  installed?: Handler<any>;
  idle?: Handler<any>;
  /** The compiled idleExpiry; undefined means the organization's default. */
  idleExpiryDays?: number;
}

export interface Extension {
  readonly name: string;
  readonly stateVersion: number;
  readonly options: ExtensionOptions;
  readonly workflowInstances: ReadonlyMap<string, CompiledWorkflowInstance>;
  readonly tools: ReadonlyMap<string, ToolDefinition<any, any>>;
  /** The manifest answered to POST /describe. Pure and deterministic. */
  describe(): Manifest;
}

const NAME = /^[a-z][a-z0-9-]{1,39}$/;
const IDENT = /^[a-z][a-z0-9_]{0,39}$/;
const INSTANCE_TYPE = IDENT;
const TOOL_NAME = /^[a-z][a-z0-9_]{0,47}$/;
const CHANNEL = /^[A-Z0-9]{6,20}$/;
const HOST = /^([a-z0-9-]+\.)+[a-z]{2,63}(:[0-9]{1,5})?$/;
const MAX_SUBSCRIPTIONS = 200;
const MAX_TOOLS = 50;
export const RUN_NAME = /^[a-z][a-z0-9_]{0,62}$/;
const TASK_EVENTS = ["started", "pull_request_opened", "ended"];
const ID = /^[A-Za-z0-9_.:+#-]{1,128}$/;
const SOURCES: Source[] = ["github", "slack", "bree", "schedule", "connector"];
const DAY_MS = 86_400_000;
const MAX_IDLE_EXPIRY_DAYS = 365;

function compileIdleExpiry(d: unknown, at: string): number {
  let ms: number;
  try {
    ms = parseDuration(d as Duration);
  } catch (e) {
    throw new DefinitionError(`${at}: idleExpiry: ${(e as Error).message}`);
  }
  if (ms % DAY_MS !== 0) throw new DefinitionError(`${at}: idleExpiry "${d}" must be whole days, such as "30d"`);
  const days = ms / DAY_MS;
  if (days > MAX_IDLE_EXPIRY_DAYS) throw new DefinitionError(`${at}: idleExpiry "${d}" is ${days} days; at most ${MAX_IDLE_EXPIRY_DAYS}`);
  return days;
}

function derivedId(source: Source, type: string, actions: string[] | undefined, connectorName?: string): string {
  const base = connectorName ? `connector.${connectorName}.${type}` : `${source}.${type}`;
  return actions && actions.length > 0 ? `${base}:${actions.join("+")}` : base;
}

function compileSubscription(o: Extract<On<any>, { kind: "subscription" }>, at: string): SubscriptionManifest {
  const opts = o.options;
  if (!opts || typeof opts !== "object") throw new DefinitionError(`${at}: options with a "key" are required`);
  if (!SOURCES.includes(o.source)) throw new DefinitionError(`${at}: unknown source "${o.source}"`);
  if (typeof o.type !== "string" || o.type === "") throw new DefinitionError(`${at}: an event type is required`);
  if (opts.actions !== undefined) {
    if (!Array.isArray(opts.actions) || opts.actions.length === 0 || opts.actions.some((a) => typeof a !== "string" || a === "")) {
      throw new DefinitionError(`${at}: "actions" must be a non-empty array of strings; omit it to accept every action`);
    }
  }
  if (o.handler === undefined || typeof o.handler !== "function") throw new DefinitionError(`${at}: a handler function is required`);
  let where = opts.where;
  validateWhere(where, `${at} where`);
  if (o.connector) {
    if (where && "$connector" in where) throw new DefinitionError(`${at}: on.connector sets "$connector" itself`);
    where = { $connector: o.connector, ...(where ?? {}) };
  }
  parseKeyTemplate(opts.key, `${at} key`);
  if (opts.non_members !== undefined && !opts.start) throw new DefinitionError(`${at}: "non_members" only applies to a starter (start: true)`);
  const id = opts.id ?? derivedId(o.source, o.type, opts.actions, o.connector);
  if (!ID.test(id)) throw new DefinitionError(`${at}: subscription id "${id}" must match ${ID}`);
  const m: Partial<SubscriptionManifest> = { id, source: o.source, type: o.type };
  if (opts.actions) m.actions = [...opts.actions];
  if (where && Object.keys(where).length > 0) m.where = structuredClone(where);
  m.key = opts.key;
  if (opts.start) {
    m.start = true;
    m.non_members = opts.non_members === true;
  }
  return m as SubscriptionManifest;
}

function checkPermissions(p: unknown): Permissions {
  if (!p || typeof p !== "object" || Array.isArray(p)) throw new DefinitionError(`permissions: an object is required (use {} for none)`);
  const allowed = ["repositories", "github", "tasks", "agents", "slack", "people", "secrets"];
  const perms = p as Record<string, unknown>;
  for (const k of Object.keys(perms)) {
    if (!allowed.includes(k)) throw new DefinitionError(`permissions.${k}: unknown; the vocabulary is ${allowed.join(", ")}`);
  }
  const keysOf = (o: unknown, at: string, names: string[]) => {
    if (o === undefined) return;
    if (!o || typeof o !== "object" || Array.isArray(o)) throw new DefinitionError(`${at}: an object is required`);
    for (const k of Object.keys(o)) if (!names.includes(k)) throw new DefinitionError(`${at}.${k}: unknown; expected one of ${names.join(", ")}`);
  };
  const r = perms.repositories;
  if (r !== undefined && r !== "all") {
    if (!Array.isArray(r) || r.some((x) => typeof x !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(x))) {
      throw new DefinitionError(`permissions.repositories: "all" or an array of "owner/name" paths`);
    }
  }
  keysOf(perms.github, "permissions.github", Object.keys(GITHUB_PERMISSIONS));
  for (const [k, v] of Object.entries((perms.github as object) ?? {})) {
    const levels: readonly string[] = GITHUB_PERMISSIONS[k as keyof typeof GITHUB_PERMISSIONS];
    if (!levels.includes(v as string)) throw new DefinitionError(`permissions.github.${k}: one of ${levels.map((l) => `"${l}"`).join(", ")}`);
  }
  keysOf(perms.tasks, "permissions.tasks", ["start", "max_concurrent"]);
  keysOf(perms.agents, "permissions.agents", ["run", "max_concurrent", "per_day"]);
  keysOf(perms.slack, "permissions.slack", ["post", "dm", "listen", "route"]);
  keysOf(perms.people, "permissions.people", ["lookup"]);
  for (const k of ["post", "listen", "route"]) {
    const v = (perms.slack as Record<string, unknown> | undefined)?.[k];
    if (v !== undefined && (!Array.isArray(v) || v.some((c) => typeof c !== "string" || !CHANNEL.test(c)))) {
      throw new DefinitionError(`permissions.slack.${k}: an array of Slack channel ids such as "C0123456789"`);
    }
  }
  for (const [at, v] of [
    ["permissions.tasks.max_concurrent", (perms.tasks as Record<string, unknown> | undefined)?.max_concurrent],
    ["permissions.agents.max_concurrent", (perms.agents as Record<string, unknown> | undefined)?.max_concurrent],
    ["permissions.agents.per_day", (perms.agents as Record<string, unknown> | undefined)?.per_day],
  ] as const) {
    if (v !== undefined && (!Number.isInteger(v) || (v as number) < 1)) throw new DefinitionError(`${at}: a positive integer`);
  }
  if (perms.secrets !== undefined) {
    if (!Array.isArray(perms.secrets)) throw new DefinitionError(`permissions.secrets: an array of {name, hosts}`);
    for (const s of perms.secrets as unknown[]) {
      const sec = s as { name?: unknown; hosts?: unknown };
      if (typeof sec?.name !== "string" || (sec.hosts !== undefined && (!Array.isArray(sec.hosts) || sec.hosts.some((h) => typeof h !== "string" || !HOST.test(h))))) {
        throw new DefinitionError(`permissions.secrets: each is {name, hosts?: ["api.example.com", ...]}`);
      }
    }
  }
  return structuredClone(perms) as Permissions;
}

function checkCron(cron: string, at: string) {
  const fields = typeof cron === "string" ? cron.trim().split(/\s+/) : [];
  if (fields.length !== 5 || fields.some((f) => !/^[\d*,/\-A-Za-z?]+$/.test(f))) {
    throw new DefinitionError(`${at}: cron must have five fields (minute hour day-of-month month day-of-week), e.g. "0 9 * * 1"`);
  }
}

function checkTimezone(tz: string, at: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    throw new DefinitionError(`${at}: unknown timezone "${tz}"; use an IANA name such as "America/Los_Angeles" or "UTC"`);
  }
}

function compileConnector(c: ConnectorOptions, at: string): ConnectorManifest {
  if (!c || typeof c.name !== "string" || !IDENT.test(c.name)) throw new DefinitionError(`${at}: name must match ${IDENT}`);
  if (typeof c.secret !== "string" || c.secret === "") throw new DefinitionError(`${at}: "secret" names the organization secret that signs requests`);
  const v = c.verify;
  if (!v || typeof v.header !== "string" || v.header === "") throw new DefinitionError(`${at}.verify: "header" is required`);
  const algorithm = v.algorithm ?? "sha256";
  if (!["sha256", "sha1", "sha512"].includes(algorithm)) throw new DefinitionError(`${at}.verify.algorithm: sha256, sha1 or sha512`);
  const encoding = v.encoding ?? "hex";
  if (!["hex", "base64"].includes(encoding)) throw new DefinitionError(`${at}.verify.encoding: hex or base64`);
  const signed = v.signed ?? "{body}";
  if (!(SIGNED_TEMPLATES as readonly string[]).includes(signed)) throw new DefinitionError(`${at}.verify.signed: one of ${SIGNED_TEMPLATES.join(", ")}`);
  const timestampHeader = v.timestamp_header ?? null;
  if (signed !== "{body}" && !timestampHeader) throw new DefinitionError(`${at}.verify: signing "{timestamp}.{body}" needs "timestamp_header"`);
  const tolerance = v.tolerance_s ?? 300;
  if (!Number.isInteger(tolerance) || tolerance < 1) throw new DefinitionError(`${at}.verify.tolerance_s: a positive integer`);
  const ph = (x: PathOrHeader | undefined, name: string, required: boolean): PathOrHeader | null => {
    if (x === undefined) {
      if (required) throw new DefinitionError(`${at}.${name}: {header} or {path} is required`);
      return null;
    }
    if ("header" in x && typeof x.header === "string" && x.header !== "") return { header: x.header.toLowerCase() };
    if ("path" in x && typeof x.path === "string") {
      parsePath(x.path, `${at}.${name}.path`);
      return { path: x.path };
    }
    throw new DefinitionError(`${at}.${name}: {header: "..."} or {path: "..."}`);
  };
  const maxBytes = c.maxBytes ?? 1_048_576;
  if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new DefinitionError(`${at}.maxBytes: a positive integer`);
  return {
    name: c.name,
    secret: c.secret,
    verify: {
      algorithm,
      encoding,
      header: v.header.toLowerCase(),
      prefix: v.prefix ?? "",
      signed,
      timestamp_header: timestampHeader ? timestampHeader.toLowerCase() : null,
      tolerance_s: tolerance,
    },
    delivery_id: ph(c.deliveryId, "deliveryId", true)!,
    type: ph(c.type, "type", true)!,
    action: ph(c.action, "action", false),
    max_bytes: maxBytes,
  };
}

/** Defines an extension. Validates everything and throws a DefinitionError with the offending field. */
export function extension(options: ExtensionOptions): Extension {
  if (!options || typeof options !== "object") throw new DefinitionError("extension(): options are required");
  if (typeof options.name !== "string" || !NAME.test(options.name)) {
    throw new DefinitionError(`extension name "${options.name}" must be lowercase letters, digits and dashes, starting with a letter`);
  }
  const stateVersion = options.stateVersion ?? 1;
  if (!Number.isInteger(stateVersion) || stateVersion < 1) throw new DefinitionError(`stateVersion must be a positive integer`);
  const permissions = checkPermissions(options.permissions);

  if (!Array.isArray(options.workflowInstances)) throw new DefinitionError(`workflowInstances: an array of workflowInstance(...) is required`);
  const instances = new Map<string, CompiledWorkflowInstance>();
  const instanceManifests: WorkflowInstanceManifest[] = [];
  for (const [i, def] of options.workflowInstances.entries()) {
    const at = `workflowInstances[${i}]`;
    if (!def || def.__workflowInstance !== true) throw new DefinitionError(`${at}: use workflowInstance({...})`);
    if (typeof def.type !== "string" || !INSTANCE_TYPE.test(def.type)) throw new DefinitionError(`${at}: type "${def.type}" must match ${INSTANCE_TYPE}`);
    if (instances.has(def.type)) throw new DefinitionError(`${at}: workflow instance type "${def.type}" is defined twice`);
    if (def.initial !== undefined && typeof def.initial !== "function") throw new DefinitionError(`${at}: initial must be a function returning the new state`);
    if (def.migrate !== undefined && typeof def.migrate !== "function") throw new DefinitionError(`${at}: migrate must be a function`);
    if (!Array.isArray(def.on)) throw new DefinitionError(`${at}: "on" must be an array of on.*(...)`);
    const idleExpiryDays = def.idleExpiry === undefined ? undefined : compileIdleExpiry(def.idleExpiry, `workflow instance type "${def.type}"`);
    const compiled: CompiledWorkflowInstance = {
      def,
      subscriptions: new Map(),
      waits: new Map(),
      waitsExpired: new Map(),
      timers: new Map(),
      schedules: new Map(),
      agentRuns: new Map(),
      tasks: new Map(),
    };
    if (idleExpiryDays !== undefined) compiled.idleExpiryDays = idleExpiryDays;
    const subs: SubscriptionManifest[] = [];
    for (const [j, o] of def.on.entries()) {
      const oat = `workflow instance type "${def.type}" on[${j}]`;
      if (!o || typeof o !== "object" || typeof o.handler !== "function") throw new DefinitionError(`${oat}: use on.*(..., handler)`);
      const named = (map: Map<string, Handler<any>>, name: string, what: string) => {
        if (typeof name !== "string" || !ID.test(name)) throw new DefinitionError(`${oat}: ${what} name "${name}" must match ${ID}`);
        if (map.has(name)) throw new DefinitionError(`${oat}: two handlers for ${what} "${name}"`);
        map.set(name, o.handler);
      };
      switch (o.kind) {
        case "subscription": {
          const m = compileSubscription(o, oat);
          if (compiled.subscriptions.has(m.id)) {
            throw new DefinitionError(`${oat}: subscription id "${m.id}" is used twice in workflow instance type "${def.type}"; give one an explicit "id"`);
          }
          compiled.subscriptions.set(m.id, o.handler);
          subs.push(m);
          break;
        }
        case "wait":
          named(compiled.waits, o.name, "wait");
          break;
        case "wait_expired":
          named(compiled.waitsExpired, o.name, "expired wait");
          break;
        case "timer":
          named(compiled.timers, o.name, "timer");
          break;
        case "schedule":
          named(compiled.schedules, o.name, "schedule");
          break;
        case "task":
          if (!TASK_EVENTS.includes(o.name)) throw new DefinitionError(`${oat}: on.task takes ${TASK_EVENTS.join(", ")}; got "${o.name}"`);
          named(compiled.tasks, o.name, "task event");
          break;
        case "agent_run":
          if (typeof o.name !== "string" || !RUN_NAME.test(o.name)) throw new DefinitionError(`${oat}: agent run name "${o.name}" must match ${RUN_NAME}`);
          named(compiled.agentRuns, o.name, "agent run");
          break;
        case "emitted":
        case "interaction":
        case "installed":
        case "idle":
          if (compiled[o.kind]) throw new DefinitionError(`${oat}: two on.${o.kind} handlers`);
          compiled[o.kind] = o.handler;
          break;
        default:
          throw new DefinitionError(`${oat}: unknown handler kind`);
      }
    }
    instances.set(def.type, compiled);
    const im: WorkflowInstanceManifest = { type: def.type, subscriptions: subs };
    if (idleExpiryDays !== undefined) im.idle_expiry_days = idleExpiryDays;
    instanceManifests.push(im);
  }
  if (instances.size === 0 && (options.tools ?? []).length === 0) throw new DefinitionError(`an extension needs at least one workflow instance or tool`);

  const tools = new Map<string, ToolDefinition<any, any>>();
  const toolManifests: ToolManifest[] = [];
  for (const [i, t] of (options.tools ?? []).entries()) {
    const at = `tools[${i}]`;
    if (!t || t.__tool !== true) throw new DefinitionError(`${at}: use tool({...})`);
    if (typeof t.name !== "string" || !TOOL_NAME.test(t.name)) throw new DefinitionError(`${at}: name "${t.name}" must match ${TOOL_NAME}`);
    if (tools.has(t.name)) throw new DefinitionError(`${at}: tool "${t.name}" is defined twice`);
    if (typeof t.description !== "string" || t.description.trim() === "") throw new DefinitionError(`${at}: a description is required; agents read it`);
    if (typeof t.handler !== "function") throw new DefinitionError(`${at}: a handler is required`);
    if (!t.input || typeof t.input !== "object" || (t.input as JsonObject).type !== "object") {
      throw new DefinitionError(`${at}: input must be a JSON schema with type "object"`);
    }
    validateSchema(t.input, `${at}.input`);
    if (t.workflowInstance !== undefined && !instances.has(t.workflowInstance)) throw new DefinitionError(`${at}: workflow instance type "${t.workflowInstance}" isn't defined`);
    tools.set(t.name, t);
    const m: ToolManifest = {
      name: t.name,
      description: t.description,
      input_schema: structuredClone(t.input),
      scope: t.workflowInstance ? "provenance" : "organization",
    };
    if (t.workflowInstance) m.workflow_instance_type = t.workflowInstance;
    toolManifests.push(m);
  }

  const scheduleIds = new Set<string>();
  const scheduleManifests: ScheduleManifest[] = [];
  for (const [i, s] of (options.schedules ?? []).entries()) {
    const at = `schedules[${i}]`;
    if (!s || typeof s.id !== "string" || !ID.test(s.id)) throw new DefinitionError(`${at}: id must match ${ID}`);
    if (scheduleIds.has(s.id)) throw new DefinitionError(`${at}: schedule "${s.id}" is defined twice`);
    scheduleIds.add(s.id);
    checkCron(s.cron, at);
    const timezone = s.timezone ?? "UTC";
    checkTimezone(timezone, at);
    const a = instances.get(s.workflowInstance);
    if (!a) throw new DefinitionError(`${at}: workflow instance type "${s.workflowInstance}" isn't defined`);
    if (!a.schedules.has(s.id)) throw new DefinitionError(`${at}: workflow instance type "${s.workflowInstance}" needs on.schedule("${s.id}", handler)`);
    parseKeyTemplate(s.key, `${at} key`);
    scheduleManifests.push({ id: s.id, cron: s.cron.trim(), timezone, workflow_instance_type: s.workflowInstance, key: s.key });
  }
  for (const [type, a] of instances) {
    for (const id of a.schedules.keys()) {
      if (!scheduleIds.has(id)) throw new DefinitionError(`workflow instance type "${type}": on.schedule("${id}") has no schedule with that id in "schedules"`);
    }
  }

  const connectorNames = new Set<string>();
  const connectorManifests: ConnectorManifest[] = [];
  for (const [i, c] of (options.connectors ?? []).entries()) {
    const m = compileConnector(c, `connectors[${i}]`);
    if (connectorNames.has(m.name)) throw new DefinitionError(`connectors[${i}]: connector "${m.name}" is defined twice`);
    connectorNames.add(m.name);
    connectorManifests.push(m);
  }
  const declaredSecrets = new Set((permissions.secrets ?? []).map((x) => x.name));
  for (const c of connectorManifests) {
    if (!declaredSecrets.has(c.secret)) throw new DefinitionError(`connector "${c.name}": secret "${c.secret}" must be in permissions.secrets`);
  }
  const subscriptionCount = instanceManifests.reduce((n, a) => n + a.subscriptions.length, 0);
  if (subscriptionCount > MAX_SUBSCRIPTIONS) throw new DefinitionError(`${subscriptionCount} subscriptions; at most ${MAX_SUBSCRIPTIONS}`);
  if (toolManifests.length > MAX_TOOLS) throw new DefinitionError(`${toolManifests.length} tools; at most ${MAX_TOOLS}`);
  for (const a of options.workflowInstances) {
    for (const o of a.on) {
      if (o.kind === "subscription" && o.connector && !connectorNames.has(o.connector)) {
        throw new DefinitionError(`workflow instance type "${a.type}": on.connector("${o.connector}", ...) has no connector with that name in "connectors"`);
      }
    }
  }

  const manifest: Manifest = {
    protocol: PROTOCOL,
    name: options.name,
    sdk: { name: SDK_NAME, version: SDK_VERSION },
    state_version: stateVersion,
    workflow_instances: instanceManifests,
    schedules: scheduleManifests,
    tools: toolManifests,
    connectors: connectorManifests,
    hooks: [],
    permissions,
  };
  const frozen = JSON.stringify(manifest);

  return {
    name: options.name,
    stateVersion,
    options,
    workflowInstances: instances,
    tools,
    describe: () => JSON.parse(frozen) as Manifest,
  };
}
