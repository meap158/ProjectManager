import { closeSync, openSync, readSync, statSync } from 'node:fs';

/**
 * Whether a CLI turned on bracketed paste ("ESC [ ? 2004 h") and has not turned it off since.
 * A CLI says so once, when it starts, so a viewer that replays only the tail of a long log never
 * sees it and would send a paste as typed keys. The log is read once and then only what was added.
 */
const CHUNK = 1024 * 1024;
const states = new Map<string, { pos: number; on: boolean; carry: string }>();

// Matching terminal escape sequences is the point.
// eslint-disable-next-line no-control-regex
const MODE = /\x1b\[\?([\d;]*)([hl])|\x1bc/g;

export function bracketedPasteOn(logPath: string): boolean {
  try {
    const size = statSync(logPath).size;
    let state = states.get(logPath);
    if (!state || size < state.pos) state = { pos: 0, on: false, carry: '' };
    if (size > state.pos) {
      const fd = openSync(logPath, 'r');
      try {
        const buf = Buffer.allocUnsafe(CHUNK);
        while (state.pos < size) {
          const n = readSync(fd, buf, 0, Math.min(CHUNK, size - state.pos), state.pos);
          if (n <= 0) break;
          state.pos += n;
          const text = state.carry + buf.toString('latin1', 0, n);
          MODE.lastIndex = 0;
          for (const m of text.matchAll(MODE)) {
            if (m[0] === '\x1bc') state.on = false;
            else if (m[1]!.split(';').includes('2004')) state.on = m[2] === 'h';
          }
          // A sequence can straddle two reads: keep the last bytes for the next one.
          state.carry = text.slice(-16);
        }
      } finally {
        closeSync(fd);
      }
    }
    states.set(logPath, state);
    if (states.size > 200) states.delete(states.keys().next().value!);
    return state.on;
  } catch {
    return false;
  }
}
