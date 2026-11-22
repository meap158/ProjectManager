import type { PullRequestAccount } from './types.js';

/** Types for the GitHub tab's Issues view (PM-1112). */

export type IssueListState = 'open' | 'closed';

export interface IssueLabel {
  name: string;
  /** Hex colour without the leading #, as GitHub sends it. */
  color: string;
}

export interface Issue {
  number: number;
  title: string;
  url: string;
  state: 'OPEN' | 'CLOSED';
  /** Why a closed issue closed: COMPLETED, NOT_PLANNED, DUPLICATE; null while open. */
  stateReason: string | null;
  author: string | null;
  labels: IssueLabel[];
  assignees: string[];
  commentCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface IssuesResult {
  state: IssueListState;
  issues: Issue[];
  account: PullRequestAccount | null;
  /** True when the repository has issues turned off (an empty state, not an error). */
  disabled: boolean;
  error: string | null;
  fetchedAt: string;
}

export interface IssueComment {
  author: string | null;
  body: string;
  createdAt: string;
  url: string;
}

export interface IssueDetail {
  issue: Issue;
  /** Plain markdown source. Show it as text: it is untrusted. */
  body: string;
  comments: IssueComment[];
}

export const ISSUE_CLOSE_REASONS = ['completed', 'not planned'] as const;
export type IssueCloseReason = (typeof ISSUE_CLOSE_REASONS)[number];

/** One action from the Issues view; the server re-reads the issue before acting on it. */
export type IssueAction =
  | { action: 'comment'; body: string }
  | { action: 'close'; reason: IssueCloseReason; comment?: string }
  | { action: 'reopen' };

export interface IssueActionResult {
  ok: true;
  message: string;
}
