import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, rmSync } from 'node:fs';
import path from 'node:path';

export const FATAL_MARKER = '[server] FATAL';

/** Keep crash evidence without allowing repeated output to fill the data disk. */
export function recordServerOutput(dataDir, text) {
  try {
    mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, 'server-output.log');
    if (existsSync(file) && statSync(file).size >= 2 * 1024 * 1024) {
      rmSync(file + '.previous', { force: true });
      renameSync(file, file + '.previous');
    }
    appendFileSync(file, text);
  } catch {
    // Failure to write diagnostics must not take down the launcher.
  }
}

/** Windows exit codes that say how a process ended, as the unsigned and signed forms. */
const EXIT_MEANINGS = new Map([
  [0xc000013a, 'console Ctrl+C or close event (sent to every process on the console)'],
  [0xc0000005, 'access violation (native crash)'],
  [0xc0000409, 'fail-fast abort (native crash or stack buffer overrun)'],
  [0xc00000fd, 'stack overflow'],
  [0xc0000142, 'a DLL failed to start (often out of desktop heap or memory)'],
  [0xc0000017, 'not enough virtual memory'],
  [0xc0000035, 'object name collision'],
  [0x40010004, 'terminated from a debugger or by a console close'],
]);

/** What an exit code or signal means, for the line that says why the server stopped. */
export function describeExit(code, signal) {
  if (signal) return `ended by signal ${signal}`;
  if (code === null || code === undefined) return 'no exit code';
  if (code === 0) return 'exited normally';
  const meaning = EXIT_MEANINGS.get(code >>> 0);
  if (meaning) return meaning;
  if (code === 1) return 'exited with an error (see the FATAL line above, or a JS exception)';
  return `exited with code ${code}`;
}

/** Bound crash loops, but let a server that ran stably recover again later. */
export function restartBudget(limit = 5, windowMs = 5 * 60_000) {
  let attempts = [];
  return (now = Date.now()) => {
    attempts = attempts.filter((at) => now - at < windowMs);
    if (attempts.length >= limit) return false;
    attempts.push(now);
    return true;
  };
}

/** tsx watch can remain alive after its server crashes, including native V8 failures. */
export function childOutcome(proc) {
  return new Promise((resolve) => {
    let tail = '';
    const done = (result) => {
      proc.recoveryFailed = true;
      proc.off('exit', onExit);
      proc.off('error', onError);
      proc.stderr?.off('data', onData);
      resolve(result);
    };
    const onExit = (code, signal) => done({ code, signal });
    const onError = (error) => done({ code: null, error: error.message });
    const onData = (chunk) => {
      tail = (tail + chunk.toString()).slice(-8192);
      // Native allocation failures bypass uncaughtExceptionMonitor and its application marker.
      if (
        tail.includes(FATAL_MARKER) ||
        /(?:^|\n)\s*FATAL ERROR: (?:.*(?:heap|allocation|out of memory)|Zone)/i.test(tail)
      )
        done({ code: 1, fatal: true });
    };
    proc.once('exit', onExit);
    proc.once('error', onError);
    proc.stderr?.on('data', onData);
  });
}
