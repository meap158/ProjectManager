import type {
  OrchestratorFailoverHold,
  OrchestratorFailoverKind,
  OrchestratorModelTarget,
} from '../../shared/orchestrator.js';

const USAGE_LIMIT_DEFAULT_HOLD_MS = 15 * 60_000;
const RESET_GRACE_MS = 30_000;
const OVERLOADED_HOLD_MS = 10 * 60_000;
const AUTH_BASE_HOLD_MS = 10 * 60_000;
const AUTH_MAX_HOLD_MS = 60 * 60_000;

interface HoldEntry {
  providerId: string;
  model: string | null;
  kind: OrchestratorFailoverKind;
  untilMs: number;
  reason: string;
}

function targetKey(providerId: string, model?: string | null): string {
  return `${providerId}::${model?.trim() || ''}`;
}

const USAGE_LIMIT_PATTERN =
  /you(?:'ve| have) hit your (?:usage |weekly |5-hour )?limit|usage limit reached|rate limit(?:ed)?|too many requests|429\b|quota exceeded|spending[- ]limit|402 payment required|out of credits|insufficient_quota/i;
const OVERLOADED_PATTERN =
  /\b529\b|overloaded_error|service overloaded|temporarily overloaded|\b503\b|service unavailable|connection error|ECONNRESET|ETIMEDOUT|upstream.*timeout/i;
const AUTH_REFUSED_PATTERN =
  /\b401\b|unauthorized|authentication required|please sign in|invalid.*token|token.*expired|refresh.*revoked|not logged in|login required/i;
const MODEL_UNAVAILABLE_PATTERN =
  /model (?:not found|does not exist|is not available|not supported|not offered)|issue with the selected model|you do not have access to.*model|unknown model/i;

export function classifyFailoverError(text: string): OrchestratorFailoverKind | null {
  if (!text) return null;
  if (MODEL_UNAVAILABLE_PATTERN.test(text)) return 'model_unavailable';
  if (USAGE_LIMIT_PATTERN.test(text)) return 'usage_limit';
  if (AUTH_REFUSED_PATTERN.test(text)) return 'auth_refused';
  if (OVERLOADED_PATTERN.test(text)) return 'overloaded';
  return null;
}

/** How much of the bottom of a chat screen can show a limit or provider error. */
const CHAT_FAILURE_TAIL_CHARS = 1200;

/**
 * Whether a chat's screen shows a provider failure that should move it to a backup. Only the
 * bottom of the screen counts, and only while the chat is not working: a chat that is busy, or
 * that merely talks about a rate limit or a 429 higher up, must not be stopped over it.
 */
export function chatScreenFailure(
  screen: string,
  tailState: 'running' | 'idle' | 'input' | null,
): OrchestratorFailoverKind | null {
  if (tailState === 'running') return null;
  return classifyFailoverError(screen.slice(-CHAT_FAILURE_TAIL_CHARS));
}

/**
 * Tracks temporary holds on `(providerId, model)` targets after usage limits, outages,
 * auth failures, or unavailable models so the orchestrator automatically fails over to
 * the next healthy backup target and returns once the hold clears.
 */
export class OrchestratorFailoverGate {
  private readonly holds = new Map<string, HoldEntry>();
  private readonly authFailures = new Map<string, { count: number; lastAt: number }>();

  hold(
    target: Pick<OrchestratorModelTarget, 'providerId' | 'model'>,
    kind: OrchestratorFailoverKind,
    options: { resetsAt?: string | null; reason?: string; now?: number } = {},
  ): void {
    const now = options.now ?? Date.now();
    const model = target.model?.trim() || null;
    const key = targetKey(target.providerId, model);
    let untilMs: number;
    if (kind === 'model_unavailable') {
      untilMs = Number.POSITIVE_INFINITY;
    } else if (kind === 'usage_limit') {
      const parsed = options.resetsAt ? Date.parse(options.resetsAt) : Number.NaN;
      untilMs =
        Number.isFinite(parsed) && parsed > now
          ? parsed + RESET_GRACE_MS
          : now + USAGE_LIMIT_DEFAULT_HOLD_MS;
    } else if (kind === 'auth_refused') {
      const prev = this.authFailures.get(key);
      const count = prev && now - prev.lastAt < AUTH_MAX_HOLD_MS * 2 ? prev.count + 1 : 1;
      this.authFailures.set(key, { count, lastAt: now });
      const backoff = Math.min(AUTH_MAX_HOLD_MS, AUTH_BASE_HOLD_MS * 2 ** (count - 1));
      untilMs = now + backoff;
    } else {
      untilMs = now + OVERLOADED_HOLD_MS;
    }

    const existing = this.holds.get(key);
    const mergedUntil = existing ? Math.max(existing.untilMs, untilMs) : untilMs;
    const defaultReason: Record<OrchestratorFailoverKind, string> = {
      usage_limit: 'Usage or rate limit reached; failing over to backup',
      overloaded: 'Provider overloaded or unreachable; temporarily held',
      auth_refused: 'Authentication failed; temporarily held',
      model_unavailable: 'Model unavailable on this account or provider',
    };
    this.holds.set(key, {
      providerId: target.providerId,
      model,
      kind,
      untilMs: mergedUntil,
      reason: options.reason?.trim() || defaultReason[kind],
    });
  }

  /** Returns the active hold covering this target (either exact model or provider-wide). */
  getHold(
    target: Pick<OrchestratorModelTarget, 'providerId' | 'model'>,
    now = Date.now(),
  ): OrchestratorFailoverHold | null {
    const exact = this.activeEntry(targetKey(target.providerId, target.model), now);
    const providerWide = target.model?.trim()
      ? this.activeEntry(targetKey(target.providerId, null), now)
      : null;
    const hit = exact ?? providerWide;
    if (!hit) return null;
    return {
      providerId: hit.providerId,
      model: hit.model,
      kind: hit.kind,
      until: Number.isFinite(hit.untilMs) ? new Date(hit.untilMs).toISOString() : null,
      reason: hit.reason,
    };
  }

  isHeld(target: Pick<OrchestratorModelTarget, 'providerId' | 'model'>, now = Date.now()): boolean {
    return this.getHold(target, now) !== null;
  }

  clear(target: Pick<OrchestratorModelTarget, 'providerId' | 'model'>): void {
    const key = targetKey(target.providerId, target.model);
    this.holds.delete(key);
    this.authFailures.delete(key);
  }

  clearProvider(providerId: string): void {
    for (const key of [...this.holds.keys()]) {
      if (key.startsWith(`${providerId}::`)) this.holds.delete(key);
    }
    for (const key of [...this.authFailures.keys()]) {
      if (key.startsWith(`${providerId}::`)) this.authFailures.delete(key);
    }
  }

  clearAll(): void {
    this.holds.clear();
    this.authFailures.clear();
  }

  snapshot(now = Date.now()): OrchestratorFailoverHold[] {
    const out: OrchestratorFailoverHold[] = [];
    for (const key of [...this.holds.keys()]) {
      const entry = this.activeEntry(key, now);
      if (!entry) continue;
      out.push({
        providerId: entry.providerId,
        model: entry.model,
        kind: entry.kind,
        until: Number.isFinite(entry.untilMs) ? new Date(entry.untilMs).toISOString() : null,
        reason: entry.reason,
      });
    }
    return out;
  }

  private activeEntry(key: string, now: number): HoldEntry | null {
    const entry = this.holds.get(key);
    if (!entry) return null;
    if (Number.isFinite(entry.untilMs) && entry.untilMs <= now) {
      this.holds.delete(key);
      return null;
    }
    return entry;
  }
}

export function effectiveWorkerModels(
  config: Pick<
    { providers: string[]; workerModels?: OrchestratorModelTarget[] },
    'providers' | 'workerModels'
  >,
): OrchestratorModelTarget[] {
  if (config.workerModels?.length) return config.workerModels;
  return config.providers.map((providerId) => ({ providerId }));
}

export function effectiveChatModels(
  config: Pick<
    {
      providers: string[];
      chatModel?: OrchestratorModelTarget;
      chatBackups?: OrchestratorModelTarget[];
    },
    'providers' | 'chatModel' | 'chatBackups'
  >,
): OrchestratorModelTarget[] {
  const out: OrchestratorModelTarget[] = [];
  const seen = new Set<string>();
  const add = (target: OrchestratorModelTarget) => {
    const key = targetKey(target.providerId, target.model) + `::${target.reasoningEffort ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(target);
  };
  if (config.chatModel) add(config.chatModel);
  for (const backup of config.chatBackups ?? []) add(backup);
  if (!out.length) {
    for (const providerId of config.providers) add({ providerId });
  }
  return out;
}
