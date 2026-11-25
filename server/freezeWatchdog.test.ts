import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startFreezeWatchdog } from './freezeWatchdog.js';

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A main thread stuck in JavaScript, as a runaway loop would be. */
function spinTheMainThread(ms: number) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // Busy.
  }
}

describe('startFreezeWatchdog', () => {
  it('writes when the main thread stops answering, where it is stuck, and when it recovers', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pm-watchdog-'));
    const file = path.join(dir, 'crashes.log');
    const stop = startFreezeWatchdog(file, {
      thresholdMs: 300,
      checkMs: 50,
      repeatMs: 100_000,
      heartbeatMs: 25,
    });
    cleanup.push(() => {
      stop();
      rmSync(dir, { recursive: true, force: true });
    });
    await sleep(400); // Healthy: heartbeats keep it quiet.
    spinTheMainThread(2500);
    await sleep(600); // The worker's recovery note needs the loop back.
    const text = readFileSync(file, 'utf8');
    expect(text).toMatch(/\[watchdog\] main thread unresponsive for \d+s; rss=\d+MB machine free=/);
    expect(text).toContain('spinTheMainThread'); // The stack names the loop it is stuck in.
    expect(text).toMatch(/\[watchdog\] main thread recovered after \d+s/);
  }, 20_000);

  it('stays quiet while the main thread is healthy', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pm-watchdog-'));
    const file = path.join(dir, 'crashes.log');
    const stop = startFreezeWatchdog(file, { thresholdMs: 500, checkMs: 50, heartbeatMs: 25 });
    cleanup.push(() => {
      stop();
      rmSync(dir, { recursive: true, force: true });
    });
    await sleep(800);
    expect(() => readFileSync(file, 'utf8')).toThrow(); // Nothing was written.
  });
});
