import { beforeEach, describe, expect, it, vi } from 'vitest';
import { run } from './analysis/exec.js';
import { resetGhAccountCache } from './ghAccount.js';
import { issueAction, issueActionBody, issueDetail, issues, parseIssueNumber } from './issues.js';

vi.mock('./analysis/exec.js', () => ({ run: vi.fn() }));

const ISSUE = {
  number: 12,
  title: 'Dark mode',
  url: 'https://github.com/meap158/TiemNet/issues/12',
  state: 'OPEN',
  stateReason: '',
  author: { login: 'meap158' },
  labels: [{ name: 'bug', color: 'd73a4a' }],
  assignees: [{ login: 'meapwork' }],
  comments: [{ author: { login: 'x' }, body: 'hi', createdAt: '2026-11-01T00:00:00Z', url: '' }],
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-02T00:00:00Z',
  body: '- looks like a flag',
};

/** gh for a folder whose origin is meap158/TiemNet; `handle` answers `gh issue ...`. */
function fakeGh(handle: (args: string[]) => { stdout?: string; stderr?: string; fail?: boolean }) {
  vi.mocked(run).mockImplementation(((cmd: string, args: string[]) => {
    if (cmd === 'gh' && args[0] === 'issue') {
      const out = handle(args);
      if (out.fail) return Promise.reject(Object.assign(new Error('x'), { stderr: out.stderr }));
      return Promise.resolve({ stdout: out.stdout ?? '', stderr: '' });
    }
    if (cmd === 'git')
      return Promise.resolve({
        stdout: 'remote.origin.url https://github.com/meap158/TiemNet.git\n',
        stderr: '',
      });
    return Promise.resolve({ stdout: '', stderr: '' });
  }) as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  resetGhAccountCache();
});

describe('issues', () => {
  it('lists issues with labels, assignees and comment counts', async () => {
    fakeGh(() => ({ stdout: JSON.stringify([ISSUE]) }));
    const result = await issues('/p', 'open');
    expect(result.error).toBeNull();
    expect(result.issues[0]).toMatchObject({
      number: 12,
      author: 'meap158',
      stateReason: null,
      assignees: ['meapwork'],
      commentCount: 1,
      labels: [{ name: 'bug', color: 'd73a4a' }],
    });
  });

  it('reports a repository with issues turned off as an empty state', async () => {
    fakeGh(() => ({ fail: true, stderr: "the 'meap158/TiemNet' repository has disabled issues" }));
    const result = await issues('/p');
    expect(result.disabled).toBe(true);
    expect(result.error).toBeNull();
  });
});

describe('issueAction', () => {
  it('passes a comment that starts with a dash as one --body= argument', async () => {
    const calls: string[][] = [];
    fakeGh((args) => {
      calls.push(args);
      return { stdout: JSON.stringify(ISSUE) };
    });
    await issueAction('/p', 12, { action: 'comment', body: '--delete-everything' });
    expect(calls.find((a) => a[1] === 'comment')).toEqual([
      'issue',
      'comment',
      '12',
      '--body=--delete-everything',
    ]);
  });

  it('closes an open issue with a reason and refuses one already closed', async () => {
    fakeGh(() => ({ stdout: JSON.stringify({ ...ISSUE, state: 'CLOSED' }) }));
    await expect(issueAction('/p', 12, { action: 'close', reason: 'completed' })).rejects.toThrow(
      /already closed/,
    );
    const calls: string[][] = [];
    fakeGh((args) => {
      calls.push(args);
      return { stdout: JSON.stringify(ISSUE) };
    });
    await issueAction('/p', 12, { action: 'close', reason: 'not planned' });
    expect(calls.find((a) => a[1] === 'close')).toEqual([
      'issue',
      'close',
      '12',
      '--reason',
      'not planned',
    ]);
  });

  it('reopens only a closed issue', async () => {
    fakeGh(() => ({ stdout: JSON.stringify(ISSUE) }));
    await expect(issueAction('/p', 12, { action: 'reopen' })).rejects.toThrow(/already open/);
  });

  it('loads detail with the body and comments', async () => {
    fakeGh(() => ({ stdout: JSON.stringify(ISSUE) }));
    const detail = await issueDetail('/p', 12);
    expect(detail.body).toBe('- looks like a flag');
    expect(detail.comments).toHaveLength(1);
  });
});

describe('validation', () => {
  it('accepts only positive integer numbers', () => {
    expect(parseIssueNumber('12')).toBe(12);
    for (const bad of ['0', '-1', '1.5', 'abc', '', undefined])
      expect(parseIssueNumber(bad)).toBeNull();
  });
  it('rejects empty comments, unknown actions and unknown reasons', () => {
    expect(issueActionBody.safeParse({ action: 'comment', body: '  ' }).success).toBe(false);
    expect(issueActionBody.safeParse({ action: 'delete' }).success).toBe(false);
    expect(issueActionBody.safeParse({ action: 'close', reason: 'because' }).success).toBe(false);
    expect(issueActionBody.safeParse({ action: 'reopen' }).success).toBe(true);
  });
});
