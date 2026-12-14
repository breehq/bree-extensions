import { DefinitionError, on, type Context, type Envelope, type On, type Where } from "@breehq/extension";
import type {
  CheckRunEvent,
  CheckSuiteEvent,
  GitHubEvents,
  IssueCommentEvent,
  IssuesEvent,
  PullRequestEvent,
  PullRequestRef,
  PullRequestReviewEvent,
  PushEvent,
  User,
} from "./payloads.js";

export type * from "./payloads.js";

/** An envelope whose payload is GitHub's for that event type. */
export type GitHubEnvelope<T extends keyof GitHubEvents> = Envelope<GitHubEvents[T]>;

// Guards

/** Narrows an event to a GitHub event of this type, and optionally one of these actions. */
export function isGitHubEvent<T extends keyof GitHubEvents>(e: Envelope<unknown>, type: T, ...actions: string[]): e is Envelope<GitHubEvents[T]> {
  return e.source === "github" && e.type === type && (actions.length === 0 || actions.includes(e.action ?? ""));
}

export const isPullRequestEvent = (e: Envelope<unknown>, ...actions: string[]): e is Envelope<PullRequestEvent> => isGitHubEvent(e, "pull_request", ...actions);
export const isPullRequestReviewEvent = (e: Envelope<unknown>, ...actions: string[]): e is Envelope<PullRequestReviewEvent> =>
  isGitHubEvent(e, "pull_request_review", ...actions);
export const isCheckSuiteEvent = (e: Envelope<unknown>, ...actions: string[]): e is Envelope<CheckSuiteEvent> => isGitHubEvent(e, "check_suite", ...actions);
export const isCheckRunEvent = (e: Envelope<unknown>, ...actions: string[]): e is Envelope<CheckRunEvent> => isGitHubEvent(e, "check_run", ...actions);
export const isPushEvent = (e: Envelope<unknown>): e is Envelope<PushEvent> => isGitHubEvent(e, "push");
export const isIssuesEvent = (e: Envelope<unknown>, ...actions: string[]): e is Envelope<IssuesEvent> => isGitHubEvent(e, "issues", ...actions);
export const isIssueCommentEvent = (e: Envelope<unknown>, ...actions: string[]): e is Envelope<IssueCommentEvent> => isGitHubEvent(e, "issue_comment", ...actions);

/** Narrows the payload without checking: for a handler whose subscription already guarantees the type. */
export function payload<T extends keyof GitHubEvents>(e: Envelope<unknown>, type: T): GitHubEvents[T] {
  if (!isGitHubEvent(e, type)) throw new Error(`expected a github ${type} event, got ${e.source} ${e.type}`);
  return e.payload;
}

// Keys

/** The key of a pull request: `pr:{repository.id}#{number}`. Uses the repository's id, which survives renames. */
export function prKey(repositoryId: number | string, number: number | string): string {
  return `pr:${repositoryId}#${number}`;
}

/** The key of an issue: `issue:{repository.id}#{number}`. */
export function issueKey(repositoryId: number | string, number: number | string): string {
  return `issue:${repositoryId}#${number}`;
}

/** The key of a repository: `repo:{repository.id}`. */
export function repoKey(repositoryId: number | string): string {
  return `repo:${repositoryId}`;
}

/** The key of a branch: `branch:{repository.id}:{name}`, without refs/heads/. */
export function branchKey(repositoryId: number | string, ref: string): string {
  return `branch:${repositoryId}:${ref.replace(/^refs\/heads\//, "")}`;
}

/** Key templates that yield prKey(...) from each event type. */
export const prKeys = {
  pull_request: "pr:{repository.id}#{pull_request.number}",
  pull_request_review: "pr:{repository.id}#{pull_request.number}",
  pull_request_review_comment: "pr:{repository.id}#{pull_request.number}",
  /** One key per pull request in the suite; none for a suite with no pull requests (e.g. from a fork). */
  check_suite: "pr:{repository.id}#{check_suite.pull_requests[].number}",
  check_run: "pr:{repository.id}#{check_run.pull_requests[].number}",
  /** Pair with `where: onPullRequest` so issue comments are skipped. */
  issue_comment: "pr:{repository.id}#{issue.number}",
} as const;

/** Key templates that yield issueKey(...) from each event type. */
export const issueKeys = {
  issues: "issue:{repository.id}#{issue.number}",
  /** Comments on pull requests yield issue keys too; pair with `where: { "issue.pull_request": { exists: false } }` to skip them. */
  issue_comment: "issue:{repository.id}#{issue.number}",
} as const;

/** Key template for repoKey(...); works for every repository event. */
export const repoKeyTemplate = "repo:{repository.id}";

// Conditions

/** issue_comment: only comments on pull requests. */
export const onPullRequest: Where = Object.freeze({ "issue.pull_request": { exists: true } }) as Where;
/** pull_request: not a draft. */
export const notDraft: Where = Object.freeze({ "pull_request.draft": false }) as Where;
/** pull_request closed: merged. */
export const merged: Where = Object.freeze({ "pull_request.merged": true }) as Where;
/** push: to a branch, not a tag. */
export const branchPush: Where = Object.freeze({ ref: { prefix: "refs/heads/" } }) as Where;

// Lifecycle

export interface EndOnCloseOptions<S, P> {
  /** The key template; prKeys.pull_request or issueKeys.issues by default. */
  key?: string;
  /** Runs before ctx.done(): a last word, such as a summary or cancelling a task. */
  then?: (ctx: Context<S, P>) => unknown;
}

/**
 * A continuation that ends the workflow instance when its pull request or issue is closed, merged or not.
 * Its subscription id is "github.<type>:closed:end", so it doesn't collide with your own closed subscription.
 */
export function endOnClose<S = any>(type: "pull_request", options?: EndOnCloseOptions<S, PullRequestEvent>): On<S>;
export function endOnClose<S = any>(type: "issues", options?: EndOnCloseOptions<S, IssuesEvent>): On<S>;
export function endOnClose<S = any>(type: "pull_request" | "issues", options: EndOnCloseOptions<S, any> = {}): On<S> {
  if (type !== "pull_request" && type !== "issues") throw new DefinitionError(`endOnClose: "pull_request" or "issues"; got ${JSON.stringify(type)}`);
  const key = options.key ?? (type === "pull_request" ? prKeys.pull_request : issueKeys.issues);
  return on.github<any, S>(type, { id: `github.${type}:closed:end`, actions: ["closed"], key }, async (ctx) => {
    await options.then?.(ctx);
    ctx.done();
  });
}

// Accessors

/** Pull request numbers a check suite or run belongs to, in its own repository (pull requests from forks aren't listed by GitHub). */
export function prNumbers(e: Envelope<CheckSuiteEvent> | Envelope<CheckRunEvent> | CheckSuiteEvent | CheckRunEvent): number[] {
  const p = "payload" in e ? e.payload : e;
  const repoId = p.repository.id;
  const refs: PullRequestRef[] = "check_suite" in p ? p.check_suite.pull_requests : p.check_run.pull_requests;
  return [...new Set(refs.filter((r) => r.base?.repo?.id === undefined || r.base.repo.id === repoId).map((r) => r.number))];
}

/** The head commit an event is about: a pull request's head, a check's head_sha, a push's after. */
export function headSha(e: Envelope<unknown>): string | undefined {
  const p = e.payload as Record<string, any>;
  return p?.pull_request?.head?.sha ?? p?.check_suite?.head_sha ?? p?.check_run?.head_sha ?? (e.type === "push" ? p?.after : undefined);
}

/** Who opened the pull request an event is about. */
export function prAuthor(e: Envelope<unknown>): string | undefined {
  const p = e.payload as Record<string, any>;
  return p?.pull_request?.user?.login ?? (p?.issue?.pull_request ? p?.issue?.user?.login : undefined);
}

/** The pull request an event is about, as repository id and path plus number. */
export function prOf(e: Envelope<unknown>): { repositoryId: number; repository: string; number: number; key: string } | undefined {
  const p = e.payload as Record<string, any>;
  const repo = p?.repository;
  const number: number | undefined = p?.pull_request?.number ?? (p?.issue?.pull_request ? p.issue.number : undefined);
  if (!repo || number === undefined) return undefined;
  return { repositoryId: repo.id, repository: repo.full_name, number, key: prKey(repo.id, number) };
}

/** "owner/name" of the event's repository: the core's resource when present, else the payload's. */
export function repositoryPath(e: Envelope<unknown>): string | undefined {
  return e.resources?.repository?.path ?? (e.payload as Record<string, any>)?.repository?.full_name;
}

export function isMerged(e: Envelope<PullRequestEvent>): boolean {
  return e.payload.action === "closed" && e.payload.pull_request.merged === true;
}

export function isBot(user: User | string | null | undefined): boolean {
  if (!user) return false;
  if (typeof user === "string") return user.endsWith("[bot]");
  return user.type === "Bot" || user.login.endsWith("[bot]");
}

export function isFromFork(pr: { head: { repo: { id: number } | null }; base: { repo: { id: number } | null } }): boolean {
  return pr.head.repo?.id !== pr.base.repo?.id;
}

/** True when this extension caused the event: its task pushed, its workflow instance's call created it. */
export function causedBySelf(e: Envelope<unknown>, extensionName: string): boolean {
  return e.causation?.extension === extensionName;
}

/** True when any extension or Bree itself caused the event, rather than a person. */
export function causedByAutomation(e: Envelope<unknown>): boolean {
  const kind = e.causation?.principal?.kind;
  return e.causation?.extension != null || kind === "bree" || kind === "extension";
}

/** The person who acted, as a GitHub login: the core's external identity, else the payload's sender. */
export function actorLogin(e: Envelope<unknown>): string | undefined {
  return e.causation?.external?.login ?? (e.payload as Record<string, any>)?.sender?.login ?? undefined;
}

// REST paths for ctx.github.request

export const paths = {
  pull: (repo: string, n: number) => `/repos/${repo}/pulls/${n}`,
  pullFiles: (repo: string, n: number) => `/repos/${repo}/pulls/${n}/files`,
  pullReviews: (repo: string, n: number) => `/repos/${repo}/pulls/${n}/reviews`,
  pullComments: (repo: string, n: number) => `/repos/${repo}/pulls/${n}/comments`,
  requestedReviewers: (repo: string, n: number) => `/repos/${repo}/pulls/${n}/requested_reviewers`,
  issueComments: (repo: string, n: number) => `/repos/${repo}/issues/${n}/comments`,
  labels: (repo: string, n: number) => `/repos/${repo}/issues/${n}/labels`,
  checkRuns: (repo: string, sha: string) => `/repos/${repo}/commits/${sha}/check-runs`,
  checkSuites: (repo: string, sha: string) => `/repos/${repo}/commits/${sha}/check-suites`,
  combinedStatus: (repo: string, sha: string) => `/repos/${repo}/commits/${sha}/status`,
};

/** A review comment on a line, as POST /pulls/{n}/reviews takes it. */
export interface ReviewComment {
  path: string;
  line: number;
  body: string;
  side?: "LEFT" | "RIGHT";
}

/** The body for POST /repos/{repo}/pulls/{n}/reviews. An app can't approve its own pull request, so only COMMENT or REQUEST_CHANGES. */
export function reviewBody(event: "COMMENT" | "REQUEST_CHANGES" | "APPROVE", body: string, comments: ReviewComment[] = [], commitId?: string) {
  return {
    event,
    body,
    comments: comments.map((c) => ({ path: c.path, line: c.line, side: c.side ?? "RIGHT", body: c.body })),
    ...(commitId ? { commit_id: commitId } : {}),
  };
}
