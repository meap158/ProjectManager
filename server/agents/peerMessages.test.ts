import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { openDb } from '../db.js';
import { insertProject } from '../store.js';
import { issueBoardGrant, registerBoardMcp } from '../boardMcp.js';
import type { AgentSession } from '../../shared/types.js';
import {
  PEER_MESSAGES_PER_HOUR,
  PEER_QUEUED_PER_TARGET,
  PeerMessenger,
  listPeerMessages,
} from './peerMessages.js';

function session(patch: Partial<AgentSession> & { id: number; providerId: string }): AgentSession {
  return {
    projectId: 1,
    cardId: null,
    cardIds: [],
    name: patch.providerId,
    command: [patch.providerId],
    cwd: '/tmp',
    pid: 100 + patch.id,
    status: 'running',
    exitCode: null,
    desiredState: 'running',
    supervise: true,
    restarts: 0,
    lastRestartAt: null,
    createdAt: '2026-12-29T00:00:00.000Z',
    startedAt: '2026-12-29T00:00:00.000Z',
    endedAt: null,
    terminal: 'pty',
    tailState: 'idle',
    queuedInputBytes: 0,
    lastInputAt: null,
    draftSince: null,
    orchestratorId: null,
    restartProgress: null,
    restartError: null,
    ...patch,
  } as AgentSession;
}

function setup(initial: AgentSession[]) {
  const db = openDb(':memory:');
  const p1 = insertProject(db, 'Alpha', '/alpha');
  const p2 = insertProject(db, 'Beta', '/beta');
  const sessions = initial.map((s) => ({
    ...s,
    projectId: s.projectId === 2 ? p2 : p1,
  }));
  const sent: Array<{ sessionId: number; text: string }> = [];
  let nowMs = Date.parse('2026-12-29T05:00:00.000Z');
  const messenger = new PeerMessenger({
    db,
    listAllSessions: () => sessions,
    getSession: (id) => sessions.find((s) => s.id === id) ?? null,
    send: (sessionId, text) => sent.push({ sessionId, text }),
    now: () => nowMs,
  });
  return {
    db,
    p1,
    p2,
    sessions,
    sent,
    messenger,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe('PeerMessenger', () => {
  it('lists running non-orchestrator sessions across projects and providers', () => {
    const { db, messenger } = setup([
      session({ id: 1, projectId: 1, providerId: 'claude', name: 'Claude Alpha' }),
      session({ id: 2, projectId: 2, providerId: 'grok', name: 'Grok Beta' }),
      session({ id: 3, projectId: 2, providerId: 'antigravity', name: 'Agy Beta' }),
      session({
        id: 4,
        projectId: 1,
        providerId: 'codex',
        name: 'Stopped Codex',
        status: 'killed',
        desiredState: 'stopped',
      }),
      session({
        id: 5,
        projectId: 1,
        providerId: 'grok',
        name: 'Orch',
        orchestratorId: 'orch-1',
      }),
    ]);
    const list = messenger.listSessions(1, {}) as {
      sessions: Array<{ id: number; provider: string; project: string; self: boolean }>;
    };
    expect(list.sessions.map((s) => [s.id, s.provider, s.project, s.self])).toEqual([
      [1, 'claude', 'Alpha', true],
      [3, 'antigravity', 'Beta', false],
      [2, 'grok', 'Beta', false],
    ]);
    const withStopped = messenger.listSessions(1, { all: true }) as {
      sessions: Array<{ id: number }>;
    };
    expect(withStopped.sessions.map((s) => s.id)).toContain(4);
    expect(withStopped.sessions.map((s) => s.id)).not.toContain(5);
    db.close();
  });

  it('delivers immediately across different models and projects and strips control chars', () => {
    const { db, sent, messenger } = setup([
      session({ id: 1, projectId: 1, providerId: 'claude', name: 'Claude A' }),
      session({ id: 2, projectId: 2, providerId: 'grok', name: 'Grok B' }),
    ]);
    const res = messenger.sendMessage(1, {
      sessionId: 2,
      text: 'Hello\x1b[201~\rfrom Claude',
    }) as { sent: boolean; queued: boolean; provider: string; project: string };
    expect(res).toMatchObject({ sent: true, queued: false, provider: 'grok', project: 'Beta' });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.sessionId).toBe(2);
    expect(sent[0]!.text).toContain('session #1 "Claude A" (claude, Alpha)');
    expect(sent[0]!.text).toContain('message_session to sessionId 1');
    expect(sent[0]!.text).not.toContain('\x1b');
    expect(sent[0]!.text).not.toContain('\r');
    expect(listPeerMessages(db)[0]?.deliveredAt).toBeTruthy();
    db.close();
  });

  it('queues while target is working or drafting and delivers on tick when idle', () => {
    const { db, sessions, sent, messenger } = setup([
      session({ id: 1, projectId: 1, providerId: 'antigravity', name: 'Agy' }),
      session({
        id: 2,
        projectId: 2,
        providerId: 'grok',
        name: 'Grok',
        tailState: 'working',
      }),
    ]);
    const res = messenger.sendMessage(1, { sessionId: 2, text: 'Check API contract' }) as {
      queued: boolean;
    };
    expect(res.queued).toBe(true);
    expect(sent).toHaveLength(0);

    messenger.tick();
    expect(sent).toHaveLength(0);

    sessions[1]!.tailState = 'idle';
    messenger.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.sessionId).toBe(2);
    expect(sent[0]!.text).toContain('Check API contract');
    db.close();
  });

  it('drops queued messages when target ends, dedupes retries, and enforces rate limits', () => {
    const { db, sessions, messenger, advance } = setup([
      session({ id: 1, projectId: 1, providerId: 'claude', name: 'Claude' }),
      session({ id: 2, projectId: 2, providerId: 'codex', name: 'Codex', tailState: 'working' }),
    ]);
    expect(() => messenger.sendMessage(1, { sessionId: 1, text: 'self' })).toThrow(/own session/);

    const first = messenger.sendMessage(1, { sessionId: 2, text: 'same note' }) as {
      messageId: number;
    };
    const repeat = messenger.sendMessage(1, { sessionId: 2, text: 'same note' }) as {
      messageId: number;
    };
    expect(repeat.messageId).toBe(first.messageId);

    for (let i = 1; i < PEER_QUEUED_PER_TARGET; i++) {
      messenger.sendMessage(1, { sessionId: 2, text: `msg ${i}` });
    }
    expect(() => messenger.sendMessage(1, { sessionId: 2, text: 'overflow' })).toThrow(/queued/);

    sessions[1]!.status = 'killed';
    sessions[1]!.desiredState = 'stopped';
    messenger.tick();
    expect(listPeerMessages(db).every((m) => m.dropped === 'the session ended')).toBe(true);

    sessions[1]!.status = 'running';
    sessions[1]!.desiredState = 'running';
    sessions[1]!.tailState = 'idle';
    for (let i = 0; i < PEER_MESSAGES_PER_HOUR - PEER_QUEUED_PER_TARGET; i++) {
      advance(1000);
      messenger.sendMessage(1, { sessionId: 2, text: `rate ${i}` });
    }
    expect(() => messenger.sendMessage(1, { sessionId: 2, text: 'too many' })).toThrow(/this hour/);
    db.close();
  });

  it('exposes list_sessions and message_session over board-mcp with caller bound to grant', async () => {
    const db = openDb(':memory:');
    const project = insertProject(db, 'Test', process.cwd());
    db.prepare(
      `INSERT INTO agent_sessions (project_id, card_id, name, provider_id, command_json, cwd, status, desired_state, supervise, created_at, started_at, log_path)
      VALUES (?, NULL, 'Grok', 'grok', '{}', ?, 'running', 'running', 1, '2026-12-29', '2026-12-29', 'grok-log')`,
    ).run(project, process.cwd());
    const token = issueBoardGrant(db, { kind: 'session', id: 1, logPath: 'grok-log' });
    const calls: Array<[string, number, Record<string, unknown>]> = [];
    const app = new Hono();
    registerBoardMcp(app, db, 'unused', undefined, undefined, {
      listSessions: (id, args) => {
        calls.push(['list', id, args]);
        return { sessions: [] };
      },
      sendMessage: (id, args) => {
        calls.push(['send', id, args]);
        return { sent: true };
      },
    });
    const post = (name: string, args: Record<string, unknown>) =>
      app.request('/board-mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
    expect((await (await post('list_sessions', {})).json()).result.isError).toBeUndefined();
    expect(
      (await (await post('message_session', { sessionId: 2, text: 'hi' })).json()).result.isError,
    ).toBeUndefined();
    expect(calls).toEqual([
      ['list', 1, {}],
      ['send', 1, { sessionId: 2, text: 'hi' }],
    ]);
    db.close();
  });
});
