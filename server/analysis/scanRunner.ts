// Runs one project's scan (code + disk + git) off the server's event loop. The scan reads every
// source file and counts its lines; in-process that was seconds of CPU on the loop, which froze
// every request and terminal stream for the duration (the "[perf] event loop was blocked" log
// was dominated by scans). A child process isolates it; the analysis code is unchanged.
//
// The child runs the same file this module runs as: in dev this module is TypeScript under tsx,
// so the child needs the tsx loader; in prod both are compiled dist/server/analysis/*.js, and the
// child runs directly. When the child cannot even start (no tsx loader, broken build), scans fall
// back to the old in-process path once and stop spawning children.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import type { CodeStats, DiskStats, GitStats } from '../../shared/types.js';
import { scanCode } from './codeScan.js';
import { scanDisk } from './diskScan.js';
import { scanGit } from './git.js';

export interface ScanParts {
  code: CodeStats;
  disk: DiskStats;
  git: GitStats;
}

/** A scan of a huge folder can walk 400k entries; do not cut it short. */
const CHILD_TIMEOUT_MS = 15 * 60_000;
/** Output is one JSON line; stats for 80k files stay far below this. */
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
/** A child that fails within this of starting is a broken setup, not a hard scan. */
const FAST_FAIL_MS = 10_000;

/** Set once child scans are proven unavailable here, so we stop paying a spawn per scan. */
let offThreadBroken = false;

/**
 * The command that runs `scanProcess` for the way this module itself is running. Dev (this file
 * is .ts): node --import <tsx loader> scanProcess.ts. Prod (.js): node scanProcess.js. Null when
 * the tsx loader a dev child needs is not there.
 */
export function scanChildCommand(
  selfPath: string,
  loaderPath: string,
): {
  exec: string;
  args: string[];
} | null {
  const entry = path.join(
    path.dirname(selfPath),
    selfPath.endsWith('.ts') ? 'scanProcess.ts' : 'scanProcess.js',
  );
  if (selfPath.endsWith('.ts')) {
    if (!existsSync(loaderPath)) return null;
    // --import wants a module URL; a bare Windows drive path reads as a "s:" scheme.
    return { exec: process.execPath, args: ['--import', pathToFileURL(loaderPath).href, entry] };
  }
  return { exec: process.execPath, args: [entry] };
}

/** The three scans in-process: the fallback, and what tests run directly. */
export async function scanProjectInline(root: string, cacheDir?: string): Promise<ScanParts> {
  const [code, disk, git] = await Promise.all([
    scanCode(root, cacheDir),
    scanDisk(root),
    scanGit(root),
  ]);
  return { code, disk, git };
}

/** Parses the child's one JSON answer line (stderr and any noise before it are ignored). */
export function parseAnswer(
  stdout: string,
): { ok: true; parts: ScanParts } | { ok: false; error: string } | null {
  const line = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1);
  if (!line) return null;
  try {
    const parsed = JSON.parse(line) as
      { ok: true; code: CodeStats; disk: DiskStats; git: GitStats } | { ok: false; error: string };
    return parsed.ok
      ? { ok: true, parts: { code: parsed.code, disk: parsed.disk, git: parsed.git } }
      : { ok: false, error: parsed.error };
  } catch {
    return null;
  }
}

/** One project's scan: in a child process when possible, in-process when the child cannot run. */
export async function scanProject(root: string, cacheDir?: string): Promise<ScanParts> {
  const self = fileURLToPath(import.meta.url);
  // Dev only: the loader sits in the repo's node_modules, three levels up from this file.
  const loader = path.resolve(self, '../../../node_modules/tsx/dist/loader.mjs');
  const command = offThreadBroken ? null : scanChildCommand(self, loader);
  if (!command) {
    if (!offThreadBroken) {
      offThreadBroken = true;
      console.warn('[scan] child scans unavailable (no tsx loader); running in-process');
    }
    return scanProjectInline(root, cacheDir);
  }
  const startedAt = Date.now();
  const answer = await new Promise<{ stdout: string; error: Error | null }>((resolve) => {
    execFile(
      command.exec,
      [...command.args, root, ...(cacheDir ? [cacheDir] : [])],
      { timeout: CHILD_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true },
      (error, stdout) => resolve({ stdout: String(stdout ?? ''), error: (error as Error) ?? null }),
    );
  });
  const parsed = parseAnswer(answer.stdout);
  if (parsed?.ok) return parsed.parts;
  if (parsed && !parsed.ok) throw new Error(parsed.error); // The scan itself failed, as in-process would.
  // No answer: a broken child setup (loader, module paths), or a hard kill. Only a fast, early
  // failure falls back: a late one already spent the scan's time, and redoing it in-process would
  // repeat the very blocking this exists to avoid.
  const why = answer.error
    ? String(answer.error.message ?? answer.error)
    : 'no answer from scan child';
  if (Date.now() - startedAt >= FAST_FAIL_MS) throw new Error(`scan child failed: ${why}`);
  if (!offThreadBroken) {
    offThreadBroken = true;
    console.warn(`[scan] scan child failed to start (${why}); running in-process from now on`);
  }
  return scanProjectInline(root, cacheDir);
}
