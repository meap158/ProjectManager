import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveArgv } from './resolve.js';

const PROBE_TIMEOUT_MS = 20_000;
const MAX_LINE_BYTES = 1024 * 1024;
const AUTH_ERROR_PATTERN =
  /unauth|not signed in|sign in|login required|expired|invalid.*token|revoked|refresh.*fail|cached_token/i;

export interface GrokCliProbeResult {
  status: 'fresh' | 'expired' | 'unavailable';
  renewedRaw?: string;
  billing?: unknown;
  plan?: string | null;
}

export type GrokCliProbe = (rawAuthJson: string) => Promise<GrokCliProbeResult>;

interface JsonRpcResponse {
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

function stopChild(child: ChildProcessWithoutNullStreams): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.stdin.end();
  } catch {
    // Ignore already closed stdin.
  }
  try {
    child.kill();
  } catch {
    // Ignore already exited child.
  }
}

function grokCliEnv(grokHome: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GROK_HOME: grokHome };
  // Never let an ambient API key override the saved OAuth cached_token login.
  delete env.XAI_API_KEY;
  delete env.GROK_CONFIG_DIR;
  return env;
}

/**
 * Probes and renews one saved Grok account inside an isolated temporary GROK_HOME using the
 * official `grok agent --no-leader stdio` JSON-RPC channel (ACP). Because `grok` itself handles
 * `authenticate({ methodId: 'cached_token' })`, expired 1-hour OAuth access tokens are refreshed
 * via `refresh_token` and written back to the isolated `auth.json` without touching the user's
 * global `~/.grok/auth.json` or logging out other accounts.
 */
export async function probeGrokCliUsage(
  rawAuthJson: string,
  options: { grokBin?: string; timeoutMs?: number } = {},
): Promise<GrokCliProbeResult> {
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const tempHome = mkdtempSync(path.join(os.tmpdir(), 'pm-grok-usage-'));
  const authPath = path.join(tempHome, 'auth.json');
  writeFileSync(authPath, rawAuthJson, { mode: 0o600 });

  let child: ChildProcessWithoutNullStreams | null = null;
  try {
    const [command, ...spawnArgs] = await resolveArgv([
      options.grokBin ?? 'grok',
      '--no-auto-update',
      '--tools=',
      '--deny',
      '*',
      '--no-subagents',
      '--disable-web-search',
      'agent',
      '--no-leader',
      'stdio',
    ]);
    child = spawn(command!, spawnArgs, {
      cwd: tempHome,
      env: grokCliEnv(tempHome),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });

    const proc = child;
    const pending = new Map<
      number,
      { resolve: (msg: JsonRpcResponse) => void; reject: (err: Error) => void }
    >();
    let nextId = 1;
    let buffer = '';
    let stderr = '';
    let exited = false;

    const failAll = (err: Error) => {
      for (const entry of pending.values()) entry.reject(err);
      pending.clear();
    };

    proc.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > MAX_LINE_BYTES * 2) {
        failAll(new Error('Grok CLI output exceeded limit'));
        stopChild(proc);
        return;
      }
      for (;;) {
        const nl = buffer.indexOf('\n');
        if (nl < 0) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('{')) continue;
        try {
          const msg = JSON.parse(line) as JsonRpcResponse;
          if (typeof msg.id === 'number' && pending.has(msg.id)) {
            const waiter = pending.get(msg.id)!;
            pending.delete(msg.id);
            waiter.resolve(msg);
          }
        } catch {
          // Ignore non-JSON log lines.
        }
      }
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 16_384) stderr += chunk.toString('utf8');
    });

    proc.once('error', (err) => {
      exited = true;
      failAll(err);
    });
    proc.once('exit', (code) => {
      exited = true;
      failAll(new Error(`Grok CLI exited (${code ?? 'signal'}): ${stderr.trim()}`));
    });

    const call = (method: string, params: Record<string, unknown>): Promise<JsonRpcResponse> => {
      if (exited) return Promise.reject(new Error('Grok CLI already exited'));
      const id = nextId++;
      return new Promise<JsonRpcResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Grok CLI timed out on ${method}`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    };

    const init = await call('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'projectmanager', version: '1.0.0' },
    });
    if (init.error) return { status: 'unavailable' };

    const auth = await call('authenticate', { methodId: 'cached_token' });
    if (auth.error) {
      const msg = `${auth.error.message ?? ''} ${stderr}`;
      return { status: AUTH_ERROR_PATTERN.test(msg) ? 'expired' : 'unavailable' };
    }

    const billingRes = await call('_x.ai/billing', {});
    let plan: string | null = null;
    try {
      const infoRes = await call('_x.ai/auth/info', {});
      const info = infoRes.result as Record<string, unknown> | undefined;
      if (info && typeof info.subscriptionTierDisplay === 'string') {
        plan = info.subscriptionTierDisplay;
      } else if (info && typeof info.subscription_tier_display === 'string') {
        plan = info.subscription_tier_display;
      }
    } catch {
      // Optional metadata.
    }

    stopChild(proc);

    const updatedRaw = existsSync(authPath) ? readFileSync(authPath, 'utf8') : rawAuthJson;
    const renewedRaw = updatedRaw !== rawAuthJson ? updatedRaw : undefined;

    if (billingRes.error) {
      const msg = `${billingRes.error.message ?? ''} ${stderr}`;
      return {
        status: AUTH_ERROR_PATTERN.test(msg) ? 'expired' : 'unavailable',
        ...(renewedRaw ? { renewedRaw } : {}),
      };
    }

    return {
      status: 'fresh',
      ...(renewedRaw ? { renewedRaw } : {}),
      billing: billingRes.result,
      plan,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: AUTH_ERROR_PATTERN.test(message) ? 'expired' : 'unavailable' };
  } finally {
    if (child) stopChild(child);
    rmSync(tempHome, { recursive: true, force: true });
  }
}
