import type { Json, JsonObject } from "./protocol.js";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";

/** Codes the core answers an action with. "transport" is the SDK's own: the core couldn't be reached. */
export type ActionErrorCode =
  | "denied"
  | "invalid"
  | "not_found"
  | "conflict"
  | "stale"
  | "unknown_outcome"
  | "nondeterministic"
  | "limited"
  | "failed"
  | (string & {});

/** An action's refusal or failure, as the core answered it. */
export class ActionError extends Error {
  override name = "ActionError";
  readonly code: ActionErrorCode;
  readonly action: string;
  /** Seconds to wait, for "limited". */
  readonly retryAfter?: number;
  /** The remote status and body, for "failed" HTTP effects. */
  readonly status?: number;
  readonly body?: Json;
  readonly details: Record<string, unknown>;
  /** The core's message, without the action and code. */
  readonly reason: string;

  constructor(code: ActionErrorCode, message = code, options: { action?: string; retryAfter?: number; status?: number; body?: Json; details?: Record<string, unknown> } = {}) {
    super(options.action ? `${options.action}: ${code}: ${message}` : `${code}: ${message}`);
    this.code = code;
    this.reason = message;
    this.action = options.action ?? "";
    if (options.retryAfter !== undefined) this.retryAfter = options.retryAfter;
    if (options.status !== undefined) this.status = options.status;
    if (options.body !== undefined) this.body = options.body;
    this.details = options.details ?? {};
  }
}

/** Thrown into a handler once its delivery can no longer succeed (stale lease, deadline, unreachable core). */
export class AbortedError extends Error {
  override name = "AbortedError";
  constructor(
    readonly reason: "stale" | "deadline" | "transport",
    message: string,
  ) {
    super(message);
  }
}

export const isActionError = (e: unknown, code?: ActionErrorCode): e is ActionError =>
  e instanceof ActionError && (code === undefined || e.code === code);

export interface HttpResult<B = any> {
  status: number;
  headers: Record<string, string>;
  body: B;
}

type AsPerson = { as?: "person"; intent?: string };

export interface GitHubRequestArgs extends AsPerson {
  method?: HttpMethod;
  /** "/repos/{owner}/{repo}/..." */
  path: string;
  body?: Json;
  accept?: string;
}

export interface HttpRequestArgs extends AsPerson {
  method?: HttpMethod;
  url: string;
  headers?: Record<string, string>;
  body?: Json;
  /** The name of a granted organization secret the core injects for this host. */
  secret?: string;
}

export interface Task {
  id: string;
  title?: string | null;
  /** After task.ended: "idle", "failed" or "cancelled". */
  status: string;
  repository?: string;
  branch?: string | null;
  pull_request?: number | null;
  pull_request_url?: string | null;
  result?: Json;
  [key: string]: unknown;
}

export interface TaskStartArgs extends AsPerson {
  /** "owner/name" */
  repository: string;
  instructions: string;
  title?: string;
  base?: string;
  /** Work on this pull request's branch. */
  pull_request?: number;
  environment?: string;
  /** `false` refuses with ActionError "conflict", listing them, when open tasks could continue the work. Otherwise a new task starts. */
  new?: boolean;
  /** This extension's provenance tools to offer the task's agent. */
  tools?: string[];
}

export interface TaskStartResult {
  task: Task;
}

export interface AgentRunArgs extends AsPerson {
  /** A lowercase identifier; the outcome goes to on.agentRun(name). A later run with the same name and supersede: true replaces it. */
  name: string;
  instructions: string;
  /** What the agent should know: text or JSON. */
  context?: Json;
  model?: string;
  /** This extension's own tools to offer the agent. */
  tools?: string[];
  /** The JSON schema the agent's answer must satisfy; it answers by calling respond once. */
  answer_schema: JsonObject;
  /** "owner/name": a read-only checkout for the agent. */
  repository?: string;
  ref?: string;
  supersede?: boolean;
}

export interface Button {
  id: string;
  label: string;
  style?: "primary" | "danger";
  /** The exact action a click authorizes the clicking person to take. */
  intent?: Intent;
}

/** What a button authorizes: one action with exact arguments. */
export interface Intent {
  action: string;
  arguments: JsonObject;
}

/** An intent as a click delivers it, with the id the core stored it under. */
export interface ClickedIntent extends Intent {
  id: string;
}

export interface SlackPostArgs extends AsPerson {
  channel?: string;
  thread?: { channel: string; ts: string };
  text: string;
  buttons?: Button[];
  /** Make this workflow instance the owner of the new message's thread. */
  own_thread?: boolean;
}

export interface SlackUpdateArgs extends AsPerson {
  channel: string;
  ts: string;
  text: string;
  buttons?: Button[];
}

export type SlackDmArgs = AsPerson & { text: string; buttons?: Button[] } & ({ person: string; slack_user?: never } | { slack_user: string; person?: never });

export interface SlackMessage {
  channel: string;
  ts: string;
}

export type PeopleLookupArgs = { github_login: string } | { slack_user: string } | { handle: string };

export interface Person {
  handle: string;
  name?: string | null;
  github_login?: string | null;
  slack_user?: string | null;
  member: boolean;
}

export interface WorkflowInstancesEmitArgs {
  type: string;
  key: string;
  payload: Json;
  /** Create the target workflow instance if it doesn't exist. */
  create?: boolean;
}

export type LogLevel = "debug" | "info" | "warn" | "error";

/** Which actions change something, and so are journaled and numbered. */
export function isEffect(action: string, args: JsonObject): boolean {
  switch (action) {
    case "github.request":
    case "http.request":
      return String(args.method ?? "GET").toUpperCase() !== "GET";
    case "tasks.get":
    case "people.lookup":
    case "log":
      return false;
    default:
      return true;
  }
}

export const ACTIONS = [
  "github.request",
  "http.request",
  "tasks.start",
  "tasks.message",
  "tasks.stop",
  "tasks.cancel",
  "tasks.get",
  "agents.run",
  "slack.post",
  "slack.update",
  "slack.dm",
  "slack.handoff",
  "people.lookup",
  "workflow_instances.emit",
  "keys.claim",
  "keys.release",
  "activity.publish",
  "log",
] as const;

export type ActionName = (typeof ACTIONS)[number];

export interface Log {
  (message: string, data?: Json): Promise<void>;
  debug(message: string, data?: Json): Promise<void>;
  info(message: string, data?: Json): Promise<void>;
  warn(message: string, data?: Json): Promise<void>;
  error(message: string, data?: Json): Promise<void>;
}

/** Everything a handler or tool can do. Each method is one call to the core. */
export interface Actions {
  github: {
    /** GitHub's REST API with an installation token narrowed to this extension's grants. GET is a read; anything else an effect. */
    request<B = any>(args: GitHubRequestArgs): Promise<HttpResult<B>>;
  };
  http: {
    /** Another HTTPS API, with a granted secret. GET is a read; anything else an effect. */
    request<B = any>(args: HttpRequestArgs): Promise<HttpResult<B>>;
  };
  tasks: {
    start(args: TaskStartArgs): Promise<TaskStartResult>;
    message(args: { task_id: string; text: string } & AsPerson): Promise<void>;
    stop(args: { task_id: string } & AsPerson): Promise<void>;
    cancel(args: { task_id: string } & AsPerson): Promise<void>;
    get(args: { task_id: string }): Promise<{ task: Task }>;
  };
  agents: {
    /** A short-lived agent for a judgment. Its answer or failure is delivered to on.agentRun(args.name). */
    run(args: AgentRunArgs): Promise<{ run_id: string; agent_id?: string }>;
  };
  slack: {
    post(args: SlackPostArgs): Promise<SlackMessage>;
    update(args: SlackUpdateArgs): Promise<void>;
    dm(args: SlackDmArgs): Promise<SlackMessage>;
    /** Hands the thread to Bree's default agent from this message on, and ends this extension's ownership of it. */
    handoff(args: { channel: string; ts: string }): Promise<void>;
  };
  people: {
    /** Throws ActionError "not_found" when nobody matches. */
    lookup(args: PeopleLookupArgs): Promise<{ person: Person }>;
  };
  instances: {
    emit(args: WorkflowInstancesEmitArgs): Promise<void>;
  };
  keys: {
    /** Adds a key to this workflow instance. Throws ActionError "conflict" when another workflow instance holds it. */
    claim(args: { key: string }): Promise<{ claimed: boolean }>;
    release(args: { key: string }): Promise<void>;
  };
  activity: {
    publish(args: { text: string; data?: Json }): Promise<void>;
  };
  log: Log;
  /**
   * In an interaction, performs the clicked button's intent as the person who clicked: its action with exactly its
   * arguments, plus as: "person" and the intent's id. The core checks it matches, is unused and the clicker may.
   */
  actAs(intent: ClickedIntent): Promise<Json | undefined>;
}

export type Invoke = (action: string, args: JsonObject) => Promise<Json | undefined>;

function clean(args: object): JsonObject {
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(args)) if (v !== undefined) out[k] = v as Json;
  return out;
}

export interface ActionChecks {
  tasksStart(tools: string[] | undefined): void;
  agentsRun(args: AgentRunArgs): void;
}

export function makeActions(invoke: Invoke, checks: ActionChecks): Actions {
  const call = <R>(action: string, args: object) => invoke(action, clean(args)) as Promise<R>;
  const done = async (action: string, args: object) => {
    await invoke(action, clean(args));
  };
  const log = ((message: string, data?: Json) => done("log", { level: "info", message, data })) as Log;
  for (const level of ["debug", "info", "warn", "error"] as const) {
    log[level] = (message: string, data?: Json) => done("log", { level, message, data });
  }
  return {
    github: {
      request: async (args) => {
        if (typeof args?.path !== "string" || !args.path.startsWith("/")) {
          throw new ActionError("invalid", `path must start with "/", e.g. "/repos/acme/api/pulls/1"`, { action: "github.request" });
        }
        return call("github.request", { ...args, method: (args.method ?? "GET").toUpperCase() });
      },
    },
    http: {
      request: async (args) => {
        if (typeof args?.url !== "string" || !args.url.startsWith("https://")) {
          throw new ActionError("invalid", `url must be https://`, { action: "http.request" });
        }
        return call("http.request", { ...args, method: (args.method ?? "GET").toUpperCase() });
      },
    },
    tasks: {
      start: async (args) => {
        checks.tasksStart(args.tools);
        return call("tasks.start", args);
      },
      message: (args) => done("tasks.message", args),
      stop: (args) => done("tasks.stop", args),
      cancel: (args) => done("tasks.cancel", args),
      get: (args) => call("tasks.get", args),
    },
    agents: {
      run: async (args) => {
        checks.agentsRun(args);
        return call("agents.run", args);
      },
    },
    slack: {
      post: async (args) => {
        if ((args.channel === undefined) === (args.thread === undefined)) {
          throw new ActionError("invalid", `give exactly one of "channel" or "thread"`, { action: "slack.post" });
        }
        return call("slack.post", args);
      },
      update: (args) => done("slack.update", args),
      dm: (args) => call("slack.dm", args),
      handoff: (args) => done("slack.handoff", args),
    },
    people: {
      lookup: (args) => call("people.lookup", args),
    },
    instances: {
      emit: (args) => done("workflow_instances.emit", args),
    },
    keys: {
      claim: (args) => call("keys.claim", args),
      release: (args) => done("keys.release", args),
    },
    activity: {
      publish: (args) => done("activity.publish", args),
    },
    log,
    actAs: async (intent) => {
      if (!intent || typeof intent.id !== "string" || typeof intent.action !== "string" || !(ACTIONS as readonly string[]).includes(intent.action)) {
        throw new ActionError("invalid", `not a clicked intent: ${JSON.stringify(intent)}`, { action: "actAs" });
      }
      return invoke(intent.action, { ...structuredClone(intent.arguments ?? {}), as: "person", intent: intent.id });
    },
  };
}
