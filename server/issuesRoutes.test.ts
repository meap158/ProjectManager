import { beforeEach, describe, expect, it, vi } from 'vitest';
import { run } from './analysis/exec.js';
import { createApp } from './app.js';
import { openDb, type Db } from './db.js';
import { resetGhAccountCache } from './ghAccount.js';
import * as store from './store.js';

vi.mock('./analysis/exec.js', () => ({ run: vi.fn() }));

describe('issue routes', () => {
  let db: Db;
  let call: (method: string, url: string, body?: unknown) => Promise<Response>;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(run).mockResolvedValue({ stdout: '[]', stderr: '' });
    resetGhAccountCache();
    db = openDb(':memory:');
    const app = createApp(db);
    call = (method, url, body) =>
      Promise.resolve(
        app.request(`/api${url}`, {
          method,
          headers: { host: 'localhost:5180', 'content-type': 'application/json' },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        }),
      );
  });

  it('validates the project, state, number and action before running gh', async () => {
    const id = store.insertProject(db, 'TiemNet', 'folder');
    expect((await call('GET', '/projects/999/issues')).status).toBe(404);
    expect((await call('GET', `/projects/${id}/issues?state=all`)).status).toBe(400);
    expect((await call('GET', `/projects/${id}/issues/abc`)).status).toBe(400);
    expect(
      (await call('POST', `/projects/${id}/issues/1/actions`, { action: 'delete' })).status,
    ).toBe(400);
    expect(vi.mocked(run)).not.toHaveBeenCalledWith(
      'gh',
      expect.arrayContaining(['comment']),
      expect.anything(),
    );
  });

  it('answers the list with the issues envelope', async () => {
    const id = store.insertProject(db, 'TiemNet', 'folder');
    const res = await call('GET', `/projects/${id}/issues`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ state: 'open', issues: [] });
  });
});
