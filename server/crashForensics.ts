import { execFile } from 'node:child_process';
import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFreezeWatchdog } from './freezeWatchdog.js';

// Evidence for crashes that leave no JavaScript error behind (PM-1085). The server went down with
// "heap out of memory" while using 190 MB of a 4 GB limit (the machine itself was out of memory),
// and with Windows' Ctrl+C exit code with nothing saying who sent it. A crash now leaves:
//  - a Node diagnostic report (JS and native stack, heap and OS numbers) for fatal errors and
//    uncaught exceptions, in data/crash-reports (the newest few are kept);
//  - the signal that ended the process, and an exit line with uptime and memory;
//  - a note naming the biggest processes whenever the machine runs low on memory;
//  - one health line every ten minutes, so memory can be read as a trend before a crash.

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
/** Crash reports kept; each is a few hundred KB. */
const KEEP_REPORTS = 8;
/** The machine counts as low on memory below this share of RAM, or this much free. */
const LOW_FREE_SHARE = 0.06;
const LOW_FREE_BYTES = 2 * GIB;
const SAMPLE_MS = 30_000;
const LOW_MEMORY_REPEAT_MS = 10 * 60_000;
const HEALTH_MS = 10 * 60_000;

export interface ProcessMemory {
  name: string;
  pid: number;
  mb: number;
}

/** The biggest processes from `tasklist /FO CSV /NH` output (Windows). */
export function parseTasklist(csv: string, limit = 8): ProcessMemory[] {
  const out: ProcessMemory[] = [];
  for (const line of csv.split(/\r?\n/)) {
    const cells = [...line.matchAll(/"((?:[^"]|"")*)"/g)].map((m) => m[1]!.replace(/""/g, '"'));
    if (cells.length < 5) continue;
    const kb = Number(cells[4]!.replace(/[^\d]/g, ''));
    const pid = Number(cells[1]);
    if (!Number.isFinite(kb) || !Number.isFinite(pid) || kb <= 0) continue;
    out.push({ name: cells[0]!, pid, mb: Math.round(kb / 1024) });
  }
  return out.sort((a, b) => b.mb - a.mb).slice(0, limit);
}

/** The biggest processes from `ps -eo pid,rss,comm` output (macOS, Linux). */
export function parsePs(text: string, limit = 8): ProcessMemory[] {
  const out: ProcessMemory[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const mb = Math.round(Number(m[2]) / 1024);
    if (mb > 0) out.push({ name: path.basename(m[3]!), pid: Number(m[1]), mb });
  }
  return out.sort((a, b) => b.mb - a.mb).slice(0, limit);
}

/** Whether free memory is low enough to name the processes using it. */
export function memoryIsLow(free: number, total: number): boolean {
  return free < Math.max(LOW_FREE_BYTES, total * LOW_FREE_SHARE);
}

function topProcesses(): Promise<ProcessMemory[]> {
  const win = process.platform === 'win32';
  return new Promise((resolve) => {
    execFile(
      win ? 'tasklist' : 'ps',
      win ? ['/FO', 'CSV', '/NH'] : ['-eo', 'pid,rss,comm'],
      { timeout: 15_000, windowsHide: true, maxBuffer: 8 * MIB },
      (error, stdout) => resolve(error ? [] : win ? parseTasklist(stdout) : parsePs(stdout)),
    );
  });
}

const mb = (bytes: number) => Math.round(bytes / MIB);

/** A short line with this process's and the machine's memory. */
export function memoryLine(): string {
  const m = process.memoryUsage();
  return (
    `up=${Math.round(process.uptime())}s rss=${mb(m.rss)}MB heap=${mb(m.heapUsed)}MB ` +
    `external=${mb(m.external)}MB machine free=${mb(os.freemem())}MB of ${mb(os.totalmem())}MB`
  );
}

/** Keeps the newest few diagnostic reports; never throws. */
export function pruneReports(dir: string, keep = KEEP_REPORTS): void {
  try {
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => ({ f, at: statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.at - a.at);
    for (const { f } of files.slice(keep)) rmSync(path.join(dir, f), { force: true });
  } catch {
    // No folder yet, or a file is busy: pruning is housekeeping.
  }
}

let installed = false;

/** Call once, first thing in the server's start. Everything here is best effort. */
export function installCrashForensics(dataDir: string): void {
  if (installed) return;
  installed = true;
  const crashLog = path.join(dataDir, 'server-crashes.log');
  const note = (text: string) => {
    try {
      mkdirSync(dataDir, { recursive: true });
      appendFileSync(crashLog, `${new Date().toISOString()} [server] ${text}\n`);
    } catch {
      // stderr below still has it.
    }
  };

  // Diagnostic reports: the JS stack and the native one, which a V8 abort otherwise loses.
  try {
    const dir = path.join(dataDir, 'crash-reports');
    mkdirSync(dir, { recursive: true });
    pruneReports(dir);
    process.report.directory = dir;
    process.report.compact = true;
    process.report.reportOnFatalError = true;
    process.report.reportOnUncaughtException = true;
    (process.report as { excludeNetwork?: boolean }).excludeNetwork = true;
  } catch {
    // Reports are an extra.
  }

  // Who ended the process. Windows delivers a console Ctrl+C or close to every process on the
  // console at once (exit code 3221225786), so a stray one takes the server and launcher down.
  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
    ['SIGBREAK', 149],
  ] as const) {
    try {
      process.on(signal, () => {
        note(`received ${signal} (pid ${process.pid}, parent ${process.ppid}); ${memoryLine()}`);
        // SIGHUP and SIGBREAK ended the process before there was a handler: keep that.
        if (signal === 'SIGHUP' || signal === 'SIGBREAK') process.exit(code);
      });
    } catch {
      // SIGBREAK exists only on Windows.
    }
  }

  process.on('exit', (code) => note(`exit code=${code}; ${memoryLine()}`));

  // A frozen server logs nothing itself; a worker thread notes the freeze and where it is stuck.
  startFreezeWatchdog(crashLog);

  let lastLow = 0;
  let sampling = false;
  const sample = () => {
    if (sampling || !memoryIsLow(os.freemem(), os.totalmem())) return;
    if (Date.now() - lastLow < LOW_MEMORY_REPEAT_MS) return;
    sampling = true;
    lastLow = Date.now();
    void topProcesses()
      .then((top) => {
        console.warn(
          `${new Date().toISOString()} [memory] machine is low on memory; ${memoryLine()}; ` +
            `biggest: ${top.map((p) => `${p.name} ${p.pid} ${p.mb}MB`).join(' | ') || 'unknown'}`,
        );
      })
      .finally(() => (sampling = false));
  };
  setInterval(sample, SAMPLE_MS).unref();
  setInterval(
    () => console.log(`${new Date().toISOString()} [health] ${memoryLine()}`),
    HEALTH_MS,
  ).unref();
}
