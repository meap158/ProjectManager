import http, {
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { randomBytes } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { parsePreviewPort } from './preview.js';
import { rewriteAppLocation, withFrameAncestors } from './previewHost.js';
import { PICKER_JS, PICKER_PATH, injectPicker, pickerCsp, pickerTag } from './previewPicker.js';

// Native remote Preview (PM-1110, docs/REMOTE-PREVIEW-SMOOTHNESS.md). A previewed app is served
// from the ROOT of its own origin on the owner's tunnel hostname, `https://<host>:<alt port>/`,
// where the alt port is one Cloudflare already proxies (8443, 2053, 2083, 2087, 2096). The
// viewer's browser then runs the real app: its own rendering and scrolling, root-absolute URLs,
// ES modules, cookies, forms and the live-reload WebSocket all work, whatever the language or
// framework, and nothing in the project changes.
//  - Every request first passes the remote gate in remote.ts (Host, Access token, email allowlist,
//    authenticator-code session). This module only runs after it, and only for a leased port.
//  - A port is leased through an authenticated JSON POST, so an unleased alt port answers 404 and
//    is never the app's own API. A page can never lease one itself (JSON needs a CORS preflight).
//  - Origins are separate per port, so a previewed page cannot read this app's API or storage.
//    Same-site cookies still travel, so the gate also demands that any write names the preview's own
//    origin, and this module removes the gate's cookies before the app sees the request.
//  - Cookies share one jar across ports. Each app's cookies are stored under `pm<port>.` and only
//    that app's are sent back, so two apps that both use a cookie called "session" do not collide
//    and one app never sees another's.
//  - Targets are 127.0.0.1 only, never this app's own ports, 1024+ (parsePreviewPort).

/** Alternate HTTPS ports Cloudflare proxies for a hostname. One preview each. */
export const ALT_PORTS: readonly number[] = [8443, 2053, 2083, 2087, 2096];
/** A reserved path the proxy answers itself with a 1x1 image (see proxyPreviewOrigin). */
export const PROBE_PATH = '/__pm/probe.gif';
const PROBE_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const IDLE_MS = 30 * 60_000;
const TIMEOUT_MS = 30_000;
const MAX_SOCKETS = 64;

/** The explicit port of a Host header, or null for the default one. */
export function hostPort(hostHeader: string | undefined): number | null {
  const match = /:(\d{1,5})$/.exec(hostHeader ?? '');
  return match ? Number(match[1]) : null;
}

export function altPortOf(hostHeader: string | undefined): number | null {
  const port = hostPort(hostHeader);
  return port !== null && ALT_PORTS.includes(port) ? port : null;
}

/** Which alt ports are in use, and by which app. Leases lapse after 30 minutes without traffic. */
export class PreviewOrigins {
  private leases = new Map<number, { app: number; used: number }>();
  /** The app each alt port served last, kept after a lease lapses. */
  private owners = new Map<number, number>();
  private dirty = new Set<number>();

  constructor(
    private blocked: () => ReadonlySet<number>,
    private now: () => number = Date.now,
  ) {}

  private sweep(): void {
    for (const [alt, lease] of this.leases) {
      if (this.now() - lease.used > IDLE_MS) this.leases.delete(alt);
    }
  }

  /** The alt port serving this app, leasing a free one if needed; null when all five are taken. */
  lease(appPort: number): number | null {
    const app = parsePreviewPort(String(appPort), this.blocked());
    this.sweep();
    for (const [alt, lease] of this.leases) {
      if (lease.app === app) {
        lease.used = this.now();
        return alt;
      }
    }
    // Sticky: the port this app used last, if free, so its storage and service worker stay its own.
    const open = ALT_PORTS.filter((alt) => !this.leases.has(alt));
    const free = open.find((alt) => this.owners.get(alt) === app) ?? open[0];
    if (free === undefined) return null;
    // A port that served another app still holds that app's storage, cache and service workers in
    // the viewer's browser: the first page load under the new owner clears them.
    const previous = this.owners.get(free);
    if (previous !== undefined && previous !== app) this.dirty.add(free);
    this.owners.set(free, app);
    this.leases.set(free, { app, used: this.now() });
    return free;
  }

  /** True once after a port changed owner: the page load that follows should clear stale storage. */
  takeFresh(alt: number): boolean {
    return this.dirty.delete(alt);
  }

  /** The app behind an alt port, or null when it is not leased. Counts as use. */
  appFor(alt: number): number | null {
    this.sweep();
    const lease = this.leases.get(alt);
    if (!lease) return null;
    lease.used = this.now();
    return lease.app;
  }

  release(appPort: number): void {
    for (const [alt, lease] of this.leases) if (lease.app === appPort) this.leases.delete(alt);
  }
}

// ---- Cookies ----------------------------------------------------------------------------------

/** Cookies that belong to the gate or Cloudflare and never reach an app. */
const RESERVED_COOKIE = /^(__Host-pm_remote$|pm_lan$|CF_|__cf|cf_)/;
const SCOPED = /^pm(\d{1,5})\.(.+)$/;
/** Plain-HTTP origins cannot hold `__Host-`/`__Secure-` cookies, so a readable one is stored under this. */
const PLAIN_PREFIX = 'pmx.';

/** The Cookie header the app should see: its own cookies, unprefixed, plus unscoped page cookies. */
export function scopeRequestCookies(
  header: string | undefined,
  appPort: number,
  plain = false,
): string | null {
  const kept: string[] = [];
  for (const part of (header ?? '').split(';')) {
    const pair = part.trim();
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq);
    if (RESERVED_COOKIE.test(name)) continue;
    const scoped = SCOPED.exec(name);
    if (scoped) {
      if (Number(scoped[1]) === appPort) kept.push(`${scoped[2]}${pair.slice(eq)}`);
      continue; // Another app's cookie.
    }
    if (plain && name.startsWith(PLAIN_PREFIX)) {
      kept.push(`${name.slice(PLAIN_PREFIX.length)}${pair.slice(eq)}`);
      continue;
    }
    kept.push(pair);
  }
  return kept.length ? kept.join('; ') : null;
}

/** An app's Set-Cookie made host-only and stored under its own prefix. Null: refused. */
export function scopeSetCookie(value: string, appPort: number, plain = false): string | null {
  const [pair = '', ...attrs] = value.split(';');
  const eq = pair.indexOf('=');
  if (eq <= 0) return null;
  const name = pair.slice(0, eq).trim();
  if (RESERVED_COOKIE.test(name)) return null;
  let kept = attrs.map((a) => a.trim()).filter((a) => a && !/^domain\s*=/i.test(a));
  if (plain) {
    // A plain-HTTP origin (the LAN) drops Secure cookies and refuses SameSite=None without Secure.
    // The frame is same-site with its parent, so Lax cookies are still sent.
    kept = kept
      .filter((a) => !/^secure$/i.test(a))
      .map((a) => (/^samesite\s*=\s*none$/i.test(a) ? 'SameSite=Lax' : a));
  }
  // Only cookies script cannot read are namespaced, so apps never see or overwrite one another's
  // sessions. A readable cookie keeps its real name: CSRF schemes that echo it (Django's
  // csrftoken, XSRF-TOKEN) look it up in document.cookie by that name. It stays host-only.
  const hidden = kept.some((a) => /^httponly$/i.test(a));
  const prefixed = plain && /^__(Host|Secure)-/.test(name) ? `${PLAIN_PREFIX}${name}` : name;
  const stored = hidden ? `pm${appPort}.${name}` : prefixed;
  return [`${stored}${pair.slice(eq)}`, ...kept].join('; ');
}

// ---- Proxy ------------------------------------------------------------------------------------

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);
const OURS = new Set(['x-pm-lan', 'x-pm-remote', 'cf-access-jwt-assertion', 'cdn-loop']);

function appRequestHeaders(headers: IncomingHttpHeaders, origin: string, appPort: number) {
  const local = `http://localhost:${appPort}`;
  const out: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (
      value === undefined ||
      HOP_BY_HOP.has(key) ||
      OURS.has(key) ||
      key === 'cookie' ||
      key.startsWith('cf-') ||
      key.startsWith('x-forwarded-') ||
      key === 'x-real-ip' ||
      key === 'forwarded'
    )
      continue;
    out[key] =
      (key === 'origin' || key === 'referer') &&
      typeof value === 'string' &&
      value.startsWith(origin)
        ? local + value.slice(origin.length)
        : value;
  }
  const cookie = scopeRequestCookies(headers.cookie, appPort, origin.startsWith('http:'));
  if (cookie) out.cookie = cookie;
  out.host = `localhost:${appPort}`;
  return out;
}

function fail(res: ServerResponse, status: number, message: string) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(message);
}

/**
 * Proxies one request of any method to the app. `origin` is the preview's public origin
 * (`https://host:8443`), `parent` the one origin allowed to frame it (the app's own).
 */
export function proxyPreviewOrigin(
  req: IncomingMessage,
  res: ServerResponse,
  appPort: number,
  origin: string,
  parent: string,
  /** Called once per HTML page load; true when stale storage from another app must be cleared. */
  takeFresh: () => boolean = () => false,
): void {
  // Reachability probe: the viewer's browser loads this before showing the preview, so a network
  // that blocks the port, or a tunnel that dropped it, falls back to the stream. Answered here,
  // never by the app, so only a working native origin can return it.
  if (req.method === 'GET' && req.url?.split('?')[0] === PROBE_PATH) {
    res.writeHead(200, {
      'content-type': 'image/gif',
      'cache-control': 'no-store',
      'access-control-allow-origin': parent,
      'cross-origin-resource-policy': 'cross-origin',
    });
    res.end(PROBE_GIF);
    return;
  }
  if (req.method === 'GET' && req.url === PICKER_PATH) {
    res.writeHead(200, {
      'content-type': 'text/javascript; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(PICKER_JS);
    return;
  }
  const pageLoad = req.method === 'GET' && /text\/html/i.test(String(req.headers.accept ?? ''));
  const requestUrl = req.url ?? '/';
  let current: http.ClientRequest | null = null;
  let piped = false;
  res.on('close', () => current?.destroy());

  const openUpstream = (upstreamHost: string, hopsLeft: number): void => {
    const headers = appRequestHeaders(req.headers, origin, appPort);
    headers.host = upstreamHost;
    if (upstreamHost !== `localhost:${appPort}`) {
      // The app asked to be called by another name of this machine: Origin and Referer follow it.
      for (const key of ['origin', 'referer'] as const) {
        const value = headers[key];
        const from = `http://localhost:${appPort}`;
        if (typeof value === 'string' && value.startsWith(from)) {
          headers[key] = `http://${upstreamHost}${value.slice(from.length)}`;
        }
      }
    }
    if (pageLoad) headers['accept-encoding'] = 'identity';
    let abandoned = false;
    const upstream = http.request(
      {
        host: '127.0.0.1',
        port: appPort,
        method: req.method,
        path: requestUrl,
        headers,
        timeout: TIMEOUT_MS,
      },
      (appRes) => {
        // Many dev servers send "localhost" to "127.0.0.1" (or back), keeping the path. Handed to the
        // browser that is the same preview URL again, an endless redirect, so follow it here.
        const rawNext = appRes.headers.location;
        const nextLocation = Array.isArray(rawNext) ? rawNext[0] : rawNext;
        const nextHost =
          nextLocation &&
          REDIRECT_STATUS.has(appRes.statusCode ?? 0) &&
          (req.method === 'GET' || req.method === 'HEAD')
            ? renamedHost(nextLocation, appPort, upstreamHost, requestUrl)
            : null;
        if (nextHost) {
          abandoned = true;
          appRes.resume();
          preferredHost.set(appPort, nextHost); // Later requests start with the name it wants.
          if (hopsLeft > 0) return openUpstream(nextHost, hopsLeft - 1);
          return fail(res, 502, 'The page keeps redirecting between names for this computer');
        }
        const out: http.OutgoingHttpHeaders = {};
        for (const [name, value] of Object.entries(appRes.headers)) {
          const key = name.toLowerCase();
          if (
            value === undefined ||
            key === 'x-frame-options' ||
            key === 'content-security-policy' ||
            key === 'set-cookie' ||
            key === 'location'
          )
            continue;
          out[key] = value;
        }
        const cookies = (appRes.headers['set-cookie'] ?? [])
          .map((c) => scopeSetCookie(c, appPort, origin.startsWith('http:')))
          .filter((c): c is string => c !== null);
        if (cookies.length) out['set-cookie'] = cookies;
        const rawLocation = appRes.headers.location;
        const location = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation;
        if (location) {
          const rewritten = rewriteAppLocation(location, appPort);
          if (!rewritten) {
            appRes.resume();
            fail(res, 403, 'The page redirected somewhere other than itself');
            return;
          }
          out.location = rewritten;
        }
        const html =
          pageLoad &&
          /^text\/html\b/i.test(String(appRes.headers['content-type'] ?? '')) &&
          !appRes.headers['content-encoding'];
        let csp = withFrameAncestors(
          appRes.headers['content-security-policy'] as string | undefined,
          parent,
        );
        let nonce: string | null = null;
        if (html) ({ csp, nonce } = pickerCsp(csp, () => randomBytes(18).toString('base64url')));
        out['content-security-policy'] = csp;
        // Not "cookies": that would also clear the gate's session and the Access cookie.
        if (html && takeFresh()) out['clear-site-data'] = '"cache", "storage"';
        if (html) delete out['content-length'];
        res.writeHead(appRes.statusCode ?? 502, appRes.statusMessage, out);
        if (html) streamWithPicker(appRes, res, pickerTag(nonce));
        else appRes.pipe(res);
        appRes.on('error', () => res.destroy());
      },
    );
    current = upstream;
    upstream.on('timeout', () => {
      if (abandoned) return;
      upstream.destroy();
      fail(res, 504, `Nothing answered on port ${appPort} in time`);
    });
    upstream.on('error', () => {
      if (abandoned) return;
      fail(res, 502, `Nothing is listening on port ${appPort}`);
    });
    // A followed hop is a GET or HEAD with no body, so it is sent on its own.
    if (!piped) {
      piped = true;
      req.pipe(upstream);
    } else upstream.end();
  };
  openUpstream(preferredHost.get(appPort) ?? `localhost:${appPort}`, MAX_HOST_FOLLOWS);
}

/** The name of this machine an app redirected to, so its next requests need no extra hop. */
const preferredHost = new Map<number, string>();
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const MAX_HOST_FOLLOWS = 2;

/**
 * A redirect that only renames this machine (localhost, 127.0.0.1, ::1), keeping the same path:
 * the Host to retry with, or null. Anything else is left for the caller to rewrite or refuse.
 */
export function renamedHost(
  location: string,
  port: number,
  sentHost: string,
  requestUrl: string,
): string | null {
  if (location.startsWith('//') || location.startsWith('/')) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(location)) return null;
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    return null;
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const loopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  if (url.protocol !== 'http:' || !loopback || Number(url.port || 80) !== port) return null;
  const asked = requestUrl.startsWith('/') ? requestUrl : `/${requestUrl}`;
  if (`${url.pathname}${url.search}` !== asked) return null;
  const sent = sentHost
    .replace(/:\d+$/, '')
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  if (sent === hostname) return null;
  return `${hostname === '::1' ? '[::1]' : hostname}:${port}`;
}

function refuse(socket: Duplex, status: number, text: string) {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

let openSockets = 0;

/**
 * Proxies a live-reload WebSocket for a leased port. The caller has already run the gate; the page
 * must be the preview's own (Origin equals `origin`, or no browser origin at all).
 */
export function upgradePreviewOrigin(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  appPort: number,
  origin: string,
): void {
  const from = req.headers.origin;
  if (from && from !== origin) return refuse(socket, 403, 'Forbidden');
  if (openSockets >= MAX_SOCKETS) return refuse(socket, 503, 'Too many open previews');
  const headers = appRequestHeaders(req.headers, origin, appPort);
  headers.connection = 'Upgrade';
  headers.upgrade = 'websocket';
  openSockets++;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    openSockets--;
  };
  const upstream = http.request({
    host: '127.0.0.1',
    port: appPort,
    method: 'GET',
    path: req.url,
    headers,
  });
  upstream.on('upgrade', (appRes, appSocket, appHead) => {
    const lines = [`HTTP/1.1 101 ${appRes.statusMessage || 'Switching Protocols'}`];
    for (let i = 0; i < appRes.rawHeaders.length; i += 2) {
      lines.push(`${appRes.rawHeaders[i]}: ${appRes.rawHeaders[i + 1]}`);
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (appHead.length) socket.write(appHead);
    if (head.length) appSocket.write(head);
    appSocket.pipe(socket);
    socket.pipe(appSocket);
    const close = () => {
      finish();
      appSocket.destroy();
      socket.destroy();
    };
    appSocket.on('error', close);
    socket.on('error', close);
    appSocket.on('close', close);
    socket.on('close', close);
  });
  upstream.on('response', (appRes) => {
    finish();
    appRes.resume();
    refuse(socket, appRes.statusCode ?? 502, appRes.statusMessage || 'Bad Gateway');
  });
  upstream.on('error', () => {
    finish();
    refuse(socket, 502, 'Bad Gateway');
  });
  socket.on('error', () => upstream.destroy());
  upstream.end();
}

/** Adds the picker tag right after `<head>`; the start is held until it (or 64 KB) has gone by. */
function streamWithPicker(appRes: IncomingMessage, res: ServerResponse, tag: string): void {
  let head = '';
  let done = false;
  appRes.setEncoding('utf8');
  appRes.on('data', (chunk: string) => {
    if (done) {
      res.write(chunk);
      return;
    }
    head += chunk;
    if (/<head(\s[^>]*)?>/i.test(head) || head.length > 65_536) {
      done = true;
      res.write(injectPicker(head, tag));
    }
  });
  appRes.on('end', () => {
    if (!done) res.write(injectPicker(head, tag));
    res.end();
  });
}
