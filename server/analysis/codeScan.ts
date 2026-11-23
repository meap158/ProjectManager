import { open, stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import path from 'node:path';
import type { CodeStats, FileSize, LanguageStats } from '../../shared/types.js';
import { listSourceFiles } from './fileList.js';
import { detectLanguage } from './languages.js';
import { countLines } from './lineCounter.js';
import { runScc } from './scc.js';
import { openCodeCache } from './codeCache.js';

/** Files larger than this are counted for size but not parsed for lines. */
const MAX_PARSE_BYTES = 2 * 1024 * 1024;
const CONCURRENCY = 32;
const LARGEST_FILES = 10;
const fingerprint = (info: Stats) =>
  `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;

export interface FileResult {
  path: string;
  bytes: number;
  language: string | null;
  lines: number;
  code: number;
  comments: number;
  blanks: number;
  complexity: number;
}

/** Scans a project's source files. Uses scc for line counts when it is installed. */
export async function scanCode(root: string, cacheDir?: string): Promise<CodeStats> {
  const [list, scc] = await Promise.all([listSourceFiles(root), runScc(root)]);
  const cache = !scc && cacheDir ? await openCodeCache(root, cacheDir) : undefined;
  const results = await mapLimit(list.files, CONCURRENCY, (rel) =>
    analyzeFile(root, rel, !scc, cache),
  );
  await cache?.save();
  const files = results.filter((r): r is FileResult => r !== null);
  const stats = aggregate(files, list.truncated);

  if (scc) {
    const linesByPath = new Map(scc.files.map((f) => [f.path, f.lines]));
    const largestFiles = await Promise.all(
      stats.largestFiles.map(async (file) => ({
        ...file,
        lines:
          linesByPath.get(file.path) ?? (await analyzeFile(root, file.path))?.lines ?? file.lines,
      })),
    );
    return {
      ...stats,
      engine: 'scc',
      countedFiles: scc.languages.reduce((sum, l) => sum + l.files, 0),
      code: sum(scc.languages, 'code'),
      comments: sum(scc.languages, 'comments'),
      blanks: sum(scc.languages, 'blanks'),
      complexity: sum(scc.languages, 'complexity'),
      languages: scc.languages,
      largestFiles,
    };
  }
  return stats;
}

async function analyzeFile(
  root: string,
  rel: string,
  parse = true,
  cache?: Awaited<ReturnType<typeof openCodeCache>>,
): Promise<FileResult | null> {
  const abs = path.join(root, rel);
  let size: number;
  let stamp: string | undefined;
  try {
    const info = await stat(abs);
    if (!info.isFile()) return null;
    size = info.size;
    if (cache) stamp = fingerprint(info);
  } catch {
    return null; // Deleted since listing, broken symlink, permission denied...
  }

  const base: FileResult = {
    path: rel.replaceAll('\\', '/'),
    bytes: size,
    language: null,
    lines: 0,
    code: 0,
    comments: 0,
    blanks: 0,
    complexity: 0,
  };
  if (!parse) return base;
  const lang = detectLanguage(path.basename(rel));
  if (!lang || size > MAX_PARSE_BYTES) return base;
  const counts = stamp === undefined ? undefined : cache?.get(base.path, stamp);
  if (counts) {
    const [lines, code, comments, blanks, complexity] = counts;
    return { ...base, language: lang.name, lines, code, comments, blanks, complexity };
  }

  let buffer: Buffer;
  try {
    const handle = await open(abs, 'r');
    try {
      buffer = await handle.readFile();
      if (stamp !== undefined && fingerprint(await handle.stat()) !== stamp) stamp = undefined;
    } finally {
      await handle.close();
    }
  } catch {
    return base;
  }
  if (buffer.subarray(0, 8000).includes(0)) return base; // Binary despite the extension.

  const result = { ...base, language: lang.name, ...countLines(buffer.toString('utf8'), lang) };
  if (stamp !== undefined) cache?.put(base.path, stamp, result);
  return result;
}

export function aggregate(files: FileResult[], truncated: boolean): CodeStats {
  const languages = new Map<string, LanguageStats>();
  const folders = new Set<string>();
  const largest: FileResult[] = [];
  let bytes = 0;

  for (const file of files) {
    bytes += file.bytes;
    let slash = file.path.lastIndexOf('/');
    while (slash > 0) {
      const folder = file.path.slice(0, slash);
      if (folders.has(folder)) break;
      folders.add(folder);
      slash = folder.lastIndexOf('/');
    }
    const largerThan = largest.findIndex((entry) => file.bytes > entry.bytes);
    if (largerThan !== -1) largest.splice(largerThan, 0, file);
    else if (largest.length < LARGEST_FILES) largest.push(file);
    if (largest.length > LARGEST_FILES) largest.pop();
    if (!file.language) continue;
    const lang = languages.get(file.language) ?? {
      name: file.language,
      files: 0,
      bytes: 0,
      code: 0,
      comments: 0,
      blanks: 0,
      complexity: 0,
    };
    lang.files++;
    lang.bytes += file.bytes;
    lang.code += file.code;
    lang.comments += file.comments;
    lang.blanks += file.blanks;
    lang.complexity += file.complexity;
    languages.set(file.language, lang);
  }

  const languageList = [...languages.values()].sort((a, b) => b.code - a.code);
  const largestFiles: FileSize[] = largest.map((f) => ({
    path: f.path,
    bytes: f.bytes,
    lines: f.lines,
  }));

  return {
    engine: 'builtin',
    totalFiles: files.length,
    countedFiles: languageList.reduce((n, l) => n + l.files, 0),
    code: sum(languageList, 'code'),
    comments: sum(languageList, 'comments'),
    blanks: sum(languageList, 'blanks'),
    complexity: sum(languageList, 'complexity'),
    languages: languageList,
    bytes,
    folders: folders.size,
    largestFiles,
    truncated,
  };
}

function sum<K extends string>(items: Record<K, number>[], key: K): number {
  return items.reduce((n, item) => n + item[key], 0);
}

/** Maps over items with at most `limit` promises in flight. */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}
