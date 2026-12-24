import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../db.js';
import { insertProject } from '../store.js';
import { CodexAccounts, withCodexCredentialStore } from './codexAccounts.js';
import { AgentSupervisor } from './supervisor.js';
import * as providers from './providers.js';

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

function writeRolloutWithRateLimit(codexHome: string, usedPercent: number, resetsAtSec: number) {
  const dayDir = path.join(codexHome, 'sessions', '2026', '10', '17');
  mkdirSync(dayDir, { recursive: true });
  const line = JSON.stringify({
    timestamp: '2026-10-17T10:00:00.000Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        limit_id: 'codex',
        plan_type: 'pro',
        primary: {
          used_percent: usedPercent,
          window_minutes: 300,
          resets_at: resetsAtSec,
        },
      },
    },
  });
  writeFileSync(path.join(dayDir, 'rollout-2026-10-17T10-00-00-abc.jsonl'), `${line}\n`, 'utf8');
}

describe('CodexAccounts (PM-164)', () => {
  it('reads the saved profile from auth.json on resume while leaving the CLI default alone', () => {
    const resume = ['codex', 'resume', '--no-daemon', 'pinned-id'];
    expect(withCodexCredentialStore(resume, 'team-profile')).toEqual([
      'codex',
      '-c',
      'cli_auth_credentials_store="file"',
      'resume',
      '--no-daemon',
      'pinned-id',
    ]);
    expect(withCodexCredentialStore(resume, 'default')).toBe(resume);
  });
  let tmpDir: string;
  let defaultCodexHome: string;
  let prevCodexHome: string | undefined;
  let db: Db;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'pm-codex-accounts-'));
    defaultCodexHome = path.join(tmpDir, 'default-codex');
    mkdirSync(defaultCodexHome, { recursive: true });
    prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = defaultCodexHome;
    db = openDb(':memory:');
  });

  afterEach(() => {
    db.close();
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('carries trust for the exact folder and preserves destination decisions', () => {
    const accounts = new CodexAccounts(tmpDir, db);
    const saved = accounts.importAccount('Target', '{"OPENAI_API_KEY":"sk-test"}');
    const target = accounts.profile(saved.accounts[0]!.id).home;
    const cwd = path.join(tmpDir, 'project');
    const header = `[projects.${JSON.stringify(process.platform === 'win32' ? cwd.toLowerCase() : cwd)}]`;
    const source = path.join(defaultCodexHome, 'config.toml');
    const destination = path.join(target, 'config.toml');
    writeFileSync(source, `${header}\ntrust_level = "trusted"\n`);
    accounts.carryFolderTrust(defaultCodexHome, target, path.join(cwd, 'child'));
    expect(readFileSync(destination, 'utf8')).not.toContain('trust_level');
    accounts.carryFolderTrust(defaultCodexHome, target, cwd);
    expect(readFileSync(destination, 'utf8')).toContain(`${header}\ntrust_level = "trusted"`);
    writeFileSync(destination, `${header}\ntrust_level = "untrusted"\n`);
    accounts.carryFolderTrust(defaultCodexHome, target, cwd);
    expect(readFileSync(destination, 'utf8')).toBe(`${header}\ntrust_level = "untrusted"\n`);
  });

  it('keeps the current login when a saved refresh token was rejected and accepts its replacement', () => {
    const accounts = new CodexAccounts(tmpDir, db);
    const live = path.join(defaultCodexHome, 'auth.json');
    const team = (refresh_token: string) => JSON.stringify({ tokens: { refresh_token } });
    writeFileSync(live, team('old-test-token'));
    accounts.rejectRefresh(accounts.refreshFingerprint(defaultCodexHome)!);
    const id = accounts.importAccount('Team', team('old-test-token')).accounts[0]!.id;
    const personal = JSON.stringify({ OPENAI_API_KEY: 'sk-test-personal' });
    writeFileSync(live, personal);

    const reloaded = new CodexAccounts(tmpDir, db);
    expect(() => reloaded.setActive(id)).toThrow('Codex could not renew this login');
    expect(readFileSync(live, 'utf8')).toBe(personal);

    const replacement = team('new-test-token');
    writeFileSync(path.join(reloaded.profile(id).home, 'auth.json'), replacement);
    expect(reloaded.setActive(id).activeProfileId).toBe(id);
    expect(readFileSync(live, 'utf8')).toBe(personal);
  });

  it('retries the pinned Codex conversation after a failed start and a revoked login', async () => {
    const health = vi.spyOn(providers, 'providerBroken').mockResolvedValue(null);
    const supervisor = new AgentSupervisor(db, path.join(tmpDir, 'logs'), { dataDir: tmpDir });
    try {
      await supervisor.ready;
      const projectId = insertProject(db, 'Codex recovery', tmpDir);
      const mode = path.join(tmpDir, 'mode');
      const script = path.join(tmpDir, 'fake-codex.cjs');
      const resumeId = '019ef8dc-a4c1-7ae2-841a-e0f17c1e9b12';
      writeFileSync(
        script,
        `
        const mode = require('node:fs').readFileSync(${JSON.stringify(mode)}, 'utf8');
        if (mode === 'revoked') console.error('Error: account/read failed: Your refresh token was revoked.');
        if (mode !== 'ready' || process.argv[2] !== 'resume' || process.argv[3] !== '${resumeId}') process.exit(1);
        console.log('resumed original conversation');
        setInterval(() => {}, 1000);
      `,
      );
      const resume = JSON.stringify([process.execPath, script, 'resume', resumeId]);
      const id = Number(
        db
          .prepare(
            `INSERT INTO agent_sessions
        (project_id, name, provider_id, command_json, resume_json, cwd, status,
         desired_state, supervise, terminal, created_at, started_at, log_path)
        VALUES (?, 'Codex', 'codex', ?, ?, ?, 'dead', 'stopped', 1, 'pipe', ?, ?, ?)`,
          )
          .run(
            projectId,
            JSON.stringify({ command: [process.execPath, script], env: {} }),
            resume,
            tmpDir,
            new Date().toISOString(),
            new Date().toISOString(),
            path.join(tmpDir, 'recovery.log'),
          ).lastInsertRowid,
      );

      writeFileSync(mode, 'failed');
      await supervisor.startSession(id);
      await vi.waitFor(
        () => expect(supervisor.getSession(id)?.restartError).toContain('conversation failed'),
        { timeout: 5000 },
      );

      writeFileSync(mode, 'revoked');
      await supervisor.startSession(id);
      await vi.waitFor(
        () =>
          expect(supervisor.getSession(id)?.restartError).toContain(
            'Codex could not renew this login',
          ),
        { timeout: 5000 },
      );
      expect(supervisor.getSession(id)?.status).toBe('dead');

      writeFileSync(mode, 'ready');
      await supervisor.startSession(id);
      await vi.waitFor(
        () =>
          expect(supervisor.readSessionOutput(id, 0)?.data).toContain(
            'resumed original conversation',
          ),
        { timeout: 5000 },
      );
      expect(supervisor.getSession(id)?.restartError).toBeNull();
      expect(db.prepare('SELECT resume_json FROM agent_sessions WHERE id = ?').get(id)).toEqual({
        resume_json: resume,
      });
    } finally {
      await supervisor.shutdown();
      health.mockRestore();
    }
  });

  it('imports standard and flat OAuth auth.json files, extracts email/plan metadata, and syncs config.toml', () => {
    writeFileSync(path.join(defaultCodexHome, 'config.toml'), 'model = "gpt-5-codex"\n', 'utf8');
    const accounts = new CodexAccounts(tmpDir, db);

    const jwt = makeJwt({
      email: 'alice@example.com',
      'https://api.openai.com/auth': { chatgpt_plan_type: 'pro' },
    });
    const state1 = accounts.importAccount(
      'Work Pro',
      JSON.stringify({ tokens: { id_token: jwt, access_token: 'acc-1', refresh_token: 'ref-1' } }),
    );
    expect(state1.accounts).toHaveLength(1);
    expect(state1.accounts[0]?.name).toBe('Work Pro');
    expect(state1.accounts[0]?.email).toBe('alice@example.com');
    expect(state1.accounts[0]?.plan).toBe('pro');

    const profile1 = accounts.profile(state1.accounts[0]!.id);
    expect(readFileSync(path.join(profile1.home, 'config.toml'), 'utf8')).toContain('gpt-5-codex');

    // Flat CLIProxyAPI / OAuth format (`codex-auth import --cpa` style)
    const state2 = accounts.importAccount(
      'Backup Plus',
      JSON.stringify({
        access_token: 'flat-access',
        refresh_token: 'flat-refresh',
        email: 'bob@example.com',
        plan: 'plus',
      }),
    );
    expect(state2.accounts).toHaveLength(2);
    const second = state2.accounts[1]!;
    expect(second.email).toBe('bob@example.com');
    expect(second.plan).toBe('plus');
    const savedAuth = JSON.parse(
      readFileSync(path.join(accounts.profile(second.id).home, 'auth.json'), 'utf8'),
    ) as { tokens?: { access_token?: string } };
    expect(savedAuth.tokens?.access_token).toBe('flat-access');
  });

  it('defaults profiles into rotation, persists opt-out and preserves manual selection', () => {
    const accounts = new CodexAccounts(tmpDir, db);
    const state = accounts.importAccount(
      'Optional',
      JSON.stringify({ access_token: 'test-token' }),
    );
    const id = state.accounts[0]!.id;
    expect(state.accounts[0]!.autoSwitchEligible).toBe(true);
    expect(accounts.nextUnused('default', ['default'])).toBeNull();
    accounts.setAutoSwitchEligible(id, false);
    const reloaded = new CodexAccounts(tmpDir, db);
    expect(reloaded.state().accounts[0]!.autoSwitchEligible).toBe(false);
    expect(reloaded.nextUnused('default', ['default'])).toBeNull();
    expect(reloaded.setActive(id).activeProfileId).toBe(id);
    reloaded.setAutoSwitchEligible(id, true);
    expect(reloaded.nextUnused('default', ['default'])).toBeNull();
    expect(() => reloaded.setAutoSwitchEligible('missing', false)).toThrow('not found');
  });

  it('copies multi-chunk rollouts without reading them as a single string', () => {
    const accounts = new CodexAccounts(tmpDir, db);
    const state = accounts.importAccount('Chunked', JSON.stringify({ access_token: 'test-token' }));
    const target = accounts.profile(state.accounts[0]!.id);
    const id = '019ef8dc-a4c1-7ae2-841a-e0f17c1e9b14';
    const dir = path.join(defaultCodexHome, 'sessions', '2026');
    mkdirSync(dir, { recursive: true });
    const text = JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', text: 'x'.repeat(2_100_000) },
    });
    const sealed = JSON.stringify({
      type: 'response_item',
      payload: { type: 'reasoning', encrypted_content: 'sealed' },
    });
    writeFileSync(path.join(dir, `rollout-2026-${id}.jsonl`), text + '\n' + sealed + '\n' + text);
    expect(accounts.carryConversation(defaultCodexHome, target.home, id)).toBe(true);
    expect(readFileSync(accounts.findRollout(target.home, id)!, 'utf8')).toBe(text + '\n' + text);
  });

  it('says the disk is full, not that the conversation is missing, when the copy cannot be written', () => {
    const accounts = new CodexAccounts(tmpDir, db);
    const target = accounts.profile(
      accounts.importAccount('Full', JSON.stringify({ access_token: 'test-token' })).accounts[0]!
        .id,
    );
    const id = '019ef8dc-a4c1-7ae2-841a-e0f17c1e9b16';
    const file = path.join(defaultCodexHome, 'sessions', '2026', `rollout-2026-${id}.jsonl`);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '{"n":1}\n');
    vi.spyOn(accounts as unknown as { filteredCopy(): void }, 'filteredCopy').mockImplementation(
      () => {
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), {
          code: 'ENOSPC',
        });
      },
    );
    expect(() => accounts.carryConversation(defaultCodexHome, target.home, id)).toThrow(
      /disk is full/,
    );
  });

  it('keeps one path that follows the selected login, for CLIs that cannot change their environment', () => {
    const accounts = new CodexAccounts(tmpDir, db);
    const make = (name: string) => {
      const saved = accounts.importAccount(name, JSON.stringify({ access_token: `t-${name}` }));
      return saved.accounts.find((a) => a.name === name)!.id;
    };
    const first = make('Follow A');
    const second = make('Follow B');
    accounts.setActive(first);
    const link = accounts.currentHomeLink();
    expect(link).toBe(path.join(tmpDir, 'codex-current'));
    expect(realpathSync(link)).toBe(realpathSync(accounts.profile(first).home));
    // The same path now leads to the other login; the folder it used to lead to is untouched.
    accounts.setActive(second);
    expect(accounts.currentHomeLink()).toBe(link);
    expect(realpathSync(link)).toBe(realpathSync(accounts.profile(second).home));
    expect(existsSync(path.join(accounts.profile(first).home, 'auth.json'))).toBe(true);
  });

  it('removes old half-written copies in saved logins and nothing else', () => {
    const accounts = new CodexAccounts(tmpDir, db);
    const saved = accounts.importAccount('A', JSON.stringify({ access_token: 't-A' }));
    const home = accounts.profile(saved.accounts[0]!.id).home;
    const dir = path.join(home, 'sessions', '2026', '12');
    mkdirSync(dir, { recursive: true });
    const uuid = '3f0c2a54-9b1e-4d7a-8c55-0a1b2c3d4e5f';
    const name = `rollout-2026-12-01T00-00-00-${uuid}.jsonl`;
    const old = path.join(dir, `${name}.${uuid}.tmp`);
    const fresh = path.join(dir, `${name}.${uuid.replace('3f0c', '4a0c')}.tmp`);
    const rollout = path.join(dir, name);
    const other = path.join(dir, 'notes.tmp');
    for (const file of [old, fresh, rollout, other]) writeFileSync(file, 'x'.repeat(10));
    const longAgo = Date.now() / 1000 - 3 * 3600;
    for (const file of [old, rollout, other]) utimesSync(file, longAgo, longAgo);
    // The regular CLI home is never swept.
    const outside = path.join(defaultCodexHome, 'sessions', `${name}.${uuid}.tmp`);
    mkdirSync(path.dirname(outside), { recursive: true });
    writeFileSync(outside, 'x');
    utimesSync(outside, longAgo, longAgo);

    const result = accounts.pruneOrphanTempCopies();
    expect(result).toEqual({ removed: 1, bytes: 10 });
    expect(existsSync(old)).toBe(false);
    for (const file of [fresh, rollout, other, outside]) expect(existsSync(file)).toBe(true);
  });

  describe('pruneConversationCopies', () => {
    const id = '019ef8dc-a4c1-7ae2-841a-e0f17c1e9b30';
    const hourAhead = () => Date.now() + 60 * 60_000;
    function setup() {
      const accounts = new CodexAccounts(tmpDir, db);
      const homes = ['A', 'B', 'C'].map((name) => {
        const saved = accounts.importAccount(name, JSON.stringify({ access_token: `t-${name}` }));
        return accounts.profile(saved.accounts.find((a) => a.name === name)!.id).home;
      });
      const place = (home: string, text: string, seconds: number) => {
        const file = path.join(home, 'sessions', '2026', `rollout-2026-${id}.jsonl`);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, text);
        utimesSync(file, seconds, seconds);
        return file;
      };
      return { accounts, homes, place };
    }

    it('removes the copies in logins that are not kept, and nothing else', () => {
      const { accounts, homes, place } = setup();
      const files = homes.map((home) => place(home, '{"n":1}\n', 1_000));
      const original = place(defaultCodexHome, '{"n":1}\n', 1_000);
      const result = accounts.pruneConversationCopies(id, [homes[0]!], hourAhead());
      expect(result.removed).toBe(2);
      expect(existsSync(files[0]!)).toBe(true);
      expect(existsSync(files[1]!)).toBe(false);
      expect(existsSync(files[2]!)).toBe(false);
      // The regular CLI home is never touched.
      expect(existsSync(original)).toBe(true);
    });

    it('keeps a newer copy even in a login that is not kept', () => {
      const { accounts, homes, place } = setup();
      place(homes[0]!, '{"n":1}\n', 1_000);
      const newer = place(homes[1]!, '{"n":1}\n{"n":2}\n', 2_000);
      expect(accounts.pruneConversationCopies(id, [homes[0]!], hourAhead()).removed).toBe(0);
      expect(existsSync(newer)).toBe(true);
    });

    it('removes nothing when no kept login holds the conversation', () => {
      const { accounts, homes, place } = setup();
      const other = place(homes[1]!, '{"n":1}\n', 1_000);
      expect(accounts.pruneConversationCopies(id, [homes[0]!], hourAhead()).removed).toBe(0);
      expect(existsSync(other)).toBe(true);
    });

    it('leaves a copy that was written in the last ten minutes', () => {
      const { accounts, homes, place } = setup();
      place(homes[0]!, '{"n":1}\n', 1_000);
      const fresh = place(homes[1]!, '{"n":1}\n', 1_000);
      expect(accounts.pruneConversationCopies(id, [homes[0]!]).removed).toBe(0);
      expect(existsSync(fresh)).toBe(true);
    });

    it('forgets the resume point of a copy it removed', () => {
      const { accounts, homes, place } = setup();
      place(defaultCodexHome, '{"n":1}\n', 1_000);
      place(homes[0]!, '{"n":1}\n', 1_000);
      expect(accounts.carryConversation(defaultCodexHome, homes[1]!, id)).toBe(true);
      const copy = accounts.findRollout(homes[1]!, id)!;
      const state = () => JSON.stringify(accounts['copyState']());
      expect(state()).toContain(path.basename(homes[1]!));
      accounts.pruneConversationCopies(id, [homes[0]!], hourAhead());
      expect(existsSync(copy)).toBe(false);
      expect(state()).not.toContain(path.basename(homes[1]!));
    });
  });

  it('copies only the lines a rollout gained since the last sync', () => {
    const accounts = new CodexAccounts(tmpDir, db);
    const target = accounts.profile(
      accounts.importAccount('Grow', JSON.stringify({ access_token: 'test-token' })).accounts[0]!
        .id,
    );
    const id = '019ef8dc-a4c1-7ae2-841a-e0f17c1e9b15';
    const file = path.join(defaultCodexHome, 'sessions', '2026', `rollout-2026-${id}.jsonl`);
    mkdirSync(path.dirname(file), { recursive: true });
    const sealed = '{"type":"response_item","payload":{"type":"reasoning"}}\n';
    writeFileSync(file, '{"n":1}\n' + sealed);
    expect(accounts.carryConversation(defaultCodexHome, target.home, id)).toBe(true);
    const copy = accounts.findRollout(target.home, id)!;
    expect(readFileSync(copy, 'utf8')).toBe('{"n":1}\n');
    // Same size, so the copy still looks untouched: a changed byte proves the prefix isn't re-read.
    writeFileSync(copy, '{"n":9}\n');
    appendFileSync(file, '{"n":2}\n' + sealed + '{"n":3}\n');
    expect(accounts.carryConversation(defaultCodexHome, target.home, id)).toBe(true);
    expect(readFileSync(copy, 'utf8')).toBe('{"n":9}\n{"n":2}\n{"n":3}\n');
  });

  it('keeps its resume point when a live rollout ends in half a line', () => {
    const accounts = new CodexAccounts(tmpDir, db);
    const target = accounts.profile(
      accounts.importAccount('Live', JSON.stringify({ access_token: 'test-token' })).accounts[0]!
        .id,
    );
    const id = '019ef8dc-a4c1-7ae2-841a-e0f17c1e9b17';
    const file = path.join(defaultCodexHome, 'sessions', '2026', `rollout-2026-${id}.jsonl`);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '{"n":1}\n{"n":');
    expect(accounts.carryConversation(defaultCodexHome, target.home, id)).toBe(true);
    const copy = accounts.findRollout(target.home, id)!;
    expect(readFileSync(copy, 'utf8')).toBe('{"n":1}\n{"n":');
    // The prefix is not read again: a changed byte in it survives the next sync.
    writeFileSync(copy, '{"n":9}\n{"n":');
    appendFileSync(file, '2}\n');
    expect(accounts.carryConversation(defaultCodexHome, target.home, id)).toBe(true);
    expect(readFileSync(copy, 'utf8')).toBe('{"n":9}\n{"n":2}\n');
  });

  it('copies and brings up to date in the background with the same result', async () => {
    const accounts = new CodexAccounts(tmpDir, db);
    const target = accounts.profile(
      accounts.importAccount('Later', JSON.stringify({ access_token: 'test-token' })).accounts[0]!
        .id,
    );
    const id = '019ef8dc-a4c1-7ae2-841a-e0f17c1e9b18';
    const file = path.join(defaultCodexHome, 'sessions', '2026', `rollout-2026-${id}.jsonl`);
    mkdirSync(path.dirname(file), { recursive: true });
    const sealed = '{"type":"response_item","payload":{"type":"reasoning"}}\n';
    writeFileSync(file, '{"n":1}\n' + sealed + '{"n":');
    await expect(accounts.carryConversationAsync(defaultCodexHome, target.home, id)).resolves.toBe(
      true,
    );
    const copy = accounts.findRollout(target.home, id)!;
    expect(readFileSync(copy, 'utf8')).toBe('{"n":1}\n{"n":');
    appendFileSync(file, '2}\n' + sealed);
    await accounts.carryConversationAsync(defaultCodexHome, target.home, id);
    expect(readFileSync(copy, 'utf8')).toBe('{"n":1}\n{"n":2}\n');
  });

  it('switching to Default never copies a profile smaller copy over the original', () => {
    const accounts = new CodexAccounts(tmpDir, db);
    const profile = accounts.profile(
      accounts.importAccount('Copy', JSON.stringify({ access_token: 'test-token' })).accounts[0]!
        .id,
    );
    const id = '019ef8dc-a4c1-7ae2-841a-e0f17c1e9b16';
    const name = `rollout-2026-10-18-${id}.jsonl`;
    const original = path.join(defaultCodexHome, 'sessions', '2026', '10', '18', name);
    const copy = path.join(profile.home, 'sessions', '2026', '10', '18', name);
    mkdirSync(path.dirname(original), { recursive: true });
    mkdirSync(path.dirname(copy), { recursive: true });
    const sealed = '{"type":"response_item","payload":{"type":"reasoning"}}\n';
    const text = '{"n":1}\n' + sealed + '{"n":2}\n';
    writeFileSync(original, text);
    writeFileSync(copy, '{"n":1}\n{"n":2}\n'); // Filtered copy, made later: newer, smaller.
    const past = new Date(Date.now() - 3_600_000);
    utimesSync(original, past, past);
    accounts.setActive(profile.id);
    accounts.setActive(null);
    expect(readFileSync(original, 'utf8')).toBe(text);
    expect(statSync(original).mtimeMs).toBeCloseTo(past.getTime(), -2);
  });

  it('protects sequential CLI sign-ins by consuming each capture and switching only app profiles', () => {
    const login = (email: string, token: string) =>
      JSON.stringify({
        tokens: { id_token: makeJwt({ email }), account_id: email, refresh_token: token },
      });
    const file = path.join(defaultCodexHome, 'auth.json');
    const accounts = new CodexAccounts(tmpDir, db);
    writeFileSync(file, login('plus@example.com', 'plus-credential'));
    const plus = accounts.saveCurrentAccount().activeProfileId!;
    expect(existsSync(file)).toBe(false);

    writeFileSync(file, login('team@example.com', 'team-credential'));
    const team = accounts.saveCurrentAccount().activeProfileId!;
    expect(existsSync(file)).toBe(false);
    expect(team).not.toBe(plus);

    accounts.setActive(plus);
    expect(readFileSync(path.join(accounts.selectedHome(), 'auth.json'), 'utf8')).toContain(
      'plus-credential',
    );
    accounts.setActive(team);
    expect(readFileSync(path.join(accounts.selectedHome(), 'auth.json'), 'utf8')).toContain(
      'team-credential',
    );
    expect(existsSync(file)).toBe(false);
  });

  it('saves the current default CODEX_HOME login into the managed pool', () => {
    const jwt = makeJwt({
      email: 'default@example.com',
      'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' },
    });
    writeFileSync(
      path.join(defaultCodexHome, 'auth.json'),
      JSON.stringify({ tokens: { id_token: jwt, access_token: 'def-token' } }),
      'utf8',
    );
    const accounts = new CodexAccounts(tmpDir, db);
    expect(accounts.state().defaultAccount.available).toBe(true);
    expect(accounts.state().defaultAccount.email).toBe('default@example.com');

    const saved = accounts.saveCurrentAccount();
    expect(saved.accounts).toHaveLength(1);
    expect(saved.accounts[0]?.name).toBe('default@example.com');
    expect(saved.accounts[0]?.plan).toBe('plus');
    expect(saved.activeProfileId).toBe(saved.accounts[0]!.id);
    expect(accounts.selectedId()).toBe(saved.accounts[0]!.id);
    // The login stays where the CLIs run; saving again adds no second copy.
    expect(existsSync(path.join(defaultCodexHome, 'auth.json'))).toBe(true);
    expect(accounts.saveCurrentAccount().accounts).toHaveLength(1);
    expect(
      readFileSync(path.join(accounts.profile(saved.accounts[0]!.id).home, 'auth.json'), 'utf8'),
    ).toContain('def-token');
  });

  it('replaces a saved Team login without overwriting a personal login with the same email', async () => {
    const accounts = new CodexAccounts(tmpDir, db);
    const defaultFile = path.join(defaultCodexHome, 'auth.json');
    const login = (workspace: string, token: string) =>
      JSON.stringify({
        tokens: {
          id_token: makeJwt({ email: 'shared@example.com' }),
          access_token: token,
          account_id: workspace,
        },
      });
    writeFileSync(defaultFile, login('personal', 'personal-token'));
    const personal = accounts.saveCurrentAccount().accounts[0]!;
    writeFileSync(defaultFile, login('team', 'revoked-token'));
    const team = accounts.saveCurrentAccount().accounts[1]!;
    await accounts.refreshAccountUsage(team.id, async () => ({
      status: 'expired',
      checkedAt: new Date().toISOString(),
      limits: null,
    }));

    writeFileSync(defaultFile, login('team', 'renewed-token'));
    const state = accounts.saveCurrentAccount();
    expect(state.accounts).toHaveLength(2);
    expect(state.activeProfileId).toBe(team.id);
    expect(state.accounts[1]?.usageStatus).not.toBe('expired');
    accounts.setActive(personal.id);
    expect(readFileSync(path.join(accounts.selectedHome(), 'auth.json'), 'utf8')).toContain(
      'personal-token',
    );
    accounts.setActive(team.id);
    expect(readFileSync(path.join(accounts.selectedHome(), 'auth.json'), 'utf8')).toContain(
      'renewed-token',
    );
    const isolated = {
      ...JSON.parse(login('team', 'isolated-token')),
      last_refresh: '2026-11-28T12:00:00Z',
    };
    expect(accounts.importAccount('', JSON.stringify(isolated)).accounts).toHaveLength(2);
    expect(readFileSync(path.join(accounts.selectedHome(), 'auth.json'), 'utf8')).toContain(
      'isolated-token',
    );
    accounts.setActive(personal.id);
    expect(readFileSync(path.join(accounts.selectedHome(), 'auth.json'), 'utf8')).toContain(
      'personal-token',
    );
  });

  it('switches active account, toggles autoSwitch, renames, and removes unused accounts', () => {
    const accounts = new CodexAccounts(tmpDir, db);
    const state = accounts.importAccount(
      'Team Account',
      JSON.stringify({ OPENAI_API_KEY: 'sk-test-12345' }),
    );
    const id = state.accounts[0]!.id;

    expect(accounts.selectedId()).toBe('default');
    const activated = accounts.setActive(id);
    expect(activated.activeProfileId).toBe(id);
    expect(accounts.selectedId()).toBe(id);

    const toggled = accounts.setAutoSwitch(false);
    expect(toggled.autoSwitch).toBe(false);

    const renamed = accounts.renameAccount(id, 'Renamed Account');
    expect(renamed.accounts[0]?.name).toBe('Renamed Account');

    const removed = accounts.removeAccount(id);
    expect(removed.accounts).toHaveLength(0);
    expect(removed.activeProfileId).toBeNull();
  });

  it('only lets runs that are still going block removing an account', () => {
    const accounts = new CodexAccounts(tmpDir, db);
    const id = accounts.importAccount('Old', JSON.stringify({ OPENAI_API_KEY: 'sk-old' }))
      .accounts[0]!.id;
    const projectId = insertProject(db, 'old-runs', path.join(tmpDir, 'old-runs'));
    const addRun = (status: string, endedAt: string | null) =>
      db
        .prepare(
          `INSERT INTO agent_runs(project_id,name,provider_id,command_json,status,created_at,ended_at,log_path)
           VALUES (?,'run','codex',?,?,?,?,?)`,
        )
        .run(
          projectId,
          JSON.stringify({ command: ['codex'], env: {}, codexAccountId: id }),
          status,
          new Date().toISOString(),
          endedAt,
          path.join(tmpDir, `run-${status}.log`),
        ).lastInsertRowid;
    const running = addRun('running', null);
    addRun('succeeded', new Date().toISOString());
    expect(() => accounts.removeAccount(id)).toThrow(/before removing/);
    db.prepare('UPDATE agent_runs SET status = ?, ended_at = ? WHERE id = ?').run(
      'failed',
      new Date().toISOString(),
      Number(running),
    );
    expect(accounts.removeAccount(id).accounts).toHaveLength(0);
  });

  it('repoints stopped sessions when removing an account while still blocking on running sessions', () => {
    const accounts = new CodexAccounts(tmpDir, db);
    const id = accounts.importAccount('Expired', JSON.stringify({ OPENAI_API_KEY: 'sk-old' }))
      .accounts[0]!.id;
    const projectId = Number(
      db
        .prepare('INSERT INTO projects(name, path, created_at) VALUES (?, ?, ?)')
        .run('demo', tmpDir, new Date().toISOString()).lastInsertRowid,
    );
    const oldHome = path.join(tmpDir, 'codex-accounts', id);
    const addSession = (status: string) =>
      Number(
        db
          .prepare(
            `INSERT INTO agent_sessions(project_id, name, provider_id, command_json, cwd, status, desired_state, supervise, created_at, started_at, log_path, terminal)
             VALUES (?, 'Codex', 'codex', ?, ?, ?, 'stopped', 0, ?, ?, ?, 'pipe')`,
          )
          .run(
            projectId,
            JSON.stringify({
              command: ['codex'],
              env: { CODEX_HOME: oldHome },
              codexAccountId: id,
            }),
            tmpDir,
            status,
            new Date().toISOString(),
            new Date().toISOString(),
            path.join(tmpDir, `session-${status}.log`),
          ).lastInsertRowid,
      );
    const runningId = addSession('running');
    const stoppedId = addSession('exited');
    expect(() => accounts.removeAccount(id)).toThrow(/running Codex sessions/i);

    db.prepare("UPDATE agent_sessions SET status = 'exited' WHERE id = ?").run(runningId);
    expect(accounts.removeAccount(id).accounts).toHaveLength(0);

    const row = db
      .prepare('SELECT command_json FROM agent_sessions WHERE id = ?')
      .get(stoppedId) as { command_json: string };
    const parsed = JSON.parse(row.command_json) as {
      codexAccountId?: string;
      env?: { CODEX_HOME?: string };
    };
    expect(parsed.codexAccountId).toBe('default');
    expect(parsed.env?.CODEX_HOME).toBe(defaultCodexHome);
  });

  it('rotates to the next non-exhausted untried account on usage limits and migrates rollout files', async () => {
    writeFileSync(
      path.join(defaultCodexHome, 'auth.json'),
      JSON.stringify({ OPENAI_API_KEY: 'current' }),
    );
    const accounts = new CodexAccounts(tmpDir, db);
    const s1 = accounts.importAccount('Acc 1', JSON.stringify({ OPENAI_API_KEY: 'sk-1' }));
    const s2 = accounts.importAccount('Acc 2', JSON.stringify({ OPENAI_API_KEY: 'sk-2' }));
    const id1 = s1.accounts[0]!.id;
    const id2 = s2.accounts[1]!.id;

    const nowMs = Date.parse('2026-10-17T10:05:00.000Z');
    const futureSec = Math.floor(Date.parse('2026-10-17T12:00:00.000Z') / 1000);

    // Mark Acc 1 as exhausted (100% used) and Acc 2 as having plenty of quota (20% used).
    writeRolloutWithRateLimit(accounts.profile(id1).home, 100, futureSec);
    writeRolloutWithRateLimit(accounts.profile(id2).home, 20, futureSec);
    await accounts.refreshUsage(async (home) => ({
      status: 'fresh',
      checkedAt: new Date(nowMs).toISOString(),
      limits: {
        providerId: 'codex',
        source: 'test',
        asOf: new Date(nowMs).toISOString(),
        windows: [
          {
            label: '5-hour',
            windowMinutes: 300,
            usedPercent: home === accounts.profile(id2).home ? 20 : 100,
            resetsAt: new Date(futureSec * 1000).toISOString(),
          },
        ],
      },
    }));

    const next = accounts.nextUnused('default', ['default'], nowMs);
    expect(next?.id).toBe(id2);

    // The helper can still copy a rollout file. Account switching does not: Codex rejects
    // resuming another login's thread.
    const rolloutRel = path.join('sessions', '2026', '10', '17', 'rollout-conv-123.jsonl');
    const srcRollout = path.join(defaultCodexHome, rolloutRel);
    mkdirSync(path.dirname(srcRollout), { recursive: true });
    writeFileSync(srcRollout, '{"id":"conv-123"}\n', 'utf8');
    writeFileSync(
      path.join(defaultCodexHome, 'session_index.jsonl'),
      '{"id":"conv-123"}\n',
      'utf8',
    );

    accounts.copyRolloutToHome(defaultCodexHome, accounts.profile(id2).home, srcRollout);
    expect(readFileSync(path.join(accounts.profile(id2).home, rolloutRel), 'utf8')).toBe(
      '{"id":"conv-123"}\n',
    );
    expect(readFileSync(path.join(accounts.profile(id2).home, 'session_index.jsonl'), 'utf8')).toBe(
      '{"id":"conv-123"}\n',
    );
  });

  it('stores saved-profile credentials in that profile, not the shared keyring', () => {
    writeFileSync(
      path.join(defaultCodexHome, 'config.toml'),
      'model = "gpt-5-codex"\ncli_auth_credentials_store = "keyring"\n',
      'utf8',
    );
    const accounts = new CodexAccounts(tmpDir, db);
    const state = accounts.importAccount('Genzy', JSON.stringify({ OPENAI_API_KEY: 'sk-genzy' }));
    const home = accounts.profile(state.accounts[0]!.id).home;
    const saved = readFileSync(path.join(home, 'config.toml'), 'utf8');
    expect(saved.startsWith('cli_auth_credentials_store = "file"\n')).toBe(true);
    expect(saved).not.toContain('keyring');
    expect(readFileSync(path.join(defaultCodexHome, 'config.toml'), 'utf8')).toContain('keyring');
  });

  it('repairs a credential-store key placed inside a TOML table', () => {
    const config =
      'model = "gpt-5-codex"\n[notice]\ncli_auth_credentials_store = "keyring"\nhide_warning = true\n';
    writeFileSync(path.join(defaultCodexHome, 'config.toml'), config);
    const accounts = new CodexAccounts(tmpDir, db);
    const state = accounts.importAccount('Work', JSON.stringify({ OPENAI_API_KEY: 'sk-test' }));
    const file = path.join(accounts.profile(state.accounts[0]!.id).home, 'config.toml');
    const repaired = readFileSync(file, 'utf8');
    expect(repaired).toBe(
      'cli_auth_credentials_store = "file"\nmodel = "gpt-5-codex"\n[notice]\nhide_warning = true\n',
    );
    accounts.profile(state.accounts[0]!.id);
    expect(readFileSync(file, 'utf8')).toBe(repaired);
    expect(readFileSync(path.join(defaultCodexHome, 'config.toml'), 'utf8')).toBe(config);
  });

  it('reports account-switch restart progress throughout the stopped-process gap', async () => {
    const supervisor = new AgentSupervisor(db, path.join(tmpDir, 'logs'), { dataDir: tmpDir });
    try {
      await supervisor.ready;
      writeFileSync(path.join(defaultCodexHome, 'auth.json'), '{"OPENAI_API_KEY":"default"}');
      const accountId = supervisor.importCodexAccount('Next', '{"OPENAI_API_KEY":"next"}')
        .accounts[0]!.id;
      const projectId = insertProject(db, 'switch-progress', tmpDir);
      const id = Number(
        db
          .prepare(
            `INSERT INTO agent_sessions
        (project_id, name, provider_id, command_json, cwd, status, desired_state, supervise, created_at, started_at, log_path)
        VALUES (?, 'Codex', 'codex', ?, ?, 'running', 'running', 0, ?, ?, ?)`,
          )
          .run(
            projectId,
            JSON.stringify({ command: ['codex'], codexAccountId: 'default' }),
            tmpDir,
            new Date().toISOString(),
            new Date().toISOString(),
            path.join(tmpDir, 'logs', 'switch.log'),
          ).lastInsertRowid,
      );
      let release!: () => void;
      const stopped = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.spyOn(supervisor, 'stopSession').mockImplementation(async () => {
        db.prepare(
          "UPDATE agent_sessions SET status = 'killed', desired_state = 'stopped' WHERE id = ?",
        ).run(id);
        await stopped;
        return supervisor.getSession(id);
      });
      vi.spyOn(supervisor, 'startSession').mockImplementation(async () => {
        expect(supervisor.getSession(id)?.restartProgress).toBe('starting');
        db.prepare(
          "UPDATE agent_sessions SET status = 'running', desired_state = 'running' WHERE id = ?",
        ).run(id);
        return supervisor.getSession(id)!;
      });
      const thread = '019ef8dc-a4c1-7ae2-841a-e0f17c1e9b12';
      const folder = path.join(defaultCodexHome, 'sessions', '2026', '10', '18');
      mkdirSync(folder, { recursive: true });
      writeFileSync(
        path.join(folder, `rollout-${thread}.jsonl`),
        JSON.stringify({
          type: 'session_meta',
          payload: { id: thread, cwd: tmpDir, timestamp: new Date().toISOString() },
        }) + '\n',
      );
      db.prepare('UPDATE agent_sessions SET resume_json = ? WHERE id = ?').run(
        JSON.stringify(['codex', 'resume', thread]),
        id,
      );
      const pending = supervisor.switchSessionCodexAccount(id, accountId, { continuePrompt: true });
      // The conversation copy runs in the background first, so the stop comes a moment later.
      await vi.waitFor(() =>
        expect(supervisor.getSession(id)).toMatchObject({
          status: 'killed',
          restartProgress: 'stopping',
        }),
      );
      release();
      expect(await pending).toMatchObject({ status: 'running', restartProgress: 'restoring' });
      expect(
        (
          db
            .prepare('SELECT count(*) AS n FROM agent_input_queue WHERE session_id = ?')
            .get(id) as { n: number }
        ).n,
      ).toBe(1);
    } finally {
      vi.restoreAllMocks();
      await supervisor.shutdown();
    }
  });

  it('carries the conversation to the new login so the restarted CLI resumes it (PM-188)', async () => {
    const supervisor = new AgentSupervisor(db, path.join(tmpDir, 'logs'), { dataDir: tmpDir });
    try {
      await supervisor.ready;
      writeFileSync(path.join(defaultCodexHome, 'auth.json'), '{"OPENAI_API_KEY":"sk-default"}\n');
      const imported = supervisor.importCodexAccount(
        'Genzy',
        JSON.stringify({ OPENAI_API_KEY: 'sk-genzy' }),
      );
      const accountId = imported.accounts[0]!.id;
      const projectId = insertProject(db, 'carry', path.join(tmpDir, 'proj'));
      const resumeId = '019ef8dc-a4c1-7ae2-841a-e0f17c1e9b12';
      const rel = path.join(
        'sessions',
        '2026',
        '10',
        '18',
        `rollout-2026-10-18T00-00-00-${resumeId}.jsonl`,
      );
      const source = path.join(defaultCodexHome, rel);
      mkdirSync(path.dirname(source), { recursive: true });
      const lines = [
        { type: 'session_meta', payload: { id: resumeId } },
        { type: 'response_item', payload: { type: 'reasoning', encrypted_content: 'sealed' } },
        { type: 'response_item', payload: { type: 'message', role: 'user' } },
      ].map((item) => JSON.stringify(item));
      writeFileSync(source, `${lines.join('\n')}\n`);
      const sessionId = Number(
        db
          .prepare(
            `INSERT INTO agent_sessions
               (project_id, name, provider_id, command_json, resume_json, cwd, status,
                desired_state, supervise, created_at, started_at, log_path)
             VALUES (?, 'Codex', 'codex', ?, ?, ?, 'exited', 'stopped', 0, ?, ?, ?)`,
          )
          .run(
            projectId,
            JSON.stringify({
              command: ['codex'],
              env: { CODEX_HOME: defaultCodexHome },
              codexAccountId: 'default',
            }),
            JSON.stringify(['codex', 'resume', resumeId]),
            path.join(tmpDir, 'proj'),
            '2026-10-18T00:00:00.000Z',
            '2026-10-18T00:00:00.000Z',
            path.join(tmpDir, 'logs', 'session.log'),
          ).lastInsertRowid,
      );

      await expect(
        supervisor.switchSessionCodexAccount(sessionId, accountId, { automatic: true }),
      ).rejects.toThrow('Session ended');
      supervisor.setActiveCodexAccount(accountId, { activeOnly: true });
      expect(
        (
          db.prepare('SELECT command_json FROM agent_sessions WHERE id = ?').get(sessionId) as {
            command_json: string;
          }
        ).command_json,
      ).toContain('"codexAccountId":"default"');
      await supervisor.switchSessionCodexAccount(sessionId, accountId);

      const row = db
        .prepare('SELECT command_json, resume_json FROM agent_sessions WHERE id = ?')
        .get(sessionId) as { command_json: string; resume_json: string | null };
      const command = JSON.parse(row.command_json) as {
        codexFreshStart?: boolean;
        env?: Record<string, string>;
      };
      expect(command.codexFreshStart).toBeUndefined();
      expect(command.env?.CODEX_HOME).toBe(path.join(tmpDir, 'codex-accounts', accountId));
      expect(JSON.parse(row.resume_json!)).toEqual(['codex', 'resume', resumeId]);
      expect(readFileSync(path.join(defaultCodexHome, 'auth.json'), 'utf8')).toContain(
        'sk-default',
      );
      expect(readFileSync(source, 'utf8')).toContain('"message"');
      expect(readFileSync(path.join(tmpDir, 'codex-accounts', accountId, rel), 'utf8')).toContain(
        '"message"',
      );
    } finally {
      await supervisor.shutdown();
    }
  });

  it('refuses an account switch when its pinned conversation is missing', async () => {
    const supervisor = new AgentSupervisor(db, path.join(tmpDir, 'logs'), { dataDir: tmpDir });
    try {
      await supervisor.ready;
      writeFileSync(path.join(defaultCodexHome, 'auth.json'), '{"OPENAI_API_KEY":"sk-default"}\n');
      const imported = supervisor.importCodexAccount(
        'Genzy',
        JSON.stringify({ OPENAI_API_KEY: 'sk-genzy' }),
      );
      const accountId = imported.accounts[0]!.id;
      const projectId = insertProject(db, 'switch', path.join(tmpDir, 'proj'));
      const resumeId = '019ef8dc-a4c1-7ae2-841a-e0f17c1e9b12';
      const rolloutDir = path.join(defaultCodexHome, 'sessions', '2026', '10', '18');
      mkdirSync(rolloutDir, { recursive: true });
      writeFileSync(path.join(rolloutDir, 'rollout-old.jsonl'), '{"id":"old"}\n');
      const sessionId = Number(
        db
          .prepare(
            `INSERT INTO agent_sessions
               (project_id, name, provider_id, command_json, resume_json, cwd, status,
                desired_state, supervise, created_at, started_at, log_path)
             VALUES (?, 'Codex', 'codex', ?, ?, ?, 'exited', 'stopped', 0, ?, ?, ?)`,
          )
          .run(
            projectId,
            JSON.stringify({
              command: ['codex'],
              env: { CODEX_HOME: defaultCodexHome },
              codexAccountId: 'default',
            }),
            JSON.stringify(['codex', 'resume', resumeId]),
            path.join(tmpDir, 'proj'),
            '2026-10-18T00:00:00.000Z',
            '2026-10-18T00:00:00.000Z',
            path.join(tmpDir, 'logs', 'session.log'),
          ).lastInsertRowid,
      );

      await expect(supervisor.switchSessionCodexAccount(sessionId, accountId)).rejects.toThrow(
        'exact Codex conversation',
      );

      const row = db
        .prepare('SELECT command_json, resume_json FROM agent_sessions WHERE id = ?')
        .get(sessionId) as { command_json: string; resume_json: string | null };
      const command = JSON.parse(row.command_json) as {
        codexAccountId?: string;
        codexFreshStart?: boolean;
        env?: { CODEX_HOME?: string };
      };
      expect(JSON.parse(row.resume_json!)).toEqual(['codex', 'resume', resumeId]);
      expect(command.codexFreshStart).toBeUndefined();
      expect(command.codexAccountId).toBe('default');
      expect(command.env?.CODEX_HOME).toBe(defaultCodexHome);
      expect(existsSync(path.join(tmpDir, 'codex-accounts', accountId, 'sessions'))).toBe(false);
    } finally {
      await supervisor.shutdown();
    }
  });

  it('one running session with no findable conversation does not block the account switch', async () => {
    const supervisor = new AgentSupervisor(db, path.join(tmpDir, 'logs'), { dataDir: tmpDir });
    try {
      await supervisor.ready;
      writeFileSync(path.join(defaultCodexHome, 'auth.json'), '{"OPENAI_API_KEY":"sk-default"}\n');
      const accountId = supervisor.importCodexAccount(
        'Genzy',
        JSON.stringify({ OPENAI_API_KEY: 'sk-genzy' }),
      ).accounts[0]!.id;
      const projectId = insertProject(db, 'lost', path.join(tmpDir, 'proj'));
      // Begun under a saved login: its rollout is in no home the switch looks in.
      const sessionId = Number(
        db
          .prepare(
            `INSERT INTO agent_sessions
               (project_id, name, provider_id, command_json, resume_json, cwd, status,
                desired_state, supervise, created_at, started_at, log_path)
             VALUES (?, 'Codex', 'codex', ?, ?, ?, 'running', 'running', 0, ?, ?, ?)`,
          )
          .run(
            projectId,
            JSON.stringify({
              command: ['codex'],
              env: { CODEX_HOME: defaultCodexHome },
              codexAccountId: 'default',
            }),
            JSON.stringify(['codex', 'resume', '019ef8dc-a4c1-7ae2-841a-e0f17c1e9b19']),
            path.join(tmpDir, 'proj'),
            '2026-10-18T00:00:00.000Z',
            '2026-10-18T00:00:00.000Z',
            path.join(tmpDir, 'logs', 'lost.log'),
          ).lastInsertRowid,
      );
      expect(supervisor.setActiveCodexAccount(accountId).activeProfileId).toBe(accountId);
      expect(readFileSync(path.join(defaultCodexHome, 'auth.json'), 'utf8')).toContain(
        'sk-default',
      );
      // Left exactly as it was, so a restart cannot lose its conversation.
      const row = db
        .prepare('SELECT command_json, status FROM agent_sessions WHERE id = ?')
        .get(sessionId) as { command_json: string; status: string };
      expect(row.command_json).toContain('"codexAccountId":"default"');
      expect(row.status).toBe('running');
    } finally {
      await supervisor.shutdown();
    }
  });

  it('applies the selected Codex account to every Codex session, not just the one switched', async () => {
    const supervisor = new AgentSupervisor(db, path.join(tmpDir, 'logs'), { dataDir: tmpDir });
    try {
      await supervisor.ready;
      writeFileSync(path.join(defaultCodexHome, 'auth.json'), '{"OPENAI_API_KEY":"sk-default"}\n');
      const imported = supervisor.importCodexAccount(
        'Genzy',
        JSON.stringify({ OPENAI_API_KEY: 'sk-genzy' }),
      );
      const accountId = imported.accounts[0]!.id;
      const projectId = insertProject(db, 'switch-all', path.join(tmpDir, 'proj-all'));
      const insert = (name: string, account: string, home: string) =>
        Number(
          db
            .prepare(
              `INSERT INTO agent_sessions
                 (project_id, name, provider_id, command_json, resume_json, cwd, status,
                  desired_state, supervise, created_at, started_at, log_path)
               VALUES (?, ?, 'codex', ?, ?, ?, 'exited', 'stopped', 0, ?, ?, ?)`,
            )
            .run(
              projectId,
              name,
              JSON.stringify({
                command: ['codex'],
                env: { CODEX_HOME: home },
                codexAccountId: account,
              }),
              JSON.stringify([
                'codex',
                'resume',
                name === 'one'
                  ? '019ef8dc-a4c1-7ae2-841a-e0f17c1e9b12'
                  : '019ef8dc-a4c1-7ae2-841a-e0f17c1e9b13',
              ]),
              path.join(tmpDir, 'proj-all'),
              '2026-10-18T00:00:00.000Z',
              '2026-10-18T00:00:00.000Z',
              path.join(tmpDir, 'logs', `${name}.log`),
            ).lastInsertRowid,
        );
      const folder = path.join(defaultCodexHome, 'sessions', '2026', '10', '18');
      mkdirSync(folder, { recursive: true });
      writeFileSync(
        path.join(folder, 'rollout-019ef8dc-a4c1-7ae2-841a-e0f17c1e9b12.jsonl'),
        '{}\n',
      );
      writeFileSync(
        path.join(folder, 'rollout-019ef8dc-a4c1-7ae2-841a-e0f17c1e9b13.jsonl'),
        '{}\n',
      );
      const first = insert('one', 'default', defaultCodexHome);
      const second = insert('two', 'default', defaultCodexHome);

      await supervisor.switchSessionCodexAccount(first, accountId);
      const otherId = supervisor
        .importCodexAccount('Other', '{"OPENAI_API_KEY":"other"}')
        .accounts.find((a) => a.name === 'Other')!.id;
      await supervisor.switchSessionCodexAccount(second, otherId);
      await supervisor.switchSessionCodexAccount(first, accountId);
      // The other sessions follow one at a time, so wait for the queue.
      await supervisor.codexSwitchesSettled();

      const homes = [first, second].map((id) => {
        const row = db
          .prepare('SELECT command_json, resume_json FROM agent_sessions WHERE id = ?')
          .get(id) as { command_json: string; resume_json: string | null };
        return {
          resume: row.resume_json,
          command: JSON.parse(row.command_json) as {
            codexAccountId?: string;
            env?: { CODEX_HOME?: string };
          },
        };
      });
      for (const [index, session] of homes.entries()) {
        // Account changes preserve the exact pinned conversation.
        expect(JSON.parse(session.resume!)).toEqual([
          'codex',
          'resume',
          index === 0
            ? '019ef8dc-a4c1-7ae2-841a-e0f17c1e9b12'
            : '019ef8dc-a4c1-7ae2-841a-e0f17c1e9b13',
        ]);
        expect(session.command.codexAccountId).toBe(accountId);
        expect(session.command.env?.CODEX_HOME).toBe(
          path.join(tmpDir, 'codex-accounts', accountId),
        );
      }
      expect(supervisor.codexAccountsState().activeProfileId).toBe(accountId);
      expect(supervisor.getSession(second)?.codexAccountId).toBe(accountId);
    } finally {
      await supervisor.shutdown();
    }
  });
  it('moves sessions to a new login one at a time, and a newer choice replaces the waiting ones', async () => {
    const supervisor = new AgentSupervisor(db, path.join(tmpDir, 'logs'), { dataDir: tmpDir });
    try {
      await supervisor.ready;
      writeFileSync(path.join(defaultCodexHome, 'auth.json'), '{"OPENAI_API_KEY":"sk-default"}\n');
      const idOf = (name: string) =>
        supervisor
          .importCodexAccount(name, JSON.stringify({ OPENAI_API_KEY: `sk-${name}` }))
          .accounts.find((a) => a.name === name)!.id;
      const accountA = idOf('First');
      const accountB = idOf('Second');
      const projectId = insertProject(db, 'switch-queue', path.join(tmpDir, 'proj-queue'));
      const conversation = '019ef8dc-a4c1-7ae2-841a-e0f17c1e9b21';
      const folder = path.join(defaultCodexHome, 'sessions', '2026', '10', '18');
      mkdirSync(folder, { recursive: true });
      writeFileSync(path.join(folder, `rollout-${conversation}.jsonl`), '{}\n');
      const ids = ['one', 'two', 'three'].map((name) =>
        Number(
          db
            .prepare(
              `INSERT INTO agent_sessions
                 (project_id, name, provider_id, command_json, resume_json, cwd, status,
                  desired_state, supervise, created_at, started_at, log_path)
               VALUES (?, ?, 'codex', ?, ?, ?, 'exited', 'stopped', 0, ?, ?, ?)`,
            )
            .run(
              projectId,
              name,
              JSON.stringify({
                command: ['codex'],
                env: { CODEX_HOME: defaultCodexHome },
                codexAccountId: 'default',
              }),
              JSON.stringify(['codex', 'resume', conversation]),
              path.join(tmpDir, 'proj-queue'),
              '2026-10-18T00:00:00.000Z',
              '2026-10-18T00:00:00.000Z',
              path.join(tmpDir, 'logs', `${name}.log`),
            ).lastInsertRowid,
        ),
      );
      // The login stored on the session (getSession reports the Settings choice instead).
      const login = (id: number) =>
        (
          JSON.parse(
            (
              db.prepare('SELECT command_json FROM agent_sessions WHERE id = ?').get(id) as {
                command_json: string;
              }
            ).command_json,
          ) as { codexAccountId?: string }
        ).codexAccountId;

      await supervisor.switchSessionCodexAccount(ids[0]!, accountA);
      // The first waiting session starts at once; the third waits behind it.
      await vi.waitFor(() => expect(login(ids[1]!)).toBe(accountA));
      expect(login(ids[2]!)).toBe('default');

      // Choosing another login before the third has had its turn replaces its move.
      await supervisor.switchSessionCodexAccount(ids[0]!, accountB);
      await supervisor.codexSwitchesSettled();
      expect(ids.map(login)).toEqual([accountB, accountB, accountB]);
    } finally {
      await supervisor.shutdown();
    }
  });

  it('reads the selected saved login from its own credential home', async () => {
    const accounts = new CodexAccounts(tmpDir, db);
    const saved = accounts.importAccount(
      'Usage test',
      JSON.stringify({ OPENAI_API_KEY: 'fake-test-key' }),
    );
    const id = saved.accounts[0]!.id;
    accounts.setActive(id);
    const visited: string[] = [];
    const state = await accounts.refreshUsage(async (home) => {
      visited.push(home);
      return { status: 'expired', limits: null, checkedAt: new Date().toISOString() };
    });
    expect(visited).toEqual([accounts.profile(id).home]);
    expect(state.activeProfileId).toBe(id);
    expect(state.accounts[0]?.usageStatus).toBe('expired');
    expect(state.accounts[0]?.limits).toBeNull();
    expect(existsSync(path.join(defaultCodexHome, 'auth.json'))).toBe(false);
    expect(readFileSync(path.join(accounts.profile(id).home, 'auth.json'), 'utf8')).toContain(
      'fake-test-key',
    );
  });

  it('a switch moves usage with the logins, not the ~/.codex folder (PM-243)', async () => {
    const login = (email: string) =>
      JSON.stringify({ tokens: { id_token: makeJwt({ email }), access_token: email } });
    writeFileSync(path.join(defaultCodexHome, 'auth.json'), login('a@example.com'));
    const accounts = new CodexAccounts(tmpDir, db);
    const a = accounts.importAccount('A', login('a@example.com')).accounts[0]!;
    const b = accounts.importAccount('B', login('b@example.com')).accounts[1]!;
    const limits = (used: number) => ({
      providerId: 'codex',
      windows: [{ label: '5-hour', windowMinutes: 300, usedPercent: used, resetsAt: null }],
      asOf: new Date().toISOString(),
      source: 'test',
    });
    // A is in ~/.codex (read there, at 100%); B is read from its own folder (10%).
    await accounts.refreshUsage(async (home) => ({
      status: 'fresh',
      limits: limits(home === defaultCodexHome ? 100 : 10),
      checkedAt: new Date().toISOString(),
    }));
    const used = () =>
      Object.fromEntries(
        accounts.state().accounts.map((x) => [x.name, x.limits?.windows[0]?.usedPercent]),
      );
    expect(used()).toEqual({ A: 100, B: 10 });
    accounts.setActive(b.id);
    expect(used()).toEqual({ A: 100, B: 10 });
    expect(accounts.state().defaultAccount.limits?.windows[0]?.usedPercent).toBe(100);
    accounts.setActive(a.id);
    expect(used()).toEqual({ A: 100, B: 10 });
  });

  it('gives up on a usage read that never answers, so later refreshes are not stuck behind it', async () => {
    vi.useFakeTimers();
    try {
      const login = JSON.stringify({
        tokens: { id_token: makeJwt({ email: 'a@example.com' }), access_token: 'a' },
      });
      writeFileSync(path.join(defaultCodexHome, 'auth.json'), login);
      const accounts = new CodexAccounts(tmpDir, db);
      accounts.importAccount('A', login);
      const stuck = accounts.refreshUsage(() => new Promise(() => undefined));
      expect(accounts.state().usageRefreshing).toBe(true);
      await vi.advanceTimersByTimeAsync(46_000);
      await stuck;
      expect(accounts.state().usageRefreshing).toBe(false);
      // A new refresh starts and completes normally.
      const fresh = await accounts.refreshUsage(async () => ({
        status: 'unavailable',
        limits: null,
        checkedAt: new Date().toISOString(),
      }));
      expect(fresh.usageRefreshing).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps in-flight quota attributed to its credential home after switching', async () => {
    const login = (email: string) =>
      JSON.stringify({ tokens: { id_token: makeJwt({ email }), access_token: email } });
    writeFileSync(path.join(defaultCodexHome, 'auth.json'), login('a@example.com'));
    const accounts = new CodexAccounts(tmpDir, db);
    accounts.importAccount('A', login('a@example.com'));
    const b = accounts.importAccount('B', login('b@example.com')).accounts[1]!;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const refresh = accounts.refreshUsage(async (home) => {
      if (home === defaultCodexHome) await waiting;
      return {
        status: 'fresh',
        checkedAt: new Date().toISOString(),
        limits: {
          providerId: 'codex',
          source: 'test',
          asOf: new Date().toISOString(),
          windows: [
            {
              label: '5-hour',
              windowMinutes: 300,
              usedPercent: home === defaultCodexHome ? 100 : 15,
              resetsAt: null,
            },
          ],
        },
      };
    });
    accounts.setActive(b.id);
    writeRolloutWithRateLimit(defaultCodexHome, 100, Math.floor(Date.now() / 1000) + 3600);
    release();
    await refresh;
    expect(accounts.state().defaultAccount.limits?.windows[0]?.usedPercent).toBe(100);
    await accounts.refreshUsage(async () => ({
      status: 'fresh',
      checkedAt: new Date().toISOString(),
      limits: {
        providerId: 'codex',
        source: 'test',
        asOf: new Date().toISOString(),
        windows: [{ label: '5-hour', windowMinutes: 300, usedPercent: 15, resetsAt: null }],
      },
    }));
    expect(accounts.state().defaultAccount.limits?.windows[0]?.usedPercent).toBe(15);
    expect(
      accounts.state().accounts.find((a) => a.id === b.id)?.limits?.windows[0]?.usedPercent,
    ).toBe(15);
  });

  it('rejects cached quota after external login replacement, including across restart', async () => {
    const login = (id: string) =>
      JSON.stringify({
        tokens: {
          account_id: id,
          id_token: makeJwt({ email: 'same@example.com' }),
          access_token: id,
        },
      });
    writeFileSync(path.join(defaultCodexHome, 'auth.json'), login('account-a'));
    const accounts = new CodexAccounts(tmpDir, db);
    await accounts.refreshUsage(async () => ({
      status: 'fresh',
      checkedAt: new Date().toISOString(),
      limits: {
        providerId: 'codex',
        source: 'test',
        asOf: new Date().toISOString(),
        windows: [{ label: '5-hour', windowMinutes: 300, usedPercent: 99, resetsAt: null }],
      },
    }));
    writeFileSync(path.join(defaultCodexHome, 'auth.json'), login('account-b'));
    expect(accounts.state().defaultAccount.limits).toBeNull();
    expect(new CodexAccounts(tmpDir, db).state().defaultAccount.limits).toBeNull();
  });

  it('failed refresh preserves the quota observation time and does not present it as fresh', async () => {
    writeFileSync(
      path.join(defaultCodexHome, 'auth.json'),
      JSON.stringify({ OPENAI_API_KEY: 'test' }),
    );
    const accounts = new CodexAccounts(tmpDir, db);
    const asOf = '2026-10-24T00:00:00Z';
    await accounts.refreshUsage(async () => ({
      status: 'fresh',
      checkedAt: asOf,
      limits: {
        providerId: 'codex',
        source: 'test',
        asOf,
        windows: [{ label: '5-hour', windowMinutes: 300, usedPercent: 20, resetsAt: null }],
      },
    }));
    const state = await accounts.refreshUsage(async () => ({
      status: 'unavailable',
      checkedAt: '2026-10-24T00:01:00Z',
      limits: null,
    }));
    expect(state.defaultAccount.usageStatus).toBe('unavailable');
    expect(state.defaultAccount.usageCheckedAt).toBe(asOf);
    expect(state.defaultAccount.limits?.windows[0]?.usedPercent).toBe(20);
  });

  it('individual refresh of the active profile reads its own credential', async () => {
    const accounts = new CodexAccounts(tmpDir, db);
    const a = accounts.importAccount('A', JSON.stringify({ OPENAI_API_KEY: 'test-a' }))
      .accounts[0]!;
    accounts.importAccount('B', JSON.stringify({ OPENAI_API_KEY: 'test-b' }));
    accounts.setActive(a.id);
    const reader = vi.fn(async () => ({
      status: 'unavailable' as const,
      checkedAt: new Date().toISOString(),
      limits: null,
    }));
    await accounts.refreshAccountUsage(a.id, reader);
    expect(reader.mock.calls).toHaveLength(1);
    expect(reader).toHaveBeenCalledWith(accounts.profile(a.id).home);
  });

  it('requires verified exhaustion and ranks fresh candidates by 5-hour quota first', async () => {
    writeFileSync(
      path.join(defaultCodexHome, 'auth.json'),
      JSON.stringify({ OPENAI_API_KEY: 'current' }),
    );
    const accounts = new CodexAccounts(tmpDir, db);
    const a = accounts.importAccount('A', JSON.stringify({ OPENAI_API_KEY: 'a' })).accounts[0]!;
    const b = accounts.importAccount('B', JSON.stringify({ OPENAI_API_KEY: 'b' })).accounts[1]!;
    const now = Date.now();
    const read = (used: number, status: 'fresh' | 'unavailable' = 'fresh', age = 0) =>
      accounts.refreshUsage(async (home) => ({
        status,
        checkedAt: new Date(now - age).toISOString(),
        limits: {
          providerId: 'codex',
          source: 'test',
          asOf: new Date(now - age).toISOString(),
          windows: [
            {
              label: '5-hour',
              windowMinutes: 300,
              usedPercent:
                home === defaultCodexHome ? used : home === accounts.profile(a.id).home ? 10 : 30,
              resetsAt: new Date(now + 3600000).toISOString(),
            },
            {
              label: 'Weekly',
              windowMinutes: 10080,
              usedPercent: home === accounts.profile(a.id).home ? 90 : 20,
              resetsAt: new Date(now + 3600000).toISOString(),
            },
          ],
        },
      }));
    expect(accounts.nextUnused('default', ['default'], now)).toBeNull();
    await read(99);
    expect(accounts.nextUnused('default', ['default'], now)).toBeNull();
    // The CLI's own limit message is a second signal: a meter within 5% of its end is enough.
    expect(accounts.nextUnused('default', ['default'], now, true)?.id).toBe(a.id);
    await read(94);
    expect(accounts.nextUnused('default', ['default'], now, true)).toBeNull();
    // 99.6% used is not exhausted on the meter alone.
    await read(99.6);
    expect(accounts.nextUnused('default', ['default'], now)).toBeNull();
    await read(100);
    expect(accounts.nextUnused('default', ['default'], now)?.id).toBe(a.id);
    accounts.setAutoSwitchEligible(a.id, false);
    expect(accounts.nextUnused('default', ['default'], now)?.id).toBe(b.id);
    expect(accounts.nextUnused('default', ['default', b.id], now)).toBeNull();
    await read(100, 'unavailable');
    expect(accounts.nextUnused('default', ['default'], now)).toBeNull();
    await read(100, 'fresh', 120000);
    expect(accounts.nextUnused('default', ['default'], now)).toBeNull();
    await read(100);
    expect(accounts.nextUnused('default', ['default'], now + 3600001)).toBeNull();
  });

  it('breaks quota ties by weekly, then the saved order, and lets a reset account back in', async () => {
    writeFileSync(
      path.join(defaultCodexHome, 'auth.json'),
      JSON.stringify({ OPENAI_API_KEY: 'current' }),
    );
    const accounts = new CodexAccounts(tmpDir, db);
    for (const name of ['A', 'B', 'C'])
      accounts.importAccount(name, JSON.stringify({ OPENAI_API_KEY: name }));
    const [a, b, c] = accounts.state().accounts;
    const now = Date.now();
    // Remaining [5-hour, weekly] per account; the default login is exhausted.
    const read = (left: Record<string, [number, number]>) =>
      accounts.refreshUsage(async (home) => {
        const id = [a!, b!, c!].find((x) => accounts.profile(x.id).home === home)?.id;
        const [fiveHour, weekly] = id ? left[id]! : [0, 50];
        return {
          status: 'fresh' as const,
          checkedAt: new Date(now).toISOString(),
          limits: {
            providerId: 'codex',
            source: 'test',
            asOf: new Date(now).toISOString(),
            windows: [
              {
                label: '5-hour',
                windowMinutes: 300,
                usedPercent: 100 - fiveHour,
                resetsAt: new Date(now + 3600000).toISOString(),
              },
              {
                label: 'Weekly',
                windowMinutes: 10080,
                usedPercent: 100 - weekly,
                resetsAt: new Date(now + 86400000).toISOString(),
              },
            ],
          },
        };
      });
    await read({ [a!.id]: [40, 60], [b!.id]: [40, 90], [c!.id]: [100, 5] });
    expect(accounts.nextUnused('default', ['default'], now)?.id).toBe(c!.id);
    await read({ [a!.id]: [40, 60], [b!.id]: [40, 90], [c!.id]: [40, 5] });
    expect(accounts.nextUnused('default', ['default'], now)?.id).toBe(b!.id);
    await read({ [a!.id]: [40, 60], [b!.id]: [40.3, 59.8], [c!.id]: [0, 100] });
    expect(accounts.nextUnused('default', ['default'], now)?.id).toBe(a!.id);
    accounts.setOrder([c!.id, b!.id, a!.id]);
    expect(accounts.state().accounts.map((x) => x.id)).toEqual([c!.id, b!.id, a!.id]);
    expect(accounts.nextUnused('default', ['default'], now)?.id).toBe(b!.id);
    // A tried account is back only once a reading taken after it was left shows quota.
    expect(accounts.quotaRecovered(c!.id, now - 1, now)).toBe(false);
    expect(accounts.quotaRecovered(a!.id, now, now)).toBe(false);
    expect(accounts.quotaRecovered(a!.id, now - 1, now)).toBe(true);
  });

  it('keeps usage for every profile across restarts and re-reads only stale ones (PM-173)', async () => {
    const accounts = new CodexAccounts(tmpDir, db);
    for (const name of ['One', 'Two'])
      accounts.importAccount(name, JSON.stringify({ OPENAI_API_KEY: `fake-${name}` }));
    const [one, two] = accounts
      .state()
      .accounts.map((a) => path.join(tmpDir, 'codex-accounts', a.id));
    const limits = (used: number) => ({
      providerId: 'codex',
      windows: [{ label: '5-hour', windowMinutes: 300, usedPercent: used, resetsAt: null }],
      asOf: new Date().toISOString(),
      source: 'test',
    });
    const now = Date.now();
    const done = await accounts.refreshUsage(async (home) => ({
      status: 'fresh',
      limits: limits(home === one ? 40 : 70),
      checkedAt: new Date(now).toISOString(),
    }));
    expect(done.usageRefreshing).toBe(false);
    expect(done.accounts.map((a) => a.limits?.windows[0]?.usedPercent)).toEqual([40, 70]);

    // A restart: a new instance has the same usage from the database.
    const restarted = new CodexAccounts(tmpDir, db);
    expect(restarted.state().accounts.map((a) => a.limits?.windows[0]?.usedPercent)).toEqual([
      40, 70,
    ]);

    // Nothing is older than the limit: no background read starts.
    const visited: string[] = [];
    const reader = async (home: string) => {
      visited.push(home);
      return { status: 'unavailable' as const, limits: null, checkedAt: new Date().toISOString() };
    };
    restarted.refreshUsageIfStale(10 * 60_000, now + 60_000, reader);
    expect(restarted.state().usageRefreshing).toBe(false);

    // Later, both are stale: a background read starts; a failed read keeps the known numbers.
    restarted.refreshUsageIfStale(10 * 60_000, now + 11 * 60_000, reader);
    expect(restarted.state().usageRefreshing).toBe(true);
    await vi.waitFor(() => expect(restarted.state().usageRefreshing).toBe(false));
    expect(visited.sort()).toEqual([one, two].sort());
    const after = restarted.state().accounts;
    expect(after.map((a) => a.usageStatus)).toEqual(['unavailable', 'unavailable']);
    expect(after.map((a) => a.limits?.windows[0]?.usedPercent)).toEqual([40, 70]);
  });
});

describe('CodexAccounts usage per account (PM-173)', () => {
  let tmpDir: string;
  let prevCodexHome: string | undefined;
  let db: Db;
  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'pm-codex-usage-'));
    mkdirSync(path.join(tmpDir, 'default-codex'), { recursive: true });
    prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = path.join(tmpDir, 'default-codex');
    db = openDb(':memory:');
  });
  afterEach(() => {
    db.close();
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reads a login saved twice only once, from the default copy, and shares its usage', async () => {
    const auth = (email: string) =>
      JSON.stringify({
        tokens: { id_token: makeJwt({ email }), access_token: 'a', refresh_token: 'r' },
      });
    writeFileSync(path.join(tmpDir, 'default-codex', 'auth.json'), auth('same@example.com'));
    const accounts = new CodexAccounts(tmpDir, db);
    accounts.importAccount('Copy', auth('SAME@example.com'));
    accounts.importAccount('Other', auth('other@example.com'));
    const visited: string[] = [];
    const state = await accounts.refreshUsage(async (home) => {
      visited.push(path.basename(home));
      return {
        status: 'fresh',
        limits: {
          providerId: 'codex',
          windows: [{ label: '5-hour', windowMinutes: 300, usedPercent: 55, resetsAt: null }],
          asOf: new Date().toISOString(),
          source: 'test',
        },
        checkedAt: new Date().toISOString(),
      };
    });
    const other = state.accounts.find((a) => a.name === 'Other')!;
    // The default copy and the other account are read; the second copy is never started.
    expect(visited.sort()).toEqual(['default-codex', other.id].sort());
    const copy = state.accounts.find((a) => a.name === 'Copy')!;
    expect(copy.limits?.windows[0]?.usedPercent).toBe(55);
    expect(copy.usageStatus).toBe('fresh');
  });
});

describe('Codex workspace name', () => {
  it('shows the workspace read with usage on its account row, and keeps it when a later read lacks it', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'pm-ws-'));
    const db = openDb(':memory:');
    const accounts = new CodexAccounts(root, db);
    const state = accounts.importAccount('Team', '{"OPENAI_API_KEY":"fixture"}');
    const id = state.accounts[0]!.id;
    const at = new Date().toISOString();
    await accounts.refreshUsage(async () => ({
      status: 'unavailable',
      limits: null,
      checkedAt: at,
      workspaceName: 'Gearinc',
    }));
    expect(accounts.state().accounts.find((a) => a.id === id)?.workspace).toBe('Gearinc');
    await accounts.refreshUsage(async () => ({
      status: 'unavailable',
      limits: null,
      checkedAt: at,
    }));
    expect(accounts.state().accounts.find((a) => a.id === id)?.workspace).toBe('Gearinc');
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
});
