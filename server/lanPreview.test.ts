import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { LanPreviews, type LanPreviewDeps } from './lanPreview.js';

// Native Preview for a signed-in LAN device (PM-1110): one listener per app, gated by the
// device cookie, host and origin, with the device token kept from the app.

const HOST = 'pc.local';
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

async function appServer() {
  const seen: { cookie?: string; host?: string }[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ cookie: req.headers.cookie, host: req.headers.host });
    res.writeHead(200, { 'content-type': 'text/html' }).end('<html><head></head>app</html>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  return { port: (server.address() as AddressInfo).port, seen };
}

function previews(over: Partial<LanPreviewDeps> = {}) {
  let saved: Record<string, number> = {};
  const deps: LanPreviewDeps = {
    blocked: () => new Set([5180]),
    hostAllowed: (h) => h === HOST,
    signedIn: (req) => /(^|;\s*)pm_lan=ok/.test(req.headers.cookie ?? ''),
    bindHosts: () => ['127.0.0.1'],
    parentPort: () => 5180,
    load: () => saved,
    save: (s) => (saved = s),
    ...over,
  };
  const p = new LanPreviews(deps);
  cleanups.push(() => p.stop());
  return { p, saved: () => saved, deps };
}

const get = (
  port: number,
  path: string,
  headers: Record<string, string>,
  method = 'GET',
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> =>
  new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method, headers, agent: false },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode!, body, headers: res.headers }));
      },
    );
    req.on('error', reject);
    req.end();
  });

const portOf = (origin: string | null) => Number(new URL(origin!).port);

describe('LanPreviews', () => {
  it('opens a listener per app on this computer and names it by the host the device used', async () => {
    const { p } = previews();
    const origin = await p.lease(3000, `${HOST}:5180`);
    expect(origin).toMatch(/^http:\/\/pc\.local:\d+$/);
    expect(await p.lease(3000, `${HOST}:5180`)).toBe(origin);
    expect(await p.lease(3001, `${HOST}:5180`)).not.toBe(origin);
  });

  it('refuses a host that is not this computer, and this app’s own ports', async () => {
    const { p } = previews();
    expect(await p.lease(3000, 'evil.example.com:5180')).toBeNull();
    await expect(p.lease(5180, `${HOST}:5180`)).rejects.toThrow();
  });

  it('serves the app to a signed-in device and keeps the device token from it', async () => {
    const app = await appServer();
    const { p } = previews();
    const port = portOf(await p.lease(app.port, `${HOST}:5180`));
    const res = await get(port, '/', {
      host: `${HOST}:${port}`,
      cookie: 'pm_lan=ok; theme=dark',
      accept: 'text/html',
    });
    expect(res.status).toBe(200);
    expect(res.body).toContain('app');
    expect(res.headers['content-security-policy']).toContain(
      'frame-ancestors http://pc.local:5180',
    );
    expect(app.seen[0]?.cookie).toBe('theme=dark');
    expect(app.seen[0]?.host).toBe(`localhost:${app.port}`);
  });

  it('answers 401 with no sign-in page when the device is not signed in', async () => {
    const app = await appServer();
    const { p } = previews();
    const port = portOf(await p.lease(app.port, `${HOST}:5180`));
    const res = await get(port, '/', { host: `${HOST}:${port}`, accept: 'text/html' });
    expect(res.status).toBe(401);
    expect(res.body).not.toContain('<form');
    expect(app.seen).toHaveLength(0);
  });

  it('refuses another host or port in Host, and a write from another origin', async () => {
    const app = await appServer();
    const { p } = previews();
    const port = portOf(await p.lease(app.port, `${HOST}:5180`));
    const signed = { cookie: 'pm_lan=ok' };
    expect((await get(port, '/', { ...signed, host: `evil.test:${port}` })).status).toBe(403);
    expect((await get(port, '/', { ...signed, host: `${HOST}:5180` })).status).toBe(403);
    const write = (origin?: string) =>
      get(
        port,
        '/x',
        { ...signed, host: `${HOST}:${port}`, ...(origin ? { origin } : {}) },
        'POST',
      );
    expect((await write('http://pc.local:5180')).status).toBe(403); // The app itself, same site.
    expect((await write()).status).toBe(403);
    expect((await write(`http://${HOST}:${port}`)).status).toBe(200);
  });

  it('keeps an app on its port across restarts', async () => {
    const t = 0;
    const first = previews({ now: () => t });
    const port = portOf(await first.p.lease(3000, `${HOST}:5180`));
    const saved = first.saved();
    first.p.stop();
    // A new run with the saved ports gives the same app the same port.
    const second = previews({ load: () => saved, now: () => t });
    expect(portOf(await second.p.lease(3000, `${HOST}:5180`))).toBe(port);
    expect(portOf(await second.p.lease(3001, `${HOST}:5180`))).not.toBe(port);
  });

  it('stops answering after stop()', async () => {
    const app = await appServer();
    const { p } = previews();
    const port = portOf(await p.lease(app.port, `${HOST}:5180`));
    p.stop();
    await expect(
      get(port, '/', { host: `${HOST}:${port}`, cookie: 'pm_lan=ok' }),
    ).rejects.toThrow();
  });
});
