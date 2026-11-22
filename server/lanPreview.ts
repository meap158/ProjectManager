import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { parsePreviewPort } from './preview.js';
import { hostPort, proxyPreviewOrigin, upgradePreviewOrigin } from './previewOrigin.js';

// Native Preview for a signed-in LAN device (PM-1110). Same idea as the remote mode in
// previewOrigin.ts: the app is served from the root of an origin of its own, here
// `http://<this computer's LAN address>:<port>`, so the phone's browser renders it natively.
//  - One listener per previewed app, on the LAN addresses the LAN gate already binds, opened only
//    while the app is leased (30 idle minutes) and closed after. A port that is not open answers
//    nothing at all.
//  - The app keeps its port for good (saved in the LAN settings), so its storage stays its own.
//    Plain HTTP ignores Clear-Site-Data, so ports are never handed to a different app if one is free.
//  - Every request needs the device's own sign-in cookie (cookies ignore ports, so the browser sends
//    it), the exact Host of this computer and this listener's port, and a write must name the
//    preview's own origin. No sign-in page, no pairing code: a device that is not signed in gets 401.
//  - The device cookie never reaches the app (previewOrigin.ts strips `pm_lan`).
//  - Plain HTTP is not a secure context: apps lose service workers, crypto.subtle and the clipboard
//    API there. The stream (which runs on localhost) keeps them; the viewer can switch to it.

/** Ports tried for a preview, in order. Away from common dev-server ports on purpose. */
export const LAN_PREVIEW_PORTS: readonly number[] = Array.from({ length: 20 }, (_, i) => 44180 + i);
const IDLE_MS = 30 * 60_000;
const SWEEP_MS = 60_000;

interface Live {
  app: number;
  used: number;
  servers: Server[];
  sockets: Set<Duplex>;
}

export interface LanPreviewDeps {
  /** Ports that are never a preview target (this app's own, the pool itself). */
  blocked: () => ReadonlySet<number>;
  /** Whether a Host name (no port) is one of this computer's own addresses. */
  hostAllowed: (hostname: string) => boolean;
  /** Whether the request carries a signed-in device's cookie. */
  signedIn: (req: IncomingMessage) => boolean;
  /** The addresses to listen on: this computer's LAN addresses, or one host (tests, fallback). */
  bindHosts: () => string[];
  /** The LAN gate's port: the only origin allowed to frame a preview. */
  parentPort: () => number | null;
  /** Saved app port to listen port, so an app keeps its origin across restarts. */
  load: () => Record<string, number>;
  save: (ports: Record<string, number>) => void;
  now?: () => number;
}

function plain(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(text);
}

export class LanPreviews {
  private live = new Map<number, Live>();
  private sweeper: ReturnType<typeof setInterval> | null = null;
  private now: () => number;

  constructor(private deps: LanPreviewDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Ports in use right now, so nothing else (the app's own pickers) treats them as targets. */
  ports(): number[] {
    return [...this.live.keys()];
  }

  /**
   * The origin this device should load the app from, `http://<host>:<port>`, opening a listener
   * for it if needed. Null when the host is not this computer's or no port could be had.
   */
  async lease(appPort: number, hostHeader: string): Promise<string | null> {
    const hostname = hostHeader.replace(/:\d+$/, '').toLowerCase();
    if (!hostname || !this.deps.hostAllowed(hostname)) return null;
    const blocked = new Set([...this.deps.blocked(), ...LAN_PREVIEW_PORTS]);
    const app = parsePreviewPort(String(appPort), blocked);
    for (const [port, live] of this.live) {
      if (live.app === app) {
        live.used = this.now();
        return `http://${hostname}:${port}`;
      }
    }
    const saved = this.deps.load();
    const mine = saved[String(app)];
    const others = new Set(
      Object.entries(saved).flatMap(([a, p]) => (Number(a) === app ? [] : [p])),
    );
    const free = LAN_PREVIEW_PORTS.filter((p) => !this.live.has(p));
    // Its own port first, then ports no other app remembers, then (last resort) a remembered one.
    const order = [
      ...(mine && free.includes(mine) ? [mine] : []),
      ...free.filter((p) => p !== mine && !others.has(p)),
      ...free.filter((p) => p !== mine && others.has(p)),
    ];
    for (const port of order) {
      const servers = await this.bind(port);
      if (!servers) continue;
      this.live.set(port, { app, used: this.now(), servers, sockets: new Set() });
      this.deps.save({ ...saved, [String(app)]: port });
      this.arm();
      return `http://${hostname}:${port}`;
    }
    return null;
  }

  private arm(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => {
      for (const [port, live] of this.live) {
        if (this.now() - live.used > IDLE_MS) this.close(port);
      }
      if (this.live.size === 0 && this.sweeper) {
        clearInterval(this.sweeper);
        this.sweeper = null;
      }
    }, SWEEP_MS);
    this.sweeper.unref();
  }

  /** All the addresses on this port, or none: a half-bound set would leave some unreachable. */
  private async bind(port: number): Promise<Server[] | null> {
    const servers: Server[] = [];
    for (const host of this.deps.bindHosts()) {
      const server = createServer((req, res) => this.serve(port, req, res));
      server.on('upgrade', (req, socket, head) => this.upgrade(port, req, socket, head));
      server.headersTimeout = 10_000;
      server.keepAliveTimeout = 65_000;
      const ok = await new Promise<boolean>((resolve) => {
        server.once('error', () => resolve(false));
        server.listen(port, host, () => resolve(true));
      });
      if (!ok) {
        server.close();
        for (const bound of servers) bound.close();
        return null;
      }
      servers.push(server);
    }
    return servers.length ? servers : null;
  }

  private close(port: number): void {
    const live = this.live.get(port);
    if (!live) return;
    this.live.delete(port);
    for (const socket of live.sockets) socket.destroy();
    for (const server of live.servers) {
      server.closeAllConnections();
      server.close();
    }
  }

  /** Stops every listener (LAN turned off, or its addresses changed). The saved ports stay. */
  stop(): void {
    for (const port of [...this.live.keys()]) this.close(port);
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
  }

  /** The checks every request and socket passes first. Null when allowed. */
  private refusal(port: number, req: IncomingMessage): { status: number; text: string } | null {
    const live = this.live.get(port);
    if (!live) return { status: 404, text: 'Not found' };
    const rawHost = req.headers.host ?? '';
    const hostname = rawHost.replace(/:\d+$/, '').toLowerCase();
    if (!this.deps.hostAllowed(hostname) || hostPort(rawHost) !== port) {
      return { status: 403, text: 'Forbidden host' };
    }
    if (!this.deps.signedIn(req)) {
      return { status: 401, text: 'Sign in on this device first' };
    }
    const write = req.method !== 'GET' && req.method !== 'HEAD';
    if (write && req.headers.origin !== `http://${rawHost}`) {
      return { status: 403, text: 'Forbidden origin' };
    }
    return null;
  }

  private serve(port: number, req: IncomingMessage, res: ServerResponse): void {
    const no = this.refusal(port, req);
    const live = this.live.get(port);
    if (no || !live) return plain(res, no?.status ?? 404, no?.text ?? 'Not found');
    const parent = this.deps.parentPort();
    if (!parent) return plain(res, 503, 'LAN access is not running');
    live.used = this.now();
    const host = req.headers.host!;
    const hostname = host.replace(/:\d+$/, '');
    proxyPreviewOrigin(req, res, live.app, `http://${host}`, `http://${hostname}:${parent}`);
  }

  private upgrade(port: number, req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const no = this.refusal(port, req);
    const live = this.live.get(port);
    if (no || !live) {
      socket.end(
        `HTTP/1.1 ${no?.status ?? 404} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
      return;
    }
    live.used = this.now();
    live.sockets.add(socket);
    socket.once('close', () => live.sockets.delete(socket));
    upgradePreviewOrigin(req, socket, head, live.app, `http://${req.headers.host}`);
  }
}
