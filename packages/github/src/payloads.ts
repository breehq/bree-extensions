/** The parts of GitHub's webhook payloads extensions commonly read. Fields GitHub sends that aren't listed are still there. */

export interface User {
  login: string;
  id: number;
  type?: "User" | "Bot" | "Organization" | string;
  html_url?: string;
  [key: string]: unknown;
}

export interface Repository {
  id: number;
  name: string;
  full_name: string;
  owner: User;
  private?: boolean;
  default_branch?: string;
  html_url?: string;
  [key: string]: unknown;
}

export interface Label {
  id?: number;
  name: string;
  [key: string]: unknown;
}

export interface Ref {
  label?: string;
  ref: string;
  sha: string;
  user?: User;
  repo: Repository | null;
}

export interface PullRequest {
  id: number;
  number: number;
  state: "open" | "closed";
  title: string;
  body: string | null;
  draft?: boolean;
  merged?: boolean;
  merged_at: string | null;
  merge_commit_sha?: string | null;
  merged_by?: User | null;
  closed_at?: string | null;
  user: User;
  head: Ref;
  base: Ref;
  html_url: string;
  labels: Label[];
  requested_reviewers?: User[];
  author_association?: string;
  [key: string]: unknown;
}

interface Common {
  repository: Repository;
  sender: User;
  installation?: { id: number; [key: string]: unknown };
  organization?: { login: string; id: number; [key: string]: unknown };
}

export type PullRequestAction =
  | "opened"
  | "reopened"
  | "closed"
  | "synchronize"
  | "edited"
  | "ready_for_review"
  | "converted_to_draft"
  | "labeled"
  | "unlabeled"
  | "review_requested"
  | "review_request_removed"
  | "assigned"
  | "unassigned"
  | (string & {});

export interface PullRequestEvent extends Common {
  action: PullRequestAction;
  number: number;
  pull_request: PullRequest;
  /** For synchronize. */
  before?: string;
  after?: string;
  label?: Label;
  requested_reviewer?: User;
}

export type ReviewState = "approved" | "changes_requested" | "commented" | "dismissed" | (string & {});

export interface Review {
  id: number;
  user: User;
  body: string | null;
  state: ReviewState;
  commit_id: string;
  submitted_at: string | null;
  html_url: string;
  author_association?: string;
  [key: string]: unknown;
}

export interface PullRequestReviewEvent extends Common {
  action: "submitted" | "edited" | "dismissed" | (string & {});
  review: Review;
  pull_request: PullRequest;
}

/** A pull request as check suites and runs list it: number and refs only. */
export interface PullRequestRef {
  id?: number;
  number: number;
  url?: string;
  head: { ref: string; sha: string; repo: { id: number; name?: string; url?: string } };
  base: { ref: string; sha: string; repo: { id: number; name?: string; url?: string } };
}

export type Conclusion = "success" | "failure" | "neutral" | "cancelled" | "skipped" | "timed_out" | "action_required" | "stale" | "startup_failure" | (string & {});

export interface CheckSuite {
  id: number;
  head_branch: string | null;
  head_sha: string;
  status: "requested" | "in_progress" | "completed" | "queued" | (string & {});
  conclusion: Conclusion | null;
  pull_requests: PullRequestRef[];
  app?: { id: number; slug?: string; name?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface CheckSuiteEvent extends Common {
  action: "completed" | "requested" | "rerequested" | (string & {});
  check_suite: CheckSuite;
}

export interface CheckRun {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: Conclusion | null;
  html_url?: string;
  details_url?: string;
  output?: { title: string | null; summary: string | null; text?: string | null; [key: string]: unknown };
  check_suite: Omit<CheckSuite, "app"> & { app?: CheckSuite["app"] };
  pull_requests: PullRequestRef[];
  [key: string]: unknown;
}

export interface CheckRunEvent extends Common {
  action: "created" | "completed" | "rerequested" | "requested_action" | (string & {});
  check_run: CheckRun;
}

export interface Commit {
  id: string;
  message: string;
  timestamp: string;
  author: { name: string; email: string; username?: string };
  added?: string[];
  removed?: string[];
  modified?: string[];
  [key: string]: unknown;
}

export interface PushEvent extends Omit<Common, "repository"> {
  ref: string;
  before: string;
  after: string;
  created: boolean;
  deleted: boolean;
  forced: boolean;
  commits: Commit[];
  head_commit: Commit | null;
  pusher: { name: string; email?: string | null };
  repository: Repository;
}

export interface Issue {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  user: User;
  labels: Label[];
  /** Present when the issue is a pull request. */
  pull_request?: { url: string; html_url: string; merged_at?: string | null };
  [key: string]: unknown;
}

export interface Comment {
  id: number;
  body: string;
  user: User;
  html_url: string;
  created_at: string;
  author_association?: string;
  [key: string]: unknown;
}

export interface IssueCommentEvent extends Common {
  action: "created" | "edited" | "deleted" | (string & {});
  issue: Issue;
  comment: Comment;
}

export interface IssuesEvent extends Common {
  action: "opened" | "edited" | "closed" | "reopened" | "labeled" | "unlabeled" | "assigned" | "unassigned" | (string & {});
  issue: Issue;
}

/** Payload types by the event's `type` (GitHub's x-github-event). */
export interface GitHubEvents {
  pull_request: PullRequestEvent;
  pull_request_review: PullRequestReviewEvent;
  check_suite: CheckSuiteEvent;
  check_run: CheckRunEvent;
  push: PushEvent;
  issue_comment: IssueCommentEvent;
  issues: IssuesEvent;
}
