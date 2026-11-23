// MCP stdio transport. Resolve the live server on every request so port fallback/restarts work.
//
// The client (Claude Code, Codex, ...) connects to this process once, when its session starts, and
// marks the whole server "failed" if the handshake errors or is slow. ProjectManager restarts often
// (tsx watch) and answers 503 while it boots, so the handshake must never depend on it:
//  - `initialize` and `ping` are answered here, at once.
//  - `tools/list` waits for the server (a few seconds). If it still is not there, the answer is an
//    empty list and `notifications/tools/list_changed` follows as soon as the server answers, so the
//    tools appear without restarting the session.
//  - `tools/call` is retried while the request could not have been processed.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';

// Failures that happen before the request reaches the server (it is restarting, or the port is
// still being claimed). Safe to retry even for writes; a timeout after sending is never retried.
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);
// The server answers 503 itself until its routes are installed: the request was not handled.
const STARTING = new Set([502, 503]);
// Tests shorten the waits (comma-separated milliseconds).
const RETRY_DELAYS_MS = (process.env.PM_BOARD_RETRY_MS ?? '500,1000,2000,3000,4000')
  .split(',')
  .map(Number);
const WATCH_MS = Number(process.env.PM_BOARD_WATCH_MS ?? 2000);
const WATCH_FOR_MS = 30 * 60_000;

const dataDir = process.argv[2];
if (!dataDir || !process.env.PM_BOARD_TOKEN) process.exit(1);

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

// Read server.json on every attempt: after a restart the server may come back on a fallback port.
async function resolveEndpoint() {
  const { url } = JSON.parse(await readFile(path.join(dataDir, 'server.json'), 'utf8'));
  const endpoint = new URL('/api/board-mcp', url);
  // "localhost" may resolve to ::1, where another app can hold the same port: use the IPv4
  // loopback ProjectManager always binds.
  if (endpoint.hostname === 'localhost') endpoint.hostname = '127.0.0.1';
  if (
    endpoint.protocol !== 'http:' ||
    !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)
  )
    throw new Error('Board server must be local');
  return endpoint;
}

/** True when the request cannot have reached a handler, so sending it again is safe. */
function notSent(e) {
  return e?.code === 'ENOENT' || NOT_SENT.has(e?.cause?.code) || e?.starting === true;
}

async function once(rpc, timeoutMs) {
  const res = await fetch(await resolveEndpoint(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.PM_BOARD_TOKEN}`,
    },
    body: JSON.stringify(rpc),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  });
  if (STARTING.has(res.status)) {
    const e = new Error(`Board server is starting (${res.status})`);
    e.starting = true;
    throw e;
  }
  return res;
}

async function post(rpc, retries = RETRY_DELAYS_MS.length) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await once(rpc, 15_000);
    } catch (e) {
      if (attempt >= retries || !notSent(e)) throw e;
      await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
    }
  }
}

function describe(e) {
  // undici hides the real reason in e.cause ("fetch failed"); surface it.
  const code = e?.cause?.code ?? e?.code ?? e?.cause?.message;
  const base = code ? `${e.message} (${code})` : e.message;
  return notSent(e) ? `ProjectManager is not running or still starting: ${base}` : base;
}

// After an empty tool list, tell the client when the real one is available.
let watching = false;
function watchForServer() {
  if (watching) return;
  watching = true;
  const until = Date.now() + WATCH_FOR_MS;
  const tick = async () => {
    try {
      const res = await once({ jsonrpc: '2.0', id: 'watch', method: 'ping' }, 3000);
      if (res.ok) {
        watching = false;
        send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
        return;
      }
    } catch {
      // Not up yet.
    }
    if (Date.now() < until) setTimeout(tick, WATCH_MS).unref();
    else watching = false;
  };
  setTimeout(tick, WATCH_MS).unref();
}

async function handle(rpc) {
  if (rpc.id !== undefined && rpc.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: rpc.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'projectmanager', version: '1.0.0' },
      },
    });
    return;
  }
  if (rpc.id !== undefined && rpc.method === 'ping') {
    send({ jsonrpc: '2.0', id: rpc.id, result: {} });
    return;
  }
  try {
    const res = await post(rpc);
    if (!res.ok) throw new Error(`Board server returned ${res.status}`);
    if (rpc.id !== undefined) send(await res.json());
  } catch (e) {
    if (rpc.id === undefined) return;
    if (rpc.method === 'tools/list') {
      send({ jsonrpc: '2.0', id: rpc.id, result: { tools: [] } });
      watchForServer();
      return;
    }
    send({ jsonrpc: '2.0', id: rpc.id, error: { code: -32603, message: describe(e) } });
  }
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const pending = new Set();
for await (const line of lines) {
  let rpc;
  try {
    rpc = JSON.parse(line);
  } catch {
    continue;
  }
  // Concurrent: a slow call must not hold up a ping or the next request.
  const job = handle(rpc).finally(() => pending.delete(job));
  pending.add(job);
}
await Promise.allSettled(pending);
