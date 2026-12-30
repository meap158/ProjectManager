import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  rmSync,
  readdirSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { usageIsFresh } from './accountPolicy.js';
import { probeAntigravityCliUsage, type AntigravityCliProbe } from './antigravityCliUsage.js';
import type { UsageWindow } from '../../shared/limits.js';
import type {
  AntigravityAccount,
  AntigravityAccountsState,
} from '../../shared/antigravityAccounts.js';

const credentialSchema = z
  .object({
    token: z
      .object({
        access_token: z.string().optional(),
        refresh_token: z.string().optional(),
        expiry: z.string().optional(),
      })
      .passthrough(),
    id_token: z.string().optional(),
    id_token_email: z.string().max(320).optional(),
  })
  .passthrough()
  .refine((c) => c.token.access_token || c.token.refresh_token);
export function parseAgyCredential(raw: string) {
  if (Buffer.byteLength(raw) > 64 * 1024) throw new Error('Credential file is too large.');
  return credentialSchema.parse(JSON.parse(raw));
}
function identity(raw: string) {
  const c = parseAgyCredential(raw);
  let claims: { sub?: string; email?: string } = {};
  try {
    claims = JSON.parse(Buffer.from(c.id_token?.split('.')[1] ?? '', 'base64url').toString());
  } catch {
    /* Metadata may be absent. */
  }
  const key =
    typeof claims.sub === 'string' ? claims.sub : c.token.refresh_token || c.token.access_token!;
  return {
    id: 'acct_' + createHash('sha256').update(key).digest('hex').slice(0, 24),
    email: z.string().email().safeParse(c.id_token_email).success
      ? c.id_token_email!
      : typeof claims.email === 'string'
        ? claims.email
        : '',
  };
}
export interface AgyStore {
  read(): Promise<string | null>;
  write(raw: string): Promise<void>;
  rollbackEmpty?(): Promise<void>;
  /** The "-unified" entry agy reads first. Absent in stores that only know the plain entry. */
  readUnified?(): Promise<string | null>;
  writeUnified?(raw: string): Promise<void>;
  clearUnified?(): Promise<void>;
}
async function credentialBridge(
  operation: 'read' | 'write' | 'rollback-empty',
  raw?: string,
  target?: 'unified',
): Promise<string | null> {
  if (process.platform !== 'win32')
    throw new Error('Native Antigravity credential switching currently requires Windows.');
  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        path.resolve('scripts/antigravity-credential.ps1'),
      ],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] },
    );
    let output = '';
    let settled = false;
    const done = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      if (error) reject(error);
      else {
        try {
          resolve((JSON.parse(output) as { raw?: string }).raw ?? null);
        } catch {
          reject(new Error('Invalid credential store response.'));
        }
      }
    };
    const timer = setTimeout(() => done(new Error('Credential store timed out.')), 15000);
    child.stdout.on('data', (b) => {
      output += b.toString();
      if (output.length > 128 * 1024) done(new Error('Credential store response too large.'));
    });
    child.on('error', () => done(new Error('Credential store unavailable.')));
    child.stdin.on('error', () => done(new Error('Credential store unavailable.')));
    child.on('close', (code) =>
      done(code === 0 ? undefined : new Error('Credential store unavailable.')),
    );
    child.stdin.end(JSON.stringify({ operation, raw, target }));
  });
}
export class NativeAntigravityAccounts {
  private busy = false;
  private lastRefresh = 0;
  private readonly quota = new Map<string, { owner: string; account: AntigravityAccount }>();
  private owner(raw: string) {
    return createHash('sha256').update(raw).digest('hex');
  }
  private readonly root: string;
  private readonly tokenFile: string;
  private readonly cliUsage: AntigravityCliProbe | null;
  constructor(
    dataDir: string,
    private readonly home = os.homedir(),
    private readonly store: AgyStore = {
      read: () => credentialBridge('read'),
      write: async (raw) => {
        await credentialBridge('write', raw);
      },
      rollbackEmpty: async () => {
        await credentialBridge('rollback-empty');
      },
      readUnified: () => credentialBridge('read', undefined, 'unified'),
      writeUnified: async (raw) => {
        await credentialBridge('write', raw, 'unified');
      },
      clearUnified: async () => {
        await credentialBridge('rollback-empty', undefined, 'unified');
      },
    },
    private readonly request: typeof fetch = fetch,
    cliUsage?: AntigravityCliProbe | null,
  ) {
    this.root = path.join(dataDir, 'antigravity-accounts');
    this.tokenFile = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    this.cliUsage =
      cliUsage === undefined ? (request === fetch ? probeAntigravityCliUsage : null) : cliUsage;
  }
  private atomic(file: string, raw: string | Buffer) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = file + '.tmp';
    writeFileSync(tmp, raw, { mode: 0o600 });
    renameSync(tmp, file);
  }
  private key() {
    const file = path.join(this.root, 'encryption.key');
    if (!existsSync(file)) {
      if (existsSync(this.root) && readdirSync(this.root).some((name) => name.endsWith('.enc')))
        throw new Error('Saved account encryption key is missing; restore it from backup.');
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      writeFileSync(file, randomBytes(32), { mode: 0o600, flag: 'wx' });
    }
    return readFileSync(file);
  }
  private registry(): AntigravityAccount[] {
    const file = path.join(this.root, 'registry.json');
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as AntigravityAccount[]) : [];
  }
  private saveRegistry(rows: AntigravityAccount[]) {
    this.atomic(path.join(this.root, 'registry.json'), JSON.stringify(rows));
  }
  private encrypt(raw: string) {
    const iv = randomBytes(12),
      cipher = createCipheriv('aes-256-gcm', this.key(), iv);
    const data = Buffer.concat([cipher.update(raw, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]);
  }
  private snapshot(raw: string, name?: string) {
    const meta = identity(raw);
    const file = path.join(this.root, meta.id + '.enc');
    this.atomic(file, this.encrypt(raw));
    const rows = this.registry();
    const existing = rows.find((a) => a.id === meta.id);
    if (existing) {
      existing.email = meta.email;
      if (name?.trim()) existing.name = name.trim();
    } else
      rows.push({
        ...meta,
        name: name?.trim() || meta.email || 'Antigravity account',
        active: false,
        plan: null,
        usage: { fiveHour: null, weekly: null, updatedAt: null },
      });
    this.saveRegistry(rows);
    return meta.id;
  }
  private decrypt(id: string) {
    if (!/^acct_[a-f0-9]{24}$/.test(id)) throw new Error('Account not found.');
    if (!existsSync(path.join(this.root, 'encryption.key')))
      throw new Error('Saved account encryption key is missing; restore it from backup.');
    const bytes = readFileSync(path.join(this.root, id + '.enc'));
    const decipher = createDecipheriv('aes-256-gcm', this.key(), bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
  }
  private unifiedFile(id: string) {
    return path.join(this.root, id + '.unified.enc');
  }
  private loadUnified(id: string): string | null {
    try {
      const file = this.unifiedFile(id);
      if (!/^acct_[a-f0-9]{24}$/.test(id) || !existsSync(file)) return null;
      const bytes = readFileSync(file);
      const decipher = createDecipheriv('aes-256-gcm', this.key(), bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString(
        'utf8',
      );
    } catch {
      return null;
    }
  }
  /** A unified entry for a login that has none saved: the plain login in the unified shape. */
  private synthUnified(raw: string) {
    const c = parseAgyCredential(raw) as Record<string, unknown> & {
      token: Record<string, unknown>;
    };
    return JSON.stringify({
      token: {
        access_token: c.token.access_token,
        token_type: c.token.token_type ?? 'Bearer',
        refresh_token: c.token.refresh_token,
        expiry: c.token.expiry,
      },
      auth_method: c.auth_method ?? 'consumer',
      unified: true,
      id_token_email: c.id_token_email ?? identity(raw).email,
      ...(typeof c.writer_id === 'string' ? { writer_id: c.writer_id } : {}),
    });
  }
  private lastUnifiedCapture = new Map<string, number>();
  /**
   * agy reads the "-unified" Credential Manager entry before the plain one, so a switch that only
   * writes the plain entry leaves agy (and its /usage) on the previous login. Keep a copy of the
   * unified entry next to each saved login, taken while that login is the live one, and put it back
   * on switch. Matched by email because the unified token is not the plain one. Best effort.
   */
  private async captureUnified(raw: string, force = false) {
    if (!this.store.readUnified) return;
    try {
      const meta = identity(raw);
      const last = this.lastUnifiedCapture.get(meta.id) ?? 0;
      if (!force && Date.now() - last < 5 * 60_000 && existsSync(this.unifiedFile(meta.id))) return;
      this.lastUnifiedCapture.set(meta.id, Date.now());
      if (!this.registry().some((a) => a.id === meta.id)) return;
      const unified = await this.store.readUnified();
      if (!unified || !meta.email) return;
      const parsed = parseAgyCredential(unified);
      if (parsed.id_token_email?.toLowerCase() !== meta.email.toLowerCase()) return;
      if (this.loadUnified(meta.id) === unified) return;
      this.atomic(this.unifiedFile(meta.id), this.encrypt(unified));
    } catch {
      // Housekeeping only.
    }
  }
  private async current() {
    const keyring = await this.store.read();
    if (keyring) {
      parseAgyCredential(keyring);
      return keyring;
    }
    return existsSync(this.tokenFile) ? readFileSync(this.tokenFile, 'utf8') : null;
  }
  private accountView(raw: string, saved?: AntigravityAccount): AntigravityAccount {
    const meta = identity(raw);
    const cached = this.quota.get(meta.id);
    const report = cached?.owner === this.owner(raw) ? cached.account : null;
    const parsed = parseAgyCredential(raw);
    const expiry = parsed.token.expiry;
    const renewable =
      typeof parsed.token.refresh_token === 'string' && parsed.token.refresh_token.length > 0;
    const expired =
      !expiry || !Number.isFinite(Date.parse(expiry)) || Date.parse(expiry) <= Date.now();
    const confirmedRevoked = report?.usageStatus === 'expired' && !report.renewable;
    const generic =
      !saved ||
      saved.name === 'Antigravity account' ||
      saved.name === 'Default Antigravity account';
    return {
      ...meta,
      name: generic ? meta.email || 'Antigravity account' : saved!.name,
      active: false,
      plan: report?.plan ?? saved?.plan ?? null,
      usage: expired
        ? { fiveHour: null, weekly: null, updatedAt: null }
        : (report?.usage ?? { fiveHour: null, weekly: null, updatedAt: null }),
      limits: expired ? null : (report?.limits ?? null),
      usageStatus: expired
        ? 'expired'
        : report?.usageStatus === 'fresh' && !usageIsFresh(report.usage.updatedAt)
          ? 'stale'
          : (report?.usageStatus ?? 'not_loaded'),
      ...(expired && renewable && !confirmedRevoked ? { renewable: true } : {}),
      ...(!expired && report?.usageNote ? { usageNote: report.usageNote } : {}),
    };
  }
  private get pendingFile() {
    return path.join(this.root, 'pending-add');
  }
  /**
   * Keeps saved snapshots current without ever adding an account on its own. agy renews its access
   * token in place, so a snapshot taken earlier goes stale; copying the live login over its own
   * snapshot (newer expiry only) means a later sign-out cannot strand it. After "Add another
   * account" the next login agy signs in with is saved as well. Best effort: never throws.
   */
  private syncLive(raw: string) {
    try {
      const meta = identity(raw);
      const rows = this.registry();
      const row = rows.find((a) => a.id === meta.id);
      if (row) {
        let stale = true;
        try {
          const saved = parseAgyCredential(this.decrypt(meta.id)).token.expiry;
          const live = parseAgyCredential(raw).token.expiry;
          stale = !saved || Date.parse(live ?? '') > Date.parse(saved);
        } catch {
          // An unreadable snapshot is replaced by the live login.
        }
        if (stale) this.snapshot(raw);
      } else if (existsSync(this.pendingFile)) {
        this.snapshot(raw);
        rmSync(this.pendingFile, { force: true });
      }
    } catch {
      // Housekeeping only.
    }
  }
  async state(refreshStale = false): Promise<AntigravityAccountsState> {
    const raw = await this.current();
    const active = raw ? identity(raw).id : null;
    if (raw && !this.busy) {
      this.syncLive(raw);
      await this.captureUnified(raw);
    }
    const saved = this.registry();
    const accounts = saved.map((row) => {
      try {
        const credential = row.id === active && raw ? raw : this.decrypt(row.id);
        if (identity(credential).id !== row.id) throw new Error('Saved account identity mismatch.');
        return { ...this.accountView(credential, row), active: row.id === active };
      } catch {
        return {
          ...row,
          active: false,
          limits: null,
          usage: { fiveHour: null, weekly: null, updatedAt: null },
          usageStatus: 'unavailable' as const,
        };
      }
    });
    let triggeredRefresh = false;
    if (refreshStale && !this.busy && !usageIsFresh(new Date(this.lastRefresh).toISOString())) {
      this.lastRefresh = Date.now();
      triggeredRefresh = true;
      void this.refresh().catch(() => undefined);
    }
    return {
      available: true,
      accounts,
      defaultAccount: raw
        ? {
            ...this.accountView(
              raw,
              saved.find((a) => a.id === active),
            ),
            active: true,
          }
        : null,
      ...(this.busy || triggeredRefresh ? { refreshing: true } : {}),
    };
  }
  private async exclusive(fn: () => Promise<AntigravityAccountsState>) {
    if (this.busy) throw new Error('An Antigravity account operation is already running.');
    this.busy = true;
    try {
      return await fn();
    } finally {
      this.busy = false;
    }
  }
  async saveCurrent(name?: string) {
    return this.exclusive(async () => {
      const raw = await this.current();
      if (!raw) throw new Error('Sign in with agy first, then save the current login.');
      this.snapshot(raw, name);
      await this.captureUnified(raw, true);
      return this.state();
    });
  }
  /**
   * agy has no sign-in command that keeps the current login, and signing in as someone else means
   * discarding the stored one. So: save the current login (checked by reading it back), then clear
   * agy's local sign-in. Nothing is revoked at Google, so the saved login stays usable. The next
   * login agy gets is saved automatically (`syncLive`).
   */
  async addAccount() {
    return this.exclusive(async () => {
      const old = await this.current();
      if (!old) throw new Error('Not signed in. Run agy and sign in, then save that login.');
      const id = this.snapshot(old);
      if (identity(this.decrypt(id)).id !== id)
        throw new Error('Saved login could not be checked.');
      await this.captureUnified(old, true);
      const oldMirror = existsSync(this.tokenFile) ? readFileSync(this.tokenFile) : null;
      const oldUnified = this.store.readUnified
        ? await this.store.readUnified().catch(() => null)
        : null;
      try {
        if (!this.store.rollbackEmpty) throw new Error('unsupported');
        await this.store.rollbackEmpty();
        // Signing out must clear the unified entry too, or agy stays signed in as this login.
        if (this.store.clearUnified) await this.store.clearUnified();
        rmSync(this.tokenFile, { force: true });
        if (await this.store.read()) throw new Error('still signed in');
        mkdirSync(this.root, { recursive: true, mode: 0o700 });
        writeFileSync(this.pendingFile, new Date().toISOString(), { mode: 0o600 });
      } catch {
        try {
          await this.store.write(old);
          if (oldUnified && this.store.writeUnified) await this.store.writeUnified(oldUnified);
          if (oldMirror) this.atomic(this.tokenFile, oldMirror);
        } catch {
          throw new Error(
            'Could not sign agy out and the restore was incomplete. The login is saved; switch to it to restore it.',
          );
        }
        throw new Error('Could not clear the current agy sign-in; nothing was changed.');
      }
      return this.state();
    });
  }
  async import(raw: string, name?: string) {
    return this.exclusive(async () => {
      parseAgyCredential(raw);
      this.snapshot(raw, name);
      return this.state();
    });
  }
  async switch(id: string) {
    return this.exclusive(async () => {
      const raw = this.decrypt(id);
      parseAgyCredential(raw);
      const old = await this.current();
      if (old && identity(old).id === id) {
        // Already the plain login, but agy may still be reading another login's unified entry.
        try {
          const unified = this.store.readUnified ? await this.store.readUnified() : null;
          const want = identity(raw).email.toLowerCase();
          const have = unified ? parseAgyCredential(unified).id_token_email?.toLowerCase() : null;
          if (unified && want && have !== want) {
            if (this.store.writeUnified)
              await this.store.writeUnified(this.loadUnified(id) ?? this.synthUnified(raw));
          }
        } catch {
          // Best effort: the plain login is already right.
        }
        return this.state();
      }
      if (old) {
        this.snapshot(old);
        this.atomic(path.join(this.root, 'previous.enc'), this.encrypt(old));
        await this.captureUnified(old, true);
      }
      const oldMirror = existsSync(this.tokenFile) ? readFileSync(this.tokenFile) : null;
      const oldUnified = this.store.readUnified
        ? await this.store.readUnified().catch(() => null)
        : null;
      // Prepare the file before changing the keyring. Both stores must agree on success.
      mkdirSync(path.dirname(this.tokenFile), { recursive: true, mode: 0o700 });
      const prepared = this.tokenFile + '.pm-next';
      writeFileSync(prepared, raw, { mode: 0o600 });
      try {
        await this.store.write(raw);
        // agy reads the unified entry first and does not fall back to the plain one (cleared, it
        // reports signed out): give it this login's own copy, or one built from the plain login.
        if (this.store.writeUnified)
          await this.store.writeUnified(this.loadUnified(id) ?? this.synthUnified(raw));
        renameSync(prepared, this.tokenFile);
        const checked = await this.store.read();
        if (!checked || checked !== raw || identity(checked).id !== id)
          throw new Error('Credential verification failed.');
      } catch {
        let restored = true;
        try {
          if (old) await this.store.write(old);
          else if (this.store.rollbackEmpty) await this.store.rollbackEmpty();
          else restored = false;
        } catch {
          restored = false;
        }
        try {
          if (oldUnified && this.store.writeUnified) await this.store.writeUnified(oldUnified);
          else if (this.store.clearUnified && this.store.readUnified)
            await this.store.clearUnified();
        } catch {
          restored = false;
        }
        try {
          if (oldMirror) this.atomic(this.tokenFile, oldMirror);
          else rmSync(this.tokenFile, { force: true });
        } catch {
          restored = false;
        }
        throw new Error(
          restored
            ? 'Account switch failed; previous login preserved. Refresh accounts before retrying.'
            : 'Account switch failed and rollback was incomplete. Restore the previous encrypted backup before retrying.',
        );
      } finally {
        rmSync(prepared, { force: true });
      }
      return this.state();
    });
  }
  async rename(id: string, name: string) {
    return this.exclusive(async () => {
      const rows = this.registry();
      const row = rows.find((a) => a.id === id);
      if (!row) throw new Error('Account not found.');
      row.name = name.trim() || row.email || 'Antigravity account';
      this.saveRegistry(rows);
      return this.state();
    });
  }
  async remove(id: string) {
    return this.exclusive(async () => {
      const rows = this.registry();
      if (!rows.some((a) => a.id === id)) throw new Error('Account not found.');
      this.saveRegistry(rows.filter((a) => a.id !== id));
      rmSync(path.join(this.root, id + '.enc'), { force: true });
      rmSync(this.unifiedFile(id), { force: true });
      this.quota.delete(id);
      return this.state();
    });
  }
  async refresh(onlyId?: string) {
    return this.exclusive(async () => {
      const rows = this.registry();
      const active = await this.current();
      const savedIds = new Set(rows.map((a) => a.id));
      if (active && !savedIds.has(identity(active).id)) {
        const meta = identity(active);
        rows.unshift({
          ...meta,
          name: meta.email || 'Default Antigravity account',
          active: true,
          plan: null,
          usage: { fiveHour: null, weekly: null, updatedAt: null },
        });
      }
      for (const row of rows) {
        if (
          onlyId &&
          row.id !== onlyId &&
          !(onlyId === 'default' && active && row.id === identity(active).id)
        )
          continue;
        row.usage = { fiveHour: null, weekly: null, updatedAt: null };
        row.limits = null;
        row.usageStatus = 'unavailable';
        let raw: string | null = null;
        try {
          const isActiveRow = Boolean(active && identity(active).id === row.id);
          raw = isActiveRow && active ? active : this.decrypt(row.id);
          if (identity(raw).id !== row.id) throw new Error('Saved account identity mismatch.');
          const credential = parseAgyCredential(raw);
          if (this.cliUsage) {
            const probe = await this.cliUsage(raw);
            if (probe.renewedRaw) {
              try {
                if (identity(probe.renewedRaw).id === row.id) {
                  if (savedIds.has(row.id)) {
                    this.atomic(
                      path.join(this.root, row.id + '.enc'),
                      this.encrypt(probe.renewedRaw),
                    );
                  }
                  if (isActiveRow) {
                    const liveNow = await this.current();
                    if (liveNow && this.owner(liveNow) === this.owner(raw)) {
                      await this.store.write(probe.renewedRaw);
                      this.atomic(this.tokenFile, probe.renewedRaw);
                      if (this.store.writeUnified) {
                        const email = identity(probe.renewedRaw).email.toLowerCase();
                        const renewedExpiry = Date.parse(
                          parseAgyCredential(probe.renewedRaw).token.expiry ?? '',
                        );
                        const unified = this.store.readUnified
                          ? await this.store.readUnified().catch(() => null)
                          : null;
                        let unifiedParsed: ReturnType<typeof parseAgyCredential> | null = null;
                        try {
                          unifiedParsed = unified ? parseAgyCredential(unified) : null;
                        } catch {
                          unifiedParsed = null;
                        }
                        const unifiedEmail = unifiedParsed?.id_token_email?.toLowerCase() ?? '';
                        const unifiedExpiry = Date.parse(unifiedParsed?.token.expiry ?? '');
                        const shouldUpdateUnified =
                          !unified ||
                          (email &&
                            unifiedEmail === email &&
                            Number.isFinite(renewedExpiry) &&
                            (!Number.isFinite(unifiedExpiry) || unifiedExpiry < renewedExpiry));
                        if (shouldUpdateUnified) {
                          await this.store.writeUnified(this.synthUnified(probe.renewedRaw));
                          await this.captureUnified(probe.renewedRaw, true);
                        }
                      }
                    }
                  }
                  raw = probe.renewedRaw;
                }
              } catch {
                // Keep original credential if renewed payload is malformed or store write fails.
              }
            }
            if (probe.status === 'fresh') {
              row.usage = probe.usage ?? {
                fiveHour: null,
                weekly: null,
                updatedAt: new Date().toISOString(),
              };
              row.limits = probe.limits ?? null;
              row.usageStatus = 'fresh';
              delete row.renewable;
              delete row.usageNote;
            } else if (probe.status === 'expired') {
              row.usageStatus = 'expired';
              delete row.usageNote;
            } else {
              row.usageStatus = 'unavailable';
              if (probe.usageNote) row.usageNote = probe.usageNote;
              else delete row.usageNote;
            }
          } else {
            if (
              !credential.token.access_token ||
              !credential.token.expiry ||
              !Number.isFinite(Date.parse(credential.token.expiry)) ||
              Date.parse(credential.token.expiry) <= Date.now()
            )
              continue;
            let project = 'default-cli-project';
            const projectFile = path.join(
              this.home,
              '.gemini',
              'antigravity-cli',
              'cache',
              'default_project_id.txt',
            );
            if (existsSync(projectFile))
              project = readFileSync(projectFile, 'utf8').trim() || project;
            const post = async (method: string, body: unknown) => {
              const res = await this.request(
                'https://daily-cloudcode-pa.googleapis.com/v1internal:' + method,
                {
                  method: 'POST',
                  redirect: 'error',
                  signal: AbortSignal.timeout(15000),
                  headers: {
                    Authorization: 'Bearer ' + credential.token.access_token,
                    'Content-Type': 'application/json',
                    'User-Agent': `antigravity/cli/1.4.5 (ProjectManager; os_type=${process.platform}; arch=${process.arch}; auth_method=consumer)`,
                  },
                  body: JSON.stringify(body),
                },
              );
              if (!res.ok) throw new Error('Quota unavailable');
              const text = await res.text();
              if (text.length > 1024 * 1024) throw new Error('Quota response too large');
              return JSON.parse(text) as Record<string, unknown>;
            };
            const assist = await post('loadCodeAssist', {
              cloudaicompanionProject: project,
              metadata: {
                ideType: 'IDE_UNSPECIFIED',
                platform: 'PLATFORM_UNSPECIFIED',
                pluginType: 'GEMINI',
                duetProject: project,
              },
            });
            const summary = await post('retrieveUserQuotaSummary', { project });
            const tier = assist.paidTier ?? assist.currentTier;
            if (tier && typeof tier === 'object' && 'name' in tier && typeof tier.name === 'string')
              row.plan = tier.name;
            const groups = z
              .object({
                groups: z.array(
                  z.object({
                    buckets: z.array(
                      z.object({
                        window: z.string().optional(),
                        bucketId: z.string().optional(),
                        remainingFraction: z.number().min(0).max(1).optional(),
                        resetTime: z.string().optional(),
                      }),
                    ),
                  }),
                ),
              })
              .parse(summary);
            const windows = new Map<string, UsageWindow>();
            for (const group of groups.groups)
              for (const bucket of group.buckets) {
                if (bucket.remainingFraction === undefined) continue;
                const label = (bucket.window || bucket.bucketId || '').toLowerCase();
                const key = /weekly|week/.test(label)
                  ? 'weekly'
                  : /5h|5-hour|five/.test(label)
                    ? 'fiveHour'
                    : null;
                if (key) {
                  row.usage[key] = Math.max(
                    row.usage[key] ?? 0,
                    Math.round((1 - bucket.remainingFraction) * 100),
                  );
                  const usedPercent = (1 - bucket.remainingFraction) * 100;
                  if (!windows.has(key) || usedPercent > windows.get(key)!.usedPercent)
                    windows.set(key, {
                      label: key === 'weekly' ? 'Weekly' : '5-hour',
                      windowMinutes: key === 'weekly' ? 10080 : 300,
                      usedPercent,
                      resetsAt:
                        bucket.resetTime && Number.isFinite(Date.parse(bucket.resetTime))
                          ? new Date(bucket.resetTime).toISOString()
                          : null,
                    });
                }
              }
            row.usage.updatedAt = new Date().toISOString();
            row.limits = windows.size
              ? {
                  providerId: 'antigravity',
                  source: 'Antigravity quota service',
                  asOf: row.usage.updatedAt,
                  windows: [...windows.values()],
                }
              : null;
            row.usageStatus = 'fresh';
          }
        } catch {
          /* Failed quota stays unavailable, never another account's cached value. */
        }
        if (raw) this.quota.set(row.id, { owner: this.owner(raw), account: structuredClone(row) });
      }
      this.saveRegistry(
        rows
          .filter((a) => savedIds.has(a.id))
          .map((row) => ({
            ...row,
            limits: null,
            usage: { fiveHour: null, weekly: null, updatedAt: null },
            usageStatus: 'not_loaded',
          })),
      );
      if (!onlyId) this.lastRefresh = Date.now();
      return this.state();
    });
  }
}
