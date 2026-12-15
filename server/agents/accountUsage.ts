import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { ProviderLimits, UsageWindow } from '../../shared/limits.js';
import { windowLabel } from './limits.js';

export interface AccountUsageResult {
  status: 'fresh' | 'expired' | 'unavailable' | 'unsupported';
  limits: ProviderLimits | null;
  checkedAt: string;
  /** The business or team workspace name this login is in, when it is in one. */
  workspaceName?: string | null;
}

export function parseAccountLimits(result: unknown, now = Date.now()): ProviderLimits | null {
  if (!result || typeof result !== 'object') return null;
  const response = result as {
    rateLimits?: unknown;
    rateLimitsByLimitId?: Record<string, unknown>;
  };
  const bucket = response.rateLimitsByLimitId?.codex ?? response.rateLimits;
  if (!bucket || typeof bucket !== 'object') return null;
  const windows: UsageWindow[] = [];
  for (const key of ['primary', 'secondary'] as const) {
    const w = (bucket as Record<string, unknown>)[key] as Record<string, unknown> | null;
    if (w == null) continue;
    if (
      !w ||
      typeof w.usedPercent !== 'number' ||
      !Number.isFinite(w.usedPercent) ||
      w.usedPercent < 0 ||
      w.usedPercent > 100 ||
      typeof w.windowDurationMins !== 'number' ||
      !Number.isFinite(w.windowDurationMins) ||
      w.windowDurationMins <= 0
    )
      return null;
    if (
      w.resetsAt != null &&
      (typeof w.resetsAt !== 'number' ||
        !Number.isFinite(w.resetsAt) ||
        !Number.isFinite(new Date(w.resetsAt * 1000).getTime()))
    )
      return null;
    const reset =
      typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt)
        ? new Date(w.resetsAt * 1000)
        : null;
    windows.push({
      label: windowLabel(w.windowDurationMins),
      windowMinutes: w.windowDurationMins,
      usedPercent: w.usedPercent,
      resetsAt: reset && Number.isFinite(reset.getTime()) ? reset.toISOString() : null,
    });
  }
  return windows.length
    ? {
        providerId: 'codex',
        windows,
        asOf: new Date(now).toISOString(),
        source: 'Codex account service',
      }
    : null;
}

/**
 * The name of the team or business workspace a login belongs to. The login token only calls it
 * "Personal", so it comes from the account service. Null for a personal login or on any failure.
 */
export async function readCodexWorkspaceName(
  token: string,
  workspace: string,
): Promise<string | null> {
  try {
    const response = await fetch('https://chatgpt.com/backend-api/accounts/check/v4-2023-04-27', {
      headers: { Authorization: `Bearer ${token}`, 'ChatGPT-Account-Id': workspace },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const body = (await response.json()) as {
      accounts?: Record<string, { account?: { name?: unknown; structure?: unknown } } | undefined>;
    };
    const account = body.accounts?.[workspace]?.account;
    const name = typeof account?.name === 'string' ? account.name.trim() : '';
    return account?.structure === 'workspace' && name ? name.slice(0, 80) : null;
  } catch {
    return null;
  }
}

/** Read the same usage endpoint as Codex without giving a helper the refresh token. */
export async function readCodexAccountUsage(home: string): Promise<AccountUsageResult> {
  const checkedAt = new Date().toISOString();
  const result = (status: AccountUsageResult['status'], limits: ProviderLimits | null = null) => ({
    status,
    limits,
    checkedAt,
  });
  try {
    const auth = JSON.parse(readFileSync(path.join(home, 'auth.json'), 'utf8')) as {
      OPENAI_API_KEY?: string;
      tokens?: { access_token?: string; account_id?: string };
    };
    const token = auth.tokens?.access_token;
    const workspace = auth.tokens?.account_id;
    if (!token) return result(auth.OPENAI_API_KEY ? 'unsupported' : 'unavailable');
    if (!workspace) return result('unavailable');
    const response = await fetch('https://chatgpt.com/backend-api/wham/usage', {
      headers: { Authorization: `Bearer ${token}`, 'ChatGPT-Account-Id': workspace },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return result(response.status === 401 ? 'expired' : 'unavailable');
    }
    const body = (await response.json()) as {
      account_id?: string;
      rate_limit?: Record<
        string,
        {
          used_percent?: number;
          limit_window_seconds?: number;
          reset_at?: number;
        } | null
      >;
    };
    if (body.account_id != null && body.account_id !== workspace) return result('unavailable');
    const workspaceName = await readCodexWorkspaceName(token, workspace);
    const window = (key: string) => {
      const value = body.rate_limit?.[key];
      return (
        value && {
          usedPercent: value.used_percent,
          windowDurationMins: (value.limit_window_seconds ?? 0) / 60,
          resetsAt: value.reset_at,
        }
      );
    };
    const limits = parseAccountLimits({
      rateLimits: { primary: window('primary_window'), secondary: window('secondary_window') },
    });
    return { ...result(limits ? 'fresh' : 'unavailable', limits), workspaceName };
  } catch {
    return result('unavailable');
  }
}
