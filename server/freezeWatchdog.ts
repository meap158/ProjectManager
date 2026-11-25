import { Worker } from 'node:worker_threads';

// A frozen server leaves no trace: the loop that would log is the thing that is stuck. On
// 2026-11-25 the server went silent for 18 minutes (no health line, no scan, no request), the agent
// host ended 40 sessions after 20 seconds without it, and only a Ctrl+C ended it. This watches the
// main thread from a worker thread, which keeps running, and writes to the crash log:
//  - when the main thread stopped answering, with the machine's memory;
//  - the JavaScript stack it is stuck in, when it is running JavaScript (a debugger pause reaches
//    it) or "inside native code" when it is in a blocking system call;
//  - when it recovered, and how long it had been stuck.

const WORKER_SOURCE = `
const { workerData } = require('node:worker_threads');
const fs = require('node:fs');
const os = require('node:os');
const inspector = require('node:inspector');
const beat = new BigInt64Array(workerData.sab);
const { file, thresholdMs, checkMs, repeatMs } = workerData;
const mb = (n) => Math.round(n / 1048576) + 'MB';
const log = (text) => {
  try {
    fs.appendFileSync(file, new Date().toISOString() + ' [watchdog] ' + text + '\\n');
  } catch {}
};
const machine = () =>
  'rss=' + mb(process.memoryUsage().rss) + ' machine free=' + mb(os.freemem()) + ' of ' + mb(os.totalmem());

function mainStack() {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (!done) {
        done = true;
        resolve(value);
      }
    };
    try {
      const session = new inspector.Session();
      session.connectToMainThread();
      session.on('Debugger.paused', (message) => {
        const frames = message.params.callFrames.slice(0, 14).map(
          (f) => (f.functionName || '(anonymous)') + ' ' + f.url.replace('file:///', '') + ':' + (f.location.lineNumber + 1),
        );
        session.post('Debugger.resume', () => {
          session.disconnect();
          finish(frames.join(' <- '));
        });
      });
      session.post('Debugger.enable', () => session.post('Debugger.pause'));
      setTimeout(() => {
        try {
          session.post('Debugger.disable');
          session.disconnect();
        } catch {}
        finish('no stack: the main thread is inside native code (a blocking system call)');
      }, 4000);
    } catch (error) {
      finish('stack unavailable: ' + error.message);
    }
  });
}

let frozenSince = 0;
let lastNote = 0;
let busy = false;
setInterval(async () => {
  if (busy) return;
  const now = Date.now();
  const age = now - Number(Atomics.load(beat, 0));
  if (age < thresholdMs) {
    if (frozenSince) {
      log('main thread recovered after ' + Math.round((now - frozenSince) / 1000) + 's');
      frozenSince = 0;
    }
    return;
  }
  if (!frozenSince) frozenSince = now - age;
  if (now - lastNote < repeatMs) return;
  lastNote = now;
  busy = true;
  try {
    const stuck = Math.round((now - frozenSince) / 1000);
    log('main thread unresponsive for ' + stuck + 's; ' + machine() + '; stack: ' + (await mainStack()));
  } finally {
    busy = false;
  }
}, checkMs);
`;

export interface WatchdogOptions {
  /** The main thread counts as frozen after this long without a heartbeat. */
  thresholdMs?: number;
  /** How often the worker looks. */
  checkMs?: number;
  /** How often a continuing freeze is noted again. */
  repeatMs?: number;
  /** How often the main thread says it is alive. */
  heartbeatMs?: number;
}

/**
 * Starts the watchdog; the returned function stops it. Best effort: a watchdog that cannot start
 * must never stop the server.
 */
export function startFreezeWatchdog(logFile: string, options: WatchdogOptions = {}): () => void {
  const { thresholdMs = 15_000, checkMs = 5_000, repeatMs = 60_000, heartbeatMs = 1_000 } = options;
  try {
    const sab = new SharedArrayBuffer(8);
    const beat = new BigInt64Array(sab);
    const tick = () => Atomics.store(beat, 0, BigInt(Date.now()));
    tick();
    const timer = setInterval(tick, heartbeatMs);
    timer.unref();
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { sab, file: logFile, thresholdMs, checkMs, repeatMs },
    });
    worker.unref();
    worker.on('error', () => undefined);
    return () => {
      clearInterval(timer);
      void worker.terminate();
    };
  } catch {
    return () => undefined;
  }
}
