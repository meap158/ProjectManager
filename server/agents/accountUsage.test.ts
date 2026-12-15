import { expect, it, vi } from 'vitest';
import { parseAccountLimits, readCodexAccountUsage } from './accountUsage.js';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

it('parses current account windows and never turns missing or malformed data into zero usage', () => {
  const now = Date.parse('2026-10-18T00:00:00Z');
  expect(parseAccountLimits({ rateLimits: { primary: null } }, now)).toBeNull();
  expect(parseAccountLimits({ rateLimits: { primary: { usedPercent: 25 } } }, now)).toBeNull();
  const response = {
    rateLimitsByLimitId: {
      codex: {
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1792300000 },
        secondary: { usedPercent: 70, windowDurationMins: 10080 },
      },
    },
  };
  expect(parseAccountLimits(response, now)?.windows.map((w) => w.usedPercent)).toEqual([25, 70]);
  expect(parseAccountLimits(response, now)?.asOf).toBe('2026-10-18T00:00:00.000Z');
  for (const resetsAt of ['tomorrow', NaN, Infinity, 1e100]) {
    expect(
      parseAccountLimits(
        { rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300, resetsAt } } },
        now,
      ),
    ).toBeNull();
  }
  for (const usedPercent of [-1, 101, NaN, Infinity]) {
    expect(
      parseAccountLimits(
        {
          rateLimits: {
            primary: { usedPercent, windowDurationMins: 300 },
            secondary: response.rateLimitsByLimitId.codex.secondary,
          },
        },
        now,
      ),
    ).toBeNull();
  }
  expect(
    parseAccountLimits(
      {
        rateLimits: {
          primary: response.rateLimitsByLimitId.codex.primary,
          secondary: { usedPercent: 100 },
        },
      },
      now,
    ),
  ).toBeNull();
});

it('reads workspace quota without using or changing the refresh token', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pm-usage-'));
  const file = path.join(home, 'auth.json');
  const auth = JSON.stringify({
    tokens: { account_id: 'team', access_token: 'access', refresh_token: 'never-send' },
  });
  const usage = {
    rate_limit: { primary_window: { used_percent: 42, limit_window_seconds: 18000 } },
  };
  const request = vi.spyOn(globalThis, 'fetch');
  try {
    writeFileSync(file, auth);
    request.mockResolvedValueOnce(Response.json({ ...usage, account_id: 'team' }));
    request.mockResolvedValueOnce(
      Response.json({ accounts: { team: { account: { name: 'Acme', structure: 'workspace' } } } }),
    );
    const result = await readCodexAccountUsage(home);
    expect(result.status).toBe('fresh');
    expect(result.limits?.windows[0]?.usedPercent).toBe(42);
    expect(result.workspaceName).toBe('Acme');
    expect(request).toHaveBeenCalledWith(
      'https://chatgpt.com/backend-api/wham/usage',
      expect.objectContaining({
        headers: { Authorization: 'Bearer access', 'ChatGPT-Account-Id': 'team' },
        redirect: 'error',
      }),
    );
    request.mockResolvedValueOnce(Response.json({ ...usage, account_id: 'personal' }));
    expect((await readCodexAccountUsage(home)).status).toBe('unavailable');
    request.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect((await readCodexAccountUsage(home)).status).toBe('expired');
    expect(request).toHaveBeenCalledTimes(4);
    expect(readFileSync(file, 'utf8')).toBe(auth);
  } finally {
    request.mockRestore();
    rmSync(home, { recursive: true, force: true });
  }
});

it('reads a team workspace name from the account service, and nothing for a personal login', async () => {
  const reply = (accounts: unknown) =>
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ accounts })));
  reply({
    ws1: { account: { name: ' Gearinc ', structure: 'workspace' } },
    me: { account: { name: null, structure: 'personal' } },
  });
  const { readCodexWorkspaceName } = await import('./accountUsage.js');
  expect(await readCodexWorkspaceName('t', 'ws1')).toBe('Gearinc');
  expect(await readCodexWorkspaceName('t', 'me')).toBeNull();
  expect(await readCodexWorkspaceName('t', 'missing')).toBeNull();
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('no', { status: 500 }));
  expect(await readCodexWorkspaceName('t', 'ws1')).toBeNull();
  vi.restoreAllMocks();
});
