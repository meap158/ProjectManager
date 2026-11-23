import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { inSkippedDotDir, listSourceFiles } from './fileList.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function write(root: string, files: Record<string, string>) {
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), body);
  }
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd,
    stdio: 'ignore',
  });

describe('listSourceFiles', () => {
  it('skips untracked files in tooling dot folders and linked worktrees, keeps tracked ones', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'pm-files-'));
    dirs.push(root);
    git(root, 'init', '-q', '-b', 'main');
    write(root, { 'src/app.ts': 'a', '.github/ci.yml': 'x', '.tracked/keep.ts': 'k' });
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'init');
    git(root, 'worktree', 'add', '-q', '.worktrees/feature', '-b', 'feature');
    write(root, {
      'new.ts': 'n',
      '.config/extra.json': '{}',
      '.tools-local/big/lib.js': 'x',
      '.worktrees/feature/src/copy.ts': 'dup',
      '.claude/worktrees/other/file.ts': 'dup',
    });
    const { files } = await listSourceFiles(root);
    expect(files.sort()).toEqual(
      ['.config/extra.json', '.github/ci.yml', '.tracked/keep.ts', 'new.ts', 'src/app.ts'].sort(),
    );
  });

  it('skips dot folders in a plain folder walk too', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'pm-files-'));
    dirs.push(root);
    write(root, {
      'a.ts': '1',
      '.github/w.yml': '2',
      '.cache2/x.js': '3',
      '.worktrees/w/b.ts': '4',
    });
    expect((await listSourceFiles(root)).files.sort()).toEqual(['.github/w.yml', 'a.ts']);
  });

  it('only looks at folders, never at the file name, for the dot rule', () => {
    expect(inSkippedDotDir('.env')).toBe(false);
    expect(inSkippedDotDir('pkg/.gitignore')).toBe(false);
    expect(inSkippedDotDir('.temp/a.txt')).toBe(true);
    expect(inSkippedDotDir('.github/workflows/ci.yml')).toBe(false);
  });
});
