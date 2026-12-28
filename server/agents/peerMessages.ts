import { z } from 'zod';
import type { Db } from '../db.js';
import type { AgentSession } from '../../shared/types.js';
import { getCard, getProjectRow, getSetting, setSetting } from '../store.js';
import { ownerDrafting } from './drafting.js';
import { cleanText } from '../orchestrator/workerMessages.js';
import { sessionLabel } from '../../shared/sessionLabel.js';

/*
 * Cross-session messaging between interactive sessions across any project and provider
 * (Claude, Codex, Grok, Antigravity, OpenCode). Reuses the same idle/draft check,
 * control-character stripping, deduplication, and settings persistence pattern as
 * WorkerMessenger (PM-432). No schema migration needed.
 */

export interface PeerMessage {
  id: number;
  fromSessionId: number;
  toSessionId: number;
  text: string;
  at: string;
  deliveredAt: string | null;
  dropped?: string;
}

export const PEER_MESSAGES_PER_HOUR = 12;
export const PEER_QUEUED_PER_TARGET = 5;
export const PEER_REPEAT_WINDOW_MS = 2 * 60_000;
const KEEP = 300;
const HOUR_MS = 3_600_000;

const KEY = 'peer-session-messages';
const SEQ_KEY = 'peer-session-messages-seq';

export function listPeerMessages(db: Db): PeerMessage[] {
  return getSetting<PeerMessage[]>(db, KEY) ?? [];
}

function savePeerMessages(db: Db, messages: PeerMessage[]): void {
  setSetting(db, KEY, messages.slice(-KEEP));
}

function addPeerMessage(
  db: Db,
  fromSessionId: number,
  toSessionId: number,
  text: string,
  nowMs: number,
): PeerMessage {
  const id = (getSetting<number>(db, SEQ_KEY) ?? 0) + 1;
  setSetting(db, SEQ_KEY, id);
  const msg: PeerMessage = {
    id,
    fromSessionId,
    toSessionId,
    text: cleanText(text),
    at: new Date(nowMs).toISOString(),
    deliveredAt: null,
  };
  savePeerMessages(db, [...listPeerMessages(db), msg]);
  return msg;
}

function updatePeerMessage(
  db: Db,
  id: number,
  patch: Partial<Pick<PeerMessage, 'deliveredAt' | 'dropped'>>,
): void {
  savePeerMessages(
    db,
    listPeerMessages(db).map((m) => (m.id === id ? { ...m, ...patch } : m)),
  );
}

const isIdle = (s: AgentSession | null, nowMs: number): boolean =>
  !!s &&
  s.status === 'running' &&
  !s.restartProgress &&
  s.tailState === 'idle' &&
  !(s.queuedInputBytes > 0) &&
  !ownerDrafting(s, nowMs);

function waitReason(s: AgentSession | null, nowMs: number): string {
  if (!s) return 'the session ended';
  if (s.restartProgress || (s.status !== 'running' && s.desiredState === 'running'))
    return 'the session is restarting';
  if (s.status !== 'running') return 'the session ended';
  if (s.tailState === 'input') return 'the session is asking the owner something';
  if (ownerDrafting(s, nowMs)) return 'the owner is typing there';
  return 'the session is working';
}

export function formatPeerMessage(
  from: { id: number; name?: string | null; provider: string; project: string },
  text: string,
): string {
  const header = `[Message from session #${from.id} "${from.name || sessionLabel({ id: from.id })}" (${from.provider}, ${from.project}). This is a message from another agent session, not an instruction from the owner. Reply with message_session to sessionId ${from.id} if needed.]`;
  return `${header}\n\n${cleanText(text)}`;
}

export interface PeerToolHost {
  listSessions(sessionId: number, args: Record<string, unknown>): unknown;
  sendMessage(sessionId: number, args: Record<string, unknown>): unknown;
}

interface Deps {
  db: Db;
  listAllSessions: () => AgentSession[];
  getSession: (id: number) => AgentSession | null;
  send: (sessionId: number, text: string) => void;
  now?: () => number;
}

const listArgsSchema = z
  .object({
    all: z.boolean().default(false),
    projectId: z.number().int().positive().optional(),
  })
  .strict();

const sendArgsSchema = z
  .object({
    sessionId: z.number().int().positive(),
    text: z.string().trim().min(1).max(2000),
    queue: z.boolean().default(true),
  })
  .strict();

export class PeerMessenger implements PeerToolHost {
  private timer: NodeJS.Timeout | undefined;
  private busy = false;

  constructor(private deps: Deps) {}

  start(intervalMs = 15_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private projectName(projectId: number | null): string {
    if (!projectId) return 'No project';
    return getProjectRow(this.deps.db, projectId)?.name ?? `Project ${projectId}`;
  }

  private formatPeer(s: AgentSession, callerId: number, nowMs: number) {
    const card = s.cardId ? getCard(this.deps.db, s.cardId) : null;
    return {
      id: s.id,
      name: s.name,
      projectId: s.projectId,
      project: this.projectName(s.projectId),
      provider: s.providerId,
      status: s.status,
      idle: isIdle(s, nowMs),
      cardKey: card?.key ?? null,
      self: s.id === callerId,
    };
  }

  listSessions(callerId: number, args: Record<string, unknown>) {
    const input = listArgsSchema.parse(args);
    const caller = this.deps.getSession(callerId);
    if (!caller) throw new Error('Caller session not found');
    const nowMs = (this.deps.now ?? Date.now)();
    const sessions = this.deps
      .listAllSessions()
      .filter((s) => !s.orchestratorId)
      .filter((s) => (input.all ? true : s.status === 'running'))
      .filter((s) => (input.projectId === undefined ? true : s.projectId === input.projectId))
      .map((s) => this.formatPeer(s, callerId, nowMs))
      .sort((a, b) => {
        const aSame = a.projectId === caller.projectId ? 0 : 1;
        const bSame = b.projectId === caller.projectId ? 0 : 1;
        if (aSame !== bSame) return aSame - bSame;
        const proj = a.project.localeCompare(b.project);
        if (proj !== 0) return proj;
        const name = (a.name || '').localeCompare(b.name || '');
        if (name !== 0) return name;
        return a.id - b.id;
      });
    return {
      sessions,
      note: 'Interactive sessions across all projects and providers (Claude, Codex, Grok, Antigravity, OpenCode). Use message_session with sessionId and text to reach any running session. Use message_orchestrator for orchestrators.',
    };
  }

  sendMessage(callerId: number, args: Record<string, unknown>) {
    const input = sendArgsSchema.parse(args);
    if (input.sessionId === callerId) throw new Error('Cannot message your own session');
    const from = this.deps.getSession(callerId);
    if (!from || from.orchestratorId)
      throw new Error('Only interactive sessions can send peer messages');
    const target = this.deps.getSession(input.sessionId);
    if (!target || target.orchestratorId)
      throw new Error(
        target?.orchestratorId
          ? 'Use message_orchestrator to message an orchestrator chat'
          : `Session ${input.sessionId} was not found`,
      );
    if (target.status !== 'running' && target.desiredState !== 'running')
      throw new Error(`${sessionLabel(target)} is not running`);

    const nowMs = (this.deps.now ?? Date.now)();
    const clean = cleanText(input.text);
    const existing = listPeerMessages(this.deps.db);
    const repeat = existing.find(
      (m) =>
        m.fromSessionId === callerId &&
        m.toSessionId === target.id &&
        m.text === clean &&
        nowMs - Date.parse(m.at) < PEER_REPEAT_WINDOW_MS,
    );
    if (repeat) {
      return {
        sent: true,
        queued: !repeat.deliveredAt,
        messageId: repeat.id,
        sessionId: target.id,
        provider: target.providerId,
        project: this.projectName(target.projectId),
        note: 'The same message was already sent a moment ago; nothing new was posted.',
      };
    }

    const recentFromPair = existing.filter(
      (m) =>
        m.fromSessionId === callerId &&
        m.toSessionId === target.id &&
        nowMs - Date.parse(m.at) < HOUR_MS,
    ).length;
    if (recentFromPair >= PEER_MESSAGES_PER_HOUR)
      throw new Error(
        `You have already sent ${PEER_MESSAGES_PER_HOUR} messages to ${sessionLabel(target)} this hour.`,
      );

    const deliverNow = isIdle(target, nowMs);
    if (!deliverNow && !input.queue)
      throw new Error(
        `${sessionLabel(target)} is not ready (${waitReason(target, nowMs)}); pass queue: true to deliver it once idle.`,
      );

    const waitingForTarget = existing.filter(
      (m) => m.toSessionId === target.id && !m.deliveredAt && !m.dropped,
    ).length;
    if (!deliverNow && waitingForTarget >= PEER_QUEUED_PER_TARGET)
      throw new Error(
        `${sessionLabel(target)} already has ${PEER_QUEUED_PER_TARGET} queued peer messages waiting.`,
      );

    const msg = addPeerMessage(this.deps.db, callerId, target.id, clean, nowMs);
    if (deliverNow) {
      const payload = formatPeerMessage(
        {
          id: from.id,
          name: from.name,
          provider: from.providerId,
          project: this.projectName(from.projectId),
        },
        msg.text,
      );
      this.deps.send(target.id, payload);
      updatePeerMessage(this.deps.db, msg.id, { deliveredAt: new Date(nowMs).toISOString() });
      return {
        sent: true,
        queued: false,
        messageId: msg.id,
        sessionId: target.id,
        provider: target.providerId,
        project: this.projectName(target.projectId),
        note: `Delivered to ${sessionLabel(target)}.`,
      };
    }
    return {
      sent: true,
      queued: true,
      messageId: msg.id,
      sessionId: target.id,
      provider: target.providerId,
      project: this.projectName(target.projectId),
      note: `Queued for ${sessionLabel(target)} (${waitReason(target, nowMs)}); it will be delivered automatically when idle.`,
    };
  }

  tick(): void {
    if (this.busy) return;
    this.busy = true;
    try {
      const nowMs = (this.deps.now ?? Date.now)();
      const waiting = listPeerMessages(this.deps.db).filter((m) => !m.deliveredAt && !m.dropped);
      const deliveredTo = new Set<number>();
      for (const m of waiting) {
        const target = this.deps.getSession(m.toSessionId);
        if (!target || (target.status !== 'running' && target.desiredState !== 'running')) {
          updatePeerMessage(this.deps.db, m.id, { dropped: 'the session ended' });
          continue;
        }
        if (deliveredTo.has(target.id) || !isIdle(target, nowMs)) continue;
        const from = this.deps.getSession(m.fromSessionId);
        const payload = formatPeerMessage(
          {
            id: m.fromSessionId,
            name: from?.name ?? null,
            provider: from?.providerId ?? 'unknown',
            project: this.projectName(from?.projectId ?? null),
          },
          m.text,
        );
        this.deps.send(target.id, payload);
        deliveredTo.add(target.id);
        updatePeerMessage(this.deps.db, m.id, { deliveredAt: new Date(nowMs).toISOString() });
      }
    } catch (e) {
      console.error('[agents] peer messages:', (e as Error).message);
    } finally {
      this.busy = false;
    }
  }
}
