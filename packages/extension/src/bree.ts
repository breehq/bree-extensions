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
  error?: string;
  [key: string]: unknown;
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
