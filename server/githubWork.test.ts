import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BOARD_TOOLS } from './boardMcp.js';
import { ORCHESTRATOR_TOOLS } from './orchestrator/chat.js';
import { openDb } from './db.js';
import { githubRead, githubTools } from './githubWork.js';
import * as issuesModule from './issues.js';
import * as pullsModule from './pullRequests.js';

vi.mock('./issues.js', () => ({ issues: vi.fn(), issueDetail: vi.fn() }));
vi.mock('./pullRequests.js', () => ({ pullRequests: vi.fn() }));

const project = { id: 1, path: '/p' };
const issue = {
  number: 12,
  title: 'Dark mode',
  url: 'https://github.com/o/r/issues/12',
  state: 'OPEN' as const,
  stateReason: null,
  author: 'a',
  labels: [{ name: 'bug', color: 'ffffff' }],
  assignees: ['b'],
  commentCount: 2,
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-02T00:00:00Z',
};

beforeEach(() => vi.clearAllMocks());

describe('GitHub agent tools', () => {
  it('are offered to workers without a project id and to orchestrators with one', () => {
    const names = ['list_issues', 'get_issue', 'list_pull_requests'];
    for (const n of names) {
      const worker = BOARD_TOOLS.find((t) => t.name === n) as unknown as {
        inputSchema: { properties: Record<string, unknown> };
      };
      expect(worker.inputSchema.properties.projectId).toBeUndefined();
      const orchestrator = ORCHESTRATOR_TOOLS.find((t) => t.name === n) as unknown as {
        inputSchema: { required: string[] };
      };
      expect(orchestrator.inputSchema.required).toContain('projectId');
    }
    expect(ORCHESTRATOR_TOOLS.some((t) => t.name === 'card_from_issue')).toBe(true);
    // Read-only: nothing here changes GitHub.
    expect(githubTools(false).map((t) => t.name)).toEqual(names);
  });

  it('lists issues in a compact shape and ignores the project id argument', async () => {
    vi.mocked(issuesModule.issues).mockResolvedValue({
      state: 'open',
      issues: [issue],
      account: null,
      disabled: false,
      error: null,
      fetchedAt: '',
    });
    const value = (await githubRead(openDb(':memory:'), project, 'list_issues', {
      projectId: 1,
      state: 'open',
    })) as { issues: { labels: string[] }[] };
    expect(value.issues[0]?.labels).toEqual(['bug']);
    expect(issuesModule.issues).toHaveBeenCalledWith('/p', 'open', null);
  });

  it('trims long issue text and keeps only the latest comments', async () => {
    vi.mocked(issuesModule.issueDetail).mockResolvedValue({
      issue,
      body: 'x'.repeat(9000),
      comments: Array.from({ length: 12 }, (_, i) => ({
        author: 'c',
        body: `c${i}`,
        createdAt: '',
        url: '',
      })),
    });
    const value = (await githubRead(openDb(':memory:'), project, 'get_issue', {
      number: 12,
    })) as { body: string; comments: { body: string }[]; olderCommentsOmitted: number };
    expect(value.body.length).toBeLessThan(8100);
    expect(value.comments).toHaveLength(10);
    expect(value.comments[9]?.body).toBe('c11');
    expect(value.olderCommentsOmitted).toBe(2);
  });

  it('rejects unknown arguments and surfaces gh errors', async () => {
    const db = openDb(':memory:');
    await expect(githubRead(db, project, 'get_issue', { number: 1, extra: 1 })).rejects.toThrow();
    vi.mocked(pullsModule.pullRequests).mockResolvedValue({
      state: 'open',
      requests: [],
      repo: null,
      account: null,
      error: 'gh is not logged in',
      fetchedAt: '',
    });
    await expect(githubRead(db, project, 'list_pull_requests', {})).rejects.toThrow(
      'gh is not logged in',
    );
  });
});
