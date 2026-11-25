import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error Launcher helpers are plain JavaScript, used before compilation.
import { describeExit } from '../scripts/serverRecovery.mjs';
import { memoryIsLow, memoryLine, parsePs, parseTasklist, pruneReports } from './crashForensics.js';

describe('parseTasklist', () => {
  it('lists the biggest processes first, with thousands separators and quotes handled', () => {
    const csv = [
      '"chrome.exe","1204","Console","1","812,344 K"',
      '"node.exe","27164","Services","0","1,956,880 K"',
      '"weird ""name"".exe","9","Services","0","2,048 K"',
      'garbage line',
      '"idle","0","Services","0","0 K"',
    ].join('\r\n');
    expect(parseTasklist(csv)).toEqual([
      { name: 'node.exe', pid: 27164, mb: 1911 },
      { name: 'chrome.exe', pid: 1204, mb: 793 },
      { name: 'weird "name".exe', pid: 9, mb: 2 },
    ]);
    expect(parseTasklist(csv, 1)).toHaveLength(1);
  });
});

describe('parsePs', () => {
  it('reads pid, rss and command, biggest first', () => {
    const text = '  PID   RSS COMMAND\n  10  2048 /usr/bin/zsh\n  22 900000 /opt/app/node\n';
    expect(parsePs(text)).toEqual([
      { name: 'node', pid: 22, mb: 879 },
      { name: 'zsh', pid: 10, mb: 2 },
    ]);
  });
});

describe('memoryIsLow', () => {
  const GIB = 1024 ** 3;
  it('is low under 2 GB or 6% of RAM, whichever is larger', () => {
    expect(memoryIsLow(1.5 * GIB, 8 * GIB)).toBe(true);
    expect(memoryIsLow(2.5 * GIB, 31 * GIB)).toBe(false); // 6% of 31 GB is 1.86 GB: the 2 GB floor decides
    expect(memoryIsLow(1.9 * GIB, 31 * GIB)).toBe(true);
    expect(memoryIsLow(3 * GIB, 31 * GIB)).toBe(false);
  });
});

describe('describeExit', () => {
  it('names the Windows codes seen in the crash logs', () => {
    expect(describeExit(3221225786, null)).toMatch(/Ctrl\+C/);
    expect(describeExit(-1073741510, null)).toMatch(/Ctrl\+C/); // The signed form.
    expect(describeExit(-1073740791, null)).toMatch(/fail-fast/);
    expect(describeExit(1, null)).toMatch(/error/);
    expect(describeExit(null, 'SIGKILL')).toBe('ended by signal SIGKILL');
    expect(describeExit(0, null)).toBe('exited normally');
    expect(describeExit(7, null)).toBe('exited with code 7');
  });
});

describe('pruneReports', () => {
  it('keeps the newest reports and ignores a missing folder', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pm-reports-'));
    try {
      for (let i = 0; i < 5; i++) {
        const file = path.join(dir, `report-${i}.json`);
        writeFileSync(file, '{}');
        utimesSync(file, new Date(2026, 0, 1 + i), new Date(2026, 0, 1 + i));
      }
      writeFileSync(path.join(dir, 'notes.txt'), 'kept');
      pruneReports(dir, 2);
      expect(readdirSync(dir).sort()).toEqual(['notes.txt', 'report-3.json', 'report-4.json']);
      expect(() => pruneReports(path.join(dir, 'missing'))).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('memoryLine', () => {
  it('reports this process and the machine', () => {
    expect(memoryLine()).toMatch(
      /^up=\d+s rss=\d+MB heap=\d+MB external=\d+MB machine free=\d+MB of \d+MB$/,
    );
  });
});
