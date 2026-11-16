export { DRAFT_HOLD_MS, ownerDrafting } from '../../shared/drafting.js';

// PM-726: the app types its automatic messages (orchestrator checks, worker messages, renames)
// into a CLI as a paste and Enter. Typed into a half-written message of yours, they would join it
// and send both. So they wait while you have been typing in that terminal without sending.

/** Navigation and mode shortcuts do not themselves add text to an input box. */
export function draftKeyEffect(data: string): 'clear' | 'keep' | 'hold' {
  if (/[\r\n]$/.test(data) || data === '\x03' || data === '\x15') return 'clear';
  if (
    data === '\x1b' ||
    (data.startsWith('\x1b') && /^(?:\[[0-9;]*[CDFH]|O[CDFH]|\[Z)$/.test(data.slice(1)))
  )
    return 'keep';
  return 'hold';
}

/** Only a complete, visibly empty Claude input box is proof that a stale draft is gone. */
export function emptyClaudeInput(screen: string): boolean {
  const lines = screen.split('\n');
  const prompts = lines.flatMap((line, index) => (/^\s*[>❯]/u.test(line) ? [index] : []));
  const index = prompts.at(-1);
  if (index === undefined || !/^\s*[>❯]\s*$/u.test(lines[index]!)) return false;
  const rule = (line: string) => /^\s*[─━-]{8,}/u.test(line);
  if (index === 0 || !rule(lines[index - 1]!)) return false;
  for (let end = index + 1; end < lines.length; end++) {
    const line = lines[end]!;
    if (rule(line)) {
      const footer = lines.slice(end + 1).filter((value) => value.trim());
      return (
        footer.length <= 2 &&
        footer.every((value) =>
          /auto mode|accept edits|bypass permissions|shift\s*\+\s*tab|for shortcuts|context left|esc to cancel/i.test(
            value,
          ),
        )
      );
    }
    if (line.trim()) return false;
  }
  return false;
}

/** Codex's current empty placeholder followed only by its model and shortcut footer. */
export function emptyCodexInput(screen: string): boolean {
  const lines = screen.split('\n');
  const prompts = lines.flatMap((line, index) => (/^\s*[›❯>]/u.test(line) ? [index] : []));
  const index = prompts.at(-1);
  if (index === undefined || !/^\s*[›❯>]\s*Ask Codex to do anything\s*$/iu.test(lines[index]!))
    return false;
  const footer = lines.slice(index + 1).filter((line) => line.trim());
  return (
    footer.length === 2 &&
    /^\s*(?:GPT-|o\d|Codex)/i.test(footer[0]!) &&
    /for agents\s*[·•]\s*\?\s*for shortcuts/i.test(footer[1]!)
  );
}

/** Read only a complete current input region, using the provider's own layout. */
export function emptyAgentInput(provider: string, screen: string): boolean {
  if (provider === 'claude' || provider === 'antigravity') return emptyClaudeInput(screen);
  if (provider === 'codex') return emptyCodexInput(screen);
  const lines = screen.split('\n').map((line) => line.trim());
  if (provider === 'grok') {
    const top = lines.findLastIndex((line) => /^╭─{8,}╮$/u.test(line));
    if (top < 0 || !/^│\s*[❯>]\s*│$/u.test(lines[top + 1] ?? '')) return false;
    let end = top + 2;
    while (/^│\s*│$/u.test(lines[end] ?? '')) end++;
    if (!/^╰─{8,}.*╯$/u.test(lines[end] ?? '')) return false;
    const footer = lines.slice(end + 1).filter(Boolean);
    return footer.length === 1 && /Ctrl\+x:shortcuts/i.test(footer[0]!);
  }
  if (provider === 'opencode') {
    const bottom = lines.findLastIndex((line) => /^╹▀{8,}$/u.test(line));
    if (bottom < 0 || !/^┃\s*(?:Build|Plan)\s*·\s*\S/u.test(lines[bottom - 1] ?? '')) return false;
    let start = bottom - 2;
    while (/^┃\s*$/u.test(lines[start] ?? '')) start--;
    if (start === bottom - 2 || start < 0 || lines[start] !== '') return false;
    const footer = lines.slice(bottom + 1).filter(Boolean);
    return footer.length === 1 && /ctrl\+p commands/i.test(footer[0]!);
  }
  return false;
}
