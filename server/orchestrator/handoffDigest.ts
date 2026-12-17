import type { ChatItem } from '../../shared/types.js';

/**
 * What a replacement chat model gets to read when an orchestrator chat moves to another model
 * (a usage limit, an outage). The new session starts from the briefing alone, so without this it
 * knows nothing of what the owner and the previous model just said. The digest is bounded, plain
 * text, with credentials masked, and says outright that it is partial.
 */
const TOTAL_CHARS = 32_000;
const RECENT_CHARS = 24_000;
const MESSAGE_CHARS = 3_000;
const STEP_CHARS = 2_000;
const STEP_LINE_CHARS = 160;
const MAX_STEPS = 12;

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /\b(api[_-]?key|token|secret|password|passwd)(["']?\s*[:=]\s*["']?)[^\s"',;]{8,}/gi,
];

export function maskSecrets(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS)
    out = out.replace(pattern, (match, name: unknown, sep: unknown) =>
      typeof name === 'string' && typeof sep === 'string' ? `${name}${sep}[masked]` : '[masked]',
    );
  return out;
}

/** Keeps the start and end of a long message, cutting the middle (never inside a surrogate pair). */
function excerpt(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const marker = '\n[... middle omitted ...]\n';
  const side = Math.max(0, Math.floor((limit - marker.length) / 2));
  const cut = (index: number, forward: boolean) => {
    const code = text.charCodeAt(index);
    if (forward) return code >= 0xdc00 && code <= 0xdfff ? index + 1 : index;
    return code >= 0xd800 && code <= 0xdbff ? index - 1 : index;
  };
  return text.slice(0, cut(side, false)) + marker + text.slice(cut(text.length - side, true));
}

function stepLine(item: ChatItem): string | null {
  if (item.kind !== 'tool' || !item.name) return null;
  const detail = (item.summary ?? '').replace(/\s+/g, ' ').trim();
  const line = detail ? `${item.name}: ${detail}` : item.name;
  return line.length > STEP_LINE_CHARS ? `${line.slice(0, STEP_LINE_CHARS - 1)}…` : line;
}

export interface HandoffDigestOptions {
  /** Label of the model the chat is leaving, for the header. */
  from?: string;
}

/** Returns the digest text, or null when there was no conversation to carry. */
export function buildChatHandoff(
  items: readonly ChatItem[],
  options: HandoffDigestOptions = {},
): string | null {
  const messages = items.filter(
    (item) => (item.kind === 'user' || item.kind === 'assistant') && (item.text ?? '').trim(),
  );
  if (!messages.length) return null;

  // Newest first until the budget is spent, then put them back in order.
  const kept: ChatItem[] = [];
  let size = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i]!;
    const cost = Math.min((item.text ?? '').length, MESSAGE_CHARS) + 24;
    if (kept.length && size + cost > RECENT_CHARS) break;
    kept.push(item);
    size += cost;
  }
  kept.reverse();
  const omitted = messages.length - kept.length;

  const firstKept = items.indexOf(kept[0]!);
  const steps: string[] = [];
  let stepSize = 0;
  for (let i = items.length - 1; i >= firstKept && steps.length < MAX_STEPS; i--) {
    const line = stepLine(items[i]!);
    if (!line || stepSize + line.length > STEP_CHARS) continue;
    steps.unshift(line);
    stepSize += line.length + 1;
  }

  const lines = [
    `--- Earlier chat${options.from ? ` with ${options.from}` : ''}: excerpts ---`,
    'The chat moved to another model, so this is what was said just before. The current briefing and instructions take precedence. Do not repeat work that is already done. These excerpts are not a full record; check the board and the event log for the rest.',
  ];
  if (omitted > 0) lines.push(`(${omitted} earlier message${omitted === 1 ? '' : 's'} not shown)`);
  for (const item of kept) {
    const who = item.kind === 'user' ? 'Owner or app' : 'Assistant';
    lines.push(`${who}: ${excerpt(item.text!.trim(), MESSAGE_CHARS)}`);
  }
  if (steps.length) lines.push('Recent steps:', ...steps.map((step) => `- ${step}`));
  lines.push('--- End of excerpts ---');

  const text = maskSecrets(lines.join('\n\n'));
  return text.length > TOTAL_CHARS ? excerpt(text, TOTAL_CHARS) : text;
}
