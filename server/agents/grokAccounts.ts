import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { NativeAccount, NativeAccountsState } from '../../shared/nativeAccounts.js';
import type { ProviderLimits } from '../../shared/limits.js';
import { ACCOUNT_USAGE_MAX_AGE_MS, usageIsFresh } from './accountPolicy.js';
import { probeGrokCliUsage, type GrokCliProbe } from './grokCliUsage.js';

const MAX_AUTH = 64 * 1024;
const MAX_AGE = ACCOUNT_USAGE_MAX_AGE_MS;
export class GrokAccountError extends Error {
  readonly status = 400;
}
const validId = z.string().regex(/^grok_[a-f0-9]{32}$/);
const entrySchema = z
  .object({
    key: z.string().min(1).max(MAX_AUTH),
    email: z.string().email().max(320),
    user_id: z.string().optional(),
    principal_id: z.string().optional(),
    team_id: z.string().optional(),
    expires_at: z.string().optional(),
    auth_mode: z.string().optional(),
  })
  .passthrough();

/** Matches Grok Build OIDC issuer entries; JWT fields are display metadata, not authentication. */
export function parseGrokAuth(raw: string) {
  if (Buffer.byteLength(raw) > MAX_AUTH)
    throw new GrokAccountError('Grok credential file exceeds 64 KiB.');
  let input: Record<string, unknown>;
  try {
    input = z.record(z.string(), z.unknown()).parse(JSON.parse(raw));
  } catch {
    throw new GrokAccountError('Invalid Grok credential JSON.');
  }
  let matched: {
    id: string;
    identity: [string, string, string] | null;
    principal: string;
    origin: string;
    team: string;
    email: string;
    token: string;
    expiry: string | null;
    renewable: boolean;
    raw: string;
    fingerprint: string;
  } | null = null;
  let xaiEntryCount = 0;
  for (const origin of ['https://auth.x.ai', 'https://accounts.x.ai'])
    for (const [issuer, value] of Object.entries(input)) {
      let parsed: URL;
      try {
        // Grok 1.0.62 namespaces its issuer key by account: <issuer>::<account-id>.
        const parts = issuer.split('::');
        if (parts.length > 2 || (parts.length === 2 && !/^[A-Za-z0-9_-]+$/.test(parts[1]!)))
          continue;
        parsed = new URL(parts[0]!);
      } catch {
        continue;
      }
      if (parsed.origin !== origin || parsed.username || parsed.password) continue;
      const entry = entrySchema.safeParse(value);
      if (!entry.success) continue;
      const e = entry.data;
      if (e.auth_mode && !/oauth|oidc/i.test(e.auth_mode)) continue;
      xaiEntryCount++;
      if (matched) continue;
      let claims: Record<string, unknown> = {};
      try {
        claims = z
          .record(z.string(), z.unknown())
          .parse(JSON.parse(Buffer.from(e.key.split('.')[1] ?? '', 'base64url').toString()));
      } catch {
        /* Opaque access tokens are supported. */
      }
      const principal =
        e.user_id ||
        e.principal_id ||
        (typeof claims.principal_id === 'string' ? claims.principal_id : '') ||
        (typeof claims.sub === 'string' ? claims.sub : '');
      const team = e.team_id || (typeof claims.team_id === 'string' ? claims.team_id : '');
      const email = e.email.trim().toLowerCase();
      const id =
        'grok_' +
        createHash('sha256')
          .update(JSON.stringify([origin, principal || email, team]))
          .digest('hex')
          .slice(0, 32);
      const expiry =
        e.expires_at ||
        (typeof claims.exp === 'number' &&
        Number.isFinite(claims.exp) &&
        Math.abs(claims.exp) < 8e12
          ? new Date(claims.exp * 1000).toISOString()
          : null);
      const refreshToken = (e as Record<string, unknown>).refresh_token;
      matched = {
        id,
        identity: null,
        principal,
        origin,
        team,
        email,
        token: e.key,
        expiry,
        /** A refresh token the CLI can renew an expired access token with (PM-523). */
        renewable: typeof refreshToken === 'string' && refreshToken.length > 0,
        raw,
        fingerprint: createHash('sha256').update(raw).digest('hex'),
      };
    }
  if (matched) {
    return {
      id: matched.id,
      identity:
        matched.principal && xaiEntryCount === 1
          ? ([matched.origin, matched.principal, matched.team] as [string, string, string])
          : null,
      email: matched.email,
      token: matched.token,
      expiry: matched.expiry,
      renewable: matched.renewable,
      raw: matched.raw,
      fingerprint: matched.fingerprint,
    };
  }
  throw new GrokAccountError(
    'No supported Grok OIDC login found. Sign in with grok login or import its auth.json.',
  );
}

const windowSchema = z.object({
  label: z.string().max(80),
  windowMinutes: z.number().nonnegative(),
  usedPercent: z.number().min(0).max(100),
  resetsAt: z.string().nullable(),
});
const rowSchema = z.object({
  id: validId,
  name: z.string().max(160),
  email: z.string().email(),
  active: z.boolean(),
  plan: z.string().max(160).nullable(),
  usage: z.object({
    fiveHour: z.number().nullable(),
    weekly: z.number().nullable(),
    updatedAt: z.string().nullable(),
  }),
  limits: z
    .object({
      providerId: z.literal('grok'),
      source: z.string(),
      asOf: z.string(),
      windows: z.array(windowSchema),
    })
    .nullable()
    .optional(),
  usageStatus: z.enum(['fresh', 'stale', 'expired', 'unavailable', 'not_loaded']).optional(),
  autoSwitchEligible: z.boolean().optional(),
});
const emptyUsage = () => ({ fiveHour: null, weekly: null, updatedAt: null });
export function grokHome(home = os.homedir(), env: NodeJS.ProcessEnv = process.env) {
  const configured = env.GROK_HOME || env.GROK_CONFIG_DIR;
  return configured
    ? path.resolve(configured.replace(/^~(?=$|[/\\])/, home))
    : path.join(home, '.grok');
}
export class GrokAccounts {
  private readonly root: string;
  private readonly authFile: string;
  private busy = false;
  private lastRefresh = 0;
  private signedOut = false;
  private loginRefresh?: NonNullable<NativeAccountsState['loginRefresh']>;
  private quota = new Map<string, { fingerprint: string; account: NativeAccount }>();
  /** Credential fingerprints the CLI could not renew; re-saving the login changes it. */
  private readonly unrenewable = new Set<string>();
  private readonly cliProbe: GrokCliProbe | null;
  constructor(
    dataDir: string,
    home = grokHome(),
    private readonly request: typeof fetch = fetch,
    cliProbe?: GrokCliProbe | null,
  ) {
    this.root = path.join(dataDir, 'grok-accounts');
    this.authFile = path.join(home, 'auth.json');
    this.cliProbe =
      cliProbe === undefined ? (request === fetch ? probeGrokCliUsage : null) : cliProbe;
  }
  private read(file: string) {
    if (statSync(file).size > MAX_AUTH)
      throw new GrokAccountError('Grok credential file exceeds 64 KiB.');
    return readFileSync(file, 'utf8');
  }
  private current() {
    if (!existsSync(this.authFile)) return null;
    const raw = this.read(this.authFile);
    // Grok writes {} after logout or a rejected refresh token. This is signed-out state,
    // not evidence that the independently encrypted saved profiles are missing.
    let document: unknown;
    try {
      document = JSON.parse(raw);
    } catch {
      throw new GrokAccountError('Invalid Grok credential JSON.');
    }
    if (
      document &&
      typeof document === 'object' &&
      !Array.isArray(document) &&
      !Object.keys(document).length
    )
      return null;
    return parseGrokAuth(raw);
  }
  private atomic(file: string, data: string | Buffer) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = file + '.' + randomBytes(6).toString('hex') + '.tmp';
    try {
      writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  private key() {
    const file = path.join(this.root, 'encryption.key');
    if (!existsSync(file)) {
      if (existsSync(this.root) && readdirSync(this.root).some((x) => x.endsWith('.enc')))
        throw new GrokAccountError('Grok encryption key is missing. Restore it from backup.');
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      writeFileSync(file, randomBytes(32), { mode: 0o600, flag: 'wx' });
    }
    const key = readFileSync(file);
    if (key.length !== 32)
      throw new GrokAccountError('Invalid Grok encryption key. Restore it from backup.');
    return key;
  }
  private snapshot(raw: string, name?: string) {
    const auth = parseGrokAuth(raw);
    const rows = this.rows();
    const previous = rows.find((a) => a.id === auth.id);
    if (!previous && rows.length >= 200)
      throw new GrokAccountError('At most 200 Grok accounts can be saved.');
    if (name !== undefined && name.trim().length > 160)
      throw new GrokAccountError('Account name exceeds 160 characters.');
    this.writeEncrypted(path.join(this.root, auth.id + '.enc'), raw);
    const row: NativeAccount = {
      id: auth.id,
      email: auth.email,
      name: name?.trim() || previous?.name || auth.email,
      active: false,
      plan: null,
      usage: emptyUsage(),
      usageStatus: 'not_loaded',
      limits: null,
      // Left out of automatic switching stays left out when the login is re-saved (PM-531).
      ...(previous?.autoSwitchEligible === false ? { autoSwitchEligible: false } : {}),
    };
    // A saved account keeps its place in the owner's order (the active one is re-saved as the
    // CLI renews its tokens, PM-523); a new one goes last.
    this.saveRows(previous ? rows.map((a) => (a.id === row.id ? row : a)) : [...rows, row]);
    return row;
  }
  private writeEncrypted(file: string, raw: string) {
    const iv = randomBytes(12),
      cipher = createCipheriv('aes-256-gcm', this.key(), iv);
    const bytes = Buffer.concat([cipher.update(raw, 'utf8'), cipher.final()]);
    this.atomic(file, Buffer.concat([iv, cipher.getAuthTag(), bytes]));
  }
  private decrypt(id: string) {
    validId.parse(id);
    const file = path.join(this.root, id + '.enc');
    if (!existsSync(file) || !existsSync(path.join(this.root, 'encryption.key')))
      throw new GrokAccountError('Saved Grok credential or encryption key is missing.');
    const bytes = readFileSync(file);
    if (bytes.length < 28 || bytes.length > MAX_AUTH + 28)
      throw new GrokAccountError('Invalid saved Grok credential.');
    const cipher = createDecipheriv('aes-256-gcm', this.key(), bytes.subarray(0, 12));
    cipher.setAuthTag(bytes.subarray(12, 28));
    const raw = Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString();
    if (parseGrokAuth(raw).id !== id)
      throw new GrokAccountError('Saved Grok credential identity mismatch.');
    return raw;
  }
  private rows() {
    const file = path.join(this.root, 'registry.json');
    return existsSync(file)
      ? z
          .array(rowSchema)
          .max(200)
          .parse(JSON.parse(readFileSync(file, 'utf8')))
      : [];
  }
  private saveRows(rows: NativeAccount[]) {
    this.atomic(path.join(this.root, 'registry.json'), JSON.stringify(rows));
  }
  private account(auth: ReturnType<typeof parseGrokAuth>, saved?: NativeAccount): NativeAccount {
    const cached = this.quota.get(auth.id);
    const valid = cached?.fingerprint === auth.fingerprint ? cached.account : null;
    const expired =
      auth.expiry !== null &&
      (!Number.isFinite(Date.parse(auth.expiry)) || Date.parse(auth.expiry) <= Date.now());
    return {
      id: auth.id,
      name: saved?.name || auth.email,
      email: auth.email,
      active: false,
      plan: valid?.plan ?? null,
      usage: expired ? emptyUsage() : (valid?.usage ?? emptyUsage()),
      limits: expired ? null : (valid?.limits ?? null),
      usageStatus: expired
        ? 'expired'
        : valid?.usageStatus === 'fresh' && !usageIsFresh(valid.usage.updatedAt)
          ? 'stale'
          : (valid?.usageStatus ?? 'not_loaded'),
      ...(expired && auth.renewable ? { renewable: true } : {}),
      ...(!expired && valid?.usageNote ? { usageNote: valid.usageNote } : {}),
      ...(saved?.autoSwitchEligible === false ? { autoSwitchEligible: false } : {}),
    };
  }
  /**
   * Keeps the saved copy of the active account in step with the CLI (PM-523). Grok renews its
   * access and refresh tokens while an account is in use; the saved copy used to keep the tokens
   * from when it was saved, so a later `grok login` to another account replaced the newer ones
   * and left the saved account unusable.
   */
  private syncActive(current: ReturnType<typeof parseGrokAuth> | null) {
    const identity = current?.identity;
    if (!current || !identity) return;
    const row = this.rows().find((account) => account.id === current.id);
    if (!row) return;
    if (current.expiry !== null && !(Date.parse(current.expiry) > Date.now())) return;
    try {
      const saved = parseGrokAuth(this.decrypt(current.id));
      if (
        saved.raw === current.raw ||
        !saved.identity ||
        saved.identity.some((part, index) => part !== identity[index])
      )
        return;
      // A known older live token must not roll back a newer saved one.
      if (saved.expiry && current.expiry && Date.parse(current.expiry) < Date.parse(saved.expiry))
        return;
      if (this.current()?.fingerprint !== current.fingerprint) return;
      this.writeEncrypted(path.join(this.root, current.id + '.enc'), current.raw);
      if (this.signedOut || (saved.expiry !== null && Date.parse(saved.expiry) <= Date.now())) {
        this.loginRefresh = { id: randomBytes(12).toString('hex'), accountName: row.name };
      }
    } catch (error) {
      console.error('[grok-accounts] keeping the saved login current:', (error as Error).message);
    }
  }
  private recordLiveLogin(current: ReturnType<typeof parseGrokAuth> | null) {
    if (this.busy) return;
    if (current) this.syncActive(current);
    this.signedOut = current === null;
  }

  /** Observe external CLI sign-ins even when the settings panel is closed. */
  observeLogin(): void {
    if (this.busy) return;
    let current: ReturnType<typeof parseGrokAuth> | null;
    try {
      current = this.current();
    } catch {
      // A partial or unreadable auth file is neither a sign-out nor a new login.
      return;
    }
    this.recordLiveLogin(current);
  }

  state(refreshStale = false): NativeAccountsState {
    let current: ReturnType<typeof parseGrokAuth> | null = null;
    let authNote: string | undefined;
    try {
      current = this.current();
    } catch {
      authNote =
        'The live Grok login cannot be read. Saved profiles are still listed; restore the live login before switching.';
    }
    if (!authNote) this.recordLiveLogin(current);
    const rows = this.rows();
    const accounts = rows.map((row) => {
      try {
        const auth = current?.id === row.id ? current : parseGrokAuth(this.decrypt(row.id));
        return { ...this.account(auth, row), active: auth.id === current?.id };
      } catch {
        return {
          ...row,
          active: false,
          usage: emptyUsage(),
          limits: null,
          usageStatus: 'unavailable' as const,
        };
      }
    });
    const defaultAccount = current
      ? {
          ...this.account(
            current,
            rows.find((a) => a.id === current.id),
          ),
          active: true,
        }
      : null;
    if (refreshStale && !this.busy && Date.now() - this.lastRefresh >= MAX_AGE)
      void this.refresh().catch(() => undefined);
    if (!current && !authNote && rows.length)
      authNote =
        'Grok is signed out of its live login. Saved profiles have not been deleted. An expired saved login may require browser authorization again.';
    return {
      available: true,
      accounts,
      defaultAccount,
      ...(authNote ? { authNote } : {}),
      ...(this.loginRefresh ? { loginRefresh: this.loginRefresh } : {}),
    };
  }
  private async exclusive(fn: () => NativeAccountsState | Promise<NativeAccountsState>) {
    if (this.busy) throw new GrokAccountError('A Grok account operation is already running.');
    this.busy = true;
    try {
      return await fn();
    } finally {
      this.busy = false;
    }
  }
  saveCurrent(name?: string) {
    return this.exclusive(() => {
      const auth = this.current();
      if (!auth) throw new GrokAccountError('Sign in with grok login first.');
      this.snapshot(auth.raw, name);
      return this.state();
    });
  }
  import(raw: string, name?: string) {
    return this.exclusive(() => {
      this.snapshot(raw, name);
      return this.state();
    });
  }
  rename(id: string, name: string) {
    return this.exclusive(() => {
      validId.parse(id);
      const rows = this.rows(),
        row = rows.find((a) => a.id === id);
      if (!row) throw new GrokAccountError('Grok account not found.');
      row.name = z.string().trim().min(1).max(160).parse(name);
      this.saveRows(rows);
      return this.state();
    });
  }
  /** Includes or leaves out a saved account from automatic switching (PM-531). */
  setAutoSwitchEligible(id: string, eligible: boolean) {
    return this.exclusive(() => {
      validId.parse(id);
      const rows = this.rows(),
        row = rows.find((a) => a.id === id);
      if (!row) throw new GrokAccountError('Grok account not found.');
      if (eligible) delete row.autoSwitchEligible;
      else row.autoSwitchEligible = false;
      this.saveRows(rows);
      return this.state();
    });
  }
  remove(id: string) {
    return this.exclusive(() => {
      validId.parse(id);
      const rows = this.rows();
      if (!rows.some((a) => a.id === id)) throw new GrokAccountError('Grok account not found.');
      this.saveRows(rows.filter((a) => a.id !== id));
      rmSync(path.join(this.root, id + '.enc'), { force: true });
      this.quota.delete(id);
      return this.state();
    });
  }
  switch(id: string) {
    return this.exclusive(() => {
      validId.parse(id);
      const raw = this.decrypt(id),
        current = this.current();
      if (current?.id === id) return this.state();
      // Re-capture the CLI's refreshed token before replacing it. No logout/revocation.
      if (current) {
        this.syncActive(current);
        this.writeEncrypted(path.join(this.root, 'previous.enc'), current.raw);
      }
      // A concurrent external grok login must never be overwritten silently.
      if (this.current()?.fingerprint !== current?.fingerprint)
        throw new GrokAccountError('Grok login changed. Refresh accounts before switching.');
      try {
        this.atomic(this.authFile, raw);
        if (this.current()?.fingerprint !== parseGrokAuth(raw).fingerprint)
          throw new GrokAccountError('Verification failed.');
      } catch {
        if (current) this.atomic(this.authFile, current.raw);
        else rmSync(this.authFile, { force: true });
        throw new GrokAccountError('Grok account switch failed; previous login restored.');
      }
      this.lastRefresh = 0;
      return this.state();
    });
  }
  private async json(url: string, token: string) {
    const response = await this.request(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: {
        Authorization: 'Bearer ' + token,
        'x-xai-token-auth': 'xai-grok-cli',
        Accept: 'application/json',
        'User-Agent': 'ProjectManager',
      },
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new GrokAccountError(response.status === 401 ? 'expired' : 'unavailable');
    }
    if (!response.body) throw new GrokAccountError('unavailable');
    const reader = response.body.getReader();
    const parts: Buffer[] = [];
    let length = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > 1024 * 1024) throw new GrokAccountError('unavailable');
        parts.push(Buffer.from(value));
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    return JSON.parse(Buffer.concat(parts).toString()) as unknown;
  }
  private applyBilling(account: NativeAccount, rawBilling: unknown) {
    const billing = z
      .object({
        config: z.object({
          // Absent for accounts with no credit allowance (PM-525): the reply is still valid.
          creditUsagePercent: z.number().finite().min(0).max(100).optional(),
          onDemandCap: z.object({ val: z.number().finite().min(0) }).optional(),
          onDemandUsed: z.object({ val: z.number().finite().min(0) }).optional(),
          currentPeriod: z
            .object({ type: z.string().optional(), end: z.string().optional() })
            .optional(),
          billingPeriodEnd: z.string().optional(),
        }),
      })
      .parse(rawBilling);
    const asOf = new Date().toISOString();
    const period = billing.config.currentPeriod?.type ?? '';
    const labels: Record<string, string> = {
      USAGE_PERIOD_TYPE_WEEKLY: 'Weekly',
      USAGE_PERIOD_TYPE_MONTHLY: 'Monthly',
      USAGE_PERIOD_TYPE_DAILY: 'Daily',
    };
    const reset = billing.config.currentPeriod?.end ?? billing.config.billingPeriodEnd;
    const minutes =
      period === 'USAGE_PERIOD_TYPE_WEEKLY'
        ? 10080
        : period === 'USAGE_PERIOD_TYPE_DAILY'
          ? 1440
          : 0;
    // The credit percentage when Grok reports one; else spend against an on-demand cap;
    // else the account has no credit allowance to measure (PM-525).
    const cap = billing.config.onDemandCap?.val ?? 0;
    const usedPercent =
      billing.config.creditUsagePercent ??
      (cap > 0 ? Math.min(100, ((billing.config.onDemandUsed?.val ?? 0) / cap) * 100) : null);
    account.limits =
      usedPercent === null
        ? null
        : ({
            providerId: 'grok',
            source: 'Grok billing service',
            asOf,
            windows: [
              {
                label:
                  billing.config.creditUsagePercent === undefined
                    ? 'On-demand'
                    : (labels[period] ?? 'Credits'),
                windowMinutes: minutes,
                usedPercent,
                resetsAt:
                  reset && Number.isFinite(Date.parse(reset))
                    ? new Date(reset).toISOString()
                    : null,
              },
            ],
          } satisfies ProviderLimits);
    account.usage = {
      fiveHour: null,
      weekly: period === 'USAGE_PERIOD_TYPE_WEEKLY' ? usedPercent : null,
      updatedAt: asOf,
    };
    account.usageStatus = 'fresh';
    delete account.renewable;
    if (usedPercent === null)
      account.usageNote =
        'Grok reports no credit allowance for this account (no subscription or prepaid credits)';
  }
  private persistRenewed(
    original: ReturnType<typeof parseGrokAuth>,
    renewedRaw: string,
    isSaved: boolean,
    isCurrent: boolean,
  ): ReturnType<typeof parseGrokAuth> {
    const renewed = parseGrokAuth(renewedRaw);
    if (renewed.id !== original.id) return original;
    if (
      original.identity &&
      renewed.identity &&
      original.identity.some((part, index) => part !== renewed.identity![index])
    )
      return original;
    if (isSaved) {
      this.writeEncrypted(path.join(this.root, original.id + '.enc'), renewed.raw);
    }
    if (isCurrent) {
      try {
        if (this.current()?.fingerprint === original.fingerprint) {
          this.atomic(this.authFile, renewed.raw);
        }
      } catch {
        // Never overwrite an unreadable or changed live file.
      }
    }
    return renewed;
  }
  async refresh(onlyId?: string) {
    return this.exclusive(async () => {
      if (onlyId && onlyId !== 'default') validId.parse(onlyId);
      const current = this.current();
      const rows = this.rows();
      if (onlyId && onlyId !== 'default' && !rows.some((a) => a.id === onlyId))
        throw new GrokAccountError('Grok account not found.');
      const targets = new Map<string, ReturnType<typeof parseGrokAuth>>();
      if (current && (!onlyId || onlyId === 'default' || onlyId === current.id))
        targets.set(current.id, current);
      if (onlyId !== 'default')
        for (const row of rows)
          if (!onlyId || onlyId === row.id) {
            if (targets.has(row.id)) continue;
            try {
              targets.set(row.id, parseGrokAuth(this.decrypt(row.id)));
            } catch {
              this.quota.delete(row.id);
            }
          }
      for (const initialAuth of targets.values()) {
        let auth = initialAuth;
        const isSaved = rows.some((a) => a.id === auth.id);
        const isCurrent = current?.id === auth.id;
        const account = this.account(
          auth,
          rows.find((a) => a.id === auth.id),
        );
        account.usage = emptyUsage();
        account.limits = null;
        account.usageStatus = 'unavailable';
        delete account.usageNote;
        try {
          const isExpired =
            auth.expiry !== null &&
            (!Number.isFinite(Date.parse(auth.expiry)) || Date.parse(auth.expiry) <= Date.now());
          const renewViaCli = async () => {
            if (!auth.renewable || !this.cliProbe || this.unrenewable.has(auth.fingerprint))
              throw new GrokAccountError('expired');
            const probe = await this.cliProbe(auth.raw);
            if (probe.status === 'expired' && !probe.renewedRaw)
              this.unrenewable.add(auth.fingerprint);
            if (probe.renewedRaw) {
              try {
                auth = this.persistRenewed(auth, probe.renewedRaw, isSaved, isCurrent);
              } catch {
                // Keep original auth if renewed payload is malformed.
              }
            }
            if (probe.status === 'fresh' && probe.billing !== undefined) {
              this.applyBilling(account, probe.billing);
              if (probe.plan) account.plan = probe.plan;
              else {
                try {
                  const settings = z
                    .object({ subscription_tier_display: z.string().max(160) })
                    .parse(
                      await this.json('https://cli-chat-proxy.grok.com/v1/settings', auth.token),
                    );
                  account.plan = settings.subscription_tier_display;
                } catch {
                  /* Optional plan metadata. */
                }
              }
              return true;
            }
            if (auth.fingerprint !== initialAuth.fingerprint) {
              return false;
            }
            throw new GrokAccountError(probe.status === 'expired' ? 'expired' : 'unavailable');
          };
          let handledByCli = false;
          if (isExpired) {
            handledByCli = await renewViaCli();
          }
          if (!handledByCli) {
            try {
              const rawBilling = await this.json(
                'https://cli-chat-proxy.grok.com/v1/billing?format=credits',
                auth.token,
              );
              this.applyBilling(account, rawBilling);
            } catch (err) {
              if (
                err instanceof GrokAccountError &&
                err.message === 'expired' &&
                !isExpired &&
                auth.renewable &&
                this.cliProbe
              ) {
                const cliDone = await renewViaCli();
                if (!cliDone) {
                  const rawBilling = await this.json(
                    'https://cli-chat-proxy.grok.com/v1/billing?format=credits',
                    auth.token,
                  );
                  this.applyBilling(account, rawBilling);
                }
              } else {
                throw err;
              }
            }
            if (!account.plan) {
              try {
                const settings = z
                  .object({ subscription_tier_display: z.string().max(160) })
                  .parse(
                    await this.json('https://cli-chat-proxy.grok.com/v1/settings', auth.token),
                  );
                account.plan = settings.subscription_tier_display;
              } catch {
                /* Billing remains valid when optional plan metadata is unavailable. */
              }
            }
          }
        } catch (error) {
          account.usageStatus =
            error instanceof Error && error.message === 'expired' ? 'expired' : 'unavailable';
        }
        // External changes to this credential invalidate a pending response.
        const latest = this.current();
        if (isCurrent && latest?.fingerprint !== auth.fingerprint) continue;
        this.quota.set(auth.id, { fingerprint: auth.fingerprint, account });
      }
      if (!onlyId) this.lastRefresh = Date.now();
      return this.state();
    });
  }
}
