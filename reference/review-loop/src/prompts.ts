import type { Json } from "@breehq/extension";
import type { Finding, State } from "./state.js";

export const REVIEW_INSTRUCTIONS = `You review a pull request. The repository is checked out read-only at the pull request's head commit.

Read the diff against the base branch and the code around it. Report what would cause bugs, security problems, data loss or clear maintenance pain. Skip style the project's tools enforce.

Earlier findings are in the context with their status. Don't repeat a finding the author declined unless the reason is wrong; then say why. Don't repeat one that was addressed unless it wasn't.

Answer with respond, once:
- verdict "changes" when anything should change before merging, else "approve";
- summary: two or three sentences for the pull request's author;
- findings: each on a line of the new code, with a severity: blocker, major, minor or nit.`;

const line = (f: Finding) => `- [${f.id}] ${f.path ? `${f.path}${f.line ? `:${f.line}` : ""} ` : ""}(${f.severity}${f.source === "human" ? `, from ${f.author}` : ""}) ${f.body}`;

export function reviewContext(s: State, why: string): Json {
  return {
    pull_request: { repository: s.repository, number: s.number, title: s.title, author: s.author, head_sha: s.headSha },
    round: s.round,
    why,
    ci: s.ci[s.headSha] ?? null,
    fixup_summary: s.fixupSummary ?? null,
    earlier_findings: s.findings.map((f) => ({ id: f.id, source: f.source, path: f.path ?? null, line: f.line ?? null, body: f.body, status: f.status, note: f.note ?? null })),
  };
}

export function fixupInstructions(s: State, open: Finding[]): string {
  return `Address the review findings on ${s.repository}#${s.number} ("${s.title}"), on its branch.

Findings:
${open.map(line).join("\n")}

For each finding, fix it or decline it with a reason. Keep changes to what the findings ask for. Run the tests that cover what you change.

When you're done and have pushed:
1. call report_fixup with every finding id, as addressed (with a note) or declined (with a reason);
2. call ready_for_review with a short summary.`;
}
