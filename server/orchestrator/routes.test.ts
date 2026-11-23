import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import { registerOrchestratorRoutes } from './routes.js';
import type { OrchestratorService } from './service.js';

it('rejects invalid attention scopes and malformed JSON without invoking actions', async () => {
  const action = vi.fn();
  const app = new Hono();
  registerOrchestratorRoutes(app, {
    state: () => ({ instances: [{ id: 'master' }] }),
    pruneAttention: action,
    resolveAttention: action,
    dismissAttention: action,
    clearDismissedAttention: action,
  } as unknown as OrchestratorService);
  for (const path of [
    '/orchestrators/prune-attention',
    '/orchestrators/resolve-attention',
    '/orchestrators/master/prune-attention',
    '/orchestrators/master/resolve-attention',
  ]) {
    for (const body of [
      '{',
      'null',
      '{"projectId":0}',
      '{"projectId":-1}',
      '{"projectId":"1"}',
      '{"projectId":1.5}',
    ]) {
      expect(
        (
          await app.request(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
          })
        ).status,
      ).toBe(400);
    }
  }
  expect(
    (
      await app.request('/orchestrators/dismiss-attention', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: 1, kinds: ['invalid'] }),
      })
    ).status,
  ).toBe(400);
  expect(
    (await app.request('/orchestrators/dismiss-attention/-1', { method: 'DELETE' })).status,
  ).toBe(400);
  expect(action).not.toHaveBeenCalled();
  const valid = await app.request('/orchestrators/resolve-attention', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"projectId":1}',
  });
  expect(valid.status).toBe(200);
  expect(action).toHaveBeenCalledExactlyOnceWith(undefined, 1);
  action.mockClear();
  const all = await app.request('/orchestrators/resolve-attention', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  expect(all.status).toBe(200);
  expect(action).toHaveBeenCalledExactlyOnceWith(undefined, undefined);
});

it('bounds and validates plan preview pages before inspecting tasks', async () => {
  const preview = vi.fn(async () => ({ total: 1000, decisions: [] }));
  const app = new Hono();
  registerOrchestratorRoutes(app, { preview } as unknown as OrchestratorService);
  for (const query of [
    'limit=201',
    'limit=0',
    'offset=-1',
    'offset=1.5',
    'offset=invalid',
    'unknown=1',
  ]) {
    expect((await app.request(`/orchestrators/master/preview?${query}`)).status).toBe(400);
  }
  expect(preview).not.toHaveBeenCalled();
  expect((await app.request('/orchestrators/master/preview')).status).toBe(200);
  expect(preview).toHaveBeenLastCalledWith('master', 0, 100);
  expect((await app.request('/orchestrators/master/preview?offset=100&limit=50')).status).toBe(200);
  expect(preview).toHaveBeenLastCalledWith('master', 100, 50);
});

it('validates pending pages before reading and passes bounded scope to the service', async () => {
  const pending = vi.fn(() => ({
    version: 1,
    total: 0,
    offset: 0,
    limit: 10,
    items: [],
    nextOffset: null,
    generatedAt: 'now',
  }));
  const app = new Hono();
  registerOrchestratorRoutes(app, { pending } as unknown as OrchestratorService);
  for (const query of [
    'offset=-1',
    'limit=0',
    'limit=101',
    'projectId=0',
    'offset=1.5',
    'unknown=1',
  ]) {
    expect((await app.request('/orchestrators/master/pending?' + query)).status).toBe(400);
  }
  expect(pending).not.toHaveBeenCalled();
  expect(
    (await app.request('/orchestrators/master/pending?offset=10&limit=10&projectId=2')).status,
  ).toBe(200);
  expect(pending).toHaveBeenCalledWith('master', 10, 10, 2);
  pending.mockReturnValueOnce(null as unknown as ReturnType<typeof pending>);
  expect((await app.request('/orchestrators/missing/pending')).status).toBe(404);
});

it('validates workspace run cursors before reading and preserves missing-owner responses', async () => {
  const workspaceRuns = vi.fn(() => ({ version: 1, runs: [], historyIds: [], nextBefore: null }));
  const app = new Hono();
  registerOrchestratorRoutes(app, { workspaceRuns } as unknown as OrchestratorService);
  for (const query of [
    'before=0',
    'before=-1',
    'before=no',
    'limit=0',
    'limit=101',
    'focus=0',
    'focus=no',
    'extra=1',
  ]) {
    expect((await app.request(`/orchestrators/owner/runs?${query}`)).status).toBe(400);
  }
  expect(workspaceRuns).not.toHaveBeenCalled();
  expect((await app.request('/orchestrators/owner/runs?before=40&limit=10')).status).toBe(200);
  expect(workspaceRuns).toHaveBeenCalledExactlyOnceWith('owner', 40, 10, undefined);
  workspaceRuns.mockReturnValueOnce(null as unknown as ReturnType<typeof workspaceRuns>);
  expect((await app.request('/orchestrators/missing/runs')).status).toBe(404);
});

it('validates and forwards a linked workspace run identity', async () => {
  const workspaceRuns = vi.fn(() => ({ runs: [], focusFound: false }));
  const app = new Hono();
  registerOrchestratorRoutes(app, { workspaceRuns } as unknown as OrchestratorService);
  for (const focus of ['0', '-1', 'no', '1.5']) {
    expect((await app.request(`/orchestrators/owner/runs?focus=${focus}`)).status).toBe(400);
  }
  expect(workspaceRuns).not.toHaveBeenCalled();
  expect((await app.request('/orchestrators/owner/runs?focus=3')).status).toBe(200);
  expect(workspaceRuns).toHaveBeenCalledExactlyOnceWith('owner', undefined, 20, 3);
});

it('returns versioned scalar workspace summary and 404 for a missing master', async () => {
  const data = { version: 1, generatedAt: 'now', runs: { live: 2, awaitingReview: 500 } };
  const workspaceSummary = vi.fn(() => data as typeof data | null);
  const app = new Hono();
  registerOrchestratorRoutes(app, { workspaceSummary } as unknown as OrchestratorService);
  const response = await app.request('/orchestrators/owner/summary');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(data);
  expect(workspaceSummary).toHaveBeenCalledExactlyOnceWith('owner');
  workspaceSummary.mockReturnValueOnce(null);
  expect((await app.request('/orchestrators/missing/summary')).status).toBe(404);
});

it('validates actionable pages before reading and preserves complete summary counts', async () => {
  const data = { version: 1, runs: [], nextBefore: null, summary: { awaitingReview: 500 } };
  const workspaceActionable = vi.fn(() => data as typeof data | null);
  const app = new Hono();
  registerOrchestratorRoutes(app, { workspaceActionable } as unknown as OrchestratorService);
  for (const query of ['before=0', 'before=no', 'limit=0', 'limit=101', 'extra=1'])
    expect((await app.request(`/orchestrators/owner/actionable-runs?${query}`)).status).toBe(400);
  expect(workspaceActionable).not.toHaveBeenCalled();
  const response = await app.request('/orchestrators/owner/actionable-runs?before=50&limit=10');
  expect(await response.json()).toEqual(data);
  expect(workspaceActionable).toHaveBeenCalledExactlyOnceWith('owner', 50, 10, 'all');
  workspaceActionable.mockReturnValueOnce(null);
  expect((await app.request('/orchestrators/missing/actionable-runs')).status).toBe(404);
});

it('separates live detail pages from bounded owned history requests', async () => {
  const workspaceActionable = vi.fn(() => ({ runs: [], summary: { live: 20 } }));
  const workspaceRuns = vi.fn(() => ({ runs: [], historyIds: [], nextBefore: null }));
  const app = new Hono();
  registerOrchestratorRoutes(app, {
    workspaceActionable,
    workspaceRuns,
  } as unknown as OrchestratorService);
  expect((await app.request('/orchestrators/owner/actionable-runs?kind=invalid')).status).toBe(400);
  expect(workspaceActionable).not.toHaveBeenCalled();
  expect((await app.request('/orchestrators/owner/actionable-runs?kind=live')).status).toBe(200);
  expect(workspaceActionable).toHaveBeenCalledExactlyOnceWith('owner', undefined, 20, 'live');
  expect((await app.request('/orchestrators/owner/history-runs?before=90&focus=10')).status).toBe(
    200,
  );
  expect(workspaceRuns).toHaveBeenCalledExactlyOnceWith('owner', 90, 20, 10, true);
});

it('serves the consolidated overview without dispatching or resolving work', async () => {
  const overview = vi.fn(() => ({
    version: 1,
    generatedAt: 'now',
    state: { instances: [], events: [] },
    projects: [],
    sessions: [],
    cards: [],
    unavailable: [],
  }));
  const app = new Hono();
  registerOrchestratorRoutes(app, { overview } as unknown as OrchestratorService);
  const response = await app.request('/orchestrators/overview');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(overview.mock.results[0]!.value);
  expect(overview).toHaveBeenCalledTimes(1);
});

it('requests fresh local quota for manual checks and rejects unknown scope first', async () => {
  const tick = vi.fn(async () => {});
  const app = new Hono();
  registerOrchestratorRoutes(app, {
    tick,
    state: () => ({ instances: [{ id: 'master' }], events: [] }),
  } as unknown as OrchestratorService);
  expect((await app.request('/orchestrators/tick', { method: 'POST' })).status).toBe(200);
  expect(tick).toHaveBeenLastCalledWith(undefined, { refreshQuota: true });
  expect((await app.request('/orchestrators/master/tick', { method: 'POST' })).status).toBe(200);
  expect(tick).toHaveBeenLastCalledWith('master', { refreshQuota: true });
  expect((await app.request('/orchestrators/missing/tick', { method: 'POST' })).status).toBe(404);
  expect(tick).toHaveBeenCalledTimes(2);
});

it('accepts Grok as an orchestrator chat agent and still rejects an unknown one', async () => {
  const open = vi.fn(async () => ({ id: 4 }));
  const app = new Hono();
  registerOrchestratorRoutes(
    app,
    { state: () => ({ instances: [] }) } as unknown as OrchestratorService,
    { open } as never,
  );
  const ok = await app.request('/orchestrators/master/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ providerId: 'grok' }),
  });
  expect(ok.status).toBe(200);
  expect(open).toHaveBeenCalledWith('master', 'grok');
  const rejected = await app.request('/orchestrators/master/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ providerId: 'shell' }),
  });
  expect(rejected.status).toBe(400);
  expect(open).toHaveBeenCalledTimes(1);
});
