import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import { antigravityItems, decodeMessage } from './antigravityTranscript.js';
import { readProviderTranscript } from './providerTranscripts.js';

it('binds workspace-less metadata through exact history identity and invalidates cached bindings', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pm-agy-history-'));
  const id = '6e91a3b2-1e71-4f2f-b58f-463b12c2c41b';
  const dir = path.join(home, '.gemini', 'antigravity-cli', 'conversations');
  const cwd = path.join(home, 'orchestrator');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.db`);
  const db = new DatabaseSync(file);
  db.exec(
    'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB); CREATE TABLE trajectory_metadata_blob (id TEXT, data BLOB);',
  );
  db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', encode([[6, id]]));
  db.prepare('INSERT INTO steps VALUES (?, ?, ?)').run(1, 14, user('Pinned orchestrator message'));
  db.close();
  const history = path.join(dir, '..', 'history.jsonl');
  const resume = JSON.stringify(['agy', '--conversation', id]);
  const read = (after?: number) => readProviderTranscript('antigravity', resume, cwd, after, home);
  try {
    expect((await read()).supported).toBe(false);
    writeFileSync(history, JSON.stringify({ conversationId: 'another', workspace: cwd }) + '\n');
    expect((await read()).supported).toBe(false);
    writeFileSync(
      history,
      JSON.stringify({ conversationId: id, workspace: cwd }) + '\n{"partial":',
    );
    const first = await read();
    expect(first.items[0]?.text).toBe('Pinned orchestrator message');
    expect((await read(first.next)).items).toEqual([]);
    writeFileSync(
      history,
      JSON.stringify({ conversationId: id, workspace: path.join(home, 'foreign-long-folder') }) +
        '\n',
    );
    expect((await read(first.next)).supported).toBe(false);
    // An explicit database workspace is authoritative even if history claims this folder.
    writeFileSync(history, JSON.stringify({ conversationId: id, workspace: cwd }) + '\n');
    const update = new DatabaseSync(file);
    update
      .prepare('UPDATE trajectory_metadata_blob SET data = ?')
      .run(encode([[1, [[1, pathToFileURL(path.join(home, 'foreign')).href]]]]));
    update.close();
    expect((await read()).supported).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// A minimal protobuf encoder, enough to build the steps Antigravity writes.
type Field = [number, number | string | Buffer | Field[]];
function varint(n: number): Buffer {
  const out: number[] = [];
  let v = n;
  do {
    let b = v & 0x7f;
    v = Math.floor(v / 128);
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return Buffer.from(out);
}
function encode(fields: Field[]): Buffer {
  return Buffer.concat(
    fields.map(([field, value]) => {
      if (typeof value === 'number') return Buffer.concat([varint(field << 3), varint(value)]);
      const bytes =
        typeof value === 'string'
          ? Buffer.from(value)
          : Buffer.isBuffer(value)
            ? value
            : encode(value);
      return Buffer.concat([varint((field << 3) | 2), varint(bytes.length), bytes]);
    }),
  );
}
const created = (s: number): Field => [5, [[1, [[1, s]]]]];
const user = (text: string) => encode([[1, 14], created(1_800_000_000), [19, [[2, text]]]]);
const turn = (reply: string, thought: string, call?: [string, string, string]) =>
  encode([
    [1, 15],
    created(1_800_000_001),
    [
      20,
      [
        [1, reply],
        [3, thought],
        ...(call
          ? ([
              [
                7,
                [
                  [1, call[0]],
                  [2, call[1]],
                  [3, call[2]],
                ],
              ],
            ] as Field[])
          : []),
      ],
    ],
  ]);
const toolStep = (id: string, name: string, args: string, output: string, summary: string) =>
  encode([
    [1, 132],
    [
      5,
      [
        [1, [[1, 1_800_000_002]]],
        [
          4,
          [
            [1, id],
            [2, name],
            [3, args],
          ],
        ],
      ],
    ],
    [
      140,
      [
        [
          1,
          [
            [1, 'toolSummary'],
            [2, summary],
          ],
        ],
        [2, [[1, output]]],
      ],
    ],
  ]);
const error = (message: string) =>
  encode([
    [1, 17],
    [24, [[3, [[1, message]]]]],
  ]);

describe('Antigravity transcripts', () => {
  it("decodes protobuf without a schema and rejects what isn't one", () => {
    const fields = decodeMessage(
      encode([
        [1, 7],
        [2, 'hi'],
      ]),
    );
    expect(fields?.get(1)).toEqual([7n]);
    expect(String(fields?.get(2)?.[0])).toBe('hi');
    expect(decodeMessage(Buffer.from([0x0a, 0x09, 0x01]))).toBeNull(); // Length past the end.
  });

  it('reads messages, reasoning, tool calls with results and errors from the steps', () => {
    const args = JSON.stringify({ TargetFile: 'src/app.ts', Instruction: 'Rename it' });
    const items = antigravityItems([
      { idx: 1, type: 14, payload: user('Rename the helper') },
      {
        idx: 2,
        type: 15,
        payload: turn('', 'Plan: edit app.ts', ['call_1', 'replace_file_content', args]),
      },
      {
        idx: 3,
        type: 132,
        payload: toolStep(
          'call_1',
          'replace_file_content',
          args,
          'Changed app.ts',
          'Rename the helper in app.ts',
        ),
      },
      { idx: 4, type: 15, payload: turn('Done: renamed.', '') },
      { idx: 5, type: 17, payload: error('Individual quota reached.') },
      { idx: 6, type: 99, payload: Buffer.from('not a step we know') },
    ]);
    expect(items.map((i) => [i.kind, i.text ?? i.summary])).toEqual([
      ['user', 'Rename the helper'],
      ['note', 'Plan: edit app.ts'],
      ['tool', 'Rename the helper in app.ts'],
      ['result', 'Changed app.ts'],
      ['assistant', 'Done: renamed.'],
      ['note', 'Error: Individual quota reached.'],
    ]);
    // The tool step's result belongs to the call the model turn made: one tool, not two.
    expect(items.filter((i) => i.kind === 'tool')).toHaveLength(1);
    expect(items[2]?.name).toBe('replace_file_content');
    expect(items[0]?.at).toBe(new Date(1_800_000_000_000).toISOString());
  });

  const home = mkdtempSync(path.join(os.tmpdir(), 'pm-agy-'));
  afterAll(() => rmSync(home, { recursive: true, force: true }));
  const conversation = '6e91a3b2-1e71-4f2f-b58f-463b12c2c41b';
  const cwd = path.join(home, 'project');
  const dir = path.join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, `${conversation}.db`));
  db.exec(
    'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB); CREATE TABLE trajectory_metadata_blob (id TEXT, data BLOB);',
  );
  db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run(
    'main',
    encode([[1, [[1, pathToFileURL(cwd).href]]]]),
  );
  db.prepare('INSERT INTO steps VALUES (?, ?, ?)').run(1, 14, user('Hello there'));
  db.close();
  const resume = JSON.stringify(['agy', '--conversation', conversation]);

  it("reads only the pinned conversation of the session's own folder", async () => {
    const read = await readProviderTranscript('antigravity', resume, cwd, undefined, home);
    expect(read.supported).toBe(true);
    expect(read.items.map((i) => i.text)).toEqual(['Hello there']);
    const elsewhere = await readProviderTranscript(
      'antigravity',
      resume,
      path.join(home, 'other'),
      undefined,
      home,
    );
    expect(elsewhere.items).toEqual([]);
  });

  it('says why when a session has no pinned conversation, never guessing the newest', async () => {
    const read = await readProviderTranscript(
      'antigravity',
      JSON.stringify(['agy']),
      cwd,
      undefined,
      home,
    );
    expect(read.supported).toBe(false);
    expect(read.unavailable).toMatch(/pinned its conversation/);
  });

  it('verifies any workspace entry in a multi-workspace Antigravity conversation', async () => {
    const multiId = '9c91a3b2-1e71-4f2f-b58f-463b12c2c41c';
    const firstDir = path.join(home, 'workspace-one');
    const secondDir = path.join(home, 'workspace-two');
    const multiDb = new DatabaseSync(path.join(dir, `${multiId}.db`));
    multiDb.exec(
      'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB); CREATE TABLE trajectory_metadata_blob (id TEXT, data BLOB);',
    );
    multiDb.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run(
      'main',
      encode([
        [1, [[1, pathToFileURL(firstDir).href]]],
        [1, [[1, pathToFileURL(secondDir).href]]],
      ]),
    );
    multiDb.prepare('INSERT INTO steps VALUES (?, ?, ?)').run(1, 14, user('Multi workspace'));
    multiDb.close();
    const multiResume = JSON.stringify(['agy', '--conversation', multiId]);
    const read = await readProviderTranscript(
      'antigravity',
      multiResume,
      secondDir,
      undefined,
      home,
    );
    expect(read.supported).toBe(true);
    expect(read.items.map((i) => i.text)).toEqual(['Multi workspace']);
    const unrelated = await readProviderTranscript(
      'antigravity',
      multiResume,
      path.join(home, 'unrelated'),
      undefined,
      home,
    );
    expect(unrelated.supported).toBe(false);
  });

  it('verifies a subfolder conversation resumed from the session folder via exact history ID', async () => {
    const subHome = mkdtempSync(path.join(os.tmpdir(), 'pm-agy-sub-'));
    try {
      const subConv = '8a91a3b2-1e71-4f2f-b58f-463b12c2c41d';
      const rootDir = path.join(subHome, 'project');
      const taskDir = path.join(rootDir, '.temp', 'tasks', 'garden');
      const siblingDir = path.join(subHome, 'project-other');
      const convDir = path.join(subHome, '.gemini', 'antigravity-cli', 'conversations');
      const historyFile = path.join(convDir, '..', 'history.jsonl');
      mkdirSync(convDir, { recursive: true });
      const subFile = path.join(convDir, `${subConv}.db`);
      const subDb = new DatabaseSync(subFile);
      subDb.exec(
        'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB); CREATE TABLE trajectory_metadata_blob (id TEXT, data BLOB);',
      );
      subDb
        .prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)')
        .run('main', encode([[1, [[1, pathToFileURL(taskDir).href]]]]));
      subDb.prepare('INSERT INTO steps VALUES (?, ?, ?)').run(1, 14, user('Subfolder task'));
      subDb.close();
      const subResume = JSON.stringify(['agy', '--conversation', subConv]);
      const readAt = (folder: string) =>
        readProviderTranscript('antigravity', subResume, folder, undefined, subHome);

      // Without matching history binding, a parent folder cannot read a subfolder conversation.
      expect((await readAt(rootDir)).supported).toBe(false);

      // With history binding this exact conversation ID to the parent folder, it verifies.
      writeFileSync(
        historyFile,
        JSON.stringify({ conversationId: subConv, workspace: rootDir }) + '\n',
      );
      const ok = await readAt(rootDir);
      expect(ok.supported).toBe(true);
      expect(ok.items.map((i) => i.text)).toEqual(['Subfolder task']);

      // A sibling with the same prefix stays rejected even if history claims it.
      writeFileSync(
        historyFile,
        JSON.stringify({ conversationId: subConv, workspace: siblingDir }) + '\n',
      );
      expect((await readAt(siblingDir)).supported).toBe(false);

      // A foreign primary workspace stays rejected even if a secondary workspace is inside cwd.
      const foreignDir = path.join(subHome, 'foreign');
      const update = new DatabaseSync(subFile);
      update.prepare('UPDATE trajectory_metadata_blob SET data = ?').run(
        encode([
          [1, [[1, pathToFileURL(foreignDir).href]]],
          [1, [[1, pathToFileURL(taskDir).href]]],
        ]),
      );
      update.close();
      writeFileSync(
        historyFile,
        JSON.stringify({ conversationId: subConv, workspace: rootDir }) + '\n',
      );
      expect((await readAt(rootDir)).supported).toBe(false);
    } finally {
      rmSync(subHome, { recursive: true, force: true });
    }
  });

  it('finds history bindings older than the trailing read chunk', async () => {
    const bigHome = mkdtempSync(path.join(os.tmpdir(), 'pm-agy-big-hist-'));
    try {
      const convId = '7b91a3b2-1e71-4f2f-b58f-463b12c2c41e';
      const rootDir = path.join(bigHome, 'project');
      const convDir = path.join(bigHome, '.gemini', 'antigravity-cli', 'conversations');
      const historyFile = path.join(convDir, '..', 'history.jsonl');
      mkdirSync(convDir, { recursive: true });
      const bigDb = new DatabaseSync(path.join(convDir, `${convId}.db`));
      bigDb.exec(
        'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB); CREATE TABLE trajectory_metadata_blob (id TEXT, data BLOB);',
      );
      bigDb
        .prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)')
        .run('main', encode([[6, convId]]));
      bigDb.prepare('INSERT INTO steps VALUES (?, ?, ?)').run(1, 14, user('Older history match'));
      bigDb.close();
      const filler =
        JSON.stringify({ conversationId: 'other', workspace: rootDir, display: 'x'.repeat(2048) }) +
        '\n';
      writeFileSync(
        historyFile,
        JSON.stringify({ conversationId: convId, workspace: rootDir }) + '\n' + filler.repeat(1200),
      );
      const res = await readProviderTranscript(
        'antigravity',
        JSON.stringify(['agy', '--conversation', convId]),
        rootDir,
        undefined,
        bigHome,
      );
      expect(res.supported).toBe(true);
      expect(res.items.map((i) => i.text)).toEqual(['Older history match']);
    } finally {
      rmSync(bigHome, { recursive: true, force: true });
    }
  });
});
