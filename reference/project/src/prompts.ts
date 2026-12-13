import type { Json, JsonObject } from "@breehq/extension";
import type { State } from "./state.js";

export const ORCHESTRATE_INSTRUCTIONS = `You run a software project from request to merge. You make one decision now, by calling exactly one of these tools:

- start_task: start (or continue, for fixups) the implementer task in a repository;
- request_review: ask the review panel to review a pull request;
- merge: merge a pull request;
- wait: do nothing until the next event;
- finish: end the project once every pull request is merged.

Every tool needs a note for your next decision: what you decided, why, and what you expect next. The tools enforce the project's rules and refuse with the rule; read the refusal and decide again. Then answer with respond: {"decision": <the tool you called>}.`;

export const ORCHESTRATE_SCHEMA: JsonObject = {
  type: "object",
  required: ["decision"],
  properties: { decision: { enum: ["start_task", "request_review", "merge", "wait", "finish"] } },
};

export const GATE_INSTRUCTIONS = `Check that this pull request does what the project asked for and nothing else. Read the diff at the given commit. Answer with respond: verdict "pass" or "fail", and a one-sentence reason.`;

export const GATE_SCHEMA: JsonObject = {
  type: "object",
  required: ["verdict", "reason"],
  properties: { verdict: { enum: ["pass", "fail"] }, reason: { type: "string" } },
};

export const SEAT_A_INSTRUCTIONS = `Review this pull request against the project's request and the notes so far. Report bugs, missing pieces and risks. Answer with respond: verdict "approve" or "changes", and findings.`;
export const SEAT_B_INSTRUCTIONS = `Review only the diff of this pull request, at the given commit, without other context. Report bugs and risks. Answer with respond: verdict "approve" or "changes", and findings.`;

export const SEAT_SCHEMA: JsonObject = {
  type: "object",
  required: ["verdict", "findings"],
  properties: { verdict: { enum: ["approve", "changes"] }, findings: { type: "array", items: { type: "string" } } },
};

export const LEAD_INSTRUCTIONS = `Two reviewers looked at this pull request. Check their contested findings, drop the wrong ones, and write one review. Answer with respond: verdict "approve" or "changes", and a summary for the author.`;

export const LEAD_SCHEMA: JsonObject = {
  type: "object",
  required: ["verdict", "summary"],
  properties: { verdict: { enum: ["approve", "changes"] }, summary: { type: "string" } },
};

/** What the orchestrator sees: the request, its notes, and the state of each task and pull request. */
export function orchestrateContext(s: State, why: string): Json {
  return {
    request: s.request,
    requested_by: s.requester,
    why,
    notes: s.notes.map((n) => ({ decision: n.decision, note: n.note })),
    messages: [...s.messages],
    tasks: Object.fromEntries(Object.entries(s.tasks).map(([repo, t]) => [repo, { id: t.id, status: t.status }])),
    pull_requests: Object.fromEntries(
      Object.entries(s.prs).map(([ref, p]) => [
        ref,
        {
          head_sha: p.headSha ?? null,
          gate: p.gate ? { verdict: p.gate.verdict, reason: p.gate.reason, current: p.gate.sha === p.headSha } : null,
          review: p.review ? { verdict: p.review.verdict, summary: p.review.summary ?? null, current: p.review.sha === p.headSha } : null,
          ci: p.ci ? { conclusion: p.ci.conclusion, current: p.ci.sha === p.headSha } : null,
          merged: p.merged,
        },
      ]),
    ),
  };
}
