import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { FolderItem } from '../shared/types.js';

const TTL = 30_000;
const MAX_SCOPES = 3;
export const FOLDER_WALK_BATCH = 20_000;
interface Snapshot {
  entries: { index: number; item: FolderItem }[];
  scanned: number;
  complete: boolean;
}
interface Walk {
  until: number;
  end: number;
  pending: Promise<Snapshot>;
  batches: AsyncGenerator<Snapshot>;
}
const snapshots = new Map<string, Walk>();

/** The caller resolves and validates the folder before consulting this bounded, short-lived cache. */
export function folderSnapshot(
  root: string,
  dir: string,
  recursive: boolean,
  offset: number,
  fresh: boolean,
  filterKey = '',
  includeFile: (name: string) => boolean = () => true,
): Promise<Snapshot> {
  const scope = JSON.stringify([root, dir, recursive, filterKey]);
  const end = (Math.floor(offset / FOLDER_WALK_BATCH) + 1) * FOLDER_WALK_BATCH;
  const cached = snapshots.get(scope);
  const entry: Walk =
    !fresh && cached && cached.until > Date.now()
      ? cached
      : {
          until: Infinity,
          end: 0,
          pending: Promise.resolve({ entries: [], scanned: 0, complete: false }),
          batches: scan(root, dir, recursive, includeFile),
        };
  snapshots.delete(scope);
  snapshots.set(scope, entry);
  while (snapshots.size > MAX_SCOPES) snapshots.delete(snapshots.keys().next().value!);
  if (entry.end >= end) return entry.pending;
  entry.end = end;
  entry.pending = entry.pending
    .then(async (result) => {
      while (!result.complete && result.scanned < end) {
        const next = await entry.batches.next();
        if (next.done) break;
        result = next.value;
      }
      entry.until = Date.now() + TTL;
      if (result.complete) entry.end = Infinity;
      return result;
    })
    .catch((error) => {
      if (snapshots.get(scope) === entry) snapshots.delete(scope);
      throw error;
    });
  return entry.pending;
}

async function* scan(
  root: string,
  dir: string,
  recursive: boolean,
  includeFile: (name: string) => boolean,
): AsyncGenerator<Snapshot> {
  const entries: Snapshot['entries'] = [];
  const queue = [dir];
  let scanned = 0;
  let nextBoundary = FOLDER_WALK_BATCH;
  for (let at = 0; at < queue.length; at++) {
    const current = queue[at]!;
    const dirents = await readdir(current, { withFileTypes: true }).catch(() => []);
    const children: { abs: string; changed: number }[] = [];
    const batch: import('node:fs').Dirent[] = [];
    const consume = async () => {
      const records = await Promise.all(
        batch.map(async (entry) => ({
          entry,
          info:
            entry.isFile() && !includeFile(entry.name)
              ? null
              : await lstat(path.join(current, entry.name)).catch(() => null),
        })),
      );
      batch.length = 0;
      for (const { entry, info } of records) {
        const index = ++scanned;
        if (!info) continue;
        const symlink = info.isSymbolicLink();
        const isDir = !symlink && info.isDirectory();
        const abs = path.join(current, entry.name);
        if (isDir && recursive && entry.name !== 'node_modules')
          children.push({ abs, changed: info.mtimeMs });
        entries.push({
          index,
          item: {
            name: entry.name,
            path: path.relative(root, abs).split(path.sep).join('/'),
            kind: isDir ? 'dir' : 'file',
            size: isDir ? null : info.size,
            mtime: info.mtime.toISOString(),
            ctime: (info.birthtimeMs > 0 ? info.birthtime : info.ctime).toISOString(),
            ignored: false,
            symlink,
            width: null,
            height: null,
            git: null,
          },
        });
      }
    };
    for (const entry of dirents) {
      if (entry.name === '.git') continue;
      if (scanned + batch.length >= nextBoundary) {
        await consume();
        yield { entries: entries.slice(), scanned, complete: false };
        nextBoundary += FOLDER_WALK_BATCH;
      }
      batch.push(entry);
      if (batch.length === 32) await consume();
    }
    await consume();
    for (const child of children.sort((a, b) => b.changed - a.changed)) queue.push(child.abs);
  }
  yield { entries, scanned, complete: true };
}
