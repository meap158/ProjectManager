// Tests for the CLI-integration layer: how provider argv is built, how Windows npm shims are
// unwrapped, PTY sessions, live streaming, and recording what a run changed.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  AgentRun,
  AgentSession,
  CardRunSummary,
  WorkspaceLayout,
} from '../../shared/types.js';
import { createApp } from '../app.js';
import { openDb } from '../db.js';
import { HOST_GENERATION, rendezvousFile } from './host/protocol.js';
import { processEnv, ptyAvailable } from './proc.js';
import {
  buildDispatchArgv,
  buildInteractiveArgv,
  buildResumeArgv,
  getProvider,
  supportsAutonomy,
} from './providers.js';
import { parseNpmShim, resolveArgv } from './resolve.js';

const NODE = process.execPath;
const PROMPT = 'Task PM-1: do it\n\nmulti-line "quoted" & <special>';

describe('buildDispatchArgv', () => {
  it('puts the binary first and autonomy flags before the prompt', () => {
    expect(buildDispatchArgv(getProvider('claude')!, PROMPT, 'edit')).toEqual([
      'claude',
      '--permission-mode',
      'acceptEdits',
      '-p',
      PROMPT,
    ]);
    expect(buildDispatchArgv(getProvider('codex')!, PROMPT, 'full')).toEqual([
      'codex',
      'exec',
      '--sandbox',
      'danger-full-access',
      PROMPT,
    ]);
    expect(buildDispatchArgv(getProvider('antigravity')!, PROMPT, 'edit')).toEqual([
      'agy',
      '--mode',
      'accept-edits',
      '-p',
      PROMPT,
    ]);
    expect(buildDispatchArgv(getProvider('opencode')!, PROMPT, 'edit')).toEqual([
      'opencode',
      'run',
      PROMPT,
    ]);
    // Grok headless flags are documented at https://docs.x.ai/build/overview.
    expect(buildDispatchArgv(getProvider('grok')!, PROMPT, 'edit')).toEqual([
      'grok',
      '--permission-mode',
      'acceptEdits',
      '-p',
      PROMPT,
    ]);
    expect(buildInteractiveArgv(getProvider('grok')!)).toEqual(['grok']);
    expect(buildResumeArgv(getProvider('grok')!)).toBeNull();
    expect(supportsAutonomy(getProvider('grok')!, 'read')).toBe(true);
    expect(supportsAutonomy(getProvider('grok')!, 'full')).toBe(true);
    expect(buildInteractiveArgv(getProvider('antigravity')!, { prompt: 'hi' })).toEqual([
      'agy',
      '-i',
      'hi',
    ]);
  });

  it('knows which autonomy levels each provider supports', () => {
    expect(supportsAutonomy(getProvider('opencode')!, 'read')).toBe(false);
    expect(supportsAutonomy(getProvider('claude')!, 'read')).toBe(true);
  });
});

describe('agent environment', () => {
  it("strips the launching session's markers but keeps user configuration", () => {
    const saved = { ...process.env };
    Object.assign(process.env, {
      CLAUDECODE: '1',
      CLAUDE_CODE_CHILD_SESSION: '1',
      CLAUDE_CODE_SESSION_ID: 'abc',
      CLAUDE_CODE_MESSAGING_TOKEN: 'secret',
      CLAUDE_CODE_USE_BEDROCK: '1',
      ANTHROPIC_MODEL: 'x',
    });
    try {
      const env = processEnv({ EXTRA: 'y' });
      expect(env.CLAUDECODE).toBeUndefined();
      expect(env.CLAUDE_CODE_CHILD_SESSION).toBeUndefined();
      expect(env.CLAUDE_CODE_SESSION_ID).toBeUndefined();
      expect(env.CLAUDE_CODE_MESSAGING_TOKEN).toBeUndefined();
      expect(env.CLAUDE_CODE_USE_BEDROCK).toBe('1');
      expect(env.ANTHROPIC_MODEL).toBe('x');
      expect(env.EXTRA).toBe('y');
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});

describe('Windows npm shim unwrapping', () => {
  const dir = path.join('C:', 'Users', 'me', 'AppData', 'Roaming', 'npm');

  it('runs node-script shims with node, keeping argv intact (no cmd.exe)', () => {
    const shim = `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`;
    expect(parseNpmShim(shim, dir)).toEqual([
      process.execPath,
      path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
    ]);
  });

  it('runs native-binary shims directly', () => {
    const shim = `@ECHO off\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe"   %*\r\n`;
    expect(parseNpmShim(shim, dir)).toEqual([
      path.join(dir, 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'),
    ]);
  });

  it('refuses batch files it cannot unwrap', () => {
    expect(parseNpmShim('@echo off\r\necho hi %*\r\n', dir)).toBeNull();
  });

  it('resolves the node binary itself to a launchable path', async () => {
    const argv = await resolveArgv([NODE, '-v']);
    expect(argv.at(-1)).toBe('-v');
    expect(execFileSync(argv[0]!, argv.slice(1)).toString()).toMatch(/^v\d+/);
  });
});

// ---- API-level: PTY sessions, streaming, run changes ------------------------------------------

let tmp: string;
let app: ReturnType<typeof createApp>;
let projectId: number;
let repo: string;
const originalOrphanMs = process.env.PM_HOST_ORPHAN_MS;

const call = (method: string, url: string, body?: unknown) =>
  app.request(`/api${url}`, {
    method,
    headers: {
      host: 'localhost:5180',
      ...(method === 'GET' || method === 'DELETE' ? {} : { 'content-type': 'application/json' }),
    },
    body: method === 'GET' || method === 'DELETE' ? undefined : JSON.stringify(body ?? {}),
  });

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, label: string) {
  let last: T | undefined;
  for (let i = 0; i < 300; i++) {
    last = await fn();
    if (pred(last)) return last;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(
    `timed out waiting for ${label}; last value: ${JSON.stringify(last)?.slice(0, 600)}`,
  );
}

const output = async (id: number) =>
  ((await (await call('GET', `/agent-sessions/${id}/output?after=0`)).json()) as { data: string })
    .data;
const getRun = async (id: number) =>
  (await (await call('GET', `/agent-runs/${id}`)).json()) as AgentRun;

beforeAll(async () => {
  process.env.PM_HOST_ORPHAN_MS = '1000';
  tmp = mkdtempSync(path.join(os.tmpdir(), 'pm-cli-'));
  repo = path.join(tmp, 'repo');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x.io', ...args], { cwd: repo });
  git('init', '-q');
  writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  app = createApp(openDb(':memory:'), { dataDir: tmp });
  const res = await call('POST', '/projects', { path: repo });
  projectId = ((await res.json()) as { id: number }).id;
}, 30_000);

afterAll(async () => {
  try {
    const rendezvous = rendezvousFile(tmp, HOST_GENERATION);
    const hostPid = existsSync(rendezvous)
      ? (JSON.parse(readFileSync(rendezvous, 'utf8')) as { pid: number }).pid
      : undefined;
    await app.supervisor.shutdown();
    if (hostPid !== undefined) {
      expect(Number.isSafeInteger(hostPid) && hostPid > 0).toBe(true);
      await waitFor(
        async () => {
          try {
            process.kill(hostPid, 0);
            return true;
          } catch {
            return false;
          }
        },
        (alive) => !alive,
        'fixture session host exit',
      );
    }
    rmSync(tmp, { recursive: true, force: true });
  } finally {
    if (originalOrphanMs === undefined) delete process.env.PM_HOST_ORPHAN_MS;
    else process.env.PM_HOST_ORPHAN_MS = originalOrphanMs;
  }
}, 35000);

describe.skipIf(!ptyAvailable())('PTY sessions', () => {
  it('defaults to a pseudo-terminal: stdin is a TTY, Enter is \\r, resize works', async () => {
    const script =
      `process.stdout.write('tty:'+process.stdin.isTTY+'\\n');` +
      `process.stdin.on('data',d=>{process.stdout.write('got:'+String(d).trim()+'\\n')})`;
    const created = (await (
      await call('POST', `/projects/${projectId}/agent-sessions`, {
        providerId: 'custom',
        command: [NODE, '-e', script],
        supervise: false,
      })
    ).json()) as AgentSession;
    expect(created.terminal).toBe('pty');
    expect(created.status).toBe('running');
    await waitFor(
      () => output(created.id),
      (d) => d.includes('tty:true'),
      'tty banner',
    );

    await call('POST', `/agent-sessions/${created.id}/input`, { data: 'ping\r' });
    await waitFor(
      () => output(created.id),
      (d) => d.includes('got:ping'),
      'pty echo',
    );

    const resized = await call('POST', `/agent-sessions/${created.id}/resize`, {
      cols: 100,
      rows: 40,
    });
    expect(resized.status).toBe(200);
    expect(await output(created.id)).toContain('\x1b]777;pm-size;100;40\x07');
    expect(
      (await call('POST', `/agent-sessions/${created.id}/resize`, { cols: 1, rows: 1 })).status,
    ).toBe(400);
    await call('DELETE', `/agent-sessions/${created.id}`);
  }, 60_000);
});

describe('live output stream', () => {
  it('streams session output as server-sent events', async () => {
    const created = (await (
      await call('POST', `/projects/${projectId}/agent-sessions`, {
        providerId: 'custom',
        command: [
          NODE,
          '-e',
          `setTimeout(()=>console.log('streamed-hello'),300);setInterval(()=>{},1000)`,
        ],
        supervise: false,
        terminal: 'pipe',
      })
    ).json()) as AgentSession;
    const res = await call('GET', `/agent-sessions/${created.id}/stream?after=0`);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const deadline = Date.now() + 10_000;
    while (!text.includes('streamed-hello') && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }
    expect(text).toContain('event: output');
    expect(text).toContain('streamed-hello');
    await reader.cancel();
    await call('DELETE', `/agent-sessions/${created.id}`);
  }, 20_000);
});

describe('row id reuse', () => {
  it("a deleted session's late exit never touches a new session that reuses its id", async () => {
    const make = async (code: string) =>
      (await (
        await call('POST', `/projects/${projectId}/agent-sessions`, {
          providerId: 'custom',
          command: [NODE, '-e', code],
          supervise: false,
          terminal: 'pipe',
        })
      ).json()) as AgentSession;
    const first = await make(`console.log('first-session');setInterval(()=>{},1000)`);
    await waitFor(
      () => output(first.id),
      (d) => d.includes('first-session'),
      'first output',
    );
    await call('DELETE', `/agent-sessions/${first.id}`);
    const second = await make(`console.log('second-session');setInterval(()=>{},1000)`);
    expect(second.id).toBe(first.id); // SQLite reuses the id: the case under test.
    await waitFor(
      () => output(second.id),
      (d) => d.includes('second-session'),
      'new output',
    );
    await new Promise((r) => setTimeout(r, 1000)); // Let any late exit of the first one land.
    const after = (await (
      await call('GET', `/agent-sessions/${second.id}`)
    ).json()) as AgentSession;
    expect(after.status).toBe('running');
    // The new session's log never shows the deleted session's output.
    expect(await output(second.id)).not.toContain('first-session');
    await call('DELETE', `/agent-sessions/${second.id}`);
  }, 30_000);
});

describe('run change tracking and autonomy', () => {
  async function dispatch(title: string, body: Record<string, unknown>) {
    const card = (await (await call('POST', `/projects/${projectId}/cards`, { title })).json()) as {
      id: number;
    };
    const res = await call('POST', `/projects/${projectId}/cards/${card.id}/dispatch`, body);
    return { res, card };
  }

  it('records the files a run changed and the commits it made', async () => {
    const { res } = await dispatch('Write a file', {
      command: [
        NODE,
        '-e',
        `require('fs').writeFileSync('b.txt','new');require('fs').appendFileSync('a.txt','two')`,
      ],
    });
    expect(res.status).toBe(201);
    const run = (await res.json()) as AgentRun;
    expect(run.autonomy).toBe('edit');
    const done = await waitFor(
      () => getRun(run.id),
      (r) => r.status === 'succeeded',
      'run',
    );
    expect(done.changes).toEqual({ files: ['a.txt', 'b.txt'], commits: 0 });
  }, 30_000);

  it('flags a successful run that changed nothing', async () => {
    const { res } = await dispatch('No-op', { command: [NODE, '-e', `console.log('nothing')`] });
    const run = (await res.json()) as AgentRun;
    const done = await waitFor(
      () => getRun(run.id),
      (r) => r.status === 'succeeded',
      'run',
    );
    expect(done.changes).toEqual({ files: [], commits: 0 });
    const out = (await (await call('GET', `/agent-runs/${run.id}/output?after=0`)).json()) as {
      data: string;
    };
    expect(out.data).toContain('changed no files');
  }, 30_000);

  it('rejects autonomy levels a provider does not support', async () => {
    const { res } = await dispatch('Read-only opencode', {
      providerId: 'opencode',
      autonomy: 'read',
    });
    // Either "not on PATH" (CI) or "no read mode": both are 400 before anything spawns.
    expect(res.status).toBe(400);
    const { res: bad } = await dispatch('Bad autonomy', {
      command: [NODE, '-v'],
      autonomy: 'yolo',
    });
    expect(bad.status).toBe(400);
  });
});

describe('interactive sessions: pinned conversations and first prompts', () => {
  it('pins each Claude session to its own conversation id and resumes exactly that one', () => {
    const claude = getProvider('claude')!;
    const id = '11111111-2222-3333-4444-555555555555';
    expect(buildInteractiveArgv(claude, { sessionId: id, prompt: PROMPT })).toEqual([
      'claude',
      '--session-id',
      id,
      PROMPT,
    ]);
    expect(buildResumeArgv(claude, id)).toEqual(['claude', '--resume', id]);
    // Without a pinned id there is no safe resume (it could reopen another pane's conversation).
    expect(buildResumeArgv(claude)).toBeNull();
    expect(buildInteractiveArgv(getProvider('antigravity')!, { prompt: 'hi' })).toEqual([
      'agy',
      '-i',
      'hi',
    ]);
  });
});

describe('workspace and card-linked sessions', () => {
  it('persists a validated layout and heals panes whose session was deleted', async () => {
    const empty = (await (await call('GET', '/workspace')).json()) as WorkspaceLayout;
    expect(empty).toEqual({ preset: '1', panes: [null], maximized: null });

    const s = (await (
      await call('POST', `/projects/${projectId}/agent-sessions`, {
        providerId: 'custom',
        command: [NODE, '-e', 'setInterval(()=>{},1000)'],
        supervise: false,
        terminal: 'pipe',
      })
    ).json()) as AgentSession;
    const layout: WorkspaceLayout = { preset: '2v', panes: [s.id, null], maximized: 0 };
    expect((await call('PUT', '/workspace', layout)).status).toBe(200);
    expect(await (await call('GET', '/workspace')).json()).toEqual(layout);
    expect(
      (await call('PUT', '/workspace', { preset: '2x2', panes: [null], maximized: null })).status,
    ).toBe(400);

    await call('DELETE', `/agent-sessions/${s.id}`);
    const healed = (await (await call('GET', '/workspace')).json()) as WorkspaceLayout;
    expect(healed.panes).toEqual([null, null]);
  });

  it('links a session to its card, moves the card to In progress, and badges it live', async () => {
    const card = (await (
      await call('POST', `/projects/${projectId}/cards`, { title: 'Pair on this' })
    ).json()) as { id: number; key: string };
    const s = (await (
      await call('POST', `/projects/${projectId}/agent-sessions`, {
        providerId: 'custom',
        command: [NODE, '-e', 'setInterval(()=>{},1000)'],
        cardId: card.id,
        supervise: false,
        terminal: 'pipe',
      })
    ).json()) as AgentSession;
    expect(s).toMatchObject({
      cardId: card.id,
      cardKey: card.key,
      name: `${card.key}: Pair on this`,
    });
    const cards = (await (await call('GET', `/projects/${projectId}/cards`)).json()) as {
      id: number;
      status: string;
    }[];
    expect(cards.find((c) => c.id === card.id)?.status).toBe('in_progress');
    const summary = (await (
      await call('GET', `/projects/${projectId}/agent-runs/summary`)
    ).json()) as CardRunSummary[];
    expect(summary.find((x) => x.cardId === card.id)?.liveSessionId).toBe(s.id);
    const all = (await (await call('GET', '/agent-sessions')).json()) as AgentSession[];
    expect(all.some((x) => x.id === s.id)).toBe(true);
    expect(
      (
        await call('POST', `/projects/${projectId}/agent-sessions`, {
          providerId: 'shell',
          cardId: 999_999,
        })
      ).status,
    ).toBe(404);
    await call('DELETE', `/agent-sessions/${s.id}`);
  }, 30_000);
});

describe('attaching a card to an existing session', () => {
  it('links and detaches, moves the card, and never pastes a task into a shell', async () => {
    const s = (await (
      await call('POST', `/projects/${projectId}/agent-sessions`, {
        providerId: 'custom',
        command: [NODE, '-e', 'process.stdin.on("data",d=>process.stdout.write("IN:"+d))'],
        terminal: 'pipe',
      })
    ).json()) as AgentSession;
    const card = (await (
      await call('POST', `/projects/${projectId}/cards`, { title: 'Continue here' })
    ).json()) as { id: number; key: string };

    const attached = (await (
      await call('POST', `/agent-sessions/${s.id}/card`, { cardId: card.id, send: true })
    ).json()) as { session: AgentSession; sent: boolean };
    expect(attached.session).toMatchObject({ cardId: card.id, cardKey: card.key });
    // A custom command/shell would execute pasted lines, so the task is linked but not sent.
    expect(attached.sent).toBe(false);
    const cards = (await (await call('GET', `/projects/${projectId}/cards`)).json()) as {
      id: number;
      status: string;
    }[];
    expect(cards.find((c) => c.id === card.id)?.status).toBe('in_progress');

    const detached = (await (
      await call('POST', `/agent-sessions/${s.id}/card`, { cardId: null })
    ).json()) as { session: AgentSession };
    expect(detached.session.cardId).toBeNull();

    // Cards from another project are rejected.
    const other = (await (await call('POST', '/projects', { path: tmp })).json()) as { id: number };
    const foreign = (await (
      await call('POST', `/projects/${other.id}/cards`, { title: 'Elsewhere' })
    ).json()) as { id: number };
    expect(
      (await call('POST', `/agent-sessions/${s.id}/card`, { cardId: foreign.id })).status,
    ).toBe(404);
    await call('DELETE', `/agent-sessions/${s.id}`);
  }, 30_000);

  it('owns several cards at once: focus follows the newest, the task is never typed in twice', async () => {
    const s = (await (
      await call('POST', `/projects/${projectId}/agent-sessions`, {
        providerId: 'codex',
        command: [NODE, '-e', 'process.stdin.on("data",d=>process.stdout.write("IN:"+d))'],
        terminal: 'pipe',
      })
    ).json()) as AgentSession;
    const one = (await (
      await call('POST', `/projects/${projectId}/cards`, { title: 'First' })
    ).json()) as { id: number; key: string };
    const two = (await (
      await call('POST', `/projects/${projectId}/cards`, { title: 'Second' })
    ).json()) as { id: number; key: string };

    const first = (await (
      await call('POST', `/agent-sessions/${s.id}/card`, {
        cardId: one.id,
        send: true,
        prompt: 'PROMPT-ONE',
      })
    ).json()) as { sent: boolean };
    // codex is an AI CLI here, so the task text was pasted once.
    expect(first.sent).toBe(true);
    await waitFor(
      async () => (await output(s.id)).includes('PROMPT-ONE'),
      (v) => v,
      'first paste',
    );

    const again = (await (
      await call('POST', `/agent-sessions/${s.id}/card`, {
        cardId: one.id,
        send: true,
        prompt: 'PROMPT-ONE',
      })
    ).json()) as { sent: boolean };
    // Already owned: the card is re-focused without typing the task in again (no duplicate prompts).
    expect(again.sent).toBe(false);

    const second = (await (
      await call('POST', `/agent-sessions/${s.id}/card`, {
        cardId: two.id,
        send: true,
        prompt: 'PROMPT-TWO',
      })
    ).json()) as { sent: boolean };
    expect(second.sent).toBe(true);
    await waitFor(
      async () => (await output(s.id)).includes('PROMPT-TWO'),
      (v) => v,
      'second paste',
    );

    const session = (await (await call('GET', '/agent-sessions')).json()) as AgentSession[];
    const mine = session.find((x) => x.id === s.id)!;
    expect(mine.cardId).toBe(two.id);
    expect(mine.cards?.map((c) => c.id)).toEqual([two.id, one.id]);

    // The board's live badge shows the session on every card it owns.
    const summary = (await (
      await call('GET', `/projects/${projectId}/agent-runs/summary`)
    ).json()) as CardRunSummary[];
    expect(summary.find((x) => x.cardId === one.id)?.liveSessionId).toBe(s.id);
    expect(summary.find((x) => x.cardId === two.id)?.liveSessionId).toBe(s.id);

    // One paste per card, ever: re-focusing the first card types nothing.
    await call('POST', `/agent-sessions/${s.id}/card`, {
      cardId: one.id,
      send: true,
      prompt: 'PROMPT-ONE',
    });
    await new Promise((r) => setTimeout(r, 500));
    expect((await output(s.id)).match(/PROMPT-ONE/g)).toHaveLength(1);

    // Detaching removes the focused card from the queue entirely; the queued one stays owned.
    await call('POST', `/agent-sessions/${s.id}/card`, { cardId: null });
    const detached = (await (await call('GET', '/agent-sessions')).json()) as AgentSession[];
    const afterDetach = detached.find((x) => x.id === s.id)!;
    expect(afterDetach.cardId).toBeNull();
    expect(afterDetach.cards?.map((c) => c.id)).toEqual([two.id]);
    await call('DELETE', `/agent-sessions/${s.id}`);
  }, 30_000);

  it('passes focus to the next open card when the focus card closes; done cards leave the queue', async () => {
    const s = (await (
      await call('POST', `/projects/${projectId}/agent-sessions`, {
        providerId: 'custom',
        command: [NODE, '-e', 'setInterval(()=>{},1000)'],
        terminal: 'pipe',
        supervise: false,
      })
    ).json()) as AgentSession;
    const one = (await (
      await call('POST', `/projects/${projectId}/cards`, { title: 'Queue one' })
    ).json()) as { id: number };
    const two = (await (
      await call('POST', `/projects/${projectId}/cards`, { title: 'Queue two' })
    ).json()) as { id: number };
    await call('POST', `/agent-sessions/${s.id}/card`, { cardId: one.id });
    await call('POST', `/agent-sessions/${s.id}/card`, { cardId: two.id });

    const byId = async () =>
      ((await (await call('GET', '/agent-sessions')).json()) as AgentSession[]).find(
        (x) => x.id === s.id,
      )!;
    expect((await byId()).cardId).toBe(two.id);

    // The focus card went to Review: focus passes to the queued card; Review stays owned.
    await call('PATCH', `/cards/${two.id}`, { status: 'review' });
    const advanced = await byId();
    expect(advanced.cardId).toBe(one.id);
    expect(advanced.cards?.map((c) => c.id)).toEqual([one.id, two.id]);

    // The new focus card is done: it leaves the queue, and focus clears (only Review remains).
    await call('PATCH', `/cards/${one.id}`, { status: 'done' });
    const cleared = await byId();
    expect(cleared.cardId).toBeNull();
    expect(cleared.cards?.map((c) => c.id)).toEqual([two.id]);

    // Give the session a fresh open card, then take the focused one out by hand.
    const three = (await (
      await call('POST', `/projects/${projectId}/cards`, { title: 'Queue three' })
    ).json()) as { id: number };
    await call('POST', `/agent-sessions/${s.id}/card`, { cardId: three.id });
    expect((await byId()).cardId).toBe(three.id);
    const removed = (await (
      await call('DELETE', `/agent-sessions/${s.id}/cards/${three.id}`)
    ).json()) as AgentSession;
    // Removing the focus card leaves only a Review card, so focus clears with the queue kept.
    expect(removed.cardId).toBeNull();
    // A card from another project is refused, and one the session does not own is a 404.
    const otherFolder = path.join(tmp, 'other-queue');
    mkdirSync(otherFolder);
    const foreign = (await (await call('POST', '/projects', { path: otherFolder })).json()) as {
      id: number;
    };
    const elsewhere = (await (
      await call('POST', `/projects/${foreign.id}/cards`, { title: 'Not here' })
    ).json()) as { id: number };
    expect((await call('DELETE', `/agent-sessions/${s.id}/cards/${elsewhere.id}`)).status).toBe(
      404,
    );
    expect((await call('DELETE', `/agent-sessions/${s.id}/cards/999_999`)).status).toBe(404);
    await call('DELETE', `/agent-sessions/${s.id}`);
  }, 30_000);
});

describe('resuming CLIs without pinned conversations after a reboot', () => {
  it('resumes "latest" only when the session is the only one of its CLI in the folder', () => {
    type Internals = {
      db: {
        prepare: (sql: string) => {
          run: (...a: unknown[]) => { lastInsertRowid: number | bigint };
        };
      };
      resumeLatestArgv: (row: Record<string, unknown>) => string[] | null;
    };
    const sup = app.supervisor as unknown as Internals;
    const insert = (cwd: string, providerId = 'codex', command = ['codex']) => {
      const id = Number(
        sup.db
          .prepare(
            `INSERT INTO agent_sessions (project_id, name, provider_id, command_json, cwd, status,
               desired_state, supervise, created_at, started_at, log_path, terminal)
             VALUES (?, 'x', ?, ?, ?, 'exited', 'running', 1, '', '', ?, 'pty')`,
          )
          .run(
            projectId,
            providerId,
            JSON.stringify({ command, env: {} }),
            cwd,
            `${cwd}-${Math.random()}`,
          ).lastInsertRowid,
      );
      return {
        id,
        provider_id: providerId,
        cwd,
        command_json: JSON.stringify({ command, env: {} }),
      };
    };
    const solo = insert('/repo-a');
    // Codex must resolve a pinned rollout in its selected account's home, never --last.
    expect(sup.resumeLatestArgv(solo)).toBeNull();
    // A second Codex session in the same folder: "latest" could be either one, so start fresh.
    insert('/repo-b');
    const b2 = insert('/repo-b');
    expect(sup.resumeLatestArgv(b2)).toBeNull();
    // Antigravity / OpenCode use their own flags; explicit custom command lines are never guessed.
    expect(sup.resumeLatestArgv(insert('/repo-c', 'opencode', ['opencode']))).toEqual([
      'opencode',
      '--continue',
    ]);
    expect(sup.resumeLatestArgv(insert('/repo-c2', 'antigravity', ['agy']))).toEqual(['agy', '-c']);
    expect(sup.resumeLatestArgv(insert('/repo-d', 'codex', ['codex', '--model', 'x']))).toBeNull();
    expect(sup.resumeLatestArgv(insert('/repo-e', 'codex', ['/opt/other-codex']))).toBeNull();
  });
});
