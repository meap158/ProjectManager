import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { getRequestListener } from '@hono/node-server';
import { describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { openDb } from './db.js';
import { issueBoardGrant } from './boardMcp.js';
import { insertCard, insertProject } from './store.js';

it('connects a real stdio client to the local card tools through server discovery', async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'pm-board-bridge-'));
  const db = openDb(':memory:');
  const project = insertProject(db, 'Bridge', process.cwd());
  const card = insertCard(db, project, { title: 'Bridge task', description: '', status: 'todo' });
  const app = createApp(db, { dataDir: folder });
  await app.supervisor.ready;
  db.prepare(
    `INSERT INTO agent_sessions (project_id, card_id, name, provider_id, command_json, cwd, status, desired_state, supervise, created_at, started_at, log_path)
    VALUES (?, ?, 'Bridge', 'custom', '{}', ?, 'killed', 'stopped', 0, '2026-10-06', '2026-10-06', 'bridge-log')`,
  ).run(project, card.id, process.cwd());
  const token = issueBoardGrant(db, { kind: 'session', id: 1, logPath: 'bridge-log' });
  const server = createServer(getRequestListener(app.fetch));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as { port: number };
  writeFileSync(
    path.join(folder, 'server.json'),
    JSON.stringify({ url: `http://127.0.0.1:${address.port}` }),
  );
  const child = spawn(process.execPath, [path.resolve('scripts/board-mcp.mjs'), folder], {
    env: { ...process.env, PM_BOARD_TOKEN: token },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  try {
    const response = new Promise<string>((resolve, reject) => {
      let output = '';
      child.stdout.on('data', (chunk) => {
        output += String(chunk);
        if (output.includes('\n')) resolve(output.split('\n')[0]!);
      });
      child.on('error', reject);
    });
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_card', arguments: {} },
      }) + '\n',
    );
    const rpc = JSON.parse(await response);
    expect(JSON.parse(rpc.result.content[0].text).title).toBe('Bridge task');
  } finally {
    child.stdin.end();
    await once(child, 'exit');
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.supervisor.shutdown();
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
}, 15_000);

// The client marks the whole MCP server failed when its handshake errors, so the bridge must not
// depend on ProjectManager being up when a session starts (it restarts often and answers 503
// while it boots).
describe('board bridge while ProjectManager is not running', () => {
  const lineReader = (child: ReturnType<typeof spawn>) => {
    const messages: { id?: unknown; method?: string; result?: unknown; error?: unknown }[] = [];
    const waiting: Array<() => void> = [];
    let buffer = '';
    child.stdout!.on('data', (chunk) => {
      buffer += String(chunk);
      const parts = buffer.split('\n');
      buffer = parts.pop()!;
      for (const part of parts) if (part) messages.push(JSON.parse(part));
      for (const wake of waiting.splice(0)) wake();
    });
    const next = async (match: (m: (typeof messages)[number]) => boolean, ms = 8000) => {
      const until = Date.now() + ms;
      for (;;) {
        const hit = messages.find(match);
        if (hit) return hit;
        if (Date.now() > until) throw new Error('timed out waiting for a message');
        await new Promise<void>((r) => {
          waiting.push(r);
          setTimeout(r, 100);
        });
      }
    };
    return { next };
  };

  it('answers initialize and ping at once, then lists tools when the server appears', async () => {
    const folder = mkdtempSync(path.join(os.tmpdir(), 'pm-board-down-'));
    const child = spawn(process.execPath, [path.resolve('scripts/board-mcp.mjs'), folder], {
      env: {
        ...process.env,
        PM_BOARD_TOKEN: 'token',
        PM_BOARD_RETRY_MS: '50,50',
        PM_BOARD_WATCH_MS: '100',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out = lineReader(child);
    const write = (m: object) => child.stdin.write(`${JSON.stringify(m)}\n`);
    // A stand-in server that is only started later, like ProjectManager after a restart.
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const rpc = JSON.parse(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools: [{ name: 'get_card' }] } }),
        );
      });
    });
    try {
      write({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      const init = await out.next((m) => m.id === 1, 2000);
      expect(
        (init.result as { capabilities: { tools: { listChanged: boolean } } }).capabilities.tools
          .listChanged,
      ).toBe(true);
      write({ jsonrpc: '2.0', id: 2, method: 'ping' });
      expect((await out.next((m) => m.id === 2, 2000)).result).toEqual({});
      // Nothing is running: the list is empty, not an error.
      write({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
      expect((await out.next((m) => m.id === 3)).result).toEqual({ tools: [] });
      // A call is an honest error that says what is wrong.
      write({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_card' } });
      const failed = await out.next((m) => m.id === 4);
      expect(JSON.stringify(failed.error)).toContain('not running');
      // The server comes up: the bridge says the tools changed.
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      writeFileSync(
        path.join(folder, 'server.json'),
        JSON.stringify({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}` }),
      );
      await out.next((m) => m.method === 'notifications/tools/list_changed');
      write({ jsonrpc: '2.0', id: 5, method: 'tools/list' });
      expect((await out.next((m) => m.id === 5)).result).toEqual({ tools: [{ name: 'get_card' }] });
    } finally {
      child.stdin.end();
      await once(child, 'exit');
      server.closeAllConnections();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(folder, { recursive: true, force: true });
    }
  }, 20_000);

  it('retries a request the server refused with its startup 503', async () => {
    const folder = mkdtempSync(path.join(os.tmpdir(), 'pm-board-503-'));
    let hits = 0;
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (++hits < 3) return void res.writeHead(503).end();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 7, result: { content: [] } }));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    writeFileSync(
      path.join(folder, 'server.json'),
      JSON.stringify({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}` }),
    );
    const child = spawn(process.execPath, [path.resolve('scripts/board-mcp.mjs'), folder], {
      env: { ...process.env, PM_BOARD_TOKEN: 'token', PM_BOARD_RETRY_MS: '20,20,20,20' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out = lineReader(child);
    try {
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'x' } })}\n`,
      );
      expect((await out.next((m) => m.id === 7)).result).toEqual({ content: [] });
      expect(hits).toBe(3);
    } finally {
      child.stdin.end();
      await once(child, 'exit');
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(folder, { recursive: true, force: true });
    }
  }, 15_000);
});
