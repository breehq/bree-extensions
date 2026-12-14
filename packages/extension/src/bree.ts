import type { Json, JsonObject } from "./protocol.js";
import type { ClickedIntent, Task } from "./actions.js";

/** Payloads of Bree's own events (source "bree"). */

/** What on.task receives: the task. task.pull_request_opened adds the pull request's number and url. */
export type TaskEventPayload = Task & { number?: number; url?: string };

export type TaskEventKind = "started" | "pull_request_opened" | "ended";

export interface AgentRunAnsweredPayload<A = any> {
  run_id: string;
  name: string;
  answer: A;
}

export interface AgentRunFailedPayload {
  run_id: string;
  name: string;
  error: string;
  [key: string]: unknown;
}

/** What on.agentRun receives: an answer or a failure. */
export type AgentRunPayload<A = any> = AgentRunAnsweredPayload<A> | AgentRunFailedPayload;

export type RunResult<A = any> =
  | { answered: true; runId: string; name: string; answer: A }
  | { answered: false; runId: string; name: string; error: string };

/** Tells an agent run's answer from its failure. */
export function runResult<A = any>(event: { type: string; payload: AgentRunPayload<A> }): RunResult<A> {
  const p = event.payload;
  if (event.type === "agent_run.answered") return { answered: true, runId: p.run_id, name: p.name, answer: (p as AgentRunAnsweredPayload<A>).answer };
  return { answered: false, runId: p.run_id, name: p.name, error: String((p as AgentRunFailedPayload).error ?? "the agent run failed") };
}

export interface WaitExpiredPayload {
  wait: string;
}

export interface TimerFiredPayload {
  timer: string;
}

/** What on.emitted receives: the sending workflow instance and what it emitted. */
export interface EmittedPayload<P = Json> {
  from: { type: string; key: string };
  payload: P;
}

/** What on.idle receives: when the workflow instance became idle, and the idle period that passed, in days. */
export interface IdlePayload {
  idle_since: string;
  idle_days: number;
}

export interface ScheduleFiredPayload {
  schedule: string;
  at: string;
}

/** What on.interaction receives: a click on a button this workflow instance posted. */
export interface SlackInteractionPayload {
  /** The button's id. */
  button: string;
  label?: string;
  value?: string | null;
  /** The Bree person who clicked; null when the Slack user isn't linked to one. */
  person: { handle: string; name?: string | null; member: boolean; slack_user?: string | null } | null;
  slack_user: string;
  channel: string;
  ts: string;
  /** The button's intent, with its id, if it had one. */
  intent: ClickedIntent | null;
  /** Whether the person confirmed the intent. */
  confirmed: boolean;
  [key: string]: unknown;
}
