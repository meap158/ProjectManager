// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSession, WorkspaceLayout } from '../../../shared/types';
import { api } from '../api';
import { installShortcuts } from '../shortcuts';
import { WorkspacePage } from './WorkspacePage';

// The real terminal (xterm) needs a canvas; a focusable stand-in is enough for the page logic.
vi.mock('../components/TerminalView', () => ({
  TerminalView: () => <textarea className="xterm-helper-textarea" aria-label="terminal input" />,
}));

vi.mock('../components/LimitsStrip', () => ({ LimitsStrip: () => null }));

vi.mock('../api', () => ({
  api: {
    getWorkspace: vi.fn(),
    saveWorkspace: vi.fn(async (layout: WorkspaceLayout) => layout),
    listAllSessions: vi.fn(),
    listAllRuns: vi.fn(async () => []),
    listProjects: vi.fn(async () => [{ id: 1, name: 'Proj' }]),
    listProviders: vi.fn(async () => []),
    sessionOutput: vi.fn(),
    sessionStreamUrl: vi.fn(() => ''),
    resizeSession: vi.fn(async () => ({ ok: true })),
    sendSessionInput: vi.fn(),
    stopSession: vi.fn(),
    startSession: vi.fn(),
    deleteSession: vi.fn(async () => ({ ok: true })),
    updateCard: vi.fn(),
    attachCardToSession: vi.fn(),
    removeSessionCard: vi.fn(),
  },
}));

beforeEach(() => {
  // These tests exercise the terminal; phones otherwise open sessions as a chat.
  localStorage.setItem('pm.sessionView', 'terminal');
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

const session = (id: number, name: string): AgentSession =>
  ({
    id,
    projectId: 1,
    name,
    providerId: 'shell',
    command: ['cmd.exe'],
    cwd: 'C:\\code',
    terminal: 'pty',
    cardId: null,
    cardKey: null,
    pid: 100 + id,
    status: 'running',
  }) as unknown as AgentSession;

async function renderWorkspace(layout: WorkspaceLayout) {
  vi.mocked(api.getWorkspace).mockResolvedValue(layout);
  vi.mocked(api.listAllSessions).mockResolvedValue([session(1, 'Alpha'), session(2, 'Beta')]);
  render(
    <MemoryRouter>
      <WorkspacePage />
    </MemoryRouter>,
  );
  await screen.findByText('Alpha');
}
const paneNames = () =>
  [...document.querySelectorAll('[data-pane]')].map(
    (p) => p.querySelector('.pane-head .inline-rename')?.textContent ?? 'empty',
  );

describe('Agents workspace interactions', () => {
  it('disposes an ended task session after confirmation and clears its maximized pane', async () => {
    HTMLDialogElement.prototype.showModal = vi.fn();
    HTMLDialogElement.prototype.close = vi.fn();
    localStorage.setItem('pm.workspace.view', 'panes');
    vi.mocked(api.getWorkspace).mockResolvedValue({ preset: '1', panes: [1], maximized: 0 });
    vi.mocked(api.listAllSessions).mockResolvedValue([
      {
        ...session(1, 'Finished task'),
        status: 'exited',
        cardId: 10,
        cardKey: 'PM-10',
        supervise: false,
      },
    ]);
    render(
      <MemoryRouter>
        <WorkspacePage />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Dispose Finished task' }));
    expect(api.deleteSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Dispose session', hidden: true }));
    await waitFor(() => expect(api.deleteSession).toHaveBeenCalledWith(1));
    await waitFor(() => expect(paneNames()).toEqual(['empty']));
    await waitFor(() =>
      expect(api.saveWorkspace).toHaveBeenLastCalledWith(
        expect.objectContaining({ panes: [null], maximized: null }),
      ),
    );
    expect(api.updateCard).not.toHaveBeenCalled();
  });

  it('an empty pane has a close button that shrinks the grid by one (PM-63, PM-68)', async () => {
    localStorage.setItem('pm.workspace.view', 'panes');
    await renderWorkspace({ preset: '2v', panes: [1, null], maximized: null });
    const close = await screen.findByRole('button', { name: 'Close empty pane 2' });
    fireEvent.click(close);
    await waitFor(() =>
      expect(api.saveWorkspace).toHaveBeenLastCalledWith(
        expect.objectContaining({ preset: '1', panes: [1] }),
      ),
    );
  });

  it('picks how many panes with the compact phone control (PM-51)', async () => {
    localStorage.setItem('pm.workspace.view', 'panes');
    await renderWorkspace({ preset: '1', panes: [1], maximized: null });
    const group = await screen.findByRole('radiogroup', { name: 'Number of panes' });
    expect(group.querySelector('[aria-checked="true"]')?.textContent).toBe('1');
    fireEvent.click(screen.getByRole('radio', { name: '3 panes' }));
    await waitFor(() =>
      expect(api.saveWorkspace).toHaveBeenLastCalledWith(
        expect.objectContaining({ preset: '3v', panes: [1, null, null] }),
      ),
    );
  });

  it('keyboard shortcuts act on the selected session, also from its terminal (PM-244)', async () => {
    installShortcuts();
    localStorage.setItem('pm.workspace.view', 'list');
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    vi.mocked(api.stopSession).mockImplementation(async (id: number) => ({
      ...session(id, 'Alpha'),
      status: 'killed',
    }));
    await renderWorkspace({ preset: '1', panes: [1], maximized: null });
    fireEvent.click(screen.getByRole('button', { name: 'Show Alpha' }));
    const terminal = await screen.findByRole('textbox', { name: 'terminal input' });
    const stop = screen.getByRole('button', { name: 'Stop Alpha' });
    expect(stop.getAttribute('aria-keyshortcuts')).toBe('Alt+Shift+S');
    expect(stop.getAttribute('title')).toMatch(/\(Alt\+Shift\+S\)$/);
    // From the focused terminal: the combo stops the selected session and never reaches it.
    const press = fireEvent.keyDown(terminal, {
      key: 'S',
      code: 'KeyS',
      altKey: true,
      shiftKey: true,
    });
    expect(press).toBe(false); // Default prevented.
    await waitFor(() => expect(api.stopSession).toHaveBeenCalledWith(1));
    // Ctrl+↓ moves the selection to the next session.
    fireEvent.keyDown(terminal, { key: 'ArrowDown', code: 'ArrowDown', ctrlKey: true });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Show Beta' }).getAttribute('aria-current')).toBe(
        'true',
      ),
    );
  });

  it('?open= in List selects that session and clears filters that hide it (Inbox)', async () => {
    localStorage.setItem('pm.workspace.view', 'list');
    localStorage.setItem('pm.workspace.listFilters', JSON.stringify({ query: 'Alpha' }));
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    vi.mocked(api.getWorkspace).mockResolvedValue({ preset: '1', panes: [null], maximized: null });
    vi.mocked(api.listAllSessions).mockResolvedValue([session(1, 'Alpha'), session(2, 'Beta')]);
    render(
      <MemoryRouter initialEntries={['/workspace?open=2']}>
        <WorkspacePage />
      </MemoryRouter>,
    );
    const beta = await screen.findByRole('button', { name: 'Show Beta' });
    await waitFor(() => expect(beta.getAttribute('aria-current')).toBe('true'));
    expect(await screen.findByRole('textbox', { name: 'terminal input' })).toBeTruthy();
    expect(JSON.parse(localStorage.getItem('pm.workspace.listFilters')!).query).toBe('');
  });

  it('brings a selected mobile list terminal into view and lets it maximise and close', async () => {
    localStorage.setItem('pm.workspace.view', 'list');
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    });
    await renderWorkspace({ preset: '1', panes: [1], maximized: null });
    fireEvent.click(screen.getByRole('button', { name: 'Show Alpha' }));
    await screen.findByRole('textbox', { name: 'terminal input' });
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' }));
    expect(document.querySelector('.workspace-list.has-dock')).not.toBeNull();
    fireEvent.click(screen.getByTitle('Maximise pane'));
    expect(document.querySelector('.workspace-list.is-dock-max')).not.toBeNull();
    fireEvent.click(screen.getByTitle('Remove from layout (keeps the session running)'));
    expect(screen.queryByRole('textbox', { name: 'terminal input' })).toBeNull();
    expect(document.querySelector('.workspace-list.has-dock')).toBeNull();
    expect(api.stopSession).not.toHaveBeenCalled();
    delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it('shows the saved layout with one session per pane', async () => {
    await renderWorkspace({ preset: '2v', panes: [1, 2], maximized: null });
    expect(paneNames()).toEqual(['Alpha', 'Beta']);
  });

  it('Alt+2 focuses pane 2 and Alt+Enter maximises it', async () => {
    await renderWorkspace({ preset: '2v', panes: [1, 2], maximized: null });
    await screen.findByText('Beta');
    await waitFor(() =>
      expect(document.querySelector('[data-pane="1"] .xterm-helper-textarea')).not.toBeNull(),
    );
    fireEvent.keyDown(window, { key: '2', code: 'Digit2', altKey: true });
    await waitFor(
      () =>
        expect(document.activeElement?.closest('[data-pane]')?.getAttribute('data-pane')).toBe('1'),
      { timeout: 3000 },
    );
    fireEvent.keyDown(document.activeElement!, { key: 'Enter', code: 'Enter', altKey: true });
    await waitFor(() => expect(paneNames()).toEqual(['Beta']), { timeout: 3000 });
  });

  it('swaps panes by dragging a header and saves the new order', async () => {
    await renderWorkspace({ preset: '2v', panes: [1, 2], maximized: null });
    const [first, second] = [...document.querySelectorAll('[data-pane]')];
    const head = first!.querySelector('.pane-head')!;
    const dataTransfer = { setData: () => undefined, effectAllowed: '' };
    fireEvent.dragStart(head, { dataTransfer });
    fireEvent.dragOver(second!, { dataTransfer });
    fireEvent.drop(second!, { dataTransfer });
    expect(paneNames()).toEqual(['Beta', 'Alpha']);
    await waitFor(() =>
      expect(api.saveWorkspace).toHaveBeenCalledWith(expect.objectContaining({ panes: [2, 1] })),
    );
  });

  it('changes the text size and remembers it with the layout', async () => {
    await renderWorkspace({ preset: '1', panes: [1], maximized: null });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Larger terminal text' }));
    });
    expect(screen.getByRole('group', { name: 'Text size' }).textContent).toContain('13.5');
    await waitFor(() =>
      expect(api.saveWorkspace).toHaveBeenCalledWith(expect.objectContaining({ fontSize: 13.5 })),
    );
  });
});

describe('card link in a pane', () => {
  it('unlinks the card without stopping the session', async () => {
    vi.mocked(api.getWorkspace).mockResolvedValue({ preset: '1', panes: [1], maximized: null });
    const linked = { ...session(1, 'Alpha'), cardId: 7, cardKey: 'PM-7' } as AgentSession;
    vi.mocked(api.listAllSessions).mockResolvedValue([linked]);
    vi.mocked(api.removeSessionCard).mockResolvedValue({
      ...linked,
      cardId: null,
      cardKey: null,
      cards: [],
    } as AgentSession);
    render(
      <MemoryRouter>
        <WorkspacePage />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Unlink PM-7' }));
    await waitFor(() => expect(screen.queryByText('PM-7')).toBeNull());
    expect(api.removeSessionCard).toHaveBeenCalledWith(1, 7);
    expect(api.stopSession).not.toHaveBeenCalled();
  });

  it('shows every owned card, focus first, with its own unlink (PM-1088)', async () => {
    vi.mocked(api.getWorkspace).mockResolvedValue({ preset: '1', panes: [1], maximized: null });
    const queued = {
      ...session(1, 'Alpha'),
      cardId: 9,
      cardKey: 'PM-9',
      cards: [
        { id: 9, key: 'PM-9', title: 'Focus task', status: 'in_progress' },
        { id: 4, key: 'PM-4', title: 'Queued task', status: 'todo' },
      ],
    } as AgentSession;
    vi.mocked(api.listAllSessions).mockResolvedValue([queued]);
    vi.mocked(api.removeSessionCard).mockResolvedValue({
      ...queued,
      cardId: 4,
      cardKey: 'PM-4',
      cards: [{ id: 4, key: 'PM-4', title: 'Queued task', status: 'todo' }],
    } as AgentSession);
    render(
      <MemoryRouter>
        <WorkspacePage />
      </MemoryRouter>,
    );
    expect(await screen.findByTitle('Current card: PM-9: Focus task')).toBeTruthy();
    expect(screen.getByTitle("In this session's queue: PM-4: Queued task")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Unlink PM-9' }));
    await waitFor(() => expect(api.removeSessionCard).toHaveBeenCalledWith(1, 9));
  });
});

it('bulk Stop applies only to sessions matching the search filter', async () => {
  localStorage.setItem('pm.workspace.view', 'list');
  vi.mocked(api.stopSession).mockImplementation(async (id) => ({
    ...session(id, id === 1 ? 'Alpha' : 'Beta'),
    status: 'killed',
  }));
  await renderWorkspace({ preset: '1', panes: [null], maximized: null });
  fireEvent.change(screen.getByLabelText('Search agent work by name or card'), {
    target: { value: 'Alpha' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Actions for 1 filtered sessions' }));
  // jsdom does not perform the browser's native popover invoker action.
  fireEvent.click(screen.getByRole('button', { name: 'Stop running (1)', hidden: true }));
  await waitFor(() => expect(api.stopSession).toHaveBeenCalledWith(1));
  expect(api.stopSession).toHaveBeenCalledTimes(1);
});

it('bulk Start all sessions in Ended tab', async () => {
  localStorage.setItem('pm.workspace.view', 'list');
  localStorage.setItem('pm.workspace.listFilters', JSON.stringify({ status: 'ended' }));
  const stoppedSession = { ...session(1, 'Alpha'), status: 'killed' as const };
  vi.mocked(api.getWorkspace).mockResolvedValue({ preset: '1', panes: [null], maximized: null });
  vi.mocked(api.listAllSessions).mockResolvedValue([stoppedSession]);
  vi.mocked(api.startSession).mockImplementation(async (id) => ({
    ...session(id, 'Alpha'),
    status: 'running',
  }));
  render(
    <MemoryRouter>
      <WorkspacePage />
    </MemoryRouter>,
  );
  await screen.findByText('Alpha');
  fireEvent.click(screen.getByRole('button', { name: 'Actions for 1 filtered sessions' }));
  fireEvent.click(screen.getByRole('button', { name: 'Start all sessions (1)', hidden: true }));
  await waitFor(() => expect(api.startSession).toHaveBeenCalledWith(1));
  expect(api.startSession).toHaveBeenCalledTimes(1);
});

it('does not offer bulk Start stopped sessions in All tab', async () => {
  localStorage.setItem('pm.workspace.view', 'list');
  const running = session(1, 'Alpha');
  const stopped = { ...session(2, 'Beta'), status: 'killed' as const };
  vi.mocked(api.getWorkspace).mockResolvedValue({ preset: '1', panes: [null], maximized: null });
  vi.mocked(api.listAllSessions).mockResolvedValue([running, stopped]);
  vi.mocked(api.startSession).mockImplementation(async (id) => ({
    ...session(id, 'Beta'),
    status: 'running',
  }));
  render(
    <MemoryRouter>
      <WorkspacePage />
    </MemoryRouter>,
  );
  await screen.findByText('Alpha');
  fireEvent.click(screen.getByRole('button', { name: 'Actions for 2 filtered sessions' }));
  expect(screen.queryByRole('button', { name: 'Start stopped (1)', hidden: true })).toBeNull();
  expect(api.startSession).not.toHaveBeenCalled();
});

it('offers bulk Start stopped when a multi-selected status set includes Ended', async () => {
  localStorage.setItem('pm.workspace.view', 'list');
  localStorage.setItem('pm.workspace.listFilters', JSON.stringify({ status: ['idle', 'ended'] }));
  const running = session(1, 'Alpha');
  const stopped = { ...session(2, 'Beta'), status: 'killed' as const };
  vi.mocked(api.getWorkspace).mockResolvedValue({ preset: '1', panes: [null], maximized: null });
  vi.mocked(api.listAllSessions).mockResolvedValue([running, stopped]);
  vi.mocked(api.startSession).mockImplementation(async (id) => ({
    ...session(id, 'Beta'),
    status: 'running',
  }));
  render(
    <MemoryRouter>
      <WorkspacePage />
    </MemoryRouter>,
  );
  await screen.findByRole('button', { name: 'Actions for 2 filtered sessions' });
  fireEvent.click(screen.getByRole('button', { name: 'Actions for 2 filtered sessions' }));
  fireEvent.click(screen.getByRole('button', { name: 'Start stopped (1)', hidden: true }));
  await waitFor(() => expect(api.startSession).toHaveBeenCalledWith(2));
  expect(api.startSession).toHaveBeenCalledTimes(1);
});

it.each(['all', 'idle', 'running', 'ended'])(
  'shows row and header Continue in every filter except Ended (%s)',
  async (status) => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    localStorage.setItem('pm.workspace.view', 'list');
    localStorage.setItem('pm.workspace.listFilters', JSON.stringify({ status }));
    vi.mocked(api.getWorkspace).mockResolvedValue({ preset: '1', panes: [null], maximized: null });
    vi.mocked(api.listAllSessions).mockResolvedValue([
      {
        ...session(1, 'Alpha'),
        providerId: 'codex',
        status: status === 'ended' ? 'exited' : 'running',
        tailState: status === 'running' ? 'running' : 'idle',
      },
    ]);
    render(
      <MemoryRouter>
        <WorkspacePage />
      </MemoryRouter>,
    );
    await screen.findByRole('button', { name: 'Show Alpha' });
    const button = screen.queryByRole('button', { name: 'Continue Alpha' });
    if (status !== 'ended') {
      expect(button).not.toBeNull();
      expect(button?.parentElement?.querySelectorAll('button')[0]).toBe(button);
    } else {
      expect(button).toBeNull();
    }
    fireEvent.click(screen.getByRole('button', { name: 'Show Alpha' }));
    const header = document.querySelector('.work-panel .pane-head');
    // One copy, with the session actions: phones open it from ⋯, so the name keeps its room.
    const headerContinue = header?.querySelector(
      '.pane-controls-buttons button[aria-label="Continue Alpha"]',
    );
    const continueCount = () =>
      header?.querySelectorAll('button[aria-label="Continue Alpha"]').length ?? 0;
    if (status !== 'ended') {
      expect(headerContinue).toBeTruthy();
      expect(continueCount()).toBe(1);
      expect(headerContinue?.classList.contains('icon-btn')).toBe(true);
      const buttons = [...headerContinue!.parentElement!.querySelectorAll('button')];
      expect(
        buttons[buttons.indexOf(headerContinue as HTMLButtonElement) + 1]?.getAttribute(
          'aria-label',
        ),
      ).toBe('Restart Alpha');
      fireEvent.click(screen.getByRole('button', { name: /^Ended/ }));
      expect(
        document.querySelector('.work-panel .pane-head button[aria-label="Continue Alpha"]'),
      ).toBeNull();
    } else {
      expect(headerContinue).toBeFalsy();
      expect(continueCount()).toBe(0);
    }
  },
);

it('keeps the open terminal mounted when an Idle session becomes Running', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  localStorage.setItem('pm.workspace.view', 'list');
  localStorage.setItem('pm.workspace.listFilters', JSON.stringify({ status: 'idle' }));
  const idle = { ...session(1, 'Alpha'), tailState: 'idle' as const };
  vi.mocked(api.getWorkspace).mockResolvedValue({ preset: '1', panes: [null], maximized: null });
  vi.mocked(api.listAllSessions).mockResolvedValue([idle]);
  render(
    <MemoryRouter>
      <WorkspacePage />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Show Alpha' }));
  const terminal = await screen.findByRole('textbox', { name: 'terminal input' });
  terminal.focus();
  fireEvent.change(terminal, { target: { value: 'Continue working' } });
  vi.mocked(api.listAllSessions).mockResolvedValue([
    { ...idle, tailState: 'running', lastOutputAt: new Date().toISOString() },
  ]);
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Show Alpha' })).toBeNull(), {
    timeout: 6000,
  });
  expect(screen.getByRole('textbox', { name: 'terminal input' })).toBe(terminal);
  expect(document.activeElement).toBe(terminal);
  expect(document.querySelector('.workspace-list.has-dock')).not.toBeNull();
  expect(api.stopSession).not.toHaveBeenCalled();
}, 10000);

it.each([false, true])(
  'preserves the open terminal across all status tabs and filters (mobile=%s)',
  async (mobile) => {
    vi.stubGlobal('matchMedia', () => ({ matches: mobile }));
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });
    localStorage.setItem('pm.workspace.view', 'list');
    await renderWorkspace({ preset: '1', panes: [null], maximized: null });
    fireEvent.click(screen.getByRole('button', { name: 'Show Alpha' }));
    const terminal = await screen.findByRole('textbox', { name: 'terminal input' });
    fireEvent.change(terminal, { target: { value: 'Keep my draft' } });
    for (const status of ['Needs attention', 'Running', 'Idle', 'Ended', 'All']) {
      fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${status}\\s*\\d+$`) }));
      expect(screen.getByRole('textbox', { name: 'terminal input' })).toBe(terminal);
      expect((terminal as HTMLTextAreaElement).value).toBe('Keep my draft');
    }
    fireEvent.change(screen.getByLabelText('Search agent work by name or card'), {
      target: { value: 'No matching session' },
    });
    expect(screen.queryByRole('button', { name: 'Show Alpha' })).toBeNull();
    expect(screen.getByRole('textbox', { name: 'terminal input' })).toBe(terminal);
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0]!);
    fireEvent.click(screen.getByRole('button', { name: 'Kind' }));
    fireEvent.click(screen.getByRole('button', { name: /One-shot runs/ }));
    expect(screen.queryByRole('button', { name: 'Show Alpha' })).toBeNull();
    expect(screen.getByRole('textbox', { name: 'terminal input' })).toBe(terminal);
    expect(api.stopSession).not.toHaveBeenCalled();
    delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  },
);

it('collapses the list search behind a button left of New, like the Board tab (PM-1099)', async () => {
  localStorage.setItem('pm.workspace.view', 'list');
  await renderWorkspace({ preset: '1', panes: [null], maximized: null });
  const toggle = await screen.findByRole('button', { name: 'Search agent work' });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  // Left of the New button, in the same phone actions row.
  const newButton = screen.getByRole('button', { name: '+ New' });
  expect(toggle.closest('.workspace-mobile-actions')).toBe(
    newButton.closest('.workspace-mobile-actions'),
  );
  expect(newButton.previousElementSibling).toBe(toggle);
  fireEvent.click(toggle);
  const search = screen.getByLabelText('Search agent work by name or card');
  await waitFor(() => expect(document.activeElement).toBe(search));
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  fireEvent.change(search, { target: { value: 'Alpha' } });
  expect((search as HTMLInputElement).value).toBe('Alpha');
  // Closing the search clears it, the way the Board tab's filter button does.
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect((search as HTMLInputElement).value).toBe('');
});
