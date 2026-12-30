import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { NativeAntigravityAccounts } from './antigravityNative.js';
import { parseAgyUsageOutput } from './antigravityCliUsage.js';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pm-agy-native-'));
  dirs.push(root);
  let live: string | null = null;
  const store = {
    read: vi.fn(async () => live),
    write: vi.fn(async (raw: string) => {
      live = raw;
    }),
  };
  const service = new NativeAntigravityAccounts(
    path.join(root, 'data'),
    path.join(root, 'home'),
    store,
  );
  return {
    root,
    store,
    service,
    setLive: (raw: string) => {
      live = raw;
    },
  };
}
const credential = (email: string) =>
  JSON.stringify({
    token: {
      access_token: 'access-' + email,
      refresh_token: 'refresh-' + email,
      expiry: '2099-01-01T00:00:00Z',
    },
    id_token:
      'x.' + Buffer.from(JSON.stringify({ email, sub: email })).toString('base64url') + '.x',
  });
it('saves/imports encrypted profiles and switches both stores while retaining previous login', async () => {
  const { root, store, service, setLive } = setup();
  const a = credential('a@example.com'),
    b = credential('b@example.com');
  setLive(a);
  await service.saveCurrent();
  const imported = await service.import(b);
  const id = imported.accounts.find((x) => x.email === 'b@example.com')!.id;
  expect(
    readFileSync(path.join(root, 'data', 'antigravity-accounts', id + '.enc')).includes(
      Buffer.from('refresh-'),
    ),
  ).toBe(false);
  const state = await service.switch(id);
  expect(store.write).toHaveBeenCalledWith(b);
  expect(
    readFileSync(
      path.join(root, 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      'utf8',
    ),
  ).toBe(b);
  expect(state.accounts.find((x) => x.id === id)?.active).toBe(true);
  expect(existsSync(path.join(root, 'data', 'antigravity-accounts', 'previous.enc'))).toBe(true);
  expect(JSON.stringify(state)).not.toContain('access-');
});
it('does not replace the file mirror when keyring write fails', async () => {
  const { root, store, service, setLive } = setup();
  setLive(credential('a@example.com'));
  const state = await service.import(credential('b@example.com'));
  store.write.mockRejectedValueOnce(new Error('unavailable'));
  await expect(service.switch(state.accounts[0]!.id)).rejects.toThrow();
  expect(
    existsSync(path.join(root, 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token')),
  ).toBe(false);
});
it('fails invalid imports without saving profiles', async () => {
  const { service } = setup();
  await expect(service.import('{"token":{}}')).rejects.toThrow();
  expect((await service.state()).accounts).toEqual([]);
});
it('auto-detects default email without creating a saved profile', async () => {
  const { service, setLive } = setup();
  setLive(credential('default@example.com'));
  const state = await service.state();
  expect(state.defaultAccount).toMatchObject({ email: 'default@example.com', active: true });
  expect(state.accounts).toEqual([]);
});
it('reads id_token_email and repairs previously saved blank metadata without changing identity or nicknames', async () => {
  const { service, setLive } = setup();
  const doc = JSON.parse(credential('default@example.com'));
  delete doc.id_token;
  setLive(JSON.stringify(doc));
  const before = await service.saveCurrent();
  const id = before.defaultAccount!.id;
  doc.id_token_email = 'default@example.com';
  setLive(JSON.stringify(doc));
  const after = await service.state();
  expect(after.defaultAccount).toMatchObject({ id, email: 'default@example.com', active: true });
  expect(after.accounts[0]).toMatchObject({
    id,
    email: 'default@example.com',
    name: 'default@example.com',
  });
  await service.rename(id, 'Work');
  expect((await service.state()).defaultAccount?.name).toBe('Work');
});
it('uses current credential email when the saved matching row has missing metadata', async () => {
  const { service, setLive, root } = setup();
  const raw = credential('current@example.com');
  setLive(raw);
  await service.saveCurrent();
  const file = path.join(root, 'data', 'antigravity-accounts', 'registry.json');
  const rows = JSON.parse(readFileSync(file, 'utf8'));
  rows[0].email = '';
  writeFileSync(file, JSON.stringify(rows));
  const state = await service.state();
  expect(state.defaultAccount?.email).toBe('current@example.com');
  expect(state.accounts[0]?.email).toBe('current@example.com');
});
it('renames and removes saved profiles without changing the default login', async () => {
  const { service, setLive, store } = setup();
  setLive(credential('default@example.com'));
  const saved = await service.import(credential('saved@example.com'));
  const id = saved.accounts[0]!.id;
  expect((await service.rename(id, 'Work')).accounts[0]?.name).toBe('Work');
  const result = await service.remove(id);
  expect(result.accounts).toEqual([]);
  expect(result.defaultAccount?.email).toBe('default@example.com');
  expect(store.write).not.toHaveBeenCalled();
});
it('rolls back a switch when keyring verification returns different credentials', async () => {
  const { root, store, service, setLive } = setup();
  const a = credential('a@example.com'),
    b = credential('b@example.com');
  setLive(a);
  const imported = await service.import(b);
  store.read.mockResolvedValueOnce(a).mockResolvedValueOnce(a);
  await expect(service.switch(imported.accounts[0]!.id)).rejects.toThrow(
    'previous login preserved',
  );
  expect(await store.read()).toBe(a);
  expect(
    existsSync(path.join(root, 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token')),
  ).toBe(false);
});
it('refuses replacing a lost encryption key when saved profiles exist', async () => {
  const { root, service } = setup();
  await service.import(credential('a@example.com'));
  rmSync(path.join(root, 'data', 'antigravity-accounts', 'encryption.key'));
  await expect(service.import(credential('b@example.com'))).rejects.toThrow(
    'encryption key is missing',
  );
});
it('uses the selected credential token for quota and preserves missing quota as unavailable', async () => {
  const { root, store } = setup();
  const request = vi.fn(
    async (url: string | URL | Request, _init?: RequestInit) =>
      new Response(
        JSON.stringify(
          String(url).endsWith(':loadCodeAssist')
            ? { paidTier: { name: 'Pro' } }
            : {
                groups: [
                  {
                    buckets: [
                      { window: '5h', remainingFraction: 0.75, resetTime: '2099-01-01T00:00:00Z' },
                    ],
                  },
                ],
              },
        ),
        { status: 200 },
      ),
  );
  const service = new NativeAntigravityAccounts(
    path.join(root, 'data'),
    path.join(root, 'home'),
    store,
    request as typeof fetch,
  );
  await service.import(credential('a@example.com'));
  const result = await service.refresh();
  expect(result.accounts[0]?.usage).toMatchObject({ fiveHour: 25, weekly: null });
  expect(result.accounts[0]?.limits?.windows[0]).toMatchObject({
    usedPercent: 25,
    resetsAt: '2099-01-01T00:00:00.000Z',
  });
  expect(request.mock.calls[0]?.[1]?.headers).toMatchObject({
    Authorization: 'Bearer access-a@example.com',
  });
});
it('never replaces the live refreshed credential when selecting its already-active saved account', async () => {
  const { service, store, setLive } = setup();
  const initial = credential('a@example.com');
  setLive(initial);
  const saved = await service.saveCurrent();
  const changed = JSON.parse(initial);
  changed.token.access_token = 'fresh-access';
  setLive(JSON.stringify(changed));
  await service.switch(saved.accounts[0]!.id);
  expect(store.write).not.toHaveBeenCalled();
});
it('keeps an external login authoritative during an in-flight quota read and rejects concurrent mutations', async () => {
  const { root, store, setLive } = setup();
  setLive(credential('a@example.com'));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const request = vi.fn(async (url: string | URL | Request) => {
    await gate;
    return new Response(
      JSON.stringify(
        String(url).endsWith(':loadCodeAssist')
          ? { paidTier: { name: 'Pro' } }
          : { groups: [{ buckets: [{ window: '5h', remainingFraction: 0 }] }] },
      ),
    );
  });
  const service = new NativeAntigravityAccounts(
    path.join(root, 'data'),
    path.join(root, 'home'),
    store,
    request as typeof fetch,
  );
  const saved = await service.saveCurrent();
  const pending = service.refresh();
  await vi.waitFor(() => expect(request).toHaveBeenCalled());
  await expect(service.remove(saved.accounts[0]!.id)).rejects.toThrow('already running');
  setLive(credential('b@example.com'));
  release();
  const state = await pending;
  expect(state.defaultAccount?.email).toBe('b@example.com');
  expect(state.defaultAccount?.usage.fiveHour).toBeNull();
  expect(state.accounts[0]?.active).toBe(false);
  expect(store.write).not.toHaveBeenCalled();
});
it('invalidates cached quota on credential changes and does not resurrect disk usage after restart', async () => {
  const { root, store, setLive } = setup();
  const raw = credential('a@example.com');
  setLive(raw);
  const request = vi.fn(
    async (url: string | URL | Request) =>
      new Response(
        JSON.stringify(
          String(url).endsWith(':loadCodeAssist')
            ? { paidTier: { name: 'Pro' } }
            : { groups: [{ buckets: [{ window: '5h', remainingFraction: 0.2 }] }] },
        ),
      ),
  );
  const create = () =>
    new NativeAntigravityAccounts(
      path.join(root, 'data'),
      path.join(root, 'home'),
      store,
      request as typeof fetch,
    );
  const service = create();
  await service.saveCurrent();
  expect((await service.refresh()).defaultAccount?.usage.fiveHour).toBe(80);
  const updated = JSON.parse(raw);
  updated.token.access_token = 'new-token';
  setLive(JSON.stringify(updated));
  expect((await service.state()).defaultAccount?.usage.fiveHour).toBeNull();
  expect((await create().state()).accounts[0]?.usage.fiveHour).toBeNull();
});

it('adds another account by saving the login and clearing agy, then captures the next login', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pm-agy-add-'));
  dirs.push(root);
  let live: string | null = credential('a@example.com');
  const store = {
    read: vi.fn(async () => live),
    write: vi.fn(async (raw: string) => {
      live = raw;
    }),
    rollbackEmpty: vi.fn(async () => {
      live = null;
    }),
  };
  const service = new NativeAntigravityAccounts(
    path.join(root, 'data'),
    path.join(root, 'home'),
    store,
  );
  const state = await service.addAccount();
  expect(live).toBeNull();
  expect(state.accounts.map((a) => a.email)).toEqual(['a@example.com']);
  expect(state.defaultAccount).toBeNull();
  // The user signs in as someone else; the next read saves that login too.
  live = credential('b@example.com');
  const after = await service.state();
  expect(after.accounts.map((a) => a.email).sort()).toEqual(['a@example.com', 'b@example.com']);
  // Only the first login after the add is captured.
  live = credential('c@example.com');
  expect((await service.state()).accounts).toHaveLength(2);
});

it('restores the login when clearing agy fails, and refuses with nothing signed in', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pm-agy-add-'));
  dirs.push(root);
  let live: string | null = credential('a@example.com');
  const store = {
    read: vi.fn(async () => live),
    write: vi.fn(async (raw: string) => {
      live = raw;
    }),
    rollbackEmpty: vi.fn(async () => {
      throw new Error('denied');
    }),
  };
  const service = new NativeAntigravityAccounts(
    path.join(root, 'data'),
    path.join(root, 'home'),
    store,
  );
  await expect(service.addAccount()).rejects.toThrow(/nothing was changed/);
  expect(live).toBe(credential('a@example.com'));
  live = null;
  await expect(service.addAccount()).rejects.toThrow(/Not signed in/);
});

it('keeps a saved snapshot current when agy renews its token', async () => {
  const { service, setLive } = setup();
  const older = JSON.parse(credential('a@example.com'));
  older.token.expiry = '2098-01-01T00:00:00Z';
  setLive(JSON.stringify(older));
  await service.saveCurrent();
  setLive(credential('a@example.com'));
  await service.state();
  setLive(null as unknown as string);
  const saved = await service.state();
  expect(saved.accounts).toHaveLength(1);
  expect(saved.accounts[0]!.usageStatus).not.toBe('expired');
});

it('renews an expired saved Antigravity account via isolated CLI usage probe and persists the fresh token', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pm-agy-cli-renew-'));
  dirs.push(root);
  const activeRaw = credential('active@example.com');
  const expiredDoc = JSON.parse(credential('saved@example.com'));
  expiredDoc.token.expiry = '2020-01-01T00:00:00Z';
  const expiredSavedRaw = JSON.stringify(expiredDoc);
  const renewedSavedRaw = credential('saved@example.com');

  let live: string | null = activeRaw;
  const store = {
    read: vi.fn(async () => live),
    write: vi.fn(async (raw: string) => {
      live = raw;
    }),
  };
  const cliUsage = vi.fn(async (raw: string) => {
    const isSaved = raw.includes('saved@example.com');
    const nowIso = new Date().toISOString();
    return {
      status: 'fresh' as const,
      ...(isSaved ? { renewedRaw: renewedSavedRaw } : {}),
      usage: { fiveHour: isSaved ? 35 : 10, weekly: isSaved ? 60 : 20, updatedAt: nowIso },
      limits: {
        providerId: 'antigravity',
        source: 'Antigravity CLI',
        asOf: nowIso,
        windows: [
          {
            label: '5-hour',
            windowMinutes: 300,
            usedPercent: isSaved ? 35 : 10,
            resetsAt: '2099-01-01T00:00:00.000Z',
          },
        ],
      },
    };
  });

  const service = new NativeAntigravityAccounts(
    path.join(root, 'data'),
    path.join(root, 'home'),
    store,
    fetch,
    cliUsage,
  );
  const imported = await service.import(expiredSavedRaw, 'Secondary');
  const savedId = imported.accounts[0]!.id;
  // Before refresh, expired token with refresh_token is marked renewable.
  expect(imported.accounts[0]).toMatchObject({ usageStatus: 'expired', renewable: true });

  const refreshed = await service.refresh();
  const saved = refreshed.accounts.find((a) => a.id === savedId)!;
  expect(cliUsage).toHaveBeenCalledTimes(2);
  expect(saved.usageStatus).toBe('fresh');
  expect(saved.renewable).toBeUndefined();
  expect(saved.usage).toMatchObject({ fiveHour: 35, weekly: 60 });
  // Active store was not overwritten while refreshing the inactive saved account.
  expect(live).toBe(activeRaw);
  // Switching to the saved account writes the renewed token, not the expired one.
  await service.switch(savedId);
  expect(store.write).toHaveBeenCalledWith(renewedSavedRaw);
});

it('parses agy usage --json output and skips disabled buckets', () => {
  const sample = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini',
            buckets: [
              {
                id: 'gemini-5h',
                window: '5h',
                remaining_fraction: 0.7,
                reset_time: '2099-01-01T00:00:00Z',
              },
              {
                id: 'gemini-weekly',
                window: 'weekly',
                remaining_fraction: 0.4,
                reset_time: '2099-01-07T00:00:00Z',
              },
              {
                id: 'disabled-bucket',
                window: '5h',
                remaining_fraction: 0,
                disabled: true,
              },
            ],
          },
        ],
      },
    },
  });
  const parsed = parseAgyUsageOutput(sample, Date.UTC(2026, 11, 13));
  expect(parsed?.usage).toMatchObject({ fiveHour: 30, weekly: 60 });
  expect(parsed?.limits?.windows).toHaveLength(2);
  expect(parsed?.limits?.windows[0]).toMatchObject({
    label: '5-hour',
    windowMinutes: 300,
    usedPercent: 30,
    resetsAt: '2099-01-01T00:00:00.000Z',
  });
});

it('puts the saved login back into the unified entry agy reads first, and builds one when none is saved', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pm-agy-unified-'));
  dirs.push(root);
  let plain: string | null = null;
  let unified: string | null = null;
  const uni = (email: string) =>
    JSON.stringify({
      token: {
        access_token: 'u-' + email,
        refresh_token: 'ur-' + email,
        expiry: '2099-01-01T00:00:00Z',
      },
      id_token_email: email,
      unified: true,
    });
  const store = {
    read: async () => plain,
    write: async (raw: string) => {
      plain = raw;
    },
    readUnified: async () => unified,
    writeUnified: async (raw: string) => {
      unified = raw;
    },
    clearUnified: async () => {
      unified = null;
    },
  };
  const service = new NativeAntigravityAccounts(
    path.join(root, 'data'),
    path.join(root, 'home'),
    store,
  );
  const a = credential('a@example.com'),
    b = credential('b@example.com');
  plain = a;
  unified = uni('a@example.com');
  await service.saveCurrent();
  const bId = (await service.import(b)).accounts.find((x) => x.email === 'b@example.com')!.id;
  const aId = (await service.state()).accounts.find((x) => x.email === 'a@example.com')!.id;
  // b has no unified copy yet: one is built from its plain login, never left as a's.
  await service.switch(bId);
  expect(plain).toBe(b);
  expect(JSON.parse(unified!)).toMatchObject({ unified: true, id_token_email: 'b@example.com' });
  // Switching back restores a's own unified entry.
  await service.switch(aId);
  expect(plain).toBe(a);
  expect(unified).toBe(uni('a@example.com'));
  // Plain login already right but unified still another login's: repaired.
  unified = uni('b@example.com');
  await service.switch(aId);
  expect(unified).toBe(uni('a@example.com'));
});

it('reads only the Gemini group of agy usage, not the Claude and GPT one', () => {
  const bucket = (id: string, window: string, remaining: number, reset?: string) => ({
    id,
    window,
    remaining_fraction: remaining,
    ...(reset ? { reset_time: reset } : {}),
  });
  const output = (groups: unknown[]) =>
    JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups } } });
  const gemini = {
    name: 'Gemini Models',
    buckets: [
      bucket('g-weekly', 'weekly', 0.8, '2099-01-05T00:00:00Z'),
      bucket('g-5h', '5h', 0.9, '2099-01-01T00:00:00Z'),
    ],
  };
  const other = {
    name: 'Claude and GPT models',
    buckets: [bucket('t-weekly', 'weekly', 0.5, '2099-01-09T00:00:00Z')],
  };
  const parsed = parseAgyUsageOutput(output([gemini, other]), Date.UTC(2026, 11, 13));
  expect(parsed?.usage).toMatchObject({ fiveHour: 10, weekly: 20 });
  expect(parsed?.limits?.windows.map((w) => [w.label, Math.round(w.usedPercent)])).toEqual([
    ['Weekly', 20],
    ['5-hour', 10],
  ]);
  // No Gemini group reported: fall back to what agy did report.
  expect(parseAgyUsageOutput(output([other]), Date.UTC(2026, 11, 13))?.usage.weekly).toBe(50);
});

it('updates the stale unified keyring entry when refreshing the active account and reports refreshing state', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pm-agy-uni-renew-'));
  dirs.push(root);
  const expiredDoc = JSON.parse(credential('active@example.com'));
  expiredDoc.token.expiry = '2020-01-01T00:00:00Z';
  let plain: string | null = JSON.stringify(expiredDoc);
  let unified: string | null = JSON.stringify({
    token: { access_token: 'old-u', refresh_token: 'r', expiry: '2020-01-01T00:00:00Z' },
    unified: true,
    id_token_email: 'active@example.com',
  });
  const renewed = credential('active@example.com');
  const writeUnified = vi.fn(async (raw: string) => {
    unified = raw;
  });
  const store = {
    read: vi.fn(async () => plain),
    write: vi.fn(async (raw: string) => {
      plain = raw;
    }),
    readUnified: vi.fn(async () => unified),
    writeUnified,
  };
  let releaseProbe!: () => void;
  const cliUsage = vi.fn(
    () =>
      new Promise<{
        status: 'fresh';
        renewedRaw: string;
        usage: { fiveHour: number; weekly: number; updatedAt: string };
      }>((resolve) => {
        releaseProbe = () =>
          resolve({
            status: 'fresh',
            renewedRaw: renewed,
            usage: { fiveHour: 12, weekly: 25, updatedAt: new Date().toISOString() },
          });
      }),
  );
  const service = new NativeAntigravityAccounts(
    path.join(root, 'data'),
    path.join(root, 'home'),
    store,
    fetch,
    cliUsage,
  );
  await service.saveCurrent();

  // state(true) starts a background refresh and reports refreshing immediately.
  const first = await service.state(true);
  expect(first.refreshing).toBe(true);
  await vi.waitFor(() => expect(cliUsage).toHaveBeenCalledTimes(1));
  releaseProbe();
  await vi.waitFor(async () => expect((await service.state()).refreshing).toBeUndefined());

  expect(writeUnified).toHaveBeenCalledTimes(1);
  expect(Date.parse(JSON.parse(unified!).token.expiry)).toBeGreaterThan(Date.now());
  const after = await service.state();
  expect(after.accounts[0]?.usageStatus).toBe('fresh');
});

it('stops marking an expired login as renewable after agy confirms the refresh token failed', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pm-agy-revoked-'));
  dirs.push(root);
  const expiredDoc = JSON.parse(credential('revoked@example.com'));
  expiredDoc.token.expiry = '2020-01-01T00:00:00Z';
  const expiredRaw = JSON.stringify(expiredDoc);
  const store = {
    read: vi.fn(async () => expiredRaw),
    write: vi.fn(async () => undefined),
  };
  const service = new NativeAntigravityAccounts(
    path.join(root, 'data'),
    path.join(root, 'home'),
    store,
    fetch,
    vi.fn(async () => ({ status: 'expired' as const })),
  );
  const saved = await service.saveCurrent();
  expect(saved.accounts[0]).toMatchObject({ usageStatus: 'expired', renewable: true });
  const refreshed = await service.refresh();
  expect(refreshed.accounts[0]?.usageStatus).toBe('expired');
  expect(refreshed.accounts[0]?.renewable).toBeUndefined();
});
