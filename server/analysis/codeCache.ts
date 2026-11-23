import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { FileResult } from './codeScan.js';

const VERSION = 1;
const MAX_BYTES = 32 * 1024 * 1024;
type Counts = [number, number, number, number, number];
type Entry = [stamp: string, counts: Counts];

/** The cache contains only file names, stat fingerprints and counts. */
export async function openCodeCache(root: string, directory: string) {
  const key = createHash('sha256').update(path.resolve(root)).digest('hex');
  const file = path.join(directory, key + '.json');
  let previous: Record<string, unknown> = {};
  try {
    if ((await stat(file)).size <= MAX_BYTES) {
      const saved = JSON.parse(await readFile(file, 'utf8'));
      if (saved?.version === VERSION && saved.entries && typeof saved.entries === 'object')
        previous = saved.entries;
    }
  } catch {
    // A missing or unreadable cache starts empty.
  }
  const entries: Record<string, Entry> = Object.create(null);
  return {
    get(name: string, stamp: string): Counts | undefined {
      const entry = previous[name];
      if (!Array.isArray(entry) || entry[0] !== stamp) return;
      const counts = entry[1] as Counts;
      if (
        !Array.isArray(counts) ||
        counts.length !== 5 ||
        !counts.every((n) => Number.isSafeInteger(n) && n >= 0)
      )
        return;
      entries[name] = [stamp, counts];
      return counts;
    },
    put(name: string, stamp: string, result: FileResult) {
      entries[name] = [
        stamp,
        [result.lines, result.code, result.comments, result.blanks, result.complexity],
      ];
    },
    async save() {
      const data = JSON.stringify({ version: VERSION, entries });
      if (Buffer.byteLength(data) > MAX_BYTES) return;
      const temp = file + '.' + randomUUID() + '.tmp';
      try {
        await mkdir(directory, { recursive: true });
        await writeFile(temp, data, { flag: 'wx' });
        await rename(temp, file);
      } catch {
        // Cache writes are best effort. The scan result is still usable.
      } finally {
        await rm(temp, { force: true }).catch(() => undefined);
      }
    },
  };
}
