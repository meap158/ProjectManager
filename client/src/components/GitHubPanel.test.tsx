// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../api';
import { parseProjectTab } from '../projectTabs';
import { IssuesPanel } from './IssuesPanel';

vi.mock('../api', () => ({
  api: {
    issues: vi.fn(),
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
    body: '<img src=x onerror=alert(1)>',
    comments: [],
  });
  vi.mocked(api.addCard).mockResolvedValue({ key: 'PM-9', issueUrl: issue.url } as never);
  const { container } = render(<IssuesPanel projectId={1} visible />);
  await screen.findByText(/#12 Dark mode/);
  fireEvent.click(screen.getByRole('button', { name: /Actions for issue #12/ }));
  // Untrusted text is shown as text, never parsed as HTML.
  await screen.findByText('<img src=x onerror=alert(1)>');
  expect(container.querySelector('img')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Create card' }));
  await waitFor(() =>
    expect(api.addCard).toHaveBeenCalledWith(1, expect.objectContaining({ issueUrl: issue.url })),
  );
  await screen.findByText(/On the board: PM-9/);
});
