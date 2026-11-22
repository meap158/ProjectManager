import { z } from 'zod';
import { run } from './analysis/exec.js';
import { GhAccountError, redactTokens, resolveGhIdentity } from './ghAccount.js';
import { ISSUE_CLOSE_REASONS } from '../shared/issues.js';
import type {
  Issue,
  IssueAction,
  IssueActionResult,
  IssueDetail,
  IssueListState,
  IssuesResult,
} from '../shared/issues.js';
import type { PullRequestAccount } from '../shared/types.js';

/*
 * The GitHub tab's Issues view: list a project's issues and act on them through the GitHub CLI,
 * run in the project folder (gh resolves {owner}/{repo} from its remote). Every command is an
 * argument array, never a shell string. An action re-reads the issue from GitHub first, and the
 * client only names an issue number and a validated action. gh runs as the account ghAccount.ts
 * resolves for the project, through GH_TOKEN in that call's environment only.
 */

export class IssueActionError extends Error {
  readonly status: 400 | 409 | 502;
  constructor(status: 400 | 409 | 502, message: string) {
    super(message);
    this.status = status;
  }
}

const LIST_TIMEOUT = 30_000;
const ACTION_TIMEOUT = 60_000;
/** A comment travels as a command-line argument, which Windows caps near 32k characters. */
const MAX_BODY = 8000;

const LIST_FIELDS =
  'number,title,url,state,stateReason,author,labels,assignees,comments,createdAt,updatedAt';

const person = z.object({ login: z.string() }).nullable().optional();
const row = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string(),
  state: z.enum(['OPEN', 'CLOSED']),
  stateReason: z.string().nullable().optional(),
  author: person,
  labels: z.array(z.object({ name: z.string(), color: z.string().optional() })).default([]),
  assignees: z.array(z.object({ login: z.string() })).default([]),
  comments: z.union([z.number(), z.array(z.unknown())]).default(0),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const detailRow = row.extend({
  body: z.string().default(''),
  comments: z
    .array(
      z.object({
        author: person,
        body: z.string().default(''),
        createdAt: z.string(),
        url: z.string().default(''),
      }),
    )
    .default([]),
});

function toIssue(r: z.infer<typeof row>): Issue {
  return {
    number: r.number,
    title: r.title,
    url: r.url,
    state: r.state,
    stateReason: r.stateReason ? r.stateReason : null,
    author: r.author?.login ?? null,
    labels: r.labels.map((l) => ({
      name: l.name,
      color: /^[0-9a-f]{6}$/i.test(l.color ?? '') ? l.color! : '888888',
    })),
    assignees: r.assignees.map((a) => a.login),
    commentCount: typeof r.comments === 'number' ? r.comments : r.comments.length,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

interface Gh {
  cwd: string;
  env: NodeJS.ProcessEnv | undefined;
}

function runGh(ctx: Gh, args: string[], timeoutMs: number) {
  return run('gh', args, { cwd: ctx.cwd, timeoutMs, ...(ctx.env ? { env: ctx.env } : {}) });
}

function ghMessage(error: unknown, fallback: string, env?: NodeJS.ProcessEnv): string {
  if (error instanceof GhAccountError) return error.message;
  const e = error as Error & { code?: string; stderr?: string };
  if (e.code === 'ENOENT') return 'Install GitHub CLI (gh) and run gh auth login to use issues.';
  return redactTokens(e.stderr?.trim() ?? '', env).slice(0, 1000) || fallback;
}

const isDisabled = (message: string) => /issues disabled|has disabled issues/i.test(message);

/** The project's open or closed issues (pull requests are not included by gh). */
export async function issues(
  cwd: string,
  state: IssueListState = 'open',
  override: string | null = null,
): Promise<IssuesResult> {
  let env: NodeJS.ProcessEnv | undefined;
  let account: PullRequestAccount | null = null;
  const base = { state, issues: [] as Issue[], fetchedAt: new Date().toISOString() };
  try {
    ({ env, account } = await resolveGhIdentity(cwd, override));
    const { stdout } = await runGh(
      { cwd, env },
      ['issue', 'list', '--state', state, '--limit', '100', '--json', LIST_FIELDS],
      LIST_TIMEOUT,
    );
    const list = z
      .array(row)
      .parse(JSON.parse(stdout))
      .filter((r) => new URL(r.url).protocol === 'https:')
      .map(toIssue);
    return { ...base, issues: list, account, disabled: false, error: null };
  } catch (error) {
    const message = ghMessage(
      error,
      'Could not load issues. Check gh auth status and the remote.',
      env,
    );
    return {
      ...base,
      account: error instanceof GhAccountError ? error.account : account,
      disabled: isDisabled(message),
      error: isDisabled(message) ? null : message,
    };
  }
}

async function identityEnv(
  cwd: string,
  override: string | null,
): Promise<NodeJS.ProcessEnv | undefined> {
  try {
    return (await resolveGhIdentity(cwd, override)).env;
  } catch (error) {
    if (error instanceof GhAccountError) throw new IssueActionError(409, error.message);
    throw error;
  }
}

async function gh(ctx: Gh, args: string[], fallback: string): Promise<string> {
  try {
    return (await runGh(ctx, args, ACTION_TIMEOUT)).stdout;
  } catch (error) {
    throw new IssueActionError(502, ghMessage(error, fallback, ctx.env));
  }
}

export function parseIssueNumber(value: string | undefined): number | null {
  if (!value || !/^[1-9]\d{0,9}$/.test(value)) return null;
  return Number(value);
}

/** One issue with its body and comments, for the expanded row. */
export async function issueDetail(
  cwd: string,
  number: number,
  override: string | null = null,
): Promise<IssueDetail> {
  const ctx: Gh = { cwd, env: await identityEnv(cwd, override) };
  const stdout = await gh(
    ctx,
    ['issue', 'view', String(number), '--json', `${LIST_FIELDS},body`],
    `Could not load #${number}.`,
  );
  let parsed: z.infer<typeof detailRow>;
  try {
    parsed = detailRow.parse(JSON.parse(stdout));
  } catch {
    throw new IssueActionError(502, `GitHub sent an unexpected answer for #${number}.`);
  }
  return {
    issue: toIssue({ ...parsed, comments: parsed.comments.length }),
    body: parsed.body,
    comments: parsed.comments
      .filter((c) => c.url === '' || new URL(c.url).protocol === 'https:')
      .map((c) => ({
        author: c.author?.login ?? null,
        body: c.body,
        createdAt: c.createdAt,
        url: c.url,
      })),
  };
}

const text = (max: number) =>
  z.string().trim().min(1, 'Write something first').max(max, `Keep it under ${max} characters`);

/** Request body for POST /projects/:id/issues/:number/actions. */
export const issueActionBody: z.ZodType<IssueAction> = z.discriminatedUnion('action', [
  z.object({ action: z.literal('comment'), body: text(MAX_BODY) }),
  z.object({
    action: z.literal('close'),
    reason: z.enum(ISSUE_CLOSE_REASONS),
    comment: text(MAX_BODY).optional(),
  }),
  z.object({ action: z.literal('reopen') }),
]);

/** Runs one validated action on issue #number as the project's gh account. */
export async function issueAction(
  cwd: string,
  number: number,
  action: IssueAction,
  override: string | null = null,
): Promise<IssueActionResult> {
  const ctx: Gh = { cwd, env: await identityEnv(cwd, override) };
  const n = String(number);
  const current = await issueDetail(cwd, number, override);
  const done = (message: string): IssueActionResult => ({ ok: true, message });
  switch (action.action) {
    case 'comment':
      // `--body=` keeps text that starts with a dash from being read as a flag.
      await gh(
        ctx,
        ['issue', 'comment', n, `--body=${action.body}`],
        `Could not comment on #${number}.`,
      );
      return done(`Commented on #${number}.`);
    case 'close': {
      if (current.issue.state !== 'OPEN')
        throw new IssueActionError(409, `#${number} is already closed.`);
      const args = ['issue', 'close', n, '--reason', action.reason];
      if (action.comment) args.push(`--comment=${action.comment}`);
      await gh(ctx, args, `Could not close #${number}.`);
      return done(`Closed #${number} as ${action.reason}.`);
    }
    case 'reopen':
      if (current.issue.state !== 'CLOSED')
        throw new IssueActionError(409, `#${number} is already open.`);
      await gh(ctx, ['issue', 'reopen', n], `Could not reopen #${number}.`);
      return done(`Reopened #${number}.`);
  }
}
