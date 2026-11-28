import { describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db.js';
import {
  claudeModeOnScreen,
  effectiveLevel,
  helpOffersAuto,
  runLevel,
  withPermissions,
} from './permissions.js';
import { buildDispatchArgv, getProvider } from './providers.js';

describe('agent permissions', () => {
  it('isolates a managed Codex resume when supported by the CLI', () => {
    const resume = ['codex', 'resume', 'pinned-id'];
    expect(withPermissions('codex', 'full', resume, {}, null, true).command).toEqual([
      'codex',
      'resume',
      '--sandbox',
      'danger-full-access',
      '--ask-for-approval',
      'never',
      '--no-daemon',
      'pinned-id',
    ]);
    expect(withPermissions('codex', 'cli', resume, {}, null, true).command).toEqual([
      'codex',
      'resume',
      '--no-daemon',
      'pinned-id',
    ]);
    const own = ['codex', 'resume', '--sandbox', 'read-only', 'pinned-id'];
    expect(withPermissions('codex', 'read', own, {}, null, true).command).toEqual([
      'codex',
      'resume',
      '--no-daemon',
      '--sandbox',
      'read-only',
      'pinned-id',
    ]);
    expect(withPermissions('codex', 'read', resume, {}, null, false).command).not.toContain(
      '--no-daemon',
    );
  });

  it('maps each level onto the CLI’s own flags, after the binary', () => {
    expect(withPermissions('claude', 'read', ['claude', '--resume', 'x'], {}).command).toEqual([
      'claude',
      '--permission-mode',
      'plan',
      '--resume',
      'x',
    ]);
    // Resume has its own options. Board configuration can precede the subcommand.
    expect(
      withPermissions('codex', 'full', ['codex', '-c', 'feature=true', 'resume', 'id'], {}).command,
    ).toEqual([
      'codex',
      '-c',
      'feature=true',
      'resume',
      '--sandbox',
      'danger-full-access',
      '--ask-for-approval',
      'never',
      'id',
    ]);
    expect(withPermissions('grok', 'edit', ['grok'], {}).command).toEqual([
      'grok',
      '--permission-mode',
      'acceptEdits',
    ]);
    expect(withPermissions('antigravity', 'full', ['agy'], {}).command).toEqual([
      'agy',
      '--dangerously-skip-permissions',
    ]);
  });

  it("leaves the CLI alone for 'cli', shells, and flags the user already set", () => {
    expect(withPermissions('claude', 'cli', ['claude'], {}).command).toEqual(['claude']);
    expect(withPermissions('shell', 'full', ['cmd.exe'], {}).command).toEqual(['cmd.exe']);
    const own = ['claude', '--permission-mode', 'acceptEdits'];
    expect(withPermissions('claude', 'read', own, {}).command).toEqual(own);
  });

  it('sets OpenCode through its permission config, merged with existing config', () => {
    const { env } = withPermissions('opencode', 'read', ['opencode'], {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        mcp: { projectmanager: {} },
        permission: { edit: 'allow', doom_loop: 'ask' },
      }),
    });
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toEqual({
      mcp: { projectmanager: {} },
      permission: { edit: 'deny', bash: 'ask', webfetch: 'allow', doom_loop: 'ask' },
    });
  });

  it('gives OpenCode full access to every known tool, including other project folders', () => {
    const { env } = withPermissions('opencode', 'full', ['opencode'], {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { projectmanager: {} } }),
    });
    const permission = JSON.parse(env.OPENCODE_CONFIG_CONTENT!).permission as Record<
      string,
      string
    >;
    expect(permission.edit).toBe('allow');
    expect(permission.bash).toBe('allow');
    expect(permission.external_directory).toBe('allow');
    expect(permission.doom_loop).toBeUndefined();
  });

  it('resolves per-CLI overrides against the global level', () => {
    const perms = {
      global: 'edit' as const,
      providers: { codex: 'read' as const, grok: 'inherit' as const },
    };
    expect(effectiveLevel(perms, 'codex')).toBe('read');
    expect(effectiveLevel(perms, 'grok')).toBe('edit');
    expect(effectiveLevel(perms, 'claude')).toBe('edit');
  });

  it('Grok one-shot runs now honour the chosen level', () => {
    expect(buildDispatchArgv(getProvider('grok')!, 'task', 'read')).toEqual([
      'grok',
      '--permission-mode',
      'plan',
      '-p',
      'task',
    ]);
  });

  it('stores settings via the API and rejects unknown CLIs or levels', async () => {
    const app = createApp(openDb(':memory:'));
    const call = (method: string, body?: unknown) =>
      app.request('/api/agents/permissions', {
        method,
        headers: { host: 'localhost', ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    // Claude starts in its auto mode until it is given a level of its own (PM-326).
    expect(await (await call('GET')).json()).toMatchObject({
      global: 'cli',
      providers: { claude: 'auto' },
    });
    const value = { global: 'edit', providers: { codex: 'read', claude: 'inherit' } };
    expect((await call('PUT', value)).status).toBe(200);
    expect(await (await call('GET')).json()).toMatchObject(value);
    expect((await call('PUT', { global: 'edit', providers: { claude: 'auto' } })).status).toBe(200);
    expect((await call('PUT', { global: 'edit', providers: { bogus: 'read' } })).status).toBe(400);
    expect((await call('PUT', { global: 'god', providers: {} })).status).toBe(400);
    // Auto mode is Claude Code's own: not a global level, and not for other CLIs.
    expect((await call('PUT', { global: 'auto', providers: {} })).status).toBe(400);
    expect((await call('PUT', { global: 'cli', providers: { codex: 'auto' } })).status).toBe(400);
  });
});

describe("Claude Code's auto mode (PM-326)", () => {
  it('is passed as --permission-mode auto, and a mode the session was cycled to still wins', () => {
    expect(withPermissions('claude', 'auto', ['claude', '--resume', 'x'], {}).command).toEqual([
      'claude',
      '--permission-mode',
      'auto',
      '--resume',
      'x',
    ]);
    expect(withPermissions('claude', 'auto', ['claude'], {}, 'plan').command).toEqual([
      'claude',
      '--permission-mode',
      'plan',
    ]);
    // A flag the user wrote themselves is left alone.
    expect(
      withPermissions('claude', 'auto', ['claude', '--permission-mode', 'acceptEdits'], {}).command,
    ).toEqual(['claude', '--permission-mode', 'acceptEdits']);
  });

  it('knows from --help whether this Claude Code has auto mode', () => {
    const help = (choices: string) =>
      `Options:
  --permission-mode <mode>   Permission mode to use for the session
                             (choices: ${choices})
  --resume`;
    // The real help wraps the choices over several lines.
    expect(helpOffersAuto(help('"acceptEdits", "auto",\n "bypassPermissions", "plan"'))).toBe(true);
    expect(helpOffersAuto(help('"acceptEdits", "bypassPermissions", "default", "plan"'))).toBe(
      false,
    );
    expect(helpOffersAuto('Usage: claude [options]')).toBe(false);
  });
});

describe('Claude Code mode across a relaunch', () => {
  const screen = (footer: string) =>
    `● Done.\n\n> \n────\n  ${footer} (shift+tab to cycle) · ← 2 agents\n`;

  it('reads the mode from the footer', () => {
    expect(claudeModeOnScreen(screen('⏵⏵ auto mode on'))).toBe('auto');
    expect(claudeModeOnScreen(screen('⏵⏵ accept edits on'))).toBe('acceptEdits');
    expect(claudeModeOnScreen(screen('⏸ plan mode on'))).toBe('plan');
    expect(claudeModeOnScreen(screen('⏵⏵ bypass permissions on'))).toBe('bypassPermissions');
    expect(claudeModeOnScreen('● Done.\n> \n  ? for shortcuts\n')).toBeNull();
  });

  it('applies explicit Settings levels over the previous mode', () => {
    const argv = ['claude', '--resume', 'x'];
    expect(withPermissions('claude', 'edit', argv, {}, 'auto').command).toEqual([
      'claude',
      '--permission-mode',
      'acceptEdits',
      '--resume',
      'x',
    ]);
    // Bypass only when Settings allows full access; otherwise the Settings level applies.
    expect(withPermissions('claude', 'edit', argv, {}, 'bypassPermissions').command).toEqual([
      'claude',
      '--permission-mode',
      'acceptEdits',
      '--resume',
      'x',
    ]);
    expect(withPermissions('claude', 'full', argv, {}, 'bypassPermissions').command[2]).toBe(
      'bypassPermissions',
    );
    expect(withPermissions('claude', 'read', argv, {}, 'acceptEdits').command[2]).toBe('plan');
    expect(withPermissions('claude', 'edit', argv, {}, null).command[2]).toBe('acceptEdits');
    // Other CLIs are untouched by a carried Claude mode.
    expect(withPermissions('codex', 'edit', ['codex'], {}, 'auto').command).toEqual([
      'codex',
      '--sandbox',
      'workspace-write',
    ]);
  });
});

describe('remembered Claude mode', () => {
  it('keeps the last seen mode and ignores a screen with no footer', async () => {
    const { rememberMode, rememberedMode } = await import('./permissions.js');
    rememberMode(901, 'auto');
    rememberMode(901, null);
    expect(rememberedMode(901)).toBe('auto');
    rememberMode(901, 'plan');
    expect(rememberedMode(901)).toBe('plan');
    expect(rememberedMode(902)).toBeNull();
  });
});

describe('orchestrator runs follow the Settings level (PM-419)', () => {
  const perms = (global: string, providers: Record<string, string> = {}) =>
    ({ global, providers }) as Parameters<typeof runLevel>[0];

  it('maps each level onto a run', () => {
    expect(runLevel(perms('cli', { claude: 'auto' }), 'claude', true)).toEqual({
      autonomy: 'edit',
      permissionMode: 'auto',
    });
    // A Claude Code without auto mode gets edit, as a session would.
    expect(runLevel(perms('cli', { claude: 'auto' }), 'claude', false)).toEqual({
      autonomy: 'edit',
    });
    // Auto mode is Claude's own: another CLI under a global auto keeps edit.
    expect(runLevel(perms('auto'), 'codex', null)).toEqual({ autonomy: 'edit' });
    expect(runLevel(perms('full'), 'codex', null)).toEqual({ autonomy: 'full' });
    expect(runLevel(perms('read'), 'claude', true)).toEqual({ autonomy: 'read' });
    expect(runLevel(perms('edit'), 'claude', true)).toEqual({ autonomy: 'edit' });
    expect(runLevel(perms('cli'), 'codex', null)).toEqual({ autonomy: 'edit' });
    expect(runLevel(perms('full', { codex: 'inherit' }), 'codex', null)).toEqual({
      autonomy: 'full',
    });
  });

  it("puts Claude's auto mode in place of the autonomy flag, and only for Claude", () => {
    expect(buildDispatchArgv(getProvider('claude')!, 'task', 'edit', [], 'auto')).toEqual([
      'claude',
      '--permission-mode',
      'auto',
      '-p',
      'task',
    ]);
    expect(buildDispatchArgv(getProvider('codex')!, 'task', 'edit', [], 'auto')).toEqual(
      buildDispatchArgv(getProvider('codex')!, 'task', 'edit'),
    );
  });
});
