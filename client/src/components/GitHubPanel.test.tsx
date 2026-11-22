// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../api';
import { parseProjectTab } from '../projectTabs';
import { GitHubPanel } from './GitHubPanel';
import { IssuesPanel } from './IssuesPanel';

vi.mock('../api', () => ({
  api: {
    issues: vi.fn(),
    pullRequests: vi.fn(),
    getGitIdentity: vi.fn(async () => ({ name: null, email: null })),
    cardLinking: vi.fn(async () => ({ writeBack: false, authorized: false })),
    issueDetail: vi.fn(),
    issueAction: vi.fn(),
    listCards: vi.fn(),
    addCard: vi.fn(),
  },
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const issue = {
  number: 12,
  title: 'Dark mode',
  url: 'https://github.com/meap158/TiemNet/issues/12',
  state: 'OPEN' as const,
  stateReason: null,
  author: 'meap158',
  labels: [{ name: 'bug', color: 'd73a4a' }],
  assignees: [],
  commentCount: 0,
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-02T00:00:00Z',
};

it('keeps the old pull-requests tab id working', () => {
  expect(parseProjectTab('pull-requests')).toBe('github');
  expect(parseProjectTab('github')).toBe('github');
});

it('lists issues, shows body as text and creates a card linked by issueUrl', async () => {
  vi.mocked(api.issues).mockResolvedValue({
    state: 'open',
    issues: [issue],
    account: null,
    disabled: false,
    error: null,
    fetchedAt: new Date().toISOString(),
  });
  vi.mocked(api.listCards).mockResolvedValue([]);
  vi.mocked(api.issueDetail).mockResolvedValue({
    issue,
    body: '# Heading\n\n<img src=x onerror=alert(1)>',
    comments: [],
  });
  vi.mocked(api.addCard).mockResolvedValue({ key: 'PM-9', issueUrl: issue.url } as never);
  const { container } = render(<IssuesPanel projectId={1} visible />);
  await screen.findByText(/#12 Dark mode/);
  fireEvent.click(screen.getByRole('button', { name: /Actions for issue #12/ }));
  // Untrusted Markdown renders only inside the Files tab's sandboxed frame: scripts cannot run.
  await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull());
  const frame = container.querySelector('iframe')!;
  expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin');
  expect(container.querySelector('img')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Create card' }));
  await waitFor(() =>
    expect(api.addCard).toHaveBeenCalledWith(1, expect.objectContaining({ issueUrl: issue.url })),
  );
  await screen.findByText(/On the board: PM-9/);
});

it('badges the open issue count on its switch button, and none when nothing is open', async () => {
  vi.mocked(api.issues).mockResolvedValue({
    state: 'open',
    issues: [issue, { ...issue, number: 13 }],
    account: null,
    disabled: false,
    error: null,
    fetchedAt: new Date().toISOString(),
  });
  vi.mocked(api.listCards).mockResolvedValue([]);
  vi.mocked(api.pullRequests).mockResolvedValue({
    state: 'open',
    requests: [],
    repo: null,
    account: null,
    error: null,
    fetchedAt: new Date().toISOString(),
  } as never);
  render(<GitHubPanel projectId={2} visible />);
  expect(await screen.findByRole('button', { name: /^Issues\s*2 open$/ })).toBeTruthy();
  // Nothing open: no badge, just the label.
  expect(screen.getByRole('button', { name: 'Pull requests' })).toBeTruthy();
});
