export const PROTOCOL = 2;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyPayload = Record<string, any>;

export type Source = "github" | "slack" | "bree" | "schedule" | "connector";

export interface Principal {
  id: string;
  kind: "human" | "bree" | "extension";
  handle?: string | null;
  member: boolean;
}

export interface Causation {
  principal: Principal | null;
  external?: { provider: string; login?: string | null; [key: string]: unknown } | null;
  task_id: string | null;
  extension: string | null;
  workflow_instance_id: string | null;
  event_id: string | null;
  hops: number;
}

export interface Resources {
  repository?: { id: string; path: string };
  channel?: { id: string };
  /** For Slack messages: the thread, keyed "<channel>:<thread ts>", and the extension that owns it, if any. */
  thread?: { key: string; ts: string; extension: string | null };
  [key: string]: unknown;
}

export interface Envelope<P = AnyPayload> {
  id: string;
  seq: number;
  version: number;
  source: Source;
  type: string;
  action: string | null;
  received_at: string;
  source_delivery_id: string | null;
  connector: string | null;
  resources: Resources;
  causation: Causation;
  headers: Record<string, string>;
  payload: P;
}

export type DeliveryKind = "event" | "wait" | "timer" | "wait_expired" | "emitted" | "agent_run" | "task" | "installed" | "interaction" | "idle";

export interface DeliveryInfo {
  id: string;
  attempt: number;
  token: string;
  deadline_ms?: number;
  kind: DeliveryKind;
  subscription?: string | null;
  wait?: string | null;
  timer?: string | null;
  replay?: boolean;
}

export interface ExtensionInfo {
  id: string;
  name: string;
  version: string;
}

export interface WorkflowInstanceInfo {
  id: string;
  type: string;
  key: string;
  keys: string[];
  new: boolean;
  state?: Json;
  state_version?: number | null;
  written_by?: string | null;
}

export interface HandleRequest {
  protocol: number;
  api: string;
  delivery: DeliveryInfo;
  extension: ExtensionInfo;
  workflow_instance: WorkflowInstanceInfo;
  event: Envelope;
}

export interface WaitSpec {
  name: string;
  source: Source;
  type: string;
  actions?: string[];
  match: Record<string, Json>;
  where?: Where;
  deadline?: string;
}

export interface TimerSpec {
  name: string;
  at: string;
}

export interface HandleResponse {
  state?: Json;
  state_version: number;
  decline: boolean;
  waits: WaitSpec[];
  cancel_waits: string[];
  timers: TimerSpec[];
  cancel_timers: string[];
  done: boolean;
}

export interface ToolCaller {
  agent_id: string;
  /** "task" for a task's agent, "run" for an agents.run agent. */
  kind: "task" | "run" | (string & {});
  task_id?: string | null;
  [key: string]: unknown;
}

export interface ToolRequest {
  protocol: number;
  api: string;
  call: { id: string; token: string; deadline_ms?: number };
  extension: ExtensionInfo;
  tool: string;
  arguments: JsonObject;
  caller: ToolCaller;
  workflow_instance?: WorkflowInstanceInfo | null;
}

export type ToolResponse = { result: Json; state?: Json; state_version?: number } | { error: string };

export type Condition =
  | string
  | number
  | boolean
  | null
  | { in: Json[] }
  | { prefix: string }
  | { exists: boolean }
  | { contains: Json }
  | { not: Condition };

export type Where = Record<string, Condition>;

export interface SubscriptionManifest {
  id: string;
  source: Source;
  type: string;
  actions?: string[];
  where?: Where;
  key: string;
  start?: boolean;
  non_members?: boolean;
}

export interface WorkflowInstanceManifest {
  type: string;
  subscriptions: SubscriptionManifest[];
  /** Days an idle workflow instance is kept before its final "idle" delivery, 1 to 365; absent means the organization's default. */
  idle_expiry_days?: number;
}

export interface ScheduleManifest {
  id: string;
  cron: string;
  timezone: string;
  workflow_instance_type: string;
  key: string;
}

export interface ToolManifest {
  name: string;
  description: string;
  input_schema: JsonObject;
  scope: "provenance" | "organization";
  workflow_instance_type?: string;
}

export interface ConnectorVerify {
  algorithm: "sha256" | "sha1" | "sha512";
  encoding: "hex" | "base64";
  header: string;
  prefix?: string;
  signed?: (typeof SIGNED_TEMPLATES)[number];
  timestamp_header?: string | null;
  tolerance_s?: number;
}

export type PathOrHeader = { header: string } | { path: string };

export interface ConnectorManifest {
  name: string;
  secret: string;
  verify: Required<Omit<ConnectorVerify, "timestamp_header">> & { timestamp_header: string | null };
  delivery_id: PathOrHeader;
  type: PathOrHeader;
  action?: PathOrHeader | null;
  max_bytes: number;
}

export type Access = "read" | "write";

export const SIGNED_TEMPLATES = ["{body}", "{timestamp}.{body}", "{timestamp}:{body}", "v0:{timestamp}:{body}"] as const;

/** GitHub permissions an extension may ask for, with the levels each allows. merge is its own grant: PUT /pulls/{n}/merge. */
export const GITHUB_PERMISSIONS = {
  pull_requests: ["read", "write"],
  issues: ["read", "write"],
  contents: ["read"],
  checks: ["read", "write"],
  statuses: ["read", "write"],
  actions: ["read"],
  metadata: ["read"],
  merge: ["write"],
} as const;
export type GitHubPermission = keyof typeof GITHUB_PERMISSIONS;

export interface Permissions {
  repositories?: string[] | "all";
  github?: { [K in GitHubPermission]?: (typeof GITHUB_PERMISSIONS)[K][number] };
  tasks?: { start?: boolean; max_concurrent?: number };
  agents?: { run?: boolean; max_concurrent?: number; per_day?: number };
  slack?: { post?: string[]; dm?: boolean; listen?: string[]; route?: string[] };
  people?: { lookup?: boolean };
  /** hosts: where http.request may use it; a connector's webhook secret needs none. */
  secrets?: { name: string; hosts?: string[] }[];
}

export interface Manifest {
  protocol: number;
  name: string;
  sdk: { name: string; version: string };
  state_version: number;
  workflow_instances: WorkflowInstanceManifest[];
  schedules: ScheduleManifest[];
  tools: ToolManifest[];
  connectors: ConnectorManifest[];
  hooks: unknown[];
  permissions: Permissions;
}

export type ActionResponse = { ok: true; result?: Json } | { ok: false; error: { code: string; message?: string; [key: string]: unknown } };
