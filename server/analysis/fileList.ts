import { opendir } from 'node:fs/promises';
import path from 'node:path';
import { isAvailable, run } from './exec.js';

/** Directories skipped when a folder is not a git repository (git uses .gitignore instead). */
export const DEFAULT_IGNORED_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'bower_components',
  'dist',
  'build',
  'out',
  'target',
  'bin',
  'obj',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.parcel-cache',
  'coverage',
  'vendor',
  '__pycache__',
  '.venv',
  'venv',
  '.tox',
  '.idea',
  '.vs',
  '.vscode',
  '.gradle',
  'Library',
  'Temp',
]);

/**
 * Dot folders that hold a project's own source or config, so their untracked files still count.
 * Any other dot folder (.worktrees, .tools-local, .pnpm-store, .claude, .temp, ...) is tooling or
 * a copy of the project: its files are skipped unless git tracks them.
 */
export const DOT_DIRS_WITH_SOURCE = new Set([
  '.github',
  '.gitlab',
  '.circleci',
  '.husky',
  '.devcontainer',
  '.storybook',
  '.changeset',
  '.config',
]);

/** True when an untracked path sits inside a dot folder that is not worth counting. */
export function inSkippedDotDir(rel: string): boolean {
  const parts = rel.split('/');
  parts.pop(); // The file name itself (.env, .gitignore) is a file, not a folder.
  return parts.some((p) => p.startsWith('.') && !DOT_DIRS_WITH_SOURCE.has(p));
}

/**
 * Other checkouts of this repository that live inside the project folder (`git worktree add`
 * under .worktrees or .claude/worktrees): relative paths with forward slashes. Counting them
 * duplicates every file once per checkout and is the main cause of slow scans.
 */
export async function linkedWorktrees(root: string): Promise<string[]> {
  try {
    const { stdout } = await run('git', ['worktree', 'list', '--porcelain'], {
      cwd: root,
      timeoutMs: 15_000,
    });
    const out: string[] = [];
    for (const line of stdout.split('\n')) {
      if (!line.startsWith('worktree ')) continue;
      const rel = path.relative(path.resolve(root), path.resolve(line.slice(9).trim()));
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel))
        out.push(rel.replaceAll('\\', '/'));
    }
    return out;
  } catch {
    return [];
  }
}

const inside = (rel: string, dirs: readonly string[]) =>
  dirs.some((d) => rel === d || rel.startsWith(`${d}/`));

export const MAX_SOURCE_FILES = 50_000;

export interface SourceFileList {
  /** Paths relative to the root, forward slashes. */
  files: string[];
  fromGit: boolean;
  truncated: boolean;
}

/**
 * Lists the project's "source" files: for git repos, tracked plus untracked-but-not-ignored files
 * (so .gitignore is honoured); otherwise a walk that skips well-known dependency/build folders.
 */
export async function listSourceFiles(root: string): Promise<SourceFileList> {
  if (await isGitRepo(root)) {
    try {
      const ls = (flags: string[]) =>
        run('git', ['-c', 'core.quotepath=off', 'ls-files', '-z', ...flags], { cwd: root }).then(
          (r) => r.stdout.split('\0').filter(Boolean),
        );
      const [tracked, untracked, worktrees] = await Promise.all([
        ls(['--cached']),
        ls(['--others', '--exclude-standard']),
        linkedWorktrees(root),
      ]);
      // ls-files lists deleted-but-tracked files too; existence is checked when stat-ing later.
      // Untracked files in tooling dot folders and in other checkouts of the repo are not the
      // project's own code; tracked files always count.
      const files = [
        ...new Set([
          ...tracked.filter((f) => !inside(f, worktrees)),
          ...untracked.filter(
            (f) => !f.endsWith('/') && !inside(f, worktrees) && !inSkippedDotDir(f),
          ),
        ]),
      ];
      const truncated = files.length > MAX_SOURCE_FILES;
      return { files: files.slice(0, MAX_SOURCE_FILES), fromGit: true, truncated };
    } catch {
      // Fall through to the filesystem walk (e.g. "dubious ownership" errors).
    }
  }
  return walkSourceFiles(root);
}

async function walkSourceFiles(root: string): Promise<SourceFileList> {
  const files: string[] = [];
  const stack = [''];
  let truncated = false;
  while (stack.length > 0) {
    const rel = stack.pop()!;
    let dir;
    try {
      dir = await opendir(path.join(root, rel));
    } catch {
      continue;
    }
    for await (const entry of dir) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        const dot = entry.name.startsWith('.') && !DOT_DIRS_WITH_SOURCE.has(entry.name);
        if (!DEFAULT_IGNORED_DIRS.has(entry.name) && !dot) stack.push(childRel);
      } else if (entry.isFile()) {
        if (files.length >= MAX_SOURCE_FILES) {
          truncated = true;
          break;
        }
        files.push(childRel);
      }
    }
    if (truncated) break;
  }
  return { files, fromGit: false, truncated };
}

export async function isGitRepo(root: string): Promise<boolean> {
  if (!(await isAvailable('git'))) return false;
  try {
    const { stdout } = await run('git', ['rev-parse', '--show-toplevel'], {
      cwd: root,
      timeoutMs: 15_000,
    });
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}
