import {
  closeSync,
  openSync,
  readSync,
  writeSync,
  chmodSync,
  copyFileSync,
  existsSync,
  truncateSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  renameSync,
  statSync,
  symlinkSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { Db } from '../db.js';
import { getSetting, setSetting } from '../store.js';
import type { CodexAccount, CodexAccountsState } from '../../shared/types.js';
import { claudeLimits } from './limits.js';
import { readCodexAccountUsage, type AccountUsageResult } from './accountUsage.js';
import {
  ACCOUNT_USAGE_MAX_AGE_MS,
  bySwitchQuota,
  switchForecast,
  switchQuota,
  usageIsFresh,
  verifiedRemainingQuota,
} from './accountPolicy.js';

const REGISTRY = 'codex-accounts.json';
const ACTIVE_KEY = 'codex-accounts-active';
const AUTO_SWITCH_KEY = 'codex-accounts-auto-switch';
/** Last usage read per account home (limits and times only, never credentials). */
const USAGE_KEY = 'codex-accounts-usage-identity-v2';
const REJECTED_KEY = 'codex-rejected-refresh-fingerprints';
export const CODEX_REAUTH_MESSAGE =
  'Codex could not renew this login. Sign in to the intended workspace and save it in Settings > Agent CLIs > Codex > Accounts. Then start the session again.';
/** Opening the accounts panel re-reads usage older than this, in the background. */
export const USAGE_MAX_AGE_MS = ACCOUNT_USAGE_MAX_AGE_MS;
/** Longest one account's usage read may take before it is given up on (each fetch already has 15s). */
const USAGE_READ_TIMEOUT_MS = 45_000;

/** Managed profiles are installed into the live auth.json, even if the CLI prefers a keyring. */
export function withCodexCredentialStore(command: string[], profileId?: string): string[] {
  if (command[0] !== 'codex' || !profileId || profileId === 'default') return command;
  return [command[0], '-c', 'cli_auth_credentials_store="file"', ...command.slice(1)];
}
const MAX_AUTH_BYTES = 1024 * 1024;

interface StoredAccount {
  autoSwitchEligible?: boolean;
  id: string;
  name: string;
  createdAt: string;
  email?: string | null;
  plan?: string | null;
}

interface Registry {
  version: 1;
  activeProfileId?: string | null;
  accounts: StoredAccount[];
}

export class CodexAccountError extends Error {
  constructor(
    public status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

export class CodexAccounts {
  /** Identify the refresh credential without retaining its value. */
  refreshFingerprint(home: string): string | undefined {
    try {
      const auth = normalizeCodexAuth(
        JSON.parse(readFileSync(path.join(home, 'auth.json'), 'utf8')),
      );
      const token = (auth?.tokens as { refresh_token?: unknown } | undefined)?.refresh_token;
      if (typeof token === 'string' && token)
        return createHash('sha256').update(token).digest('hex');
    } catch {
      // No usable file credential to attribute the failure to.
    }
  }

  rejectRefresh(fingerprint: string): void {
    const rejected = getSetting<string[]>(this.db, REJECTED_KEY) ?? [];
    if (!rejected.includes(fingerprint))
      setSetting(this.db, REJECTED_KEY, [...rejected.slice(-127), fingerprint]);
  }
  private readonly usage = new Map<string, AccountUsageResult & { owner: string }>();
  private usageIdentity(home: string): string {
    const file = path.join(home, 'auth.json');
    try {
      const identity = this.loginIdentity(file);
      return createHash('sha256')
        .update(identity ? JSON.stringify(identity) : readFileSync(file))
        .digest('hex');
    } catch {
      return '';
    }
  }
  private knownUsage(home: string) {
    const result = this.usage.get(home);
    return result?.owner === this.usageIdentity(home) ? result : undefined;
  }
  private refreshingUsage: Promise<CodexAccountsState> | null = null;
  private credentialRevision = 0;

  /** Every signed-in account home: the default login and each saved profile. */
  private usageHomes(): string[] {
    return [this.defaultHome(), ...this.readRegistry().accounts.map((a) => this.home(a.id))].filter(
      (home) => existsSync(path.join(home, 'auth.json')),
    );
  }

  /**
   * Where each home's usage is read from (PM-173). Usage belongs to the account, so homes with
   * the same workspace and login share one read (the default login first). A second
   * copy of a login never needs a separate quota request.
   */
  private usageSources(): Map<string, string> {
    const firstByIdentity = new Map<string, string>();
    const sources = new Map<string, string>();
    for (const home of this.usageHomes()) {
      const identity = this.usageIdentity(home);
      if (identity && !firstByIdentity.has(identity)) firstByIdentity.set(identity, home);
      sources.set(home, (identity && firstByIdentity.get(identity)) || home);
    }
    return sources;
  }

  /** The homes usage is actually read from: one per account. */
  private usageReadHomes(): string[] {
    return [...new Set(this.usageSources().values())];
  }

  /**
   * Reads usage for every account (or only those `stale` picks), two at a time, through the
   * read-only account service. Results are kept across restarts (PM-173), so each profile
   * shows its last known usage and when it was checked.
   */
  refreshUsage(
    reader = readCodexAccountUsage,
    stale: (home: string) => boolean = () => true,
  ): Promise<CodexAccountsState> {
    if (this.refreshingUsage) return this.refreshingUsage;
    const run = (async () => {
      const homes = this.usageReadHomes().filter(stale);
      for (let i = 0; i < homes.length; i += 2) {
        await Promise.all(
          homes.slice(i, i + 2).map(async (home) => {
            const owner = this.usageIdentity(home);
            const revision = this.credentialRevision;
            // One read that never answers must not hold every later refresh behind it: the
            // refresh in flight is shared, so a single stuck read left "refreshing" on for good.
            let timer: NodeJS.Timeout | undefined;
            const result = await Promise.race([
              reader(home),
              new Promise<AccountUsageResult>((resolve) => {
                timer = setTimeout(() => {
                  console.error(`[codex-accounts] usage read timed out for ${path.basename(home)}`);
                  resolve({
                    status: 'unavailable',
                    limits: null,
                    checkedAt: new Date().toISOString(),
                  });
                }, USAGE_READ_TIMEOUT_MS);
                timer.unref();
              }),
            ]).finally(() => clearTimeout(timer));
            if (
              !owner ||
              revision !== this.credentialRevision ||
              owner !== this.usageIdentity(home)
            ) {
              console.error(
                `[codex-accounts] usage result dropped for ${path.basename(home)}: login changed during the read`,
              );
              return;
            }
            // A failed read keeps the last known numbers, labelled with the failure.
            const known = this.knownUsage(home)?.limits;
            const workspaceName = result.workspaceName ?? this.knownUsage(home)?.workspaceName;
            this.usage.set(home, {
              ...(result.limits || !known ? result : { ...result, limits: known }),
              ...(workspaceName ? { workspaceName } : {}),
              owner,
            });
          }),
        );
        this.saveUsage();
      }
    })();
    // Cleared before the final state is built, so it no longer reports a refresh running.
    this.refreshingUsage = run.then(
      () => {
        this.refreshingUsage = null;
        return this.state();
      },
      (error: unknown) => {
        this.refreshingUsage = null;
        throw error;
      },
    );
    return this.refreshingUsage;
  }

  async refreshAccountUsage(
    id: string,
    reader = readCodexAccountUsage,
  ): Promise<CodexAccountsState> {
    const home = id === 'default' ? this.defaultHome() : this.home(id);
    if (id !== 'default' && !this.account(id))
      throw new CodexAccountError(404, 'Codex account not found');
    if (this.refreshingUsage) await this.refreshingUsage;
    const source = this.usageSources().get(home) ?? home;
    return this.refreshUsage(reader, (candidate) => candidate === source);
  }

  /**
   * Stale-while-revalidate for the accounts panel: answers with what is known now and starts a
   * background read of accounts whose usage is missing or older than `maxAgeMs`.
   */
  refreshUsageIfStale(
    maxAgeMs = USAGE_MAX_AGE_MS,
    now = Date.now(),
    reader = readCodexAccountUsage,
  ): void {
    if (this.refreshingUsage) return;
    const stale = (home: string) => {
      const known = this.knownUsage(home);
      return (
        !known ||
        !(now - Date.parse(known.checkedAt) < maxAgeMs) ||
        !!known.limits?.windows.some(
          (w) =>
            w.resetsAt &&
            Date.parse(w.resetsAt) <= now &&
            Date.parse(w.resetsAt) > Date.parse(known.checkedAt),
        )
      );
    };
    if (!this.usageReadHomes().some(stale)) return;
    void this.refreshUsage(reader, stale).catch((error: Error) => {
      console.error('[codex-accounts] usage refresh:', error);
    });
  }

  private loadUsage(): void {
    const saved =
      getSetting<Record<string, AccountUsageResult & { owner: string }>>(this.db, USAGE_KEY) ?? {};
    for (const [home, result] of Object.entries(saved)) this.usage.set(home, result);
  }

  private saveUsage(): void {
    // Only homes that still exist: a removed profile's usage is dropped with it.
    const homes = new Set(this.usageHomes());
    setSetting(
      this.db,
      USAGE_KEY,
      Object.fromEntries([...this.usage].filter(([home]) => homes.has(home))),
    );
  }

  private usageState(home: string, now: number, source = home) {
    // A copy known to be signed out says so, rather than showing the other copy's usage.
    const own = this.knownUsage(home);
    const current = this.knownUsage(source) ?? own;
    // Conversation rollouts can belong to another login after switching or history carry.
    const limits = current?.limits ?? null;
    const usageStatus =
      current?.status === 'fresh' && !usageIsFresh(current.checkedAt, now)
        ? ('stale' as const)
        : (current?.status ?? (limits ? ('stale' as const) : ('not_loaded' as const)));
    return {
      limits,
      usageStatus,
      usageCheckedAt: limits?.asOf ?? current?.checkedAt ?? null,
      workspace: current?.workspaceName ?? null,
    };
  }
  private readonly root: string;

  constructor(
    private readonly dataDir: string,
    private readonly db: Db,
  ) {
    this.root = path.join(dataDir, 'codex-accounts');
    this.loadUsage();
  }

  state(now = Date.now()): CodexAccountsState {
    const registry = this.readRegistry();
    const selected = this.selectedId();
    const activeProfileId = selected === 'default' ? null : selected;
    const autoSwitch = getSetting<boolean>(this.db, AUTO_SWITCH_KEY) ?? true;
    const defHome = this.defaultHome();
    const defAuthFile = path.join(defHome, 'auth.json');
    const defMeta = this.readAuthMeta(defAuthFile);
    const sources = this.usageSources();
    const defaultAccount = {
      available: existsSync(defAuthFile),
      email: defMeta.email,
      plan: defMeta.plan,
      ...this.usageState(defHome, now, sources.get(defHome)),
    };
    const accounts: CodexAccount[] = registry.accounts.map((account) => {
      const home = this.home(account.id);
      const meta =
        account.email !== undefined || account.plan !== undefined
          ? { email: account.email ?? null, plan: account.plan ?? null }
          : this.readAuthMeta(path.join(home, 'auth.json'));
      return {
        id: account.id,
        autoSwitchEligible: account.autoSwitchEligible !== false,
        name: account.name,
        createdAt: account.createdAt,
        email: meta.email,
        plan: meta.plan,
        ...this.usageState(home, now, sources.get(home)),
      };
    });
    // What automatic switching would do next, as nextUnused ranks it: the account in use against
    // the other eligible logins (the default login only while it is not a saved profile).
    const label = (a: { name: string; email?: string | null }) => a.name || a.email || 'account';
    const inUse = activeProfileId ? accounts.find((a) => a.id === activeProfileId) : undefined;
    const current = inUse
      ? { name: label(inUse), limits: inUse.limits }
      : { name: defaultAccount.email ?? 'Default Codex account', limits: defaultAccount.limits };
    const forecast = switchForecast(
      current,
      accounts
        .filter((a) => a.id !== activeProfileId && a.autoSwitchEligible !== false)
        .map((a) => ({ name: label(a), limits: a.limits })),
      autoSwitch,
      now,
    );
    return {
      accounts,
      activeProfileId,
      autoSwitch,
      defaultAccount,
      usageRefreshing: this.refreshingUsage !== null,
      forecast,
    };
  }

  /**
   * Makes a saved login the default one, as `codex login` with that account would: its auth.json
   * becomes ~/.codex/auth.json, and every Codex CLI runs there and resumes its conversation
   * natively (PM-243). The login it replaces is kept first: written back to its saved profile
   * (Codex rotates refresh tokens in the default home, so that copy is the fresh one), or saved
   * as a new profile when it was never saved.
   */
  setActive(id: string | null): CodexAccountsState {
    const normalized = id === 'default' ? null : id;
    if (normalized !== null && !this.account(normalized))
      throw new CodexAccountError(404, 'Codex account not found');
    if (normalized !== null) {
      const home = this.home(normalized);
      if (!existsSync(path.join(home, 'auth.json')))
        throw new CodexAccountError(
          404,
          'This saved login has no auth.json; save or import it again',
        );
      const fingerprint = this.refreshFingerprint(home);
      if (fingerprint && (getSetting<string[]>(this.db, REJECTED_KEY) ?? []).includes(fingerprint))
        throw new CodexAccountError(409, CODEX_REAUTH_MESSAGE);
    }
    setSetting(this.db, ACTIVE_KEY, normalized);
    const registryFile = path.join(this.dataDir, REGISTRY);
    if (existsSync(registryFile) || normalized !== null) {
      const registry = this.readRegistry();
      this.writeRegistry({ ...registry, activeProfileId: normalized });
    }
    this.currentHomeLink();
    return this.state();
  }

  /**
   * A fixed path that always leads to the selected login's home (a junction, which needs no admin
   * rights on Windows). Claude, Grok and other sessions call the `codex` CLI as a subagent for
   * images and reviews and get this as CODEX_HOME. Their environment cannot change once they run,
   * so a path of an account folder went stale at the next switch: the session kept calling Codex on
   * a login whose workspace was out of credits until someone restarted it. Repointed on every
   * switch; falls back to the home itself when no link can be made.
   */
  currentHomeLink(): string {
    const target = this.selectedProfile().home;
    const link = path.join(this.dataDir, 'codex-current');
    try {
      const same = (() => {
        try {
          return normalPath(realpathSync(link)) === normalPath(realpathSync(target));
        } catch {
          return false;
        }
      })();
      if (same) return link;
      try {
        // Removes the link itself, never the folder it points at.
        unlinkSync(link);
      } catch {
        try {
          rmdirSync(link);
        } catch {
          // Not there yet.
        }
      }
      symlinkSync(target, link, 'junction');
      return link;
    } catch {
      return target;
    }
  }

  /** The saved profile holding the login in ~/.codex/auth.json. */
  defaultMatch(): string | null {
    const defaultFile = path.join(this.defaultHome(), 'auth.json');
    if (!existsSync(defaultFile)) return null;
    const accounts = this.readRegistry().accounts;
    // Just switched: the default is a byte-for-byte copy of the saved login.
    const raw = readFileSync(defaultFile);
    for (const account of accounts) {
      const file = path.join(this.home(account.id), 'auth.json');
      if (existsSync(file) && readFileSync(file).equals(raw)) return account.id;
    }
    // Codex refreshed the tokens since: the same ChatGPT account and email.
    const current = this.loginIdentity(defaultFile);
    if (!current) return null;
    const matches = accounts.filter((account) => {
      const identity = this.loginIdentity(path.join(this.home(account.id), 'auth.json'));
      return (
        identity &&
        current.account === identity.account &&
        current.email !== null &&
        current.email === (identity.email ?? account.email?.toLowerCase())
      );
    });
    return matches.length === 1 ? matches[0]!.id : null;
  }

  private loginIdentity(file: string): { account: string | null; email: string | null } | null {
    if (!existsSync(file)) return null;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      return this.authIdentity(raw);
    } catch {
      return null;
    }
  }

  private authIdentity(raw: unknown) {
    const auth = normalizeCodexAuth(raw);
    if (!auth) return null;
    const tokens = (auth.tokens ?? {}) as Record<string, unknown>;
    const claims = typeof tokens.id_token === 'string' ? decodeJwtPayload(tokens.id_token) : null;
    const authClaim = claims?.['https://api.openai.com/auth'] as
      Record<string, unknown> | undefined;
    const workspace = tokens.account_id || authClaim?.chatgpt_account_id;
    const account = typeof workspace === 'string' ? workspace : null;
    const email = extractCodexAuthMeta(auth, raw).email?.toLowerCase() ?? null;
    return account || email ? { account, email } : null;
  }

  setAutoSwitchEligible(id: string, eligible: boolean): CodexAccountsState {
    const registry = this.readRegistry();
    if (!registry.accounts.some((account) => account.id === id))
      throw new CodexAccountError(404, 'Codex account not found');
    this.writeRegistry({
      ...registry,
      accounts: registry.accounts.map((account) =>
        account.id === id ? { ...account, autoSwitchEligible: eligible } : account,
      ),
    });
    return this.state();
  }

  /**
   * Save the order Settings shows (Reorder accounts), which auto-switch uses to break a tie.
   * Unknown ids are ignored and accounts left out keep their place after the listed ones.
   */
  setOrder(ids: readonly string[]): CodexAccountsState {
    const registry = this.readRegistry();
    const rank = (id: string) => (ids.includes(id) ? ids.indexOf(id) : ids.length);
    this.writeRegistry({
      ...registry,
      accounts: [...registry.accounts].sort((a, b) => rank(a.id) - rank(b.id)),
    });
    return this.state();
  }

  /** The auto-switch setting alone: `state()` also reads every login and usage reading. */
  autoSwitchEnabled(): boolean {
    return getSetting<boolean>(this.db, AUTO_SWITCH_KEY) ?? true;
  }

  setAutoSwitch(enabled: boolean): CodexAccountsState {
    setSetting(this.db, AUTO_SWITCH_KEY, enabled);
    return this.state();
  }

  importAccount(name: string, authJson: string): CodexAccountsState {
    if (Buffer.byteLength(authJson, 'utf8') > MAX_AUTH_BYTES)
      throw new CodexAccountError(400, 'Codex auth file is larger than 1 MB');
    let parsed: unknown;
    try {
      parsed = JSON.parse(authJson) as unknown;
    } catch {
      throw new CodexAccountError(400, 'The selected file is not valid JSON');
    }
    const auth = normalizeCodexAuth(parsed);
    if (!auth)
      throw new CodexAccountError(400, 'The selected JSON does not contain Codex credentials');

    const meta = extractCodexAuthMeta(auth, parsed);
    const identity = this.authIdentity(parsed);
    if (identity?.account && identity.email) {
      const matches = this.readRegistry().accounts.filter((account) => {
        const saved = this.loginIdentity(path.join(this.home(account.id), 'auth.json'));
        return saved?.account === identity.account && saved?.email === identity.email;
      });
      if (matches.length === 1) {
        const id = matches[0]!.id;
        const home = this.home(id);
        this.writePrivate(path.join(home, 'auth.json'), `${JSON.stringify(auth)}\n`);
        this.credentialRevision++;
        this.usage.delete(home);
        this.saveUsage();
        return this.state();
      }
    }
    const fallbackName = name.trim() || meta.email || '';
    const cleanName = this.cleanName(fallbackName);

    const id = randomUUID();
    const dir = this.home(id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      // Keep the user's model, MCP and approval preferences while separating auth and session
      // history. Never copy the default auth.json into a newly imported profile.
      this.syncConfigToml(dir);
      this.writePrivate(path.join(dir, 'auth.json'), `${JSON.stringify(auth)}\n`);

      const registry = this.readRegistry();
      registry.accounts.push({
        id,
        name: cleanName,
        createdAt: new Date().toISOString(),
        email: meta.email,
        plan: meta.plan,
      });
      this.writeRegistry(registry);
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    return this.state();
  }

  /** Saves the current default CODEX_HOME/auth.json into the managed account registry (like `codex-auth login`). */
  saveCurrentAccount(name = ''): CodexAccountsState {
    const authFile = path.join(this.defaultHome(), 'auth.json');
    if (!existsSync(authFile)) {
      throw new CodexAccountError(
        404,
        'No Codex auth.json found in the default CODEX_HOME. Run codex login first or import a saved JSON file.',
      );
    }
    const raw = readFileSync(authFile, 'utf8');
    const meta = this.readAuthMeta(authFile);
    const existing = this.defaultMatch();
    if (existing) {
      const home = this.home(existing);
      const saved = path.join(home, 'auth.json');
      if (readFileSync(saved, 'utf8') !== raw) {
        this.writePrivate(saved, raw);
        this.credentialRevision++;
        this.usage.delete(home);
        this.usage.delete(this.defaultHome());
        this.saveUsage();
      }
      return this.finishCapture(authFile, raw, existing);
    }
    this.importAccount(name.trim() || meta.email || 'Default login copy', raw);
    const id = this.defaultMatch();
    return id ? this.finishCapture(authFile, raw, id) : this.state();
  }

  private finishCapture(file: string, raw: string, id: string): CodexAccountsState {
    this.setActive(id);
    // Hand off OAuth credentials without asking Codex to revoke them. Check that another
    // login did not replace the capture file while it was being saved.
    if (this.refreshFingerprint(this.defaultHome()) && readFileSync(file, 'utf8') === raw) {
      rmSync(file);
      this.usage.delete(this.defaultHome());
      this.credentialRevision++;
      this.saveUsage();
    }
    return this.state();
  }

  renameAccount(id: string, name: string): CodexAccountsState {
    if (!this.account(id)) throw new CodexAccountError(404, 'Codex account not found');
    const cleanName = this.cleanName(name);
    const registry = this.readRegistry();
    this.writeRegistry({
      ...registry,
      accounts: registry.accounts.map((account) =>
        account.id === id ? { ...account, name: cleanName } : account,
      ),
    });
    return this.state();
  }

  removeAccount(id: string): CodexAccountsState {
    const account = this.account(id);
    if (!account) throw new CodexAccountError(404, 'Codex account not found');
    const profileHome = this.home(id);
    if (this.isReferenced(profileHome))
      throw new CodexAccountError(
        409,
        'Stop or switch the running Codex sessions and runs using this account before removing it',
      );

    // Stopped sessions from earlier runs may still point at this profile's CODEX_HOME.
    // Carry their saved rollouts (best effort) and repoint them to the fallback profile so
    // removing an unused or expired account never strands or blocks on historical sessions.
    const fallback =
      this.selectedId() !== id
        ? this.selectedProfile()
        : { id: 'default', name: 'Default Codex account', home: this.defaultHome() };
    this.repointStoppedSessions(id, profileHome, fallback.id, fallback.home);

    const registry = this.readRegistry();
    const nextActive = registry.activeProfileId === id ? null : registry.activeProfileId;
    this.writeRegistry({
      ...registry,
      activeProfileId: nextActive,
      accounts: registry.accounts.filter((item) => item.id !== id),
    });
    try {
      rmSync(profileHome, { recursive: true, force: true });
    } catch (error) {
      this.writeRegistry(registry);
      throw error;
    }
    if (getSetting(this.db, ACTIVE_KEY) === id) setSetting(this.db, ACTIVE_KEY, null);
    return this.state();
  }

  /** Where Codex CLIs run (never a saved profile's stored copy: its token may be stale). */
  selectedHome(): string {
    return this.selectedProfile().home;
  }

  selectedId(): string {
    const id = getSetting<string>(this.db, ACTIVE_KEY);
    return id && this.account(id) ? id : 'default';
  }

  /** A login and its credential and session home. */
  profile(id: string): { id: string; name: string; home: string } {
    if (id === 'default') return { id, name: 'Default Codex account', home: this.defaultHome() };
    const account = this.account(id);
    if (!account) throw new CodexAccountError(404, 'Codex account not found');
    const home = this.home(account.id);
    this.syncConfigToml(home);
    return { id: account.id, name: account.name, home };
  }

  /** Regular CLI home and the location of legacy sessions. */
  runHome(): string {
    return this.defaultHome();
  }

  /** The login in use, with the folder CLIs run in. */
  selectedProfile(): { id: string; name: string; home: string } {
    return this.profile(this.selectedId());
  }

  homeForKey(key: string): string | null {
    if (key === 'default') return this.defaultHome();
    return this.account(key) ? this.home(key) : null;
  }

  keyForHome(value: string | undefined): string | null {
    if (!value) return null;
    const home = normalPath(value);
    if (home === normalPath(this.defaultHome())) return 'default';
    return (
      this.readRegistry().accounts.find((account) => normalPath(this.home(account.id)) === home)
        ?.id ?? null
    );
  }

  /**
   * Requires verified current-account exhaustion, then picks the untried account with the most
   * quota (`bySwitchQuota`: 5-hour, then weekly, then list order). Unknown, stale or reset-due
   * readings never authorize a switch, and with no candidate left it stays put.
   *
   * Exhausted means a fresh verified zero. `limitShown` says a session or run printed the CLI's
   * own usage-limit message: a second signal, so a fresh verified reading with 5% or less left is
   * then enough, which covers a meter that lags the CLI. An unknown or stale reading authorizes
   * nothing.
   */
  nextUnused(
    currentKey: string | null,
    tried: readonly string[],
    now = Date.now(),
    limitShown = false,
  ): { id: string; name: string; home: string } | null {
    // A manual switch during an awaited refresh invalidates the caller's original selection.
    if ((currentKey ?? 'default') !== this.selectedId()) return null;
    // "Default" is just the login in use; once it is a saved profile, rotate over profiles only.
    const accounts = [
      ...(this.selectedId() !== 'default'
        ? []
        : [{ id: 'default', name: 'Default Codex account', home: this.defaultHome() }]),
      ...this.readRegistry()
        .accounts.filter((account) => account.autoSwitchEligible !== false)
        .map((account) => ({
          id: account.id,
          name: account.name,
          home: this.home(account.id),
        })),
    ];
    const sources = this.usageSources();
    const reading = (home: string) => this.knownUsage(sources.get(home) ?? home);
    const currentHome =
      currentKey && currentKey !== 'default' ? this.home(currentKey) : this.defaultHome();
    const left = verifiedRemainingQuota(reading(currentHome), now);
    if (left === null || left > (limitShown ? 5 : 0)) return null;
    const ranked = accounts
      .filter((a) => a.id !== currentKey && !tried.includes(a.id))
      .filter((a) => {
        const fingerprint = this.refreshFingerprint(a.home);
        return (
          !fingerprint || !(getSetting<string[]>(this.db, REJECTED_KEY) ?? []).includes(fingerprint)
        );
      })
      .map((account) => ({ account, quota: switchQuota(reading(account.home), now) }))
      .filter(
        (
          candidate,
        ): candidate is {
          account: (typeof accounts)[number];
          quota: NonNullable<ReturnType<typeof switchQuota>>;
        } => candidate.quota !== null && candidate.quota.usable >= 1,
      )
      .sort((a, b) => bySwitchQuota(a.quota, b.quota));
    const chosen = ranked[0]?.account;
    if (!chosen) return null;
    if (chosen.id !== 'default') this.syncConfigToml(chosen.home);
    return chosen;
  }

  /**
   * Whether an account auto-switch already left has quota again: a verified reading taken after
   * `since` shows some left (its window reset). Lets the rotation come back to it instead of
   * stopping for good once every account has been tried.
   */
  quotaRecovered(
    id: string,
    since: number,
    now = Date.now(),
    sources: Map<string, string> = this.usageSources(),
  ): boolean {
    const home = id === 'default' ? this.defaultHome() : this.account(id) ? this.home(id) : null;
    if (!home) return false;
    const reading = this.knownUsage(sources.get(home) ?? home);
    const checked = Date.parse(reading?.checkedAt ?? '');
    return checked > since && (verifiedRemainingQuota(reading, now) ?? 0) > 0;
  }

  /** The accounts among `tried` whose quota is back (`quotaRecovered`), reading logins once. */
  recoveredAccounts(tried: ReadonlyMap<string, number>, now = Date.now()): string[] {
    if (!tried.size) return [];
    const sources = this.usageSources();
    return [...tried]
      .filter(([id, since]) => this.quotaRecovered(id, since, now, sources))
      .map(([id]) => id);
  }

  /** Keep the native resume picker independent of the selected credential. */
  syncResumeHistory(targetHome: string): void {
    const homes = [this.defaultHome(), ...this.readRegistry().accounts.map((a) => this.home(a.id))];
    const newest = new Map<string, { home: string; file: string; time: number; size: number }>();
    // What the target already holds, found by this one scan (not a tree walk per conversation).
    const held = new Map<string, { time: number; size: number }>();
    const index = new Map<string, { line: string; time: number }>();
    for (const home of homes) {
      const sessions = path.join(home, 'sessions');
      if (existsSync(sessions)) {
        for (const relative of readdirSync(sessions, { recursive: true }).map(String)) {
          const match = /^rollout-.*-([0-9a-f-]{36})\.jsonl$/i.exec(path.basename(relative));
          if (!match) continue;
          const file = path.join(sessions, relative);
          const stat = statSync(file);
          const time = stat.mtimeMs;
          const id = match[1]!;
          if (normalPath(home) === normalPath(targetHome)) {
            const was = held.get(id);
            held.set(id, {
              time: Math.max(was?.time ?? 0, time),
              size: Math.max(was?.size ?? 0, stat.size),
            });
          }
          if (!newest.has(id) || newest.get(id)!.time < time)
            newest.set(id, { home, file, time, size: stat.size });
        }
      }
      const indexFile = path.join(home, 'session_index.jsonl');
      if (!existsSync(indexFile)) continue;
      for (const line of readFileSync(indexFile, 'utf8').split('\n').filter(Boolean)) {
        try {
          const entry = JSON.parse(line) as { id?: string; updated_at?: string };
          if (!entry.id) continue;
          const time = Date.parse(entry.updated_at ?? '') || 0;
          if (!index.has(entry.id) || index.get(entry.id)!.time <= time)
            index.set(entry.id, { line, time });
        } catch {
          /* Ignore an incomplete append; retain all other records. */
        }
      }
    }
    for (const [id, source] of newest) {
      if (normalPath(source.home) === normalPath(targetHome)) continue;
      // Nothing to copy when the target is as recent, or already holds as much: a copy is the
      // original minus its sealed reasoning, so it is never larger. Judging by time alone made a
      // profile's copy look newer than the original in another home and copied it back over it
      // (GBs, synchronously) when switching to Default.
      const have = held.get(id);
      if (have && (have.time >= source.time || have.size >= source.size)) continue;
      if (!this.carryRollout(source.file, source.home, targetHome)) {
        this.saveCopyState();
        throw new CodexAccountError(
          409,
          'Could not preserve resume history; account was not switched',
        );
      }
    }
    this.saveCopyState();
    if (index.size)
      this.writePrivate(
        path.join(targetHome, 'session_index.jsonl'),
        [...index.values()]
          .sort((a, b) => a.time - b.time)
          .map((item) => item.line)
          .join('\n') + '\n',
      );
  }

  /** The rollout file of conversation `id` inside a Codex home, or null. */
  findRollout(home: string, id: string): string | null {
    if (!/^[0-9a-f-]{16,}$/i.test(id)) return null;
    const root = path.join(home, 'sessions');
    if (!existsSync(root)) return null;
    try {
      const found = readdirSync(root, { recursive: true })
        .map(String)
        .filter(
          (name) => path.basename(name).startsWith('rollout-') && name.endsWith(`-${id}.jsonl`),
        )
        .sort()
        .pop();
      return found ? path.join(root, found) : null;
    } catch {
      return null;
    }
  }

  /**
   * Moves a conversation onto another login (PM-188) so `codex resume <id>` continues it there.
   * The rollout is copied under the same relative path with its encrypted reasoning items left
   * out: those are sealed to the account that produced them, and the other login cannot read
   * them. Messages, tool calls and their outputs, the parts the model works from, are kept. The
   * previous home keeps its own copy. Returns false when there is nothing to carry, in which
   * case the caller starts a new conversation.
   */
  carryConversation(fromHome: string, toHome: string, id: string): boolean {
    // Same folder (a login change in ~/.codex): resumable when the conversation is there.
    if (normalPath(fromHome) === normalPath(toHome)) return this.findRollout(fromHome, id) !== null;
    const source = this.findRollout(fromHome, id);
    if (!source) return false;
    const carried = this.carryRollout(source, fromHome, toHome);
    this.saveCopyState();
    return carried;
  }

  /**
   * Removes the copies of one conversation that earlier switches left in saved logins nobody uses
   * it from. Every switch copies a rollout (up to a few GB) and nothing took the old copies away,
   * so the data drive filled and the next switch failed. Only copies inside the saved logins'
   * homes are ever removed, never the regular CLI home. A copy stays when its home is in
   * `keepHomes`, when it is the newest (so the newest data is never the one removed), or when it
   * changed in the last ten minutes; and nothing is removed unless a kept copy exists.
   */
  pruneConversationCopies(
    id: string,
    keepHomes: readonly string[],
    now = Date.now(),
  ): { removed: number; bytes: number } {
    const none = { removed: 0, bytes: 0 };
    if (!/^[0-9a-f-]{16,}$/i.test(id)) return none;
    const keep = new Set(keepHomes.map(normalPath));
    keep.add(normalPath(this.defaultHome()));
    const copies: { home: string; file: string; mtime: number; ctime: number; size: number }[] = [];
    const homes = [this.defaultHome(), ...this.readRegistry().accounts.map((a) => this.home(a.id))];
    for (const home of homes) {
      const file = this.findRollout(home, id);
      if (!file) continue;
      try {
        const stat = statSync(file);
        copies.push({ home, file, mtime: stat.mtimeMs, ctime: stat.ctimeMs, size: stat.size });
      } catch {
        // Gone while scanning.
      }
    }
    const newest = Math.max(0, ...copies.map((copy) => copy.mtime));
    const kept = copies.filter((copy) => keep.has(normalPath(copy.home)) && copy.size > 0);
    if (!kept.length) return none;
    // The kept copies must be as new as any: otherwise the newest one stays as well.
    const keptNewest = Math.max(...kept.map((copy) => copy.mtime));
    const state = this.copyState();
    let removed = 0;
    let bytes = 0;
    for (const copy of copies) {
      if (keep.has(normalPath(copy.home))) continue;
      if (keptNewest < newest && copy.mtime >= newest) continue;
      if (now - Math.max(copy.mtime, copy.ctime) < 10 * 60_000) continue;
      try {
        rmSync(copy.file, { force: true });
        delete state[normalPath(copy.file)];
        removed += 1;
        bytes += copy.size;
      } catch {
        // Left in place; the next switch tries again.
      }
    }
    if (removed) this.saveCopyState();
    return { removed, bytes };
  }

  /**
   * Removes half-written copies (`<rollout>.<uuid>.tmp`) that a killed server left in the saved
   * logins. A copy that finishes is renamed and one that fails removes its temporary file, so only
   * a process that was ended mid-copy leaves one; each can be gigabytes. Only files inside a saved
   * login's `sessions` folder with that exact name shape are touched, never the regular CLI home,
   * and not one written to in the last hour (a copy in progress).
   */
  pruneOrphanTempCopies(now = Date.now()): { removed: number; bytes: number } {
    const result = { removed: 0, bytes: 0 };
    const orphan = /^rollout-.+\.jsonl\.[0-9a-f]{8}-[0-9a-f-]{27}\.tmp$/i;
    for (const account of this.readRegistry().accounts) {
      const root = path.join(this.home(account.id), 'sessions');
      if (!existsSync(root)) continue;
      let names: string[];
      try {
        names = readdirSync(root, { recursive: true }).map(String);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!orphan.test(path.basename(name))) continue;
        const file = path.join(root, name);
        try {
          const stat = statSync(file);
          if (!stat.isFile() || now - stat.mtimeMs < 60 * 60_000) continue;
          rmSync(file, { force: true });
          result.removed += 1;
          result.bytes += stat.size;
        } catch {
          // Gone, busy or unreadable: the next pass tries again.
        }
      }
    }
    return result;
  }

  /** Carry only Codex's explicit trust for this exact directory into a managed profile. */
  carryFolderTrust(fromHome: string, toHome: string, cwd: string): void {
    if (
      normalPath(fromHome) === normalPath(toHome) ||
      normalPath(toHome) === normalPath(this.defaultHome())
    )
      return;
    try {
      const source = readFileSync(path.join(fromHome, 'config.toml'), 'utf8');
      const destination = path.join(toHome, 'config.toml');
      const current = existsSync(destination) ? readFileSync(destination, 'utf8') : '';
      // A table-shaped line inside a multiline string is not a trust decision.
      if (
        source.includes('"""') ||
        source.includes("'''") ||
        current.includes('"""') ||
        current.includes("'''")
      )
        return;
      const project = normalPath(cwd);
      const trustTable = /^\[projects\.(?:'([^'\r\n]+)'|("(?:[^"\\]|\\.)+"))\]\s*$/;
      const matching = (line: string) => {
        const match = trustTable.exec(line.trim());
        return !!match && normalPath(match[1] ?? JSON.parse(match[2]!)) === project;
      };
      const lines = source.split(/\r?\n/);
      const index = lines.findIndex(matching);
      if (
        index < 0 ||
        !/^trust_level\s*=\s*["']trusted["']\s*$/.test(lines[index + 1]?.trim() ?? '')
      )
        return;
      // Respect explicit destination entries, including alternate TOML layouts we do not edit.
      if (
        current.split(/\r?\n/).some(matching) ||
        current.toLowerCase().includes(project.toLowerCase()) ||
        current.includes('projects =') ||
        current.includes('[projects]') ||
        current.includes(JSON.stringify(project).slice(1, -1))
      )
        return;
      this.writePrivate(
        destination,
        `${current.trimEnd()}\n\n[projects.${JSON.stringify(project)}]\ntrust_level = "trusted"\n`,
      );
    } catch {
      // Let Codex prompt if the decision cannot be read or written safely.
    }
  }

  private carryRollout(source: string, fromHome: string, toHome: string): boolean {
    try {
      if (toHome !== this.defaultHome()) this.syncConfigToml(toHome);
      const dest = path.join(toHome, path.relative(fromHome, source));
      mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      const origin = statSync(source);
      // Filtered rollouts can be shorter even after accepting new turns.
      if (existsSync(dest)) {
        const target = statSync(dest);
        const known = this.copyState()[normalPath(dest)];
        const sourceGrew =
          known?.source === normalPath(source) &&
          known.destSize === target.size &&
          known.offset < origin.size;
        if (!sourceGrew && target.mtimeMs >= origin.mtimeMs) return true;
      }
      const began = Date.now();
      this.filteredCopy(source, dest);
      const took = Date.now() - began;
      if (took > 2000)
        console.warn(
          `[codex-accounts] copying a conversation took ${took} ms (${Math.round(origin.size / 1048576)} MB), and the server waited on it`,
        );
      // A copy is dated like its original, so it never looks newer than the thing it came from.
      utimesSync(dest, origin.atime, origin.mtime);
      return true;
    } catch (error) {
      // A full disk is not "no conversation": say so, or the owner hunts for a missing file.
      if ((error as NodeJS.ErrnoException).code === 'ENOSPC')
        throw new CodexAccountError(
          409,
          "The disk is full, so the Codex conversation could not be copied to the other login. Free space on the drive that holds ProjectManager's data folder, then restart the session.",
        );
      return false;
    }
  }

  /**
   * Copies a rollout without its sealed reasoning records. Rollouts only ever grow (one JSON
   * record per line, several GB for long sessions), so a copy made before is brought up to date
   * by filtering just the lines added since: re-copying a live multi-GB rollout on every account
   * switch froze the server. The point reached is remembered per destination and trusted only
   * while the destination still has the size we left it with; otherwise it is copied afresh.
   */
  private filteredCopy(source: string, dest: string): void {
    const state = this.copyState();
    const key = normalPath(dest);
    const known = state[key];
    const sourceSize = statSync(source).size;
    let destSize = -1;
    try {
      destSize = statSync(dest).size;
    } catch {
      // Not copied yet.
    }
    const append =
      known !== undefined &&
      known.source === normalPath(source) &&
      known.destSize === destSize &&
      known.offset <= sourceSize;
    if (append && known.offset === sourceSize) return;
    // Rollouts can exceed the JS string limit. Copy bounded chunks and filter
    // sealed reasoning records without reading the whole history into memory.
    const input = openSync(source, 'r');
    const temporary = append ? null : `${dest}.${randomUUID()}.tmp`;
    let output: number | undefined;
    try {
      // Take back the half line the last sync copied: it is read again, whole, from its start.
      if (append && known.partial) truncateSync(dest, destSize - known.partial);
      output = openSync(temporary ?? dest, append ? 'a' : 'wx', 0o600);
      const buffer = Buffer.alloc(1024 * 1024);
      let pending = Buffer.alloc(0);
      let position = append ? known.offset : 0;
      let written = append ? destSize - (known.partial ?? 0) : 0;
      // Bytes of a half-written last line the copy holds past the resume point.
      let partial = 0;
      const writeLine = (line: Buffer) => {
        // JSON record type is near the beginning, even for huge tool outputs.
        const prefix = line.subarray(0, 2048).toString('utf8');
        if (/"type"\s*:\s*"response_item"/.test(prefix) && /"type"\s*:\s*"reasoning"/.test(prefix))
          return;
        let offset = 0;
        while (offset < line.length)
          offset += writeSync(output!, line, offset, line.length - offset);
        written += line.length;
      };
      let length: number;
      while ((length = readSync(input, buffer, 0, buffer.length, position)) > 0) {
        position += length;
        const chunk = pending.length
          ? Buffer.concat([pending, buffer.subarray(0, length)])
          : buffer.subarray(0, length);
        let start = 0;
        for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
          writeLine(chunk.subarray(start, end + 1));
          start = end + 1;
        }
        pending = Buffer.from(chunk.subarray(start));
      }
      if (pending.length) {
        const before = written;
        writeLine(pending);
        partial = written - before;
      }
      closeSync(output);
      output = undefined;
      if (temporary) renameSync(temporary, dest);
      // The resume point stops before a half-written line, so a live rollout is still brought up
      // to date by appending. Dropping it made the next switch copy gigabytes again, with the
      // whole server frozen for up to half a minute.
      state[key] = {
        source: normalPath(source),
        offset: position - pending.length,
        destSize: written,
        ...(partial ? { partial } : {}),
      };
    } finally {
      closeSync(input);
      if (output !== undefined) closeSync(output);
      if (temporary) rmSync(temporary, { force: true });
    }
  }

  private copyStateCache: Record<
    string,
    { source: string; offset: number; destSize: number; partial?: number }
  > | null = null;

  private copyState() {
    if (this.copyStateCache) return this.copyStateCache;
    try {
      const raw = JSON.parse(
        readFileSync(path.join(this.dataDir, 'codex-resume-sync.json'), 'utf8'),
      ) as unknown;
      this.copyStateCache = raw && typeof raw === 'object' ? (raw as never) : {};
    } catch {
      this.copyStateCache = {};
    }
    return this.copyStateCache!;
  }

  private saveCopyState(): void {
    if (!this.copyStateCache) return;
    try {
      this.writePrivate(
        path.join(this.dataDir, 'codex-resume-sync.json'),
        JSON.stringify(this.copyStateCache),
      );
    } catch {
      // Losing it only means the next sync copies afresh.
    }
  }

  /**
   * `carryConversation` for a caller that can wait: the copy of a multi-GB rollout reads and
   * writes in the background, so the server keeps answering meanwhile. Copies to one destination
   * run one at a time.
   */
  async carryConversationAsync(fromHome: string, toHome: string, id: string): Promise<boolean> {
    if (normalPath(fromHome) === normalPath(toHome)) return this.findRollout(fromHome, id) !== null;
    const source = this.findRollout(fromHome, id);
    if (!source) return false;
    const key = normalPath(path.join(toHome, path.relative(fromHome, source)));
    const before = this.copying.get(key) ?? Promise.resolve();
    const run = before
      .catch(() => undefined)
      .then(() => this.carryRolloutAsync(source, fromHome, toHome));
    const tail = run.catch(() => undefined);
    this.copying.set(key, tail);
    try {
      return await run;
    } finally {
      if (this.copying.get(key) === tail) this.copying.delete(key);
      this.saveCopyState();
    }
  }
  private copying = new Map<string, Promise<unknown>>();

  private async carryRolloutAsync(
    source: string,
    fromHome: string,
    toHome: string,
  ): Promise<boolean> {
    try {
      if (toHome !== this.defaultHome()) this.syncConfigToml(toHome);
      const dest = path.join(toHome, path.relative(fromHome, source));
      mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      const origin = statSync(source);
      if (existsSync(dest)) {
        const target = statSync(dest);
        const known = this.copyState()[normalPath(dest)];
        const sourceGrew =
          known?.source === normalPath(source) &&
          known.destSize === target.size &&
          known.offset < origin.size;
        if (!sourceGrew && target.mtimeMs >= origin.mtimeMs) return true;
      }
      await this.filteredCopyAsync(source, dest);
      utimesSync(dest, origin.atime, origin.mtime);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOSPC')
        throw new CodexAccountError(
          409,
          "The disk is full, so the Codex conversation could not be copied to the other login. Free space on the drive that holds ProjectManager's data folder, then restart the session.",
        );
      return false;
    }
  }

  /** `filteredCopy` with the same rules and resume point, but reading and writing in the background. */
  private async filteredCopyAsync(source: string, dest: string): Promise<void> {
    const state = this.copyState();
    const key = normalPath(dest);
    const known = state[key];
    const sourceSize = statSync(source).size;
    let destSize = -1;
    try {
      destSize = statSync(dest).size;
    } catch {
      // Not copied yet.
    }
    const append =
      known !== undefined &&
      known.source === normalPath(source) &&
      known.destSize === destSize &&
      known.offset <= sourceSize;
    if (append && known.offset === sourceSize) return;
    const began = Date.now();
    const input = await open(source, 'r');
    const temporary = append ? null : `${dest}.${randomUUID()}.tmp`;
    let output: FileHandle | undefined;
    try {
      if (append && known.partial) truncateSync(dest, destSize - known.partial);
      output = await open(temporary ?? dest, append ? 'a' : 'wx', 0o600);
      const buffer = Buffer.alloc(1024 * 1024);
      let pending = Buffer.alloc(0);
      let position = append ? known.offset : 0;
      let written = append ? destSize - (known.partial ?? 0) : 0;
      let partial = 0;
      const writeLine = async (line: Buffer) => {
        const prefix = line.subarray(0, 2048).toString('utf8');
        if (/"type"\s*:\s*"response_item"/.test(prefix) && /"type"\s*:\s*"reasoning"/.test(prefix))
          return;
        let offset = 0;
        while (offset < line.length) {
          const { bytesWritten } = await output!.write(line, offset, line.length - offset);
          offset += bytesWritten;
        }
        written += line.length;
      };
      for (;;) {
        const { bytesRead } = await input.read(buffer, 0, buffer.length, position);
        if (bytesRead <= 0) break;
        position += bytesRead;
        const chunk = pending.length
          ? Buffer.concat([pending, buffer.subarray(0, bytesRead)])
          : buffer.subarray(0, bytesRead);
        let start = 0;
        for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
          await writeLine(chunk.subarray(start, end + 1));
          start = end + 1;
        }
        pending = Buffer.from(chunk.subarray(start));
      }
      if (pending.length) {
        const before = written;
        await writeLine(pending);
        partial = written - before;
      }
      await output.close();
      output = undefined;
      if (temporary) renameSync(temporary, dest);
      state[key] = {
        source: normalPath(source),
        offset: position - pending.length,
        destSize: written,
        ...(partial ? { partial } : {}),
      };
      const took = Date.now() - began;
      if (took > 2000)
        console.warn(
          `[codex-accounts] copied a conversation in the background: ${took} ms, ${Math.round(sourceSize / 1048576)} MB`,
        );
    } finally {
      await input.close();
      if (output) await output.close();
      if (temporary) rmSync(temporary, { force: true });
    }
  }

  /**
   * Copies a rollout into another Codex home as is. Use `carryConversation` to continue a thread
   * on a different ChatGPT account: a straight copy keeps reasoning items sealed to the old one.
   */
  copyRolloutToHome(fromHome: string, toHome: string, rolloutFile: string | null): void {
    if (normalPath(fromHome) === normalPath(toHome)) return;
    if (toHome !== this.defaultHome()) this.syncConfigToml(toHome);
    if (rolloutFile && existsSync(rolloutFile)) {
      const rel = path.relative(fromHome, rolloutFile);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        const dest = path.join(toHome, rel);
        try {
          mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
          copyFileSync(rolloutFile, dest);
        } catch {
          // Best-effort copy; session still restarts.
        }
      }
    }
    const indexSrc = path.join(fromHome, 'session_index.jsonl');
    const indexDest = path.join(toHome, 'session_index.jsonl');
    if (existsSync(indexSrc) && !existsSync(indexDest)) {
      try {
        mkdirSync(toHome, { recursive: true, mode: 0o700 });
        copyFileSync(indexSrc, indexDest);
      } catch {
        // Best-effort.
      }
    }
  }

  private syncConfigToml(targetHome: string): void {
    // The default login keeps the user's own credential store (often the OS keyring). A saved
    // profile must read the auth.json in its own CODEX_HOME, or Codex keeps the other account
    // and then fails the refresh with "signed in to another account".
    if (normalPath(targetHome) === normalPath(this.defaultHome())) return;
    const config = path.join(this.defaultHome(), 'config.toml');
    const destination = path.join(targetHome, 'config.toml');
    if (existsSync(config) && !existsSync(destination)) {
      try {
        mkdirSync(targetHome, { recursive: true, mode: 0o700 });
        copyFileSync(config, destination);
        chmodSync(destination, 0o600);
      } catch {
        // Best-effort config copy. The credential-store line below still has to land.
      }
    }
    try {
      this.ensureFileCredentialStore(destination);
    } catch {
      // A profile Codex cannot configure falls back to its existing config.
    }
  }

  /**
   * Saved profiles authenticate from their own auth.json, not the machine keyring.
   * In TOML, top-level keys MUST appear before the first `[table]` section header — appending
   * at the end of `config.toml` placed `cli_auth_credentials_store` inside `[notice]` (PM-173).
   */
  private ensureFileCredentialStore(configPath: string): void {
    const current = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
    const line = 'cli_auth_credentials_store = "file"';
    const stripped = current
      .split(/\r?\n/)
      .filter((l) => !/^[ \t]*cli_auth_credentials_store[ \t]*=/.test(l))
      .join('\n')
      .replace(/^\n+/, '');
    const next = stripped
      ? `${line}\n${stripped.endsWith('\n') ? stripped : `${stripped}\n`}`
      : `${line}\n`;
    if (next === current) return;
    mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
    this.writePrivate(configPath, next);
  }

  private readAuthMeta(authFile: string): { email: string | null; plan: string | null } {
    if (!existsSync(authFile)) return { email: null, plan: null };
    try {
      const raw = JSON.parse(readFileSync(authFile, 'utf8')) as unknown;
      const auth = normalizeCodexAuth(raw);
      return auth ? extractCodexAuthMeta(auth, raw) : { email: null, plan: null };
    } catch {
      return { email: null, plan: null };
    }
  }

  private account(id: string): StoredAccount | undefined {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined;
    return this.readRegistry().accounts.find((account) => account.id === id);
  }

  private cleanName(name: string): string {
    const clean = [...name.trim()]
      .filter((ch) => ch >= ' ' && ch !== '\x7f')
      .join('')
      .slice(0, 64);
    if (!clean) throw new CodexAccountError(400, 'Enter a name for this account');
    return clean;
  }

  private home(id: string): string {
    return path.join(this.root, id);
  }

  private defaultHome(): string {
    return path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  }

  private readRegistry(): Registry {
    const file = path.join(this.dataDir, REGISTRY);
    if (!existsSync(file)) return { version: 1, accounts: [] };
    try {
      const value = JSON.parse(readFileSync(file, 'utf8')) as Registry;
      if (value.version !== 1 || !Array.isArray(value.accounts)) throw new Error();
      return value;
    } catch {
      throw new Error(
        'The saved Codex account registry is unreadable; no account files were changed',
      );
    }
  }

  private writeRegistry(registry: Registry): void {
    mkdirSync(this.dataDir, { recursive: true });
    this.writePrivate(path.join(this.dataDir, REGISTRY), `${JSON.stringify(registry, null, 2)}\n`);
  }

  private writePrivate(file: string, contents: string): void {
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      chmodSync(temp, 0o600);
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  private repointStoppedSessions(
    id: string,
    profileHome: string,
    fallbackId: string,
    fallbackHome: string,
  ): void {
    const rows = this.db
      .prepare("SELECT id, command_json, resume_json FROM agent_sessions WHERE status != 'running'")
      .all() as { id: number; command_json: string; resume_json: string | null }[];
    const update = this.db.prepare('UPDATE agent_sessions SET command_json = ? WHERE id = ?');
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.command_json) as {
          command?: string[];
          env?: Record<string, string>;
          codexAccountId?: string;
        };
        const matches =
          parsed.codexAccountId === id ||
          (parsed.env?.CODEX_HOME && normalPath(parsed.env.CODEX_HOME) === normalPath(profileHome));
        if (!matches) continue;
        if (row.resume_json) {
          try {
            const resume = JSON.parse(row.resume_json) as string[];
            const resumeIdx = resume.indexOf('resume');
            const convId = resumeIdx >= 0 ? resume[resumeIdx + 1] : undefined;
            if (convId && convId !== '--last') {
              this.carryConversation(profileHome, fallbackHome, convId);
            }
          } catch {
            // Best-effort conversation carry for historical stopped sessions.
          }
        }
        const nextEnv = { ...(parsed.env ?? {}), CODEX_HOME: fallbackHome };
        update.run(
          JSON.stringify({
            ...parsed,
            env: nextEnv,
            codexAccountId: fallbackId,
          }),
          row.id,
        );
      } catch {
        // Ignore malformed historical command_json rows.
      }
    }
  }

  private isReferenced(home: string): boolean {
    // Only live sessions and runs still going block removal. Stopped sessions are repointed
    // to the fallback profile (with their saved rollouts carried over) before deleting `home`.
    for (const [table, filter] of [
      ['agent_sessions', " WHERE status = 'running'"],
      ['agent_runs', ' WHERE ended_at IS NULL'],
    ] as const) {
      const rows = this.db.prepare(`SELECT command_json FROM ${table}${filter}`).all() as {
        command_json: string;
      }[];
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.command_json) as {
            env?: Record<string, string>;
            codexAccountId?: string;
          };
          if (
            parsed.codexAccountId === path.basename(home) ||
            (parsed.env?.CODEX_HOME && normalPath(parsed.env.CODEX_HOME) === normalPath(home))
          )
            return true;
        } catch {
          // Historical or custom command data can be unreadable; it does not identify this profile.
        }
      }
    }
    return false;
  }
}

/**
 * Accepts standard Codex `auth.json` (`{ tokens: {...} }` or `{ OPENAI_API_KEY: "sk-..." }`)
 * as well as flat CLIProxyAPI / OAuth token JSON (`{ access_token, refresh_token, id_token }`,
 * converted to Codex's `{ OPENAI_API_KEY: null, tokens: ... }` layout).
 */
export function normalizeCodexAuth(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const auth = value as Record<string, unknown>;
  const tokens = auth.tokens;
  if (typeof tokens === 'object' && tokens !== null && !Array.isArray(tokens)) {
    const t = tokens as Record<string, unknown>;
    const hasToken =
      (typeof t.access_token === 'string' && t.access_token.length > 0) ||
      (typeof t.refresh_token === 'string' && t.refresh_token.length > 0) ||
      (typeof t.id_token === 'string' && t.id_token.length > 0) ||
      (typeof t.account_id === 'string' && t.account_id.length > 0);
    if (hasToken || Object.keys(t).length > 0) return auth;
  }
  if (typeof auth.OPENAI_API_KEY === 'string' && auth.OPENAI_API_KEY.trim().length > 0) {
    return auth;
  }
  // Flat OAuth / CLIProxyAPI token object (`codex-auth import --cpa` style).
  if (
    (typeof auth.access_token === 'string' && auth.access_token.length > 0) ||
    (typeof auth.refresh_token === 'string' && auth.refresh_token.length > 0) ||
    (typeof auth.id_token === 'string' && auth.id_token.length > 0)
  ) {
    return {
      OPENAI_API_KEY: null,
      tokens: {
        ...(typeof auth.id_token === 'string' ? { id_token: auth.id_token } : {}),
        ...(typeof auth.access_token === 'string' ? { access_token: auth.access_token } : {}),
        ...(typeof auth.refresh_token === 'string' ? { refresh_token: auth.refresh_token } : {}),
        ...(typeof auth.account_id === 'string' ? { account_id: auth.account_id } : {}),
      },
      last_refresh:
        typeof auth.last_refresh === 'string' ? auth.last_refresh : new Date().toISOString(),
    };
  }
  return null;
}

/** Extracts non-secret display metadata (email and plan tier) from JWT claims or top-level fields. */
export function extractCodexAuthMeta(
  normalized: Record<string, unknown>,
  raw?: unknown,
): { email: string | null; plan: string | null } {
  const rawObj =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const tokens =
    normalized.tokens && typeof normalized.tokens === 'object' && !Array.isArray(normalized.tokens)
      ? (normalized.tokens as Record<string, unknown>)
      : {};
  let email: string | null = typeof rawObj.email === 'string' ? rawObj.email.trim() || null : null;
  let plan: string | null = typeof rawObj.plan === 'string' ? rawObj.plan.trim() || null : null;

  for (const key of ['id_token', 'access_token'] as const) {
    const jwt = tokens[key];
    if (typeof jwt !== 'string') continue;
    const claims = decodeJwtPayload(jwt);
    if (!claims) continue;
    if (!email) {
      const profile = claims['https://api.openai.com/profile'] as
        Record<string, unknown> | undefined;
      const candidate =
        typeof claims.email === 'string'
          ? claims.email
          : typeof profile?.email === 'string'
            ? profile.email
            : null;
      if (candidate?.trim()) email = candidate.trim();
    }
    if (!plan) {
      const authClaim = claims['https://api.openai.com/auth'] as
        Record<string, unknown> | undefined;
      const candidate =
        typeof authClaim?.chatgpt_plan_type === 'string'
          ? authClaim.chatgpt_plan_type
          : typeof claims.plan_type === 'string'
            ? claims.plan_type
            : null;
      if (candidate?.trim()) plan = candidate.trim();
    }
  }
  if (
    !plan &&
    typeof normalized.OPENAI_API_KEY === 'string' &&
    normalized.OPENAI_API_KEY.trim().length > 0
  ) {
    plan = 'api_key';
  }
  return { email, plan };
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function normalPath(value: string): string {
  const resolved = path.resolve(value).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const CLAUDE_REGISTRY = 'claude-accounts.json';
const CLAUDE_ACTIVE_KEY = 'claude-accounts-active';
const CLAUDE_AUTO_SWITCH_KEY = 'claude-accounts-auto-switch';
/** When PM last put another account's credentials in the live file (ms). */
const CLAUDE_SWAPPED_KEY = 'claude-accounts-swapped-at';

/**
 * Saved Claude Code accounts (PM-169): manages `.credentials.json` profiles alongside the user's
 * default `~/.claude/.credentials.json` login so operators can switch or import Claude accounts
 * in Settings > Agent CLIs just like Codex.
 */
export class ClaudeAccounts {
  private readonly root: string;
  private sameCredential(left: string, right: string): boolean {
    try {
      const a = normalizeClaudeAuth(JSON.parse(readFileSync(left, 'utf8')));
      const b = normalizeClaudeAuth(JSON.parse(readFileSync(right, 'utf8')));
      if (!a || !b) return false;
      const x = a.claudeAiOauth as Record<string, unknown> | undefined;
      const y = b.claudeAiOauth as Record<string, unknown> | undefined;
      if (x && y)
        return ['accessToken', 'refreshToken'].some(
          (key) => typeof x[key] === 'string' && !!x[key] && x[key] === y[key],
        );
      return typeof a.ANTHROPIC_API_KEY === 'string' && a.ANTHROPIC_API_KEY === b.ANTHROPIC_API_KEY;
    } catch {
      return false;
    }
  }

  constructor(
    private readonly dataDir: string,
    private readonly db: Db,
  ) {
    this.root = path.join(dataDir, 'claude-accounts');
  }

  state(now = Date.now()): CodexAccountsState {
    const registry = this.readRegistry();
    const saved = getSetting<string | null>(this.db, CLAUDE_ACTIVE_KEY) ?? null;
    const savedAccount = saved ? registry.accounts.find((account) => account.id === saved) : null;
    const liveCredsFile = path.join(this.defaultHome(), '.credentials.json');
    const liveLogin = this.liveLogin();
    // The chosen profile is still the one in use while the live login holds its credentials, or
    // the same account's: Claude rotates both tokens when it refreshes them, after which only the
    // account itself still matches. Dropping it then showed the default login as active, split the
    // usage between the two and left the saved copy with a refresh token Claude had retired.
    const activeProfileId =
      savedAccount &&
      (this.sameCredential(
        liveCredsFile,
        path.join(this.home(savedAccount.id), '.credentials.json'),
      ) ||
        sameLogin(liveLogin, {
          email: savedAccount.email ?? null,
          plan: savedAccount.plan ?? null,
        }))
        ? savedAccount.id
        : null;
    const autoSwitch = this.autoSwitchEnabled();
    const defCredsFile = this.defaultBackupCredsFile();
    const sourceCredsFile = activeProfileId ? defCredsFile : liveCredsFile;
    const defMeta = this.readAuthMeta(sourceCredsFile, activeProfileId === null);
    const logins = [
      // Grouped by an identity that names the right account, never a stale profile's email.
      {
        key: 'default',
        ...(activeProfileId ? defMeta : (liveLogin ?? { email: null, plan: null })),
        file: sourceCredsFile,
      },
      ...registry.accounts.map((account) => {
        const home = this.home(account.id);
        const meta =
          account.email !== undefined || account.plan !== undefined
            ? { email: account.email ?? null, plan: account.plan ?? null }
            : this.readAuthMeta(path.join(home, '.credentials.json'), false);
        const file =
          account.id === activeProfileId ? liveCredsFile : path.join(home, '.credentials.json');
        return { key: account.id, ...meta, file };
      }),
    ];
    // One Claude account saved twice (the default login and a saved copy of it) shares one usage:
    // each shows the newest report from either.
    const usage = (login: (typeof logins)[number]) => {
      const same = logins.filter((other) => other === login || sameEmail(other.email, login.email));
      return this.accountUsage(
        same.map((other) => other.key),
        same.map((other) => other.file),
        same.map((other) => other.email),
        now,
      );
    };
    const defaultAccount = {
      // A file holding no token is a signed-out login (Claude empties both on /logout).
      available: this.signedIn(sourceCredsFile),
      email: defMeta.email,
      plan: defMeta.plan,
      ...usage(logins[0]!),
    };
    const accounts: CodexAccount[] = registry.accounts.map((account, index) => ({
      id: account.id,
      name: account.name,
      createdAt: account.createdAt,
      email: logins[index + 1]!.email,
      plan: logins[index + 1]!.plan,
      ...usage(logins[index + 1]!),
    }));
    this.claimLive(liveCredsFile, activeProfileId, accounts, liveLogin);
    const active = accounts.find((account) => account.id === activeProfileId);
    return {
      accounts,
      activeProfileId,
      autoSwitch,
      // The default credentials file holds the selected login, just as it does for Codex.
      defaultAccount: active
        ? {
            available: this.signedIn(liveCredsFile),
            email: active.email,
            plan: active.plan,
            limits: active.limits,
            usageStatus: active.usageStatus,
            usageCheckedAt: active.usageCheckedAt,
          }
        : defaultAccount,
      originalAccount: activeProfileId ? defaultAccount : undefined,
    };
  }

  /**
   * Status line reports go to the live token's folder (scripts/claude-statusline.mjs), and Claude
   * rotates that token every few hours: the folder is claimed for the account in use as soon as
   * it appears, so its readings stay with that account after the next rotation.
   */
  private claimLive(
    liveCredsFile: string,
    activeProfileId: string | null,
    accounts: CodexAccount[],
    liveLogin: { email: string | null } | null,
  ): void {
    try {
      const token = (
        JSON.parse(readFileSync(liveCredsFile, 'utf8')) as {
          claudeAiOauth?: { accessToken?: string };
        }
      ).claudeAiOauth?.accessToken;
      if (!token) return;
      const folder = path.join(
        this.dataDir,
        'claude-account-usage',
        createHash('sha256').update(token).digest('hex'),
      );
      const email =
        (activeProfileId
          ? accounts.find((a) => a.id === activeProfileId)?.email
          : liveLogin?.email) ?? null;
      if (!email || !existsSync(folder) || existsSync(path.join(folder, 'owner.json'))) return;
      writeFileSync(
        path.join(folder, 'owner.json'),
        JSON.stringify({
          account: activeProfileId ?? 'default',
          email,
          at: new Date().toISOString(),
        }),
      );
    } catch {
      // Best effort: the token match still covers the folder until the next rotation.
    }
  }

  private usageRefresh: Promise<void> | null = null;
  private usageRefreshedAt = 0;
  /** Replaced in tests; the live query otherwise. */
  usageFetcher: (token: string) => Promise<ClaudeUsageReading | null> = fetchClaudeUsage;

  /**
   * Asks Anthropic for the usage of every login whose access token is still valid (PM-395), and
   * records it where the status line would, so the rows, the meter and rotation read it as usual.
   * A login whose token has expired keeps its last reading: renewing the token would replace it
   * (Claude retires the old refresh token), and that is Claude Code's job. With `maxAgeMs`, it
   * skips when the last refresh is newer than that. Never throws.
   */
  refreshUsage(options: { maxAgeMs?: number } = {}): Promise<void> {
    if (this.usageRefresh) return this.usageRefresh;
    if (options.maxAgeMs !== undefined && Date.now() - this.usageRefreshedAt < options.maxAgeMs)
      return Promise.resolve();
    this.usageRefresh = this.queryUsage()
      .catch((error: unknown) => console.error('[claude-accounts] usage refresh failed:', error))
      .finally(() => {
        this.usageRefreshedAt = Date.now();
        this.usageRefresh = null;
      });
    return this.usageRefresh;
  }

  private async queryUsage(): Promise<void> {
    const state = this.state();
    const registry = this.readRegistry();
    const live = path.join(this.defaultHome(), '.credentials.json');
    const logins: { file: string; email: string | null; account: string }[] = [
      {
        file: live,
        account: state.activeProfileId ?? 'default',
        email:
          (state.activeProfileId
            ? state.accounts.find((a) => a.id === state.activeProfileId)?.email
            : this.liveLogin()?.email) ?? null,
      },
      ...registry.accounts
        .filter((account) => account.id !== state.activeProfileId)
        .map((account) => ({
          file: path.join(this.home(account.id), '.credentials.json'),
          account: account.id,
          email: account.email ?? null,
        })),
    ];
    if (state.activeProfileId)
      logins.push({
        file: this.defaultBackupCredsFile(),
        account: 'default',
        email: this.readAuthMeta(this.defaultBackupCredsFile(), false).email,
      });
    const seen = new Set<string>();
    await Promise.all(
      logins.map(async (login) => {
        let token: string;
        try {
          const oauth = (
            JSON.parse(readFileSync(login.file, 'utf8')) as {
              claudeAiOauth?: { accessToken?: string; expiresAt?: number };
            }
          ).claudeAiOauth;
          if (!oauth?.accessToken) return;
          if (typeof oauth.expiresAt === 'number' && oauth.expiresAt < Date.now() + 60_000) return;
          token = oauth.accessToken;
        } catch {
          return;
        }
        const identity = createHash('sha256').update(token).digest('hex');
        if (seen.has(identity)) return;
        seen.add(identity);
        const reading = await this.usageFetcher(token);
        if (!reading) return;
        const folder = path.join(this.dataDir, 'claude-account-usage', identity);
        mkdirSync(folder, { recursive: true });
        // The same record the status line writes (scripts/claude-statusline.mjs).
        this.writePrivate(
          path.join(folder, 'claude-limits.json'),
          JSON.stringify({ asOf: new Date().toISOString(), ...reading }),
        );
        if (login.email && !existsSync(path.join(folder, 'owner.json')))
          writeFileSync(
            path.join(folder, 'owner.json'),
            JSON.stringify({
              account: login.account,
              email: login.email,
              at: new Date().toISOString(),
            }),
          );
      }),
    );
  }

  /**
   * Marks the usage a session will report under `identity` (the hash of the access token it was
   * started with) as the active account's. Called when a Claude session starts: Claude rotates
   * its access token every few hours, so the token an account holds now is rarely the one its
   * running sessions report under, and matching on it alone left the active account with no usage
   * ("Usage not refreshed") while its sessions reported it all along.
   */
  claimUsage(identity: string): void {
    if (!/^[a-f0-9]{64}$/.test(identity) || identity === EMPTY_TOKEN_HASH) return;
    const state = this.state();
    const account = state.activeProfileId ?? 'default';
    // The email names the account itself. The default slot holds whichever login was there at
    // the time, so a claim for 'default' alone later credited one account's usage to another.
    const email =
      (state.activeProfileId
        ? state.accounts.find((a) => a.id === state.activeProfileId)?.email
        : this.liveLogin()?.email) ?? null;
    const folder = path.join(this.dataDir, 'claude-account-usage', identity);
    const file = path.join(folder, 'owner.json');
    try {
      const owner = JSON.parse(readFileSync(file, 'utf8')) as { account?: string; email?: string };
      if (owner.account === account && (owner.email ?? null) === email) return;
    } catch {
      // Not claimed yet.
    }
    try {
      mkdirSync(folder, { recursive: true });
      writeFileSync(file, JSON.stringify({ account, email, at: new Date().toISOString() }));
    } catch (error) {
      console.error('[claude-accounts] could not record usage owner:', error);
    }
  }

  /**
   * `accounts`, `files` and `emails` are one Claude account's entries: usually one, two when the
   * default login and a saved copy of it are the same account.
   */
  private accountUsage(
    accounts: string[],
    files: string[],
    emails: (string | null)[],
    now: number,
  ): Pick<CodexAccount, 'limits' | 'usageStatus' | 'usageCheckedAt'> {
    try {
      const tokens = files.flatMap((file) => {
        try {
          const credentials = JSON.parse(readFileSync(file, 'utf8')) as {
            claudeAiOauth?: { accessToken?: string };
          };
          const token = credentials.claudeAiOauth?.accessToken;
          return token ? [token] : [];
        } catch {
          return [];
        }
      });
      if (!tokens.length) return { limits: null, usageStatus: 'unavailable', usageCheckedAt: null };
      // The usage recorded under the tokens it holds now, and under every token its sessions were
      // started with (claimUsage): the newest wins.
      const root = path.join(this.dataDir, 'claude-account-usage');
      const identities = new Set(
        tokens.map((token) => createHash('sha256').update(token).digest('hex')),
      );
      for (const name of existsSync(root) ? readdirSync(root) : []) {
        try {
          const owner = JSON.parse(readFileSync(path.join(root, name, 'owner.json'), 'utf8')) as {
            account?: string;
            email?: string | null;
          };
          if (name === EMPTY_TOKEN_HASH) continue;
          // A claim names its account by email; an older one without it counts only for a saved
          // profile's id, never for 'default', whose login changes from one switch to the next.
          const mine = owner.email
            ? emails.some((email) => sameEmail(email, owner.email ?? null))
            : !!owner.account && owner.account !== 'default' && accounts.includes(owner.account);
          if (mine) identities.add(name);
        } catch {
          // Unclaimed (started before owners were recorded): matched by its token only.
        }
      }
      let limits: ReturnType<typeof claudeLimits> = null;
      for (const identity of identities) {
        const found = claudeLimits(path.join(root, identity), now);
        if (found && (!limits || Date.parse(found.asOf) > Date.parse(limits.asOf))) limits = found;
      }
      return {
        limits,
        usageCheckedAt: limits?.asOf ?? null,
        usageStatus: limits ? (!usageIsFresh(limits.asOf, now) ? 'stale' : 'fresh') : 'not_loaded',
      };
    } catch {
      return { limits: null, usageStatus: 'unavailable', usageCheckedAt: null };
    }
  }

  setActive(id: string | null): CodexAccountsState {
    const normalized = id === 'default' ? null : id;
    const account = normalized !== null ? this.account(normalized) : undefined;
    if (normalized !== null && !account)
      throw new CodexAccountError(404, 'Claude account not found');

    const currentActive = this.state().activeProfileId;
    const liveCreds = path.join(this.defaultHome(), '.credentials.json');
    const backupCreds = this.defaultBackupCredsFile();

    // Claude refreshes tokens in the live file. Preserve those refreshed credentials before
    // replacing them with another profile, so switching back does not restore expired tokens.
    if (currentActive && this.account(currentActive) && existsSync(liveCreds)) {
      this.writePrivate(
        path.join(this.home(currentActive), '.credentials.json'),
        readFileSync(liveCreds, 'utf8'),
      );
    }

    // Which account is signed in now: the active profile's, else what Claude says of the live
    // login. The backup of the default login carries its email, so a later switch can tell when
    // the default login and a saved copy are the same account.
    const current = currentActive ? this.account(currentActive) : undefined;
    const live = current
      ? { email: current.email ?? null, plan: current.plan ?? null }
      : this.liveLogin();
    const withEmail = (raw: string): string => {
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (live?.email && !parsed.email) parsed.email = live.email;
        return JSON.stringify(parsed);
      } catch {
        return raw;
      }
    };
    if (currentActive === null && normalized !== null) {
      if (existsSync(liveCreds)) {
        mkdirSync(path.dirname(backupCreds), { recursive: true, mode: 0o700 });
        this.writePrivate(backupCreds, withEmail(readFileSync(liveCreds, 'utf8')));
      } else {
        rmSync(backupCreds, { force: true });
      }
    }

    // Switching between two entries of one account (the default login and a saved copy of it)
    // keeps the live login: Claude rotates its tokens on refresh, so the other entry's copy may
    // hold a refresh token Claude has already retired. That copy is brought up to date instead.
    const target =
      normalized === null
        ? existsSync(backupCreds)
          ? this.readAuthMeta(backupCreds, false)
          : null
        : { email: account?.email ?? null, plan: account?.plan ?? null };
    const sameAccount = existsSync(liveCreds) && sameLogin(live, target);
    if (sameAccount) {
      const raw = readFileSync(liveCreds, 'utf8');
      if (normalized === null) this.writePrivate(backupCreds, withEmail(raw));
      else this.writePrivate(path.join(this.home(normalized), '.credentials.json'), raw);
    } else if (normalized !== currentActive) {
      setSetting(this.db, CLAUDE_SWAPPED_KEY, Date.now());
    }

    if (normalized === null) {
      if (existsSync(backupCreds)) {
        mkdirSync(this.defaultHome(), { recursive: true, mode: 0o700 });
        // The email is PM's note for the backup; Claude's live file never carries one.
        const restored = JSON.parse(readFileSync(backupCreds, 'utf8')) as Record<string, unknown>;
        delete restored.email;
        this.writePrivate(liveCreds, JSON.stringify(restored));
      } else if (currentActive !== null) {
        rmSync(liveCreds, { force: true });
      }
    } else {
      const profileCreds = path.join(this.home(normalized), '.credentials.json');
      if (!existsSync(profileCreds))
        throw new CodexAccountError(409, 'The saved Claude credentials file is missing');
      mkdirSync(this.defaultHome(), { recursive: true, mode: 0o700 });
      this.writePrivate(liveCreds, readFileSync(profileCreds, 'utf8'));
    }

    setSetting(this.db, CLAUDE_ACTIVE_KEY, normalized);
    const registryFile = path.join(this.dataDir, CLAUDE_REGISTRY);
    if (existsSync(registryFile) || normalized !== null) {
      const registry = this.readRegistry();
      this.writeRegistry({ ...registry, activeProfileId: normalized });
    }
    return this.state();
  }

  /**
   * The account behind the live credentials, which name none themselves: Claude's own profile in
   * .claude.json, but only when Claude fetched it after PM last swapped accounts (before that was
   * recorded, the registry's last write stands in: every switch rewrites it). PM swaps the credentials without touching the profile, so until
   * Claude fetches it again it may describe the previous account; Claude's own token refresh
   * keeps the account, and its /login fetches the profile. The plan comes from the credentials.
   */
  private liveLogin(): { email: string | null; plan: string | null } | null {
    const file = path.join(this.defaultHome(), '.credentials.json');
    const registry = path.join(this.dataDir, CLAUDE_REGISTRY);
    const swappedAt =
      getSetting<number>(this.db, CLAUDE_SWAPPED_KEY) ??
      (existsSync(registry) ? statSync(registry).mtimeMs : 0);
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      const auth = normalizeClaudeAuth(raw);
      if (!auth) return null;
      const meta = extractClaudeAuthMeta(auth, raw);
      const profile = (
        JSON.parse(readFileSync(this.globalConfigFile(), 'utf8')) as {
          oauthAccount?: { emailAddress?: unknown; profileFetchedAt?: unknown };
        }
      ).oauthAccount;
      const fresh =
        typeof profile?.profileFetchedAt === 'number' && profile.profileFetchedAt >= swappedAt;
      const email =
        fresh && typeof profile.emailAddress === 'string' ? profile.emailAddress.trim() : '';
      return { email: email || null, plan: meta.plan };
    } catch {
      return null;
    }
  }

  private signedIn(file: string): boolean {
    try {
      return normalizeClaudeAuth(JSON.parse(readFileSync(file, 'utf8'))) !== null;
    } catch {
      return false;
    }
  }

  /** Claude keeps .claude.json in CLAUDE_CONFIG_DIR when that is set, else in the home folder. */
  private globalConfigFile(): string {
    return process.env.CLAUDE_CONFIG_DIR
      ? path.join(this.defaultHome(), '.claude.json')
      : path.join(os.homedir(), '.claude.json');
  }

  /** Off until chosen: Claude rotation restarts sessions, so it is never a surprise. */
  autoSwitchEnabled(): boolean {
    return getSetting<boolean>(this.db, CLAUDE_AUTO_SWITCH_KEY) === true;
  }

  setAutoSwitch(enabled: boolean): CodexAccountsState {
    setSetting(this.db, CLAUDE_AUTO_SWITCH_KEY, enabled);
    return this.state();
  }

  /**
   * The saved profile a login belongs to: one holding the same credential, else one for the same
   * email and plan. With several for one email (saved before this check), the one with the same credential
   * wins, then the oldest, which usually carries the nickname.
   */
  private savedMatch(
    auth: Record<string, unknown>,
    email: string | null,
    plan: string | null,
  ): { id: string } | null {
    const accounts = this.readRegistry().accounts;
    const oauth = auth.claudeAiOauth as Record<string, unknown> | undefined;
    const holdsSame = (id: string): boolean => {
      try {
        const saved = normalizeClaudeAuth(
          JSON.parse(readFileSync(path.join(this.home(id), '.credentials.json'), 'utf8')),
        );
        if (!saved) return false;
        const theirs = saved.claudeAiOauth as Record<string, unknown> | undefined;
        if (oauth && theirs) {
          return ['accessToken', 'refreshToken'].some(
            (key) => typeof oauth[key] === 'string' && !!oauth[key] && oauth[key] === theirs[key],
          );
        }
        return (
          typeof auth.ANTHROPIC_API_KEY === 'string' &&
          !!auth.ANTHROPIC_API_KEY &&
          auth.ANTHROPIC_API_KEY === saved.ANTHROPIC_API_KEY
        );
      } catch {
        return false;
      }
    };
    const byCredential = accounts.find((account) => holdsSame(account.id));
    if (byCredential) return byCredential;
    if (!email) return null;
    const sameEmail = accounts
      // The same email on another plan (pro and max) is a different login: kept apart.
      .filter(
        (account) =>
          account.email?.toLowerCase() === email.toLowerCase() &&
          (!plan || !account.plan || plan.toLowerCase() === account.plan.toLowerCase()),
      )
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    return sameEmail[0] ?? null;
  }

  importAccount(name: string, authJson: string): CodexAccountsState {
    if (Buffer.byteLength(authJson, 'utf8') > MAX_AUTH_BYTES)
      throw new CodexAccountError(400, 'Claude credentials file is larger than 1 MB');
    let parsed: unknown;
    try {
      parsed = JSON.parse(authJson) as unknown;
    } catch {
      throw new CodexAccountError(400, 'The selected file is not valid JSON');
    }
    const auth = normalizeClaudeAuth(parsed);
    if (!auth)
      throw new CodexAccountError(400, 'The selected JSON does not contain Claude credentials');

    const meta = extractClaudeAuthMeta(auth, parsed);
    const fallbackName = name.trim() || meta.email || '';
    const cleanName = this.cleanName(fallbackName);

    // A login that is already saved is updated in place (its id, nickname and place in the
    // order stay), never saved a second time: saving the current login again after Claude
    // rotated its tokens used to add a duplicate row for the same account.
    const existing = this.savedMatch(auth, meta.email, meta.plan);
    if (existing) {
      const dir = this.home(existing.id);
      this.writePrivate(path.join(dir, '.credentials.json'), `${JSON.stringify(auth)}\n`);
      const registry = this.readRegistry();
      this.writeRegistry({
        ...registry,
        accounts: registry.accounts.map((account) =>
          account.id === existing.id
            ? {
                ...account,
                email: meta.email ?? account.email,
                plan: meta.plan ?? account.plan,
              }
            : account,
        ),
      });
      return this.state();
    }

    const id = randomUUID();
    const dir = this.home(id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      this.writePrivate(path.join(dir, '.credentials.json'), `${JSON.stringify(auth)}\n`);
      const registry = this.readRegistry();
      registry.accounts.push({
        id,
        name: cleanName,
        createdAt: new Date().toISOString(),
        email: meta.email,
        plan: meta.plan,
      });
      this.writeRegistry(registry);
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    return this.state();
  }

  saveCurrentAccount(name = ''): CodexAccountsState {
    const credsFile = path.join(this.defaultHome(), '.credentials.json');
    if (!existsSync(credsFile)) {
      throw new CodexAccountError(
        404,
        'No Claude .credentials.json found in ~/.claude. Sign in with Claude Code first or import a saved JSON file.',
      );
    }
    const raw = readFileSync(credsFile, 'utf8');
    const meta = this.readAuthMeta(credsFile, true);
    let enrichedRaw = raw;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (meta.email && !parsed.email) parsed.email = meta.email;
      if (meta.plan && !parsed.plan) parsed.plan = meta.plan;
      enrichedRaw = JSON.stringify(parsed);
    } catch {
      // Keep original raw JSON if it cannot be enriched.
    }
    return this.importAccount(name.trim() || meta.email || 'Default login copy', enrichedRaw);
  }

  renameAccount(id: string, name: string): CodexAccountsState {
    if (!this.account(id)) throw new CodexAccountError(404, 'Claude account not found');
    const cleanName = this.cleanName(name);
    const registry = this.readRegistry();
    this.writeRegistry({
      ...registry,
      accounts: registry.accounts.map((account) =>
        account.id === id ? { ...account, name: cleanName } : account,
      ),
    });
    return this.state();
  }

  removeAccount(id: string): CodexAccountsState {
    const account = this.account(id);
    if (!account) throw new CodexAccountError(404, 'Claude account not found');
    const profileHome = this.home(id);
    const registry = this.readRegistry();
    const nextActive = registry.activeProfileId === id ? null : registry.activeProfileId;
    this.writeRegistry({
      ...registry,
      activeProfileId: nextActive,
      accounts: registry.accounts.filter((item) => item.id !== id),
    });
    rmSync(profileHome, { recursive: true, force: true });
    if (getSetting(this.db, CLAUDE_ACTIVE_KEY) === id) {
      // Removing a saved copy must not sign out or replace the current CLI login.
      setSetting(this.db, CLAUDE_ACTIVE_KEY, null);
    }
    return this.state();
  }

  private readAuthMeta(
    credsFile: string,
    includeGlobalConfig: boolean,
  ): { email: string | null; plan: string | null } {
    let email: string | null = null;
    let plan: string | null = null;
    if (existsSync(credsFile)) {
      try {
        const raw = JSON.parse(readFileSync(credsFile, 'utf8')) as unknown;
        const auth = normalizeClaudeAuth(raw);
        if (auth) {
          const meta = extractClaudeAuthMeta(auth, raw);
          email = meta.email;
          plan = meta.plan;
        }
      } catch {
        // Ignore unreadable credentials file.
      }
    }
    if (includeGlobalConfig && (!email || !plan)) {
      const globalClaudeJson = this.globalConfigFile();
      if (existsSync(globalClaudeJson)) {
        try {
          const parsed = JSON.parse(readFileSync(globalClaudeJson, 'utf8')) as {
            oauthAccount?: { emailAddress?: string; billingType?: string; seatTier?: string };
          };
          if (!email && typeof parsed.oauthAccount?.emailAddress === 'string') {
            email = parsed.oauthAccount.emailAddress.trim() || null;
          }
          if (!plan && typeof parsed.oauthAccount?.seatTier === 'string') {
            plan = parsed.oauthAccount.seatTier.trim() || null;
          }
        } catch {
          // Ignore unreadable ~/.claude.json.
        }
      }
    }
    return { email, plan };
  }

  private account(id: string): StoredAccount | undefined {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined;
    return this.readRegistry().accounts.find((account) => account.id === id);
  }

  private cleanName(name: string): string {
    const clean = [...name.trim()]
      .filter((ch) => ch >= ' ' && ch !== '\x7f')
      .join('')
      .slice(0, 64);
    if (!clean) throw new CodexAccountError(400, 'Enter a name for this account');
    return clean;
  }

  private home(id: string): string {
    return path.join(this.root, id);
  }

  private defaultBackupCredsFile(): string {
    return path.join(this.root, 'default', '.credentials.json');
  }

  private defaultHome(): string {
    return path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
  }

  private readRegistry(): Registry {
    const file = path.join(this.dataDir, CLAUDE_REGISTRY);
    if (!existsSync(file)) return { version: 1, accounts: [] };
    try {
      const value = JSON.parse(readFileSync(file, 'utf8')) as Registry;
      if (value.version !== 1 || !Array.isArray(value.accounts)) throw new Error();
      return value;
    } catch {
      throw new Error(
        'The saved Claude account registry is unreadable; no account files were changed',
      );
    }
  }

  private writeRegistry(registry: Registry): void {
    mkdirSync(this.dataDir, { recursive: true });
    this.writePrivate(
      path.join(this.dataDir, CLAUDE_REGISTRY),
      `${JSON.stringify(registry, null, 2)}\n`,
    );
  }

  private writePrivate(file: string, contents: string): void {
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      chmodSync(temp, 0o600);
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
  }
}

export type ClaudeUsageWindow = { used_percentage: number; resets_at: string | null };
export type ClaudeUsageReading = {
  fiveHour: ClaudeUsageWindow | null;
  sevenDay: ClaudeUsageWindow | null;
};

/**
 * One login's plan usage from Anthropic, the source of Claude Code's own /usage. It is not a
 * documented API (the owner chose it over waiting for a session to report, PM-395): any failure
 * or unexpected shape gives null, and the status line's readings carry on as before.
 */
export async function fetchClaudeUsage(token: string): Promise<ClaudeUsageReading | null> {
  try {
    const response = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as Record<string, unknown>;
    const window = (value: unknown): ClaudeUsageWindow | null => {
      const w = value as { utilization?: unknown; resets_at?: unknown } | null;
      if (!w || typeof w.utilization !== 'number') return null;
      return {
        used_percentage: w.utilization,
        resets_at: typeof w.resets_at === 'string' ? w.resets_at : null,
      };
    };
    const reading = { fiveHour: window(body.five_hour), sevenDay: window(body.seven_day) };
    return reading.fiveHour || reading.sevenDay ? reading : null;
  } catch {
    return null;
  }
}

/** sha256 of '': sessions started with an empty token, whatever the account, all report here. */
const EMPTY_TOKEN_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

function sameEmail(left: string | null, right: string | null): boolean {
  return !!left && !!right && left.trim().toLowerCase() === right.trim().toLowerCase();
}

/**
 * One Claude account: the same email, and the same plan when both are known. The plan check
 * guards against a stale email naming another account; two accounts on one plan stay possible.
 */
function sameLogin(
  left: { email: string | null; plan: string | null } | null,
  right: { email: string | null; plan: string | null } | null,
): boolean {
  if (!left || !right || !sameEmail(left.email, right.email)) return false;
  return !left.plan || !right.plan || left.plan === right.plan;
}

export function normalizeClaudeAuth(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (
    obj.claudeAiOauth &&
    typeof obj.claudeAiOauth === 'object' &&
    !Array.isArray(obj.claudeAiOauth)
  ) {
    const oauth = obj.claudeAiOauth as Record<string, unknown>;
    if (
      (typeof oauth.accessToken === 'string' && oauth.accessToken.length > 0) ||
      (typeof oauth.refreshToken === 'string' && oauth.refreshToken.length > 0)
    ) {
      return { claudeAiOauth: oauth };
    }
  }
  if (
    (typeof obj.accessToken === 'string' && obj.accessToken.length > 0) ||
    (typeof obj.refreshToken === 'string' && obj.refreshToken.length > 0)
  ) {
    return { claudeAiOauth: obj };
  }
  if (typeof obj.ANTHROPIC_API_KEY === 'string' && obj.ANTHROPIC_API_KEY.trim().length > 0) {
    return { ANTHROPIC_API_KEY: obj.ANTHROPIC_API_KEY.trim() };
  }
  return null;
}

export function extractClaudeAuthMeta(
  normalized: Record<string, unknown>,
  raw?: unknown,
): { email: string | null; plan: string | null } {
  const rawObj =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const oauth =
    normalized.claudeAiOauth &&
    typeof normalized.claudeAiOauth === 'object' &&
    !Array.isArray(normalized.claudeAiOauth)
      ? (normalized.claudeAiOauth as Record<string, unknown>)
      : {};
  const email =
    typeof rawObj.email === 'string' && rawObj.email.trim()
      ? rawObj.email.trim()
      : typeof oauth.email === 'string' && oauth.email.trim()
        ? oauth.email.trim()
        : null;
  const plan =
    typeof oauth.subscriptionType === 'string' && oauth.subscriptionType.trim()
      ? oauth.subscriptionType.trim()
      : typeof rawObj.plan === 'string' && rawObj.plan.trim()
        ? rawObj.plan.trim()
        : typeof normalized.ANTHROPIC_API_KEY === 'string'
          ? 'api_key'
          : null;
  return { email, plan };
}
