// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgentSession } from '../../../shared/types';
import type { OrchestratorConfig } from '../../../shared/orchestrator';
import { api } from '../api';
import {
  PreviewPickDialog,
  appUrl,
  parsePicked,
  pickedContext,
  previewHandoffContext,
  rankSessions,
  sendPreviewMessage,
} from './PreviewPickDialog';

vi.mock('./AnnotatedShot', async () => {
  const { useEffect } = await import('react');
  return {
    AnnotatedShot: ({
      exportRef,
      onReady,
    }: {
      exportRef: { current: (() => string) | null };
      onReady: () => void;
    }) => {
      exportRef.current = () => 'c2NyZWVuc2hvdA==';
      useEffect(() => onReady(), [onReady]);
      return <div role="img" aria-label="Annotated screenshot" />;
    },
  };
});
vi.mock('../api', () => ({
  api: {
    listAllSessions: vi.fn(),
    orchestrators: vi.fn(async () => ({ instances: [] })),
    sendSessionInput: vi.fn(async () => ({ queued: false })),
    uploadSessionImage: vi.fn(async () => ({ path: 'C:\\preview.png' })),
  },
}));
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn(() => 'blob:preview-shot'),
  });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const raw = {
  url: 'http://p3000.localhost:5180/reports?x=1',
  title: 'OmniProbe',
  tag: 'h2',
  selector: 'main > h2#title',
  html: '<h2 id="title">Largest</h2>' + 'x'.repeat(5000),
  text: 'Largest',
  role: 'heading',
  name: 'Largest',
  rect: { x: 10.4, y: 20.6, width: 300, height: 24 },
  viewport: { width: 1280, height: 800 },
  styles: { 'font-size': '24px', color: 'rgb(1, 2, 3)', 'BAD KEY': 'x' },
  react: {
    component: 'SectionTitle',
    props: { level: 2, onClick: undefined },
    owners: ['AtlasPage'],
  },
};

const session = (id: number, projectId: number, patch: Partial<AgentSession> = {}) =>
  ({
    id,
    projectId,
    name: `s${id}`,
    providerId: 'codex',
    status: 'running',
    terminal: 'pty',
    orchestratorId: null,
    lastInputAt: null,
    ...patch,
  }) as AgentSession;

describe('the picked element (PM-311)', () => {
  it('puts scoped running orchestrator chats before project sessions, honoring exclusions', () => {
    const owners = [
      { id: 'all', projectIds: [], excludedProjectIds: [] },
      { id: 'local', projectIds: [7] },
      { id: 'other', projectIds: [2] },
      { id: 'excluded', projectIds: [], excludedProjectIds: [7] },
    ] as unknown as OrchestratorConfig[];
    const list = [
      session(1, 7),
      session(2, 2),
      session(3, 0, { orchestratorId: 'all' }),
      session(4, 0, { orchestratorId: 'local' }),
      session(5, 0, { orchestratorId: 'other' }),
      session(6, 0, { orchestratorId: 'excluded' }),
      session(7, 0, { orchestratorId: 'all', status: 'exited' }),
      session(8, 0, { orchestratorId: 'deleted' }),
    ];
    expect(rankSessions(list, 7, owners).map((s) => s.id)).toEqual([3, 4, 1, 2]);
    expect(rankSessions(list, null, owners).map((s) => s.id)).toEqual([1, 2]);
  });
  it('keeps known fields only, capped, and refuses what is not an element', () => {
    const el = parsePicked(raw)!;
    expect(el.html.length).toBeLessThanOrEqual(2100);
    expect(el.rect).toEqual({ x: 10, y: 21, width: 300, height: 24 });
    expect(el.styles).toEqual({ 'font-size': '24px', color: 'rgb(1, 2, 3)' });
    expect(el.react).toEqual({
      component: 'SectionTitle',
      props: { level: 2 },
      owners: ['AtlasPage'],
    });
    expect(parsePicked({ ...raw, tag: '<img onerror=x>' })).toBeNull();
    expect(parsePicked('nope')).toBeNull();
  });

  it("names the app's own address, not the proxy's", () => {
    expect(appUrl('http://p3000.localhost:5180/a?b=1')).toBe('http://localhost:3000/a?b=1');
    expect(appUrl('http://192.168.1.5:5180/api/preview/5173/docs')).toBe(
      'http://localhost:5173/docs',
    );
    expect(appUrl('https://example.com/')).toBe('https://example.com/');
    const text = pickedContext(parsePicked(raw)!);
    expect(text).toContain('Page: OmniProbe · http://localhost:3000/reports?x=1');
    expect(text).toContain('React component: SectionTitle (inside AtlasPage)');
    expect(text).toContain('Accessibility: heading, "Largest"');
  });

  it('includes the project, website origin and element details in the handoff context', () => {
    const context = previewHandoffContext(parsePicked(raw)!, 7, 'OmniProbe', parsePicked(raw)!, []);
    expect(context).toContain('Project: OmniProbe (ID 7)');
    expect(context).toContain('Previewed website: http://localhost:3000');
    expect(context).toContain('Page: OmniProbe · http://localhost:3000/reports?x=1');
    expect(context).toContain('React component: SectionTitle (inside AtlasPage)');
  });

  it('uploads the annotated PNG and sends its returned path before the message', async () => {
    vi.mocked(api.uploadSessionImage).mockClear();
    vi.mocked(api.sendSessionInput).mockClear();
    const target = session(3, 7, { name: 'Builder' });
    await sendPreviewMessage(target, 'Update this page', 'YW5ub3RhdGVkLXBuZw==');
    expect(api.uploadSessionImage).toHaveBeenCalledWith(3, {
      name: 'preview-annotation.png',
      type: 'image/png',
      data: 'YW5ub3RhdGVkLXBuZw==',
    });
    expect(vi.mocked(api.sendSessionInput).mock.calls.map((call) => call[1])).toEqual([
      '\x1b[200~C:\\preview.png\x1b[201~',
      '\x1b[200~Update this page\x1b[201~',
      '\r',
    ]);
  });

  it('does not upload an image when the screenshot is excluded', async () => {
    vi.mocked(api.uploadSessionImage).mockClear();
    vi.mocked(api.sendSessionInput).mockClear();
    await sendPreviewMessage(session(3, 7), 'Update this page', null);
    expect(api.uploadSessionImage).not.toHaveBeenCalled();
    expect(api.sendSessionInput).toHaveBeenCalledTimes(2);
  });

  it('uploads the screenshot to a scoped orchestrator session', async () => {
    vi.mocked(api.uploadSessionImage).mockClear();
    vi.mocked(api.sendSessionInput).mockClear();
    const target = session(12, 7, { orchestratorId: 'project-lead' });
    await sendPreviewMessage(target, 'Update this page', 'YW5ub3RhdGVkLXBuZw==');
    expect(api.uploadSessionImage).toHaveBeenCalledWith(12, {
      name: 'preview-annotation.png',
      type: 'image/png',
      data: 'YW5ub3RhdGVkLXBuZw==',
    });
    expect(api.sendSessionInput).toHaveBeenCalledWith(12, '\x1b[200~C:\\preview.png\x1b[201~');
  });

  it('uploads the screenshot from the dialog when its checkbox is on', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        headers: { get: () => null },
        blob: async () => new Blob(['captured page']),
      })),
    );
    vi.mocked(api.uploadSessionImage).mockClear();
    vi.mocked(api.sendSessionInput).mockClear();
    vi.mocked(api.listAllSessions).mockResolvedValue([session(3, 7, { name: 'Builder' })]);
    render(
      <PreviewPickDialog
        page={parsePicked(raw)!}
        element={parsePicked(raw)!}
        marks={[]}
        projectId={7}
        projectNames={new Map([[7, 'OmniProbe']])}
        onClose={() => {}}
      />,
    );

    expect(await screen.findByRole('img', { name: 'Annotated screenshot' })).toBeTruthy();
    const screenshot = screen.getByRole('checkbox', { name: 'Screenshot' }) as HTMLInputElement;
    await waitFor(() => expect(screenshot.disabled).toBe(false));
    expect(screenshot.checked).toBe(true);
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(api.uploadSessionImage).toHaveBeenCalledTimes(1));
    expect(api.uploadSessionImage).toHaveBeenCalledWith(3, {
      name: 'preview-annotation.png',
      type: 'image/png',
      data: 'c2NyZWVuc2hvdA==',
    });
    expect(api.sendSessionInput).toHaveBeenCalledWith(3, '\x1b[200~C:\\preview.png\x1b[201~');
  });

  it('uploads added pictures after the annotated screenshot, each by its path', async () => {
    vi.mocked(api.uploadSessionImage).mockClear();
    vi.mocked(api.sendSessionInput).mockClear();
    vi.mocked(api.uploadSessionImage)
      .mockResolvedValueOnce({ path: 'C:\\shot.png' })
      .mockResolvedValueOnce({ path: 'C:\\extra.png' });
    await sendPreviewMessage(session(3, 7, { name: 'Builder' }), 'Look', 'c2hvdA==', [
      { name: 'extra.png', type: 'image/png', data: 'ZXh0cmE=' },
    ]);
    expect(vi.mocked(api.uploadSessionImage).mock.calls.map((c) => c[1].name)).toEqual([
      'preview-annotation.png',
      'extra.png',
    ]);
    expect(vi.mocked(api.sendSessionInput).mock.calls.map((call) => call[1])).toEqual([
      '\x1b[200~C:\\shot.png\x1b[201~',
      '\x1b[200~C:\\extra.png\x1b[201~',
      '\x1b[200~Look\x1b[201~',
      '\r',
    ]);
  });

  it('takes a pasted picture, shows it and sends it with the message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        headers: { get: () => null },
        blob: async () => new Blob(['captured page']),
      })),
    );
    vi.mocked(api.uploadSessionImage).mockClear();
    vi.mocked(api.uploadSessionImage).mockResolvedValue({ path: 'C:\\any.png' });
    vi.mocked(api.listAllSessions).mockResolvedValue([session(3, 7, { name: 'Builder' })]);
    render(
      <PreviewPickDialog
        page={parsePicked(raw)!}
        element={parsePicked(raw)!}
        marks={[]}
        projectId={7}
        projectNames={new Map([[7, 'OmniProbe']])}
        onClose={() => {}}
      />,
    );
    const request = await screen.findByLabelText('What should change?');
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'pasted.png', { type: 'image/png' });
    fireEvent.paste(request, { clipboardData: { files: [file], items: [] } });
    expect(await screen.findByRole('img', { name: 'pasted.png' })).toBeTruthy();
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(api.uploadSessionImage).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.uploadSessionImage).mock.calls.map((c) => c[1].name)).toEqual([
      'preview-annotation.png',
      'pasted.png',
    ]);
  });

  it("lists running sessions, the app's project first, then the most recently messaged", () => {
    const ranked = rankSessions(
      [
        session(1, 2, { lastInputAt: '2026-10-27T03:00:00Z' }),
        session(2, 7, { lastInputAt: '2026-10-26T01:00:00Z' }),
        session(3, 7, { lastInputAt: '2026-10-27T01:00:00Z' }),
        session(4, 7, { status: 'exited' }),
        session(5, 7, { orchestratorId: 'o' }),
      ],
      7,
    );
    expect(ranked.map((s) => s.id)).toEqual([3, 2, 1]);
  });

  it('sends the request and the context as one paste, then Enter, without clearing the input', async () => {
    vi.mocked(api.listAllSessions).mockResolvedValue([session(3, 7, { name: 'Builder' })]);
    render(
      <PreviewPickDialog
        page={parsePicked(raw)!}
        element={parsePicked(raw)!}
        marks={[]}
        projectId={7}
        projectNames={new Map([[7, 'OmniProbe']])}
        onClose={() => {}}
      />,
    );
    // The app's own dropdown, defaulting to the app's project's most recent session.
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Session/ }).textContent).toContain('Builder'),
    );
    // The closed picker names the agent through its secondary line once opened (PM-331).
    fireEvent.click(screen.getByRole('button', { name: /Session/ }));
    expect(screen.getByRole('option', { name: /Builder/ }).textContent).toContain(
      'Codex · OmniProbe',
    );
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    fireEvent.change(screen.getByLabelText('What should change?'), {
      target: { value: 'Make it smaller on phones' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(api.sendSessionInput).toHaveBeenCalledTimes(2));
    const [paste, enter] = vi.mocked(api.sendSessionInput).mock.calls.map((c) => c[1]);
    expect(paste!.startsWith('\x1b[200~Make it smaller on phones\n\nAbout this element')).toBe(
      true,
    );
    expect(paste).toContain('Page: OmniProbe · http://localhost:3000/reports?x=1');
    expect(paste!.endsWith('\x1b[201~')).toBe(true);
    expect(enter).toBe('\r');
    expect(await screen.findByText('Sent to Builder.')).toBeTruthy();
  });
  it('offers scoped orchestrator chats above project sessions and sends to the chosen chat', async () => {
    vi.mocked(api.sendSessionInput).mockClear();
    vi.mocked(api.orchestrators).mockResolvedValueOnce({
      instances: [{ id: 'owner', name: 'Project lead', projectIds: [7], enabled: false }],
    } as Awaited<ReturnType<typeof api.orchestrators>>);
    vi.mocked(api.listAllSessions).mockResolvedValueOnce([
      session(3, 7, { name: 'Builder' }),
      session(9, 0, { name: 'Lead chat', orchestratorId: 'owner' }),
    ]);
    render(
      <PreviewPickDialog
        page={parsePicked(raw)!}
        element={parsePicked(raw)!}
        marks={[]}
        projectId={7}
        projectNames={new Map([[7, 'OmniProbe']])}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Session/ }).textContent).toContain('Builder'),
    );
    fireEvent.click(screen.getByRole('button', { name: /Session/ }));
    const options = screen.getAllByRole('option');
    expect(options[0]!.textContent).toContain('Lead chat');
    expect(options[0]!.textContent).toContain('Orchestrator · Project lead');
    expect(options[0]!.textContent).toContain('includes this app');
    fireEvent.click(options[0]!.querySelector('button')!);
    fireEvent.change(screen.getByLabelText('What should change?'), {
      target: { value: 'Fix spacing' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(api.sendSessionInput).toHaveBeenCalledWith(9, '\r'));
    expect(await screen.findByText('Sent to Lead chat.')).toBeTruthy();
  });
});
