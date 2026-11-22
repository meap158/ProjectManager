import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ALT_PORTS,
  PreviewOrigins,
  altPortOf,
  proxyPreviewOrigin,
  scopeRequestCookies,
  scopeSetCookie,
} from './previewOrigin.js';

describe('altPortOf', () => {
  it('knows the leasable ports only', () => {
    expect(altPortOf('pm.example.com:8443')).toBe(8443);
    expect(altPortOf('pm.example.com')).toBeNull();
    expect(altPortOf('pm.example.com:5380')).toBeNull();
  });
});

describe('PreviewOrigins', () => {
  const blocked = new Set([5180]);
  it('reuses the port of an app and hands out distinct ones', () => {
    const o = new PreviewOrigins(() => blocked);
    const a = o.lease(3000);
    expect(o.lease(3000)).toBe(a);
    expect(o.lease(3001)).not.toBe(a);
    expect(o.appFor(a!)).toBe(3000);
    expect(o.appFor(9999)).toBeNull();
  });
  it('keeps an app on its port and flags a port that changes owner', () => {
    let t = 0;
    const o = new PreviewOrigins(
      () => blocked,
      () => t,
    );
    const a = o.lease(3000)!;
    expect(o.takeFresh(a)).toBe(false);
    t += 31 * 60_000; // The lease lapses.
    const other = o.lease(4000)!; // First free port is the one 3000 used: a new owner.
    expect(other).toBe(a);
    expect(o.takeFresh(a)).toBe(true);
    expect(o.takeFresh(a)).toBe(false);
    t += 31 * 60_000;
    expect(o.lease(4000)).toBe(a); // Sticky: same app, same port, nothing to clear.
    expect(o.takeFresh(a)).toBe(false);
  });
  it('refuses own and out-of-range ports', () => {
    const o = new PreviewOrigins(() => blocked);
    expect(() => o.lease(5180)).toThrow();
    expect(() => o.lease(80)).toThrow();
  });
  it('returns null when all slots are taken and frees idle ones', () => {
    let t = 0;
    const o = new PreviewOrigins(
      () => blocked,
      () => t,
    );
    for (let i = 0; i < ALT_PORTS.length; i++) expect(o.lease(3000 + i)).not.toBeNull();
    expect(o.lease(4000)).toBeNull();
    t += 31 * 60_000;
    expect(o.lease(4000)).not.toBeNull();
  });
});

describe('cookie scoping', () => {
  it('strips gate and Cloudflare cookies, and keeps only the scoped cookies of this app', () => {
    const header =
      '__Host-pm_remote=x; CF_Authorization=y; pm3000.sid=mine; pm4000.sid=theirs; theme=dark';
    expect(scopeRequestCookies(header, 3000)).toBe('sid=mine; theme=dark');
    expect(scopeRequestCookies('__Host-pm_remote=x', 3000)).toBeNull();
  });
  it('stores a cookie under the name of its app, host-only', () => {
    expect(scopeSetCookie('sid=abc; Path=/; Domain=localhost; HttpOnly', 3000)).toBe(
      'pm3000.sid=abc; Path=/; HttpOnly',
    );
    // Readable cookies keep their name: double-submit CSRF reads csrftoken from document.cookie.
    expect(scopeSetCookie('csrftoken=t; Path=/; Domain=localhost', 3000)).toBe(
      'csrftoken=t; Path=/',
    );
    expect(scopeSetCookie('__Host-pm_remote=evil; Path=/', 3000)).toBeNull();
    expect(scopeSetCookie('CF_Authorization=evil', 3000)).toBeNull();
  });
});

describe('proxyPreviewOrigin', () => {
  const servers: http.Server[] = [];
  afterEach(() => servers.splice(0).forEach((s) => s.close()));

  async function start(handler: http.RequestListener) {
    const app = http.createServer(handler);
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
    servers.push(app);
    const appPort = (app.address() as AddressInfo).port;
    const front = http.createServer((req, res) =>
      proxyPreviewOrigin(
        req,
        res,
        appPort,
        'https://pm.example.com:8443',
        'https://pm.example.com',
      ),
    );
    await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
    servers.push(front);
    return { appPort, front: (front.address() as AddressInfo).port };
  }

  const call = (
    port: number,
    init: { method?: string; headers?: Record<string, string>; body?: string; path?: string },
  ) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: init.method ?? 'GET',
          path: init.path ?? '/x',
          headers: init.headers,
        },
        (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
        },
      );
      req.end(init.body);
    });

  it('serves from the root with a local Host, Origin and cookies, and scopes what comes back', async () => {
    let seen: http.IncomingHttpHeaders = {};
    const { appPort, front } = await start((req, res) => {
      seen = req.headers;
      res.writeHead(200, {
        'content-type': 'text/plain',
        'set-cookie': ['sid=1; Domain=localhost; Path=/'],
        'x-frame-options': 'DENY',
      });
      res.end('ok');
    });
    const r = await call(front, {
      method: 'POST',
      headers: {
        host: 'pm.example.com:8443',
        origin: 'https://pm.example.com:8443',
        cookie: '__Host-pm_remote=secret; CF_Authorization=jwt; pm' + appPort + '.k=v; other=1',
        'cf-connecting-ip': '1.2.3.4',
        'cf-access-jwt-assertion': 'jwt',
        'x-forwarded-for': '1.2.3.4',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(r.status).toBe(200);
    expect(seen.host).toBe(`localhost:${appPort}`);
    expect(seen.origin).toBe(`http://localhost:${appPort}`);
    expect(seen.cookie).toBe('k=v; other=1');
    expect(seen['cf-connecting-ip']).toBeUndefined();
    expect(seen['cf-access-jwt-assertion']).toBeUndefined();
    expect(seen['x-forwarded-for']).toBeUndefined();
    expect(r.headers['set-cookie']).toEqual([`sid=1; Path=/`]);
    expect(r.headers['x-frame-options']).toBeUndefined();
    expect(r.headers['content-security-policy']).toContain(
      'frame-ancestors https://pm.example.com',
    );
  });

  it('answers the reachability probe itself, never through the app', async () => {
    let hit = false;
    const { front } = await start((_req, res) => {
      hit = true;
      res.end('app');
    });
    const r = await call(front, {
      headers: { host: 'pm.example.com:8443' },
      path: '/__pm/probe.gif?t=1',
    });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('image/gif');
    expect(hit).toBe(false);
  });

  it('clears stale storage once, on the first page load after a port changed owner', async () => {
    let fresh = true;
    const app = http.createServer((_req, res) =>
      res.writeHead(200, { 'content-type': 'text/html' }).end('<head></head>'),
    );
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
    servers.push(app);
    const port = (app.address() as AddressInfo).port;
    const front = http.createServer((req, res) =>
      proxyPreviewOrigin(
        req,
        res,
        port,
        'https://pm.example.com:8443',
        'https://pm.example.com',
        () => {
          const was = fresh;
          fresh = false;
          return was;
        },
      ),
    );
    await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
    servers.push(front);
    const fp = (front.address() as AddressInfo).port;
    const page = { host: 'pm.example.com:8443', accept: 'text/html' };
    const first = await call(fp, { headers: page });
    expect(first.headers['clear-site-data']).toBe('"cache", "storage"');
    const second = await call(fp, { headers: page });
    expect(second.headers['clear-site-data']).toBeUndefined();
  });

  it('follows an app that only renames this machine, instead of looping the browser', async () => {
    const hosts: string[] = [];
    const { appPort, front } = await start((req, res) => {
      hosts.push(String(req.headers.host));
      if (String(req.headers.host).startsWith('localhost:')) {
        res.writeHead(307, { location: `http://127.0.0.1:${req.socket.localPort}${req.url}` });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('canonical');
    });
    const first = await call(front, { headers: { host: 'pm.example.com:8443' } });
    expect(first.status).toBe(200);
    expect(first.body).toBe('canonical');
    expect(hosts).toEqual([`localhost:${appPort}`, `127.0.0.1:${appPort}`]);
    // The app's preferred name is remembered: the next request needs no extra hop.
    hosts.length = 0;
    await call(front, { headers: { host: 'pm.example.com:8443' } });
    expect(hosts).toEqual([`127.0.0.1:${appPort}`]);
  });

  it('still refuses a redirect to a different path on a renamed machine', async () => {
    const { front } = await start((_req, res) => {
      res.writeHead(302, { location: 'http://example.org/' });
      res.end();
    });
    expect((await call(front, { headers: { host: 'pm.example.com:8443' } })).status).toBe(403);
  });

  it('refuses a redirect off the app', async () => {
    const { front } = await start((_req, res) => {
      res.writeHead(302, { location: 'https://evil.example/' });
      res.end();
    });
    const r = await call(front, { headers: { host: 'pm.example.com:8443' } });
    expect(r.status).toBe(403);
  });
});

describe('cookies on a plain-HTTP origin (the LAN)', () => {
  it('never lets the LAN device token reach an app, in or out', () => {
    expect(scopeRequestCookies('pm_lan=secret; theme=dark', 3000)).toBe('theme=dark');
    expect(scopeSetCookie('pm_lan=x; Path=/', 3000)).toBeNull();
  });

  it('drops Secure and turns SameSite=None into Lax, which a plain origin can hold', () => {
    expect(scopeSetCookie('sid=1; Secure; HttpOnly; SameSite=None; Path=/', 3000, true)).toBe(
      'pm3000.sid=1; HttpOnly; SameSite=Lax; Path=/',
    );
    expect(scopeSetCookie('sid=1; Secure; SameSite=None', 3000)).toContain('Secure');
  });

  it('renames readable __Host- cookies, which a plain origin refuses, and maps them back', () => {
    expect(scopeSetCookie('__Host-csrf=1; Secure; Path=/', 3000, true)).toBe(
      'pmx.__Host-csrf=1; Path=/',
    );
    expect(scopeRequestCookies('pmx.__Host-csrf=1; a=2', 3000, true)).toBe('__Host-csrf=1; a=2');
  });
});
