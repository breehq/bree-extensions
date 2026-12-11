export type Severity = "blocker" | "major" | "minor" | "nit";

export interface Finding {
  /** Stable within the pull request: "r{round}-{n}" for Bree's, "h{review id}-{n}" for a person's. */
  id: string;
  source: "bree" | "human";
  author?: string;
  path?: string;
  line?: number;
  body: string;
  severity: Severity;
  status: "open" | "addressed" | "declined";
  note?: string;
}

export type Phase =
  /** A review agent is running. */
  | "reviewing"
  /** A fixup task is working on the branch, or waiting to start under the task budget. */
  | "fixing"
  /** New commits are waiting for CI before the next review. */
  | "awaiting_ci"
  /** The last review found nothing to change; waiting for CI to be green. */
  | "approved"
  /** Approved and green: up to people now. */
  | "green"
  /** Handed to a person in Slack. */
  | "escalated";

export interface State {
  repository: string;
  repositoryId: number;
  number: number;
  title: string;
  author: string;
  headSha: string;
  phase: Phase;
  /** Reviews started so far. */
  round: number;
  reviewRun?: string;
  reviewedSha?: string;
  lastVerdict?: "approve" | "changes";
  fixupTask?: string;
  fixupReady?: boolean;
  fixupSummary?: string;
  /** CI conclusions by head sha, as check suites complete. */
  ci: Record<string, string>;
  findings: Finding[];
  escalation?: { channel: string; ts: string; reason: string };
  nudged?: boolean;
}

export interface ReviewAnswer {
  verdict: "approve" | "changes";
  summary: string;
  findings: { path: string; line: number; body: string; severity: Severity }[];
}
