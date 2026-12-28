// Antigravity's conversations, for the chat view. Each conversation is a SQLite file
// (~/.gemini/antigravity-cli/conversations/<id>.db) whose `steps` rows carry protobuf payloads
// with no published schema. The fields read here were worked out from real conversations:
//   step type 14  user message           19.2 text
//   step type 15  model turn             20.1 reply, 20.3 reasoning, 20.7 tool call (1 id, 2 name, 3 args)
//   step type 132 tool step              5.4 the call (1 id, 2 name, 3 args), 140.2.1 its result,
//                                        140.1 key/value pairs (toolSummary)
//   step type 17  error                  24.3.1 message
//   every step                           5.1 created (1 seconds, 2 nanos)
// and the conversation's folder is trajectory_metadata_blob 1.1 (a file:// URL). Anything else is
// skipped, so an Antigravity update that changes the format shows less rather than wrong things.
// Reads are read-only, and scoped to the pinned conversation and the session's folder.

import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { ChatItem } from '../../shared/types.js';
import { toolSummary } from './transcript.js';

/** A decoded protobuf message: each field number's values (varints, bytes). */
type Fields = Map<number, (bigint | Buffer)[]>;

/** Decodes one protobuf message without a schema; null when the bytes aren't one. */
export function decodeMessage(buf: Buffer): Fields | null {
  const fields: Fields = new Map();
  let pos = 0;
  const varint = (): bigint => {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      if (pos >= buf.length) throw new Error('truncated');
      const b = buf[pos++]!;
      result |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return result;
      shift += 7n;
      if (shift > 63n) throw new Error('varint too long');
    }
  };
  try {
    while (pos < buf.length) {
      const key = varint();
      const field = Number(key >> 3n);
      const wire = Number(key & 7n);
      if (field < 1) return null;
      let value: bigint | Buffer;
      if (wire === 0) value = varint();
      else if (wire === 2) {
        const len = Number(varint());
        if (pos + len > buf.length) return null;
        value = buf.subarray(pos, pos + len);
        pos += len;
      } else if (wire === 1 || wire === 5) {
        pos += wire === 1 ? 8 : 4;
        if (pos > buf.length) return null;
        continue;
      } else return null;
      const list = fields.get(field);
      if (list) list.push(value);
      else fields.set(field, [value]);
    }
  } catch {
    return null;
  }
  return fields;
}

/** The nested message at a field path (first value at each step). */
function at(fields: Fields | null, ...path: number[]): Fields | null {
  let current = fields;
  for (const field of path) {
    const value = current?.get(field)?.[0];
    current = Buffer.isBuffer(value) ? decodeMessage(value) : null;
  }
  return current;
}
function text(fields: Fields | null, field: number): string {
  const value = fields?.get(field)?.[0];
  return Buffer.isBuffer(value) ? value.toString('utf8') : '';
}
function int(fields: Fields | null, field: number): number | null {
  const value = fields?.get(field)?.[0];
  return typeof value === 'bigint' ? Number(value) : null;
}

const clip = (s: string) => (s.length > 16_000 ? s.slice(0, 16_000) + '\n… more in CLI' : s);
const parseJson = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
};

/** Chat items from steps (oldest first). */
export function antigravityItems(
  steps: { idx: number; type: number; payload: Buffer }[],
): ChatItem[] {
  const items: ChatItem[] = [];
  const tools = new Map<string, ChatItem>();
  const tool = (id: string, name: string, args: string, when: string | null, idx: number) => {
    let item = tools.get(id);
    if (!item) {
      const input = parseJson(args);
      item = {
        id: `agy:${idx}:tool`,
        kind: 'tool',
        toolId: id,
        name: name || 'Tool',
        summary: toolSummary(name, input),
        input: clip(typeof input === 'string' ? input : JSON.stringify(input, null, 2)),
        at: when,
      };
      tools.set(id, item);
      items.push(item);
    }
    return item;
  };
  for (const step of steps) {
    const root = decodeMessage(step.payload);
    if (!root) continue;
    const created = at(root, 5, 1);
    const seconds = int(created, 1);
    const when = seconds ? new Date(seconds * 1000).toISOString() : null;
    const id = `agy:${step.idx}`;
    if (step.type === 14) {
      const message = text(at(root, 19), 2);
      if (message.trim()) items.push({ id, kind: 'user', text: clip(message), at: when });
    } else if (step.type === 15) {
      const turn = at(root, 20);
      const thought = text(turn, 3);
      const reply = text(turn, 1);
      if (thought.trim())
        items.push({ id: `${id}:thought`, kind: 'note', text: clip(thought), at: when });
      if (reply.trim()) items.push({ id, kind: 'assistant', text: clip(reply), at: when });
      const call = at(turn, 7);
      if (call && text(call, 1)) tool(text(call, 1), text(call, 2), text(call, 3), when, step.idx);
    } else if (step.type === 132) {
      const call = at(root, 5, 4);
      const callId = text(call, 1);
      if (!callId) continue;
      const item = tool(callId, text(call, 2), text(call, 3), when, step.idx);
      // The tool's own one-line summary, when it gives one.
      for (const pair of root.get(140) ?? []) {
        const kv = Buffer.isBuffer(pair) ? decodeMessage(pair) : null;
        for (const entry of kv?.get(1) ?? []) {
          const e = Buffer.isBuffer(entry) ? decodeMessage(entry) : null;
          if (text(e, 1) === 'toolSummary' && text(e, 2)) item.summary = text(e, 2);
        }
      }
      const output = text(at(root, 140, 2), 1);
      if (output)
        items.push({
          id: `${id}:result`,
          kind: 'result',
          toolId: callId,
          text: clip(output),
          at: when,
        });
    } else if (step.type === 17) {
      const message = text(at(root, 24, 3), 1);
      if (message) items.push({ id, kind: 'note', text: clip(`Error: ${message}`), at: when });
    }
  }
  return items;
}

/** Where a conversation lives: the CLI's store, else the app's. */
export function antigravityConversationFile(id: string, home = os.homedir()): string | null {
  for (const dir of ['antigravity-cli', 'antigravity']) {
    const file = path.join(home, '.gemini', dir, 'conversations', `${id}.db`);
    if (existsSync(file)) return file;
  }
  return null;
}

const HISTORY_CHUNK_BYTES = 256 * 1024;

/** Newer CLI metadata omits the workspace. History must bind this exact ID, never the latest. */
function historyWorkspace(file: string): string | null {
  const history = path.join(path.dirname(path.dirname(file)), 'history.jsonl');
  const id = path.basename(file, '.db');
  let fd: number | undefined;
  try {
    let pos = statSync(history).size;
    let tail: Buffer = Buffer.alloc(0);
    fd = openSync(history, 'r');
    while (pos > 0) {
      const length = Math.min(pos, HISTORY_CHUNK_BYTES);
      pos -= length;
      const chunk = Buffer.alloc(length);
      readSync(fd, chunk, 0, length, pos);
      const data = tail.length ? Buffer.concat([chunk, tail]) : chunk;
      let start = 0;
      if (pos > 0) {
        const nl = data.indexOf(10);
        if (nl === -1) {
          tail = data;
          continue;
        }
        tail = data.subarray(0, nl);
        start = nl + 1;
      } else {
        tail = Buffer.alloc(0);
      }
      const lines = data.subarray(start).toString('utf8').split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!;
        if (!line.includes(id)) continue;
        try {
          const entry = JSON.parse(line) as { conversationId?: unknown; workspace?: unknown };
          if (entry.conversationId === id && typeof entry.workspace === 'string')
            return entry.workspace;
        } catch {
          // Partial trailing writes and unrelated malformed records do not bind a conversation.
        }
      }
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return null;
}

function normalizeWorkspaceCandidate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return path.resolve(fileURLToPath(trimmed)).toLowerCase();
    } catch {
      return null;
    }
  }
  try {
    return path.resolve(trimmed).toLowerCase();
  } catch {
    return null;
  }
}

function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Collects every workspace folder recorded on this conversation (multi-workspace and history). */
function conversationWorkspaces(
  metaData: Uint8Array | undefined,
  file: string,
  target: string,
): Set<string> {
  const workspaces = new Set<string>();
  const primary = new Set<string>();
  const add = (value: string | null | undefined, isPrimary = false) => {
    if (!value) return;
    const normalized = normalizeWorkspaceCandidate(value);
    if (!normalized) return;
    workspaces.add(normalized);
    if (isPrimary) primary.add(normalized);
  };
  if (metaData) {
    const decoded = decodeMessage(Buffer.from(metaData));
    for (const entry of decoded?.get(1) ?? []) {
      if (!Buffer.isBuffer(entry)) continue;
      const sub = decodeMessage(entry);
      if (!sub) continue;
      const isPrimary = primary.size === 0;
      add(text(sub, 1), isPrimary);
      add(text(sub, 2), isPrimary);
    }
  }
  if (!workspaces.size) {
    // History fills in when metadata names no workspace (PM-522).
    add(historyWorkspace(file));
  } else if (!workspaces.has(target)) {
    // A conversation begun in a subfolder of this session folder (e.g. a task checkout) and
    // resumed here keeps its original DB metadata; accept it only when history binds this exact
    // conversation ID to the session folder. Foreign metadata is never overridden (PM-522).
    const fromHistory = historyWorkspace(file);
    const normalized = fromHistory ? normalizeWorkspaceCandidate(fromHistory) : null;
    if (normalized === target && [...primary].some((ws) => isWithin(ws, target))) {
      workspaces.add(normalized);
    }
  }
  return workspaces;
}

/** The conversation's last steps, or null when it isn't the session's (other folder) or unreadable. */
export function readAntigravity(file: string, cwd: string, limit = 600): ChatItem[] | null {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const meta = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get() as
      { data: Uint8Array } | undefined;
    const target = path.resolve(cwd).toLowerCase();
    const workspaces = conversationWorkspaces(meta?.data, file, target);
    if (!workspaces.has(target)) return null;
    const rows = db
      .prepare(
        'SELECT idx, step_type AS type, step_payload AS payload FROM steps WHERE step_payload IS NOT NULL ORDER BY idx DESC LIMIT ?',
      )
      .all(limit) as { idx: number; type: number; payload: Uint8Array }[];
    return antigravityItems(
      rows.reverse().map((r) => ({ idx: r.idx, type: r.type, payload: Buffer.from(r.payload) })),
    );
  } finally {
    db.close();
  }
}
