import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import type { AgentAutonomy, AgentPermissions, PermissionLevel } from '../../shared/types.js';
import type { Db } from '../db.js';
import { getSetting, setSetting } from '../store.js';
import { resolveArgv } from './resolve.js';

// Global agent permissions with per-CLI overrides, applied to interactive sessions at every
// (re)launch and used as the default level for one-shot runs. Each level maps onto the CLI's own
// documented permission model (from each CLI's --help):
//
//   CLI          read-only                        edit files                        full access
//   claude       --permission-mode plan           --permission-mode acceptEdits     --permission-mode bypassPermissions
//   codex        --sandbox read-only              --sandbox workspace-write         --sandbox danger-full-access + --ask-for-approval never
//   grok         --permission-mode plan           --permission-mode acceptEdits     --permission-mode bypassPermissions
//   antigravity  --mode plan                      --mode accept-edits               --dangerously-skip-permissions
//   opencode         config: edit deny, bash ask
//     edit: config edit allow, bash ask
//     full: config: every known tool allow (including external_directory, so work
//       outside the session folder stops asking); doom_loop still asks, as a backstop
//       against runaway repetition rather than a permission.
//
// 'cli' passes nothing: the CLI's own config and defaults apply (the default, so nothing changes
// until the user picks a level).
//
// Auto mode (PM-326, Claude only): `--permission-mode auto`. Before each action Claude Code's
// classifier checks it: actions it judges safe run without asking, risky ones (mass deletes,
// sending data out, running untrusted code) are blocked and Claude is steered elsewhere, and
// repeated blocks fall back to asking. Between acceptEdits (commands always ask) and
// bypassPermissions (nothing asks); not risk-free, so it is a Claude default, not a global level.
// It is Claude's default here: a session started, restarted or relaunched gets it unless Settings
// selects read, edit or full access, or the session was cycled while using auto or CLI defaults.
// A Claude
// Code without auto mode (older versions) gets acceptEdits instead, and the session log says so.

const KEY = 'agent_permissions';

export const DEFAULT_PERMISSIONS: AgentPermissions = {
  global: 'cli',
  providers: { claude: 'auto' },
};

/** CLIs with an auto mode of their own. */
export const AUTO_PROVIDERS = ['claude'];

/** Interactive-session flags per CLI and level. */
const SESSION_ARGS: Record<string, Partial<Record<AgentAutonomy | 'auto', string[]>>> = {
  claude: {
    read: ['--permission-mode', 'plan'],
    auto: ['--permission-mode', 'auto'],
    edit: ['--permission-mode', 'acceptEdits'],
    full: ['--permission-mode', 'bypassPermissions'],
  },
  codex: {
    read: ['--sandbox', 'read-only'],
    edit: ['--sandbox', 'workspace-write'],
    // Interactive sessions ask per the approval policy even inside a full sandbox, so full access
    // also says never. (One-shot `exec` runs have no approval flag; their autonomy args live in
    // providers.ts and stay sandbox-only.)
    full: ['--sandbox', 'danger-full-access', '--ask-for-approval', 'never'],
  },
  grok: {
    read: ['--permission-mode', 'plan'],
    edit: ['--permission-mode', 'acceptEdits'],
    full: ['--permission-mode', 'bypassPermissions'],
  },
  antigravity: {
    read: ['--mode', 'plan'],
    edit: ['--mode', 'accept-edits'],
    full: ['--dangerously-skip-permissions'],
  },
};

/** OpenCode has no permission flags: its `permission` config block, merged into the config. */
const OPENCODE_PERMISSION: Record<AgentAutonomy, Record<string, string>> = {
  read: { edit: 'deny', bash: 'ask', webfetch: 'allow' },
  edit: { edit: 'allow', bash: 'ask', webfetch: 'allow' },
  // Full access allows every known tool, including work outside the session folder
  // (external_directory, which otherwise asks on every cross-folder read). doom_loop is
  // deliberately left out: it fires only on identical repeated calls, a runaway signal rather
  // than ordinary work, so it keeps asking even at full access.
  full: {
    edit: 'allow',
    bash: 'allow',
    webfetch: 'allow',
    read: 'allow',
    glob: 'allow',
    grep: 'allow',
    task: 'allow',
    todowrite: 'allow',
    skill: 'allow',
    lsp: 'allow',
    question: 'allow',
    websearch: 'allow',
    external_directory: 'allow',
  },
};

/** CLIs ProjectManager can set a permission level for. */
export const PERMISSION_PROVIDERS = [...Object.keys(SESSION_ARGS), 'opencode'];

export function getPermissions(db: Db): AgentPermissions {
  const saved = getSetting<AgentPermissions>(db, KEY);
  // A CLI's own default (Claude's auto mode) applies until that CLI is given a level of its own.
  return {
    global: saved?.global ?? DEFAULT_PERMISSIONS.global,
    providers: { ...DEFAULT_PERMISSIONS.providers, ...(saved?.providers ?? {}) },
  };
}

/** Whether a Claude Code `--help` lists auto among its permission modes. */
export function helpOffersAuto(help: string): boolean {
  const choices = /--permission-mode[\s\S]*?\(choices:([^)]*)\)/.exec(help)?.[1];
  return choices ? /"auto"/.test(choices) : false;
}

const autoSupport = new Map<string, Promise<boolean | null>>();
const codexNoDaemonSupport = new Map<string, Promise<boolean>>();

/** Older Codex releases lack this flag. Probe the resolved executable without starting a session. */
export function codexOffersNoDaemon(binary: string): Promise<boolean> {
  let known = codexNoDaemonSupport.get(binary);
  if (!known) {
    known = (async () => {
      const argv = await resolveArgv([binary]).catch(() => null);
      const executable = argv?.[0];
      if (!argv || !executable) return false;
      return new Promise<boolean>((resolve) =>
        execFile(
          executable,
          [...argv.slice(1), 'resume', '--help'],
          { timeout: 15_000, windowsHide: true },
          (error, stdout) => resolve(!error && /^\s+--no-daemon\b/m.test(String(stdout))),
        ),
      );
    })();
    codexNoDaemonSupport.set(binary, known);
  }
  return known;
}

/**
 * Whether this Claude Code binary offers auto mode, asked once per binary (`--help`, no request
 * to the API). Null when it could not be asked: the launch then tries auto as configured.
 */
export function claudeOffersAuto(binary: string): Promise<boolean | null> {
  let known = autoSupport.get(binary);
  if (!known) {
    known = (async () => {
      // On Windows the same resolver the supervisor spawns with (a .cmd shim is unwrapped).
      const argv =
        process.platform === 'win32' ? await resolveArgv([binary]).catch(() => null) : [binary];
      if (!argv) return null;
      return new Promise<boolean | null>((resolve) =>
        execFile(
          argv[0]!,
          [...argv.slice(1), '--help'],
          { timeout: 15_000, windowsHide: true },
          (error, stdout) => resolve(error && !stdout ? null : helpOffersAuto(String(stdout))),
        ),
      );
    })();
    autoSupport.set(binary, known);
  }
  return known;
}

export function setPermissions(db: Db, value: AgentPermissions): AgentPermissions {
  setSetting(db, KEY, value);
  return value;
}

/**
 * How a run an orchestrator starts follows Settings (PM-419), as an interactive session would:
 * Claude's auto mode becomes `--permission-mode auto` on an edit run (when this Claude Code has
 * it), read/edit/full map onto the run autonomy of the same name, and 'cli' keeps edit. A run has
 * nobody to approve a command, so without this every shell command was denied.
 */
export function runLevel(
  perms: AgentPermissions,
  providerId: string,
  claudeAuto: boolean | null,
): { autonomy: AgentAutonomy; permissionMode?: 'auto' } {
  const level = effectiveLevel(perms, providerId);
  if (level === 'auto')
    return providerId === 'claude' && claudeAuto !== false
      ? { autonomy: 'edit', permissionMode: 'auto' }
      : { autonomy: 'edit' };
  return level === 'read' || level === 'full' ? { autonomy: level } : { autonomy: 'edit' };
}

/** The level that applies to one CLI: its own override, else the global level. */
export function effectiveLevel(perms: AgentPermissions, providerId: string): PermissionLevel {
  const own = perms.providers[providerId];
  return own && own !== 'inherit' ? own : perms.global;
}

/**
 * The permission mode a Claude Code screen shows in its footer ("⏵⏵ auto mode on (shift+tab to
 * cycle)"), as a `--permission-mode` value, or null when none is shown (the default mode, or no
 * footer on screen).
 */
export function claudeModeOnScreen(screen: string): string | null {
  const footer = screen
    .split('\n')
    .reverse()
    .find((line) => line.includes('(shift+tab to cycle)'));
  if (!footer) return null;
  if (/\bauto mode on\b/.test(footer)) return 'auto';
  if (/\baccept edits on\b/.test(footer)) return 'acceptEdits';
  if (/\bplan mode on\b/.test(footer)) return 'plan';
  if (/\bbypass permissions on\b/.test(footer)) return 'bypassPermissions';
  if (/\bdon['’]t ask on\b/.test(footer)) return 'dontAsk';
  return null;
}

/**
 * The launch command with the Settings permission level applied. `carried` is the mode a Claude
 * Code session was in before a relaunch (cycled with Shift+Tab). Keep it in auto or CLI default
 * mode. Explicit read, edit and full levels take effect on the next launch.
 */
export function withPermissions(
  providerId: string,
  level: PermissionLevel,
  command: string[],
  env: Record<string, string>,
  carried?: string | null,
  codexNoDaemon = false,
): { command: string[]; env: Record<string, string> } {
  if (
    providerId === 'claude' &&
    carried &&
    command.length > 0 &&
    !command.includes('--permission-mode') &&
    (level === 'auto' || level === 'cli') &&
    carried !== 'bypassPermissions'
  ) {
    return { command: [command[0]!, '--permission-mode', carried, ...command.slice(1)], env };
  }
  if (command.length === 0) return { command, env };
  if (providerId === 'opencode') {
    // Auto mode is Claude's own (PM-326): OpenCode keeps its defaults, as the other CLIs do.
    if (level === 'cli' || level === 'auto') return { command, env };
    const existing = JSON.parse(
      env.OPENCODE_CONFIG_CONTENT || process.env.OPENCODE_CONFIG_CONTENT || '{}',
    ) as Record<string, unknown>;
    const rules =
      existing.permission && typeof existing.permission === 'object' ? existing.permission : {};
    return {
      command,
      env: {
        ...env,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          ...existing,
          permission: { ...rules, ...OPENCODE_PERMISSION[level] },
        }),
      },
    };
  }
  const args = level === 'cli' ? undefined : SESSION_ARGS[providerId]?.[level];
  const permissionArgs = args && !command.includes(args[0]!) ? args : [];
  // Codex resume has its own sandbox and approval options. Put them on the resume command,
  // including when board config overrides appear before it.
  const resume = providerId === 'codex' ? command.indexOf('resume', 1) : -1;
  const insertAt = resume === -1 ? 1 : resume + 1;
  const dedicated = resume !== -1 && codexNoDaemon && !command.includes('--no-daemon');
  if (!permissionArgs.length && !dedicated) return { command, env };
  return {
    command: [
      ...command.slice(0, insertAt),
      ...permissionArgs,
      ...(dedicated ? ['--no-daemon'] : []),
      ...command.slice(insertAt),
    ],
    env,
  };
}

/**
 * The last permission mode seen on each Claude Code session's footer, kept across relaunches and
 * server restarts. A relaunch used to read only the live screen, and the footer is often not on it
 * (mid-turn, an open dialog, an empty log after a restart), which reset the session to the Settings
 * default. A mode is only replaced by a newer one seen on screen, never by "nothing seen".
 */
const seenModes = new Map<number, string>();
let modesFile: string | null = null;
let modesTimer: ReturnType<typeof setTimeout> | null = null;

export function persistModes(file: string): void {
  modesFile = file;
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
    for (const [id, mode] of Object.entries(saved))
      if (typeof mode === 'string' && !seenModes.has(Number(id))) seenModes.set(Number(id), mode);
  } catch {
    // Nothing saved yet, or unreadable: modes are learned again from the screen.
  }
}

/** Records the mode a session's footer shows now; a null (no footer on screen) changes nothing. */
export function rememberMode(sessionId: number, mode: string | null): void {
  if (!mode || seenModes.get(sessionId) === mode) return;
  seenModes.set(sessionId, mode);
  if (!modesFile || modesTimer) return;
  modesTimer = setTimeout(() => {
    modesTimer = null;
    try {
      writeFileSync(modesFile!, JSON.stringify(Object.fromEntries(seenModes)));
    } catch {
      // Best effort: the next relaunch falls back to the screen, then the Settings default.
    }
  }, 2000);
  modesTimer.unref?.();
}

export function rememberedMode(sessionId: number): string | null {
  return seenModes.get(sessionId) ?? null;
}

/** Drops a session's remembered mode: it was cycled back to the default, which shows no footer. */
export function forgetMode(sessionId: number): void {
  if (!seenModes.delete(sessionId) || !modesFile || modesTimer) return;
  modesTimer = setTimeout(() => {
    modesTimer = null;
    try {
      writeFileSync(modesFile!, JSON.stringify(Object.fromEntries(seenModes)));
    } catch {
      // Best effort, as in rememberMode.
    }
  }, 2000);
  modesTimer.unref?.();
}
