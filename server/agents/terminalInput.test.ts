import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CODEX_PASTE_SETTLE_MS,
  codexPasteSettleMs,
  pasteConfirmFloorMs,
  terminalInput,
} from './terminalInput.js';

afterEach(() => vi.useRealTimers());

describe('terminal input submission', () => {
  it('allows additional time for a large Codex paste and submits exactly once', () => {
    vi.useFakeTimers();
    const write = vi.fn();
    const input = terminalInput(write, codexPasteSettleMs);
    const paste = `\x1b[200~${'handoff\n'.repeat(2000)}\x1b[201~`;
    input.write(`${paste}\r`);
    vi.advanceTimersByTime(9999);
    expect(write.mock.calls).toEqual([[paste]]);
    vi.advanceTimersByTime(1);
    expect(write.mock.calls).toEqual([[paste], ['\r']]);
  });
  it.each([true, false])(
    'paces Codex submissions across both send paths (combined: %s)',
    (combined) => {
      vi.useFakeTimers();
      const write = vi.fn();
      const input = terminalInput(write, CODEX_PASTE_SETTLE_MS);
      const paste = '\x1b[200~Please continue\nfrom here\x1b[201~';
      if (combined) input.write(`${paste}\r`);
      else {
        input.write(paste);
        input.write('\r');
      }
      vi.advanceTimersByTime(CODEX_PASTE_SETTLE_MS - 1);
      expect(write.mock.calls).toEqual([[paste]]);
      vi.advanceTimersByTime(1);
      expect(write.mock.calls).toEqual([[paste], ['\r']]);
    },
  );

  it('lets a multiline paste settle before sending Enter automatically', () => {
    vi.useFakeTimers();
    const write = vi.fn();
    const input = terminalInput(write);
    const paste = '\x1b[200~Task PM-8\n\nFix the flow\x1b[201~';
    input.write(`${paste}\r`);
    expect(write.mock.calls).toEqual([[paste]]);
    vi.advanceTimersByTime(499);
    expect(write).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(write.mock.calls).toEqual([[paste], ['\r']]);
  });

  it('also delays Enter arriving in a separate write and preserves input order', () => {
    vi.useFakeTimers();
    const write = vi.fn();
    const input = terminalInput(write);
    input.write('\x1b[200~task\x1b[201~');
    input.write('\r');
    input.write('next');
    expect(write).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(500);
    expect(write.mock.calls).toEqual([['\x1b[200~task\x1b[201~'], ['\r'], ['next']]);
  });

  it('cancels pending submission when the process exits', () => {
    vi.useFakeTimers();
    const write = vi.fn();
    const input = terminalInput(write);
    input.write('\x1b[200~task\x1b[201~\r');
    input.close();
    vi.runAllTimers();
    expect(write).toHaveBeenCalledTimes(1);
    expect(input.write('late')).toBe(false);
  });
});

describe('early Enter once the terminal confirms the paste', () => {
  const paste = '\x1b[200~Continue the interrupted task from where you stopped.\x1b[201~';

  it('sends Enter after the short floor when the terminal is ready', () => {
    vi.useFakeTimers();
    const write = vi.fn();
    const input = terminalInput(write, CODEX_PASTE_SETTLE_MS, { ready: () => true });
    input.write(`${paste}\r`);
    vi.advanceTimersByTime(pasteConfirmFloorMs(paste) - 1);
    expect(write.mock.calls).toEqual([[paste]]);
    vi.advanceTimersByTime(60);
    expect(write.mock.calls).toEqual([[paste], ['\r']]);
  });

  it('keeps the full hold when the terminal never confirms', () => {
    vi.useFakeTimers();
    const write = vi.fn();
    const input = terminalInput(write, CODEX_PASTE_SETTLE_MS, { ready: () => false });
    input.write(`${paste}\r`);
    vi.advanceTimersByTime(CODEX_PASTE_SETTLE_MS - 1);
    expect(write.mock.calls).toEqual([[paste]]);
    vi.advanceTimersByTime(1);
    expect(write.mock.calls).toEqual([[paste], ['\r']]);
  });

  it('waits for the confirmation, then sends Enter once and keeps later input in order', () => {
    vi.useFakeTimers();
    const write = vi.fn();
    let ready = false;
    const input = terminalInput(write, CODEX_PASTE_SETTLE_MS, { ready: () => ready });
    input.write(`${paste}\r`);
    input.write('x');
    vi.advanceTimersByTime(1500);
    expect(write.mock.calls).toEqual([[paste]]);
    ready = true;
    vi.advanceTimersByTime(60);
    expect(write.mock.calls).toEqual([[paste], ['\r'], ['x']]);
  });

  it('grows the floor with the size of the paste, and never past the full hold', () => {
    expect(pasteConfirmFloorMs('x'.repeat(6000))).toBeGreaterThan(pasteConfirmFloorMs('x'));
    vi.useFakeTimers();
    const write = vi.fn();
    const input = terminalInput(write, 800, { ready: () => true });
    input.write(`\x1b[200~${'y'.repeat(20000)}\x1b[201~\r`);
    vi.advanceTimersByTime(850);
    expect(write).toHaveBeenCalledTimes(2);
  });
});
