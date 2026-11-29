/** Let interactive CLIs finish handling a bracketed paste before submitting it. */
export const CODEX_PASTE_SETTLE_MS = 2500;

/** Large pastes can still be draining through ConPTY after the write returns. */
export function codexPasteSettleMs(paste: string): number {
  return Math.max(CODEX_PASTE_SETTLE_MS, Math.min(10_000, Buffer.byteLength(paste)));
}

export function terminalInput(
  write: (data: string) => void,
  settleMs: number | ((paste: string) => number) = 500,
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
        write(data.slice(0, split));
        if (data.length > split) pending.unshift(data.slice(split));
        timer = setTimeout(
          () => {
            timer = undefined;
            flush();
          },
          typeof settleMs === 'number' ? settleMs : settleMs(data.slice(0, split)),
        );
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
