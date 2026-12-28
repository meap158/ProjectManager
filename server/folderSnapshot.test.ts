import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { folderSnapshot } from './folderSnapshot.js';

afterEach(() => vi.restoreAllMocks());
function tree() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pm-snapshot-'));
  mkdirSync(path.join(root, 'nested'));
  mkdirSync(path.join(root, '.git'));
  mkdirSync(path.join(root, 'node_modules'));
  for (let i = 0; i < 40; i++) writeFileSync(path.join(root, `file${i}.txt`), 'text');
  writeFileSync(path.join(root, 'nested', 'later.txt'), 'nested');
  writeFileSync(path.join(root, '.git', 'secret'), 'hidden');
  writeFileSync(path.join(root, 'node_modules', 'ignored'), 'hidden');
  return root;
}
it('shares scans across simultaneous requests, continuation pages and type filters', async () => {
  const root = tree();
  const a = folderSnapshot(root, root, true, 0, false);
  const b = folderSnapshot(root, root, true, 2000, false);
  expect(a).toBe(b);
  const snapshot = await a;
  expect(await folderSnapshot(root, root, true, 4000, false)).toBe(snapshot);
  expect(snapshot.entries).toHaveLength(43);
  expect(snapshot.entries.some(({ item }) => item.path === 'nested/later.txt')).toBe(true);
  expect(snapshot.entries.some(({ item }) => item.path.startsWith('.git'))).toBe(false);
  expect(snapshot.entries.some(({ item }) => item.path.startsWith('node_modules/'))).toBe(false);
  expect(new Set(snapshot.entries.map(({ index }) => index)).size).toBe(43);
});
it('refresh bypasses a recent snapshot and normal reads expire after thirty seconds', async () => {
  const root = tree();
  const initial = await folderSnapshot(root, root, false, 0, false);
  writeFileSync(path.join(root, 'new.txt'), 'new');
  expect(await folderSnapshot(root, root, false, 0, false)).toBe(initial);
  const fresh = await folderSnapshot(root, root, false, 0, true);
  expect(fresh.entries).toHaveLength(initial.entries.length + 1);
  const later = Date.now() + 31_000;
  vi.spyOn(Date, 'now').mockReturnValue(later);
  expect(await folderSnapshot(root, root, false, 0, false)).not.toBe(fresh);
});
it('keeps at most three scope snapshots', async () => {
  const root = tree();
  const first = await folderSnapshot(root, root, false, 0, false);
  for (let i = 0; i < 3; i++) {
    const dir = path.join(root, `scope${i}`);
    mkdirSync(dir);
    await folderSnapshot(root, dir, false, 0, false);
  }
  expect(await folderSnapshot(root, root, false, 0, false)).not.toBe(first);
});

it('retains a deep walk for its continuation pages', async () => {
  const root = tree();
  const first = await folderSnapshot(root, root, true, 60_000, false);
  // Model a deep metadata result without creating 60,000 fixture files.
  first.entries.length = 60_001;
  expect(await folderSnapshot(root, root, true, 62_000, false)).toBe(first);
});

it('does not walk into linked worktrees or git-ignored folders, but still lists them', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pm-snapshot-wt-'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(path.join(root, '.gitignore'), 'target/\nResearch/\n');
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'src', 'main.rs'), 'fn main() {}');
  mkdirSync(path.join(root, 'Research'));
  writeFileSync(path.join(root, 'Research', 'shot.png'), 'png');
  mkdirSync(path.join(root, 'target', 'debug'), { recursive: true });
  writeFileSync(path.join(root, 'target', 'debug', 'big.bin'), 'x');
  // A linked worktree keeps a `.git` file pointing back at the repository.
  mkdirSync(path.join(root, 'elsewhere'));
  writeFileSync(path.join(root, 'elsewhere', '.git'), 'gitdir: ../.git/worktrees/e');
  writeFileSync(path.join(root, 'elsewhere', 'copy.png'), 'png');
  mkdirSync(path.join(root, '.worktrees', 'feature', 'src'), { recursive: true });
  writeFileSync(path.join(root, '.worktrees', 'feature', '.git'), 'gitdir: ../../.git/worktrees/f');
  writeFileSync(path.join(root, '.worktrees', 'feature', 'src', 'main.rs'), 'old copy');
  writeFileSync(path.join(root, '.worktrees', 'feature', 'logo.png'), 'png');

  const snapshot = await folderSnapshot(root, root, true, 0, true);
  const paths = snapshot.entries.map(({ item }) => item.path);
  expect(paths).toContain('src/main.rs');
  expect(paths).toContain('target'); // Listed, and marked, but not entered.
  expect(snapshot.entries.find(({ item }) => item.path === 'target')?.item.ignored).toBe(true);
  expect(paths.some((p) => p.startsWith('target/'))).toBe(false);
  expect(paths).toContain('.worktrees'); // The container shows as a folder, closed.
  expect(paths).toContain('elsewhere'); // A linked worktree outside it shows too, closed.
  expect(paths.some((p) => p.startsWith('elsewhere/'))).toBe(false);
  expect(paths.some((p) => p.startsWith('.worktrees/feature/'))).toBe(false);
  expect(paths.filter((p) => p.endsWith('main.rs'))).toEqual(['src/main.rs']);
  // An ignored folder kept on purpose is still walked, after the tracked files.
  expect(paths.indexOf('Research/shot.png')).toBeGreaterThan(paths.indexOf('src/main.rs'));

  // Opening the worktree directly browses it: only a walk that starts elsewhere skips it.
  const inside = path.join(root, '.worktrees', 'feature');
  const direct = await folderSnapshot(root, inside, true, 0, true);
  expect(direct.entries.map(({ item }) => item.path)).toContain('.worktrees/feature/logo.png');
});

it('skips entering dot folders by default and enters them when includeDotDirs is enabled', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pm-snapshot-dot-'));
  mkdirSync(path.join(root, '.ci-runner', 'temp'), { recursive: true });
  writeFileSync(path.join(root, '.ci-runner', 'temp', 'cup.svg'), '<svg/>');
  mkdirSync(path.join(root, '.github', 'workflows'), { recursive: true });
  writeFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'name: ci');
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(path.join(root, 'src', 'index.ts'), 'export {};');

  const withoutDots = await folderSnapshot(root, root, true, 0, false, '', () => true, false);
  const defaultPaths = withoutDots.entries.map(({ item }) => item.path);
  expect(defaultPaths).toContain('src/index.ts');
  expect(defaultPaths).toContain('.ci-runner');
  expect(defaultPaths).toContain('.github');
  expect(defaultPaths.some((p) => p.startsWith('.ci-runner/'))).toBe(false);
  expect(defaultPaths.some((p) => p.startsWith('.github/'))).toBe(false);

  const withDots = await folderSnapshot(root, root, true, 0, false, '', () => true, true);
  const allPaths = withDots.entries.map(({ item }) => item.path);
  expect(allPaths).toContain('.ci-runner/temp/cup.svg');
  expect(allPaths).toContain('.github/workflows/ci.yml');
  expect(withDots).not.toBe(withoutDots);

  // Opening a dot folder directly still lists its contents even with includeDotDirs off.
  const direct = await folderSnapshot(
    root,
    path.join(root, '.ci-runner'),
    true,
    0,
    false,
    '',
    () => true,
    false,
  );
  expect(direct.entries.map(({ item }) => item.path)).toContain('.ci-runner/temp/cup.svg');
});
