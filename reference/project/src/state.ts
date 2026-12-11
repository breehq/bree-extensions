export type GateVerdict = "pending" | "pass" | "fail" | "needs_human";
export type ReviewVerdict = "approve" | "changes";

export interface Seat {
  verdict: ReviewVerdict;
  findings: string[];
}

export interface PullRequest {
  repository: string;
  repositoryId: number;
  number: number;
  url: string;
  headSha?: string;
  gate?: { sha: string; verdict: GateVerdict; reason: string; run?: string };
  review?: {
    sha: string;
    verdict: ReviewVerdict | "pending";
    runs: { seat_a: string; seat_b: string; lead?: string };
    seats: { seat_a?: Seat; seat_b?: Seat };
    summary?: string;
  };
  ci?: { sha: string; conclusion: string };
  merged: boolean;
  /** GitHub said it was closed (merged or not); the next decision has been asked for. */
  closed?: boolean;
}

export interface Note {
  decision: string;
  note: string;
}

export interface State {
  repository: string;
  repositoryId: number;
  issue: number;
  request: string;
  requester: string;
  phase: "active" | "finished" | "stopped";
  decisions: number;
  orchestrator?: string;
  /** Whether the current orchestrator run already made its one decision. */
  decided: boolean;
  notes: Note[];
  messages: string[];
  /** The implementer task per repository path. */
  tasks: Record<string, { id: string; status: string }>;
  /** Pull requests by "owner/name#number". */
  prs: Record<string, PullRequest>;
  repoIds: Record<string, number>;
  summary?: string;
}
