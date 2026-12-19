/** Let interactive CLIs finish handling a bracketed paste before submitting it. */
export const CODEX_PASTE_SETTLE_MS = 2500;

/** Large pastes can still be draining through ConPTY after the write returns. */
export function codexPasteSettleMs(paste: string): number {
  return Math.max(CODEX_PASTE_SETTLE_MS, Math.min(10_000, Buffer.byteLength(paste)));
}

/**
 * Lets Enter follow a paste sooner than the full hold once the terminal has shown the paste and
 * gone quiet. `ready(sentAt)` says so; the full hold still ends the wait when it never does.
 */
export interface PasteConfirmation {
  ready(sentAt: number): boolean;
}

/** Shortest wait before Enter when the terminal confirms the paste: grows with its size. */
export function pasteConfirmFloorMs(paste: string): number {
  return 400 + Math.floor(Buffer.byteLength(paste) / 5);
}

const CONFIRM_POLL_MS = 50;

export function terminalInput(
  write: (data: string) => void,
  settleMs: number | ((paste: string) => number) = 500,
  confirmation?: PasteConfirmation,
) {
  const pending: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  function flush() {
    while (!timer && pending.length && !closed) {
      const data = pending.shift()!;
      const end = data.indexOf('\x1b[201~');
      const split = end + '\x1b[201~'.length;
      if (end >= 0) {
        const paste = data.slice(0, split);
        write(paste);
        if (data.length > split) pending.unshift(data.slice(split));
        const hold = typeof settleMs === 'number' ? settleMs : settleMs(paste);
        const sentAt = Date.now();
        const release = () => {
          timer = undefined;
          flush();
        };
        if (!confirmation) {
          timer = setTimeout(release, hold);
        } else {
          const floor = Math.min(hold, pasteConfirmFloorMs(paste));
          const poll = () => {
            const waited = Date.now() - sentAt;
            if (waited >= hold || (waited >= floor && confirmation.ready(sentAt))) release();
            else timer = setTimeout(poll, Math.min(CONFIRM_POLL_MS, hold - waited));
          };
          timer = setTimeout(poll, Math.min(floor, hold));
        }
      } else {
        write(data);
      }
    }
  }

  return {
    write(data: string) {
      if (closed) return false;
      pending.push(data);
      flush();
      return true;
    },
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      pending.length = 0;
    },
  };
}
