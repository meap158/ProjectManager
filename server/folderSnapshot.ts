import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { FolderItem } from '../shared/types.js';
import { isAvailable, run } from './analysis/exec.js';

const TTL = 30_000;
const MAX_SCOPES = 3;
// A response waits for the walk to reach its batch boundary, so a small first batch is what makes
// the first page quick on a large project (it was 20,000 entries, about a minute on a slow drive).
export const FOLDER_WALK_BATCH = 5_000;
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
  includeDotDirs = false,
): Promise<Snapshot> {
  const scope = JSON.stringify([root, dir, recursive, filterKey, includeDotDirs]);
  const end = (Math.floor(offset / FOLDER_WALK_BATCH) + 1) * FOLDER_WALK_BATCH;
  const cached = snapshots.get(scope);
  const entry: Walk =
    !fresh && cached && cached.until > Date.now()
      ? cached
      : {
          until: Infinity,
          end: 0,
          pending: Promise.resolve({ entries: [], scanned: 0, complete: false }),
          batches: scan(root, dir, recursive, includeFile, includeDotDirs),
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

/** Build and cache folders a recursive walk lists but never enters, when git also ignores them. */
const GENERATED_DIRS = new Set([
  'target',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.pnpm-store',
  '.yarn',
  '.gradle',
  '.vercel',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  'coverage',
  '.tools-local',
  '.temp',
]);

/**
 * Absolute paths of the git-ignored folders below `dir`, from one `git ls-files` that does not
 * descend into them. A folder holding a tracked file is never reported whole. Empty outside a
 * repository, when git is missing or when it answers too slowly: the walk then enters everything.
 */
async function ignoredFolders(dir: string): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    if (!(await isAvailable('git'))) return out;
    const { stdout } = await run(
      'git',
      [
        '-c',
        'core.quotepath=off',
        'ls-files',
        '--others',
        '--ignored',
        '--exclude-standard',
        '--directory',
        '-z',
      ],
      { cwd: dir, timeoutMs: 20_000 },
    );
    for (const item of stdout.split('\0'))
      if (item.endsWith('/')) out.add(path.join(dir, item.slice(0, -1)));
  } catch {
    // Not a repository, or git failed: nothing is skipped.
  }
  return out;
}

async function* scan(
  root: string,
  dir: string,
  recursive: boolean,
  includeFile: (name: string) => boolean,
  includeDotDirs: boolean,
): AsyncGenerator<Snapshot> {
  const entries: Snapshot['entries'] = [];
  const queue = [dir];
  let scanned = 0;
  let nextBoundary = FOLDER_WALK_BATCH;
  const deferred: string[] = [];
  // A recursive walk lists generated, git-ignored folders (a Rust `target`, `dist`, `.next`) but
  // does not enter them: build output, often hundreds of thousands of files, and not part of the
  // current branch. Open one directly to browse it. Other ignored folders are walked last.
  const ignored = recursive ? await ignoredFolders(dir) : new Set<string>();
  for (let at = 0; ; at++) {
    // Git-ignored folders the owner keeps on purpose (Research, References, output) are walked
    // too, but after everything else, so the first pages never wait on them.
    if (at >= queue.length) {
      if (!deferred.length) break;
      queue.push(...deferred.splice(0));
    }
    const current = queue[at]!;
    const dirents = await readdir(current, { withFileTypes: true }).catch(() => []);
    // A linked worktree or submodule checked out below the walk's start (a `.git` file, not a
    // folder) is another branch's copy of the project. Walking it lists every file twice, so the
    // current checkout stays the only source. The folder itself is still listed by its parent.
    if (current !== dir && dirents.some((e) => e.name === '.git' && !e.isDirectory())) continue;
    const children: { abs: string; changed: number; late: boolean }[] = [];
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
        const isIgnored = isDir && ignored.has(abs);
        const lower = entry.name.toLowerCase();
        // Folders that only hold other checkouts of this project (`git worktree add` under
        // .worktrees or .claude/worktrees). Registered ones are caught by their `.git` file; this
        // also covers standalone clones and plain copies parked there.
        const checkouts =
          isDir &&
          (lower === '.worktrees' ||
            (lower === 'worktrees' && path.basename(current).toLowerCase() === '.claude'));
        const skipped =
          checkouts ||
          (isIgnored && GENERATED_DIRS.has(lower)) ||
          (!includeDotDirs && isDir && entry.name.startsWith('.'));
        if (isDir && recursive && entry.name !== 'node_modules' && !skipped)
          children.push({ abs, changed: info.mtimeMs, late: isIgnored });
        entries.push({
          index,
          item: {
            name: entry.name,
            path: path.relative(root, abs).split(path.sep).join('/'),
            kind: isDir ? 'dir' : 'file',
            size: isDir ? null : info.size,
            mtime: info.mtime.toISOString(),
            ctime: (info.birthtimeMs > 0 ? info.birthtime : info.ctime).toISOString(),
            ignored: isIgnored,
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
    for (const child of children.sort((a, b) => b.changed - a.changed))
      (child.late ? deferred : queue).push(child.abs);
  }
  yield { entries, scanned, complete: true };
}
