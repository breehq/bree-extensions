import type { Actions } from "./actions.js";
import type { AnyPayload, DeliveryKind, Envelope, Json, Source, ToolCaller, Where } from "./protocol.js";
import type { Duration } from "./duration.js";

export interface ActorView {
  id: string;
  type: string;
  /** The key this delivery arrived on. */
  key: string;
  /** Every key the actor holds. */
  keys: string[];
  /** True on the delivery that creates the actor. */
  new: boolean;
}

export interface DeliveryView {
  id: string;
  attempt: number;
  kind: DeliveryKind;
  subscription: string | null;
  wait: string | null;
  timer: string | null;
  /** True when an earlier attempt of this delivery already made journaled calls. */
  replay: boolean;
}

export interface WaitOptions {
  name: string;
  source: Source;
  type: string;
  actions?: string[];
  /** Equalities that correlate the event with this actor; at least one. */
  match: Record<string, string | number | boolean>;
  where?: Where;
  /** An absolute deadline. */
  deadline?: Date | string;
  /** A deadline relative to ctx.now(), e.g. "2d". */
  after?: Duration;
}

export type TimerOptions = { at: Date | string; after?: never } | { after: Duration; at?: never };

/** What a handler gets. Mutate `state` (or assign it); everything else is a call or a declaration in the result. */
export interface Context<S = any, P = AnyPayload> extends Actions {
  readonly event: Envelope<P>;
  state: S;
  readonly actor: ActorView;
  readonly delivery: DeliveryView;
  readonly extension: { id: string; name: string; version: string };
  /** The event's received_at: the same on every attempt. Use it instead of the clock. */
  now(): Date;
  /** Sets (or replaces) a named wait: a one-shot subscription for this actor. */
  wait(options: WaitOptions): void;
  cancelWait(name: string): void;
  /** Sets (or replaces) a named timer. */
  timer(name: string, options: TimerOptions): void;
  cancelTimer(name: string): void;
  /** Ends the actor: drops its waits and timers and frees its keys. */
  done(): void;
  /** On a new actor's first delivery: don't create it. */
  decline(): void;
  /** Aborted when the delivery can no longer succeed; pass it to anything long-running. */
  readonly signal: AbortSignal;
}

export interface ToolContext<S = any> extends Actions {
  /** The calling actor's state, for a provenance-scoped tool. Mutate or assign it. */
  state: S;
  /** The actor, for a provenance-scoped tool; null for an organization tool. */
  readonly actor: ActorView | null;
  readonly call: { id: string };
  readonly caller: ToolCaller;
  readonly tool: string;
  readonly extension: { id: string; name: string; version: string };
  now(): Date;
  readonly signal: AbortSignal;
}

export type { Json };
