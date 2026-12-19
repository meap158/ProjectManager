import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bracketedPasteOn } from './bracketedPaste.js';

const dirs: string[] = [];
function log(text: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'bp-'));
  dirs.push(dir);
  const file = path.join(dir, 'session.log');
  writeFileSync(file, text, 'latin1');
  return file;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('bracketedPasteOn', () => {
  it('is on when the CLI turned it on long before the tail', () => {
    const file = log('\x1b[?2004h' + 'x'.repeat(3_000_000));
    expect(bracketedPasteOn(file)).toBe(true);
  });
  it('is off when never enabled, turned off, or reset after', () => {
    expect(bracketedPasteOn(log('plain output'))).toBe(false);
    expect(bracketedPasteOn(log('\x1b[?2004h abc \x1b[?2004l'))).toBe(false);
    expect(bracketedPasteOn(log('\x1b[?2004h abc \x1bc'))).toBe(false);
  });
  it('reads a combined mode list and only what was added since', () => {
    const file = log('\x1b[?1004;2004h');
    expect(bracketedPasteOn(file)).toBe(true);
    appendFileSync(file, '\x1b[?2004l');
    expect(bracketedPasteOn(file)).toBe(false);
  });
});
