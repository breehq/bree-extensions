import type { Json, JsonObject } from "./protocol.js";
import type { Task } from "./actions.js";

/** Payloads of Bree's own events (source "bree"). */

export type TaskEventPayload = Task;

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

/** What on.emitted receives: the sending actor and what it emitted. */
export interface EmittedPayload<P = Json> {
  from: { type: string; key: string };
  payload: P;
}

export interface ScheduleFiredPayload {
  schedule: string;
  at: string;
}

export interface SlackInteractionPayload {
  action: { id: string; [key: string]: Json };
  person: { handle: string; slack_user?: string; member?: boolean; [key: string]: unknown };
  intent?: { action: string; arguments: JsonObject; confirmed?: boolean } | null;
  [key: string]: unknown;
}
