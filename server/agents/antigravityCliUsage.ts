import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { ProviderLimits, UsageWindow } from '../../shared/limits.js';
import type { NativeAccount } from '../../shared/nativeAccounts.js';
import { resolveArgv } from './resolve.js';

const USAGE_RUN_TIMEOUT_MS = 25_000;
const MAX_OUTPUT_BYTES = 512 * 1024;
const FIVE_HOUR_WINDOW_MINS = 300;
const WEEKLY_WINDOW_MINS = 10_080;
const EARLIEST_RESET_MS = Date.UTC(2000, 0, 1);
const UNTOUCHED_RESET_TOLERANCE_MS = 60_000;
const SIGN_IN_PROMPTS = ['Authentication required', 'Please sign in'];
const VERIFICATION_PROMPT = /Eligibility check failed|Verify your account/u;
const LINK_ONLY_SSH_CONNECTION = '127.0.0.1 0 127.0.0.1 0';
const DROPPED_PREFIX = /^(?:AGY_|ANTIGRAVITY_|GEMINI_|GOOGLE_|GCLOUD_|CLOUDSDK_|SSH_)/u;
const DROPPED_VARS = new Set([
  'BROWSER',
  'ELECTRON_RUN_AS_NODE',
  'WSL_DISTRO_NAME',
  'USERPROFILE',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
]);

const usageBucketSchema = z.object({
  id: z.string().optional(),
  description: z.string().optional(),
  window: z.string().optional(),
  remaining_fraction: z.number().min(0).max(1).optional(),
  reset_time: z.string().optional(),
  disabled: z.boolean().optional(),
});

const usageGroupSchema = z.object({
  name: z.string().optional(),
  buckets: z.array(usageBucketSchema).optional(),
});

const usageAnswerSchema = z.object({
  status: z.literal('SUCCESS'),
  command: z.object({
    name: z.literal('usage'),
    data: z.object({
      groups: z.array(usageGroupSchema),
    }),
  }),
});

export interface AntigravityCliProbeResult {
  status: 'fresh' | 'expired' | 'unavailable';
  renewedRaw?: string;
  usage?: NativeAccount['usage'];
  limits?: ProviderLimits | null;
  usageNote?: string;
}

export type AntigravityCliProbe = (rawCredential: string) => Promise<AntigravityCliProbeResult>;

function asksForSignIn(text: string): boolean {
  return SIGN_IN_PROMPTS.some((prompt) => text.includes(prompt));
}

function stopsRun(text: string): boolean {
  return asksForSignIn(text) || VERIFICATION_PROMPT.test(text);
}

function stopChild(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill();
  } catch {
    // Ignore already exited child.
  }
}

function isolatedEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    const upper = name.toUpperCase();
    if (value === undefined || DROPPED_PREFIX.test(upper) || DROPPED_VARS.has(upper)) continue;
    env[name] = value;
  }
  return {
    ...env,
    HOME: home,
    ...(process.platform === 'win32' ? { USERPROFILE: home } : {}),
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    SSH_CONNECTION: LINK_ONLY_SSH_CONNECTION,
  };
}

function jsonCandidates(output: string): string[] {
  const lines = output
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('{'));
  return [output.trim(), ...lines];
}

/** "Claude and GPT models" -> "Claude & GPT", "Gemini Models" -> "Gemini". */
function shortGroupName(name: string): string {
  return (
    name
      .replace(/\s+models?$/iu, '')
      .replace(/\s+and\s+/giu, ' & ')
      .trim() || name
  );
}

export function parseAgyUsageOutput(
  output: string,
  requestedAt = Date.now(),
): { usage: NativeAccount['usage']; limits: ProviderLimits | null } | null {
  for (const candidate of jsonCandidates(output)) {
    if (!candidate.startsWith('{')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    const answer = usageAnswerSchema.safeParse(parsed);
    if (!answer.success) continue;

    const usage: NativeAccount['usage'] = {
      fiveHour: null,
      weekly: null,
      updatedAt: new Date(requestedAt).toISOString(),
    };
    const windows = new Map<'fiveHour' | 'weekly', UsageWindow>();
    // agy limits each model group on its own (Gemini, Claude and GPT). One combined window would
    // show the worse group's number under a name that matches neither /usage line, so with
    // several groups each gets its own windows. The combined numbers above still drive rotation.
    const groups = answer.data.command.data.groups;
    const perGroup = groups.filter((g) => g.name && g.buckets?.length).length > 1;
    const groupWindows: UsageWindow[] = [];

    for (const group of groups) {
      for (const bucket of group.buckets ?? []) {
        if (bucket.disabled || bucket.remaining_fraction === undefined) continue;
        const label = (bucket.window || bucket.id || '').toLowerCase();
        const key: 'fiveHour' | 'weekly' | null = /weekly|week/.test(label)
          ? 'weekly'
          : /5h|5-hour|five/.test(label)
            ? 'fiveHour'
            : null;
        if (!key) continue;
        const windowMinutes = key === 'weekly' ? WEEKLY_WINDOW_MINS : FIVE_HOUR_WINDOW_MINS;
        const usedPercent = Math.max(
          0,
          Math.min(100, Math.round((1 - bucket.remaining_fraction) * 10_000) / 100),
        );
        const resetMs = bucket.reset_time ? Date.parse(bucket.reset_time) : Number.NaN;
        const untouched =
          bucket.remaining_fraction === 1 &&
          bucket.description === undefined &&
          Number.isFinite(resetMs) &&
          Math.abs(resetMs - requestedAt - windowMinutes * 60_000) <= UNTOUCHED_RESET_TOLERANCE_MS;
        const resetsAt =
          Number.isFinite(resetMs) && resetMs >= EARLIEST_RESET_MS && !untouched
            ? new Date(resetMs).toISOString()
            : null;

        usage[key] = Math.max(usage[key] ?? 0, Math.round(usedPercent));
        if (perGroup && group.name)
          groupWindows.push({
            label: `${shortGroupName(group.name)} ${key === 'weekly' ? 'weekly' : '5-hour'}`,
            windowMinutes,
            usedPercent,
            resetsAt,
          });
        if (!windows.has(key) || usedPercent > windows.get(key)!.usedPercent) {
          windows.set(key, {
            label: key === 'weekly' ? 'Weekly' : '5-hour',
            windowMinutes,
            usedPercent,
            resetsAt,
          });
        }
      }
    }

    return {
      usage,
      limits: windows.size
        ? {
            providerId: 'antigravity',
            source: 'Antigravity CLI',
            asOf: usage.updatedAt!,
            windows: perGroup && groupWindows.length ? groupWindows : [...windows.values()],
          }
        : null,
    };
  }
  return null;
}

/**
 * Probes and renews one saved Antigravity account inside an isolated temporary HOME using the
 * official `agy usage --json` CLI with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`. Because `agy` uses
 * file storage inside the isolated HOME, it never touches the shared Windows Credential Manager,
 * automatically refreshes expired 1-hour access tokens via `refresh_token`, writes the fresh token
 * back to the temp file so ProjectManager can persist it, and returns live quota.
 */
export async function probeAntigravityCliUsage(
  rawCredential: string,
  options: { agyBin?: string; timeoutMs?: number } = {},
): Promise<AntigravityCliProbeResult> {
  const timeoutMs = options.timeoutMs ?? USAGE_RUN_TIMEOUT_MS;
  const tempHome = mkdtempSync(path.join(os.tmpdir(), 'pm-agy-usage-'));
  const stateDir = path.join(tempHome, '.gemini', 'antigravity-cli');
  const tokenFile = path.join(stateDir, 'antigravity-oauth-token');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(tokenFile, rawCredential, { mode: 0o600 });

  let child: ChildProcess | null = null;
  try {
    const [cmd, ...args] = await resolveArgv([options.agyBin ?? 'agy', 'usage', '--json']);
    const requestedAt = Date.now();
    const proc = spawn(cmd!, args, {
      cwd: tempHome,
      env: isolatedEnv(tempHome),
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
    child = proc;

    const run = await new Promise<{ stdout: string; stderr: string; exitCode: number | null }>(
      (resolve, reject) => {
        let stdout = '';
        let stderr = '';
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          fn();
        };
        const timer = setTimeout(() => {
          stopChild(proc);
          finish(() => reject(new Error('Antigravity usage command timed out')));
        }, timeoutMs);

        proc.stdout.on('data', (chunk: Buffer) => {
          if (stdout.length < MAX_OUTPUT_BYTES) stdout += chunk.toString('utf8');
          if (stopsRun(stdout)) stopChild(proc);
        });
        proc.stderr.on('data', (chunk: Buffer) => {
          if (stderr.length < MAX_OUTPUT_BYTES) stderr += chunk.toString('utf8');
          if (stopsRun(stderr)) stopChild(proc);
        });
        proc.once('error', (err) => finish(() => reject(err)));
        proc.once('close', (exitCode) => finish(() => resolve({ stdout, stderr, exitCode })));
      },
    );

    const updatedRaw = existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8') : rawCredential;
    const renewedRaw = updatedRaw !== rawCredential ? updatedRaw : undefined;

    const parsed = parseAgyUsageOutput(run.stdout, requestedAt);
    if (parsed) {
      return {
        status: 'fresh',
        ...(renewedRaw ? { renewedRaw } : {}),
        usage: parsed.usage,
        limits: parsed.limits,
      };
    }

    const combined = `${run.stderr}\n${run.stdout}`;
    if (VERIFICATION_PROMPT.test(combined)) {
      return {
        status: 'unavailable',
        ...(renewedRaw ? { renewedRaw } : {}),
        usageNote: 'Google requires account verification for this Antigravity login.',
      };
    }
    if (asksForSignIn(combined)) {
      return {
        status: 'expired',
        ...(renewedRaw ? { renewedRaw } : {}),
      };
    }
    return {
      status: 'unavailable',
      ...(renewedRaw ? { renewedRaw } : {}),
    };
  } catch {
    return { status: 'unavailable' };
  } finally {
    if (child) stopChild(child);
    rmSync(tempHome, { recursive: true, force: true });
  }
}
