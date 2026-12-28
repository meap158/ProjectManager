import { decodeMediaPath, streamMedia } from './mediaPreview.js';
import { VideoThumbs } from './videoThumbs.js';
import { streamDownload } from './fileDownload.js';
import { projectBranches } from './branches.js';
import { GrokAccountError } from './agents/grokAccounts.js';
import { createCardIssue, GitHubIssueError } from './githubIssues.js';
import { CardLinkWriteBack, writeBackAuthorized } from './cardLinking.js';
import { cardLinkingKey, type CardLinkOptions } from '../shared/cardLinking.js';
import { jsonEtag } from './jsonEtag.js';
import { OrchestratorService } from './orchestrator/service.js';
import { registerOrchestratorRoutes } from './orchestrator/routes.js';
import { OrchestratorChat } from './orchestrator/chat.js';
import { AutoCheck } from './orchestrator/autoCheck.js';
import { WorkerMessenger } from './orchestrator/workerMessages.js';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compress } from 'hono/compress';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { BOARD_PRESETS, CARD_STATUSES, SHORTCUT_IDS } from '../shared/types.js';
import type {
  PreviewLaunch,
  DirectoryEntry,
  DirectoryListing,
  FilePin,
  SopAuditor,
  SopReport,
  LanStatus,
  RemoteConfig,
  RemoteStatus,
  ShortcutOverrides,
} from '../shared/types.js';
import { LAN_HEADER, LAN_HOST_HEADER } from './lan.js';
import { LAN_PREVIEW_PORTS } from './lanPreview.js';
import { openEntry, renameEntry } from './projectFileActions.js';
import {
  DEFAULT_FOLDER_LIMIT,
  FileAccessError,
  folderInfo,
  listFolder,
  previewFile,
  rawEtag,
  rawMeta,
  readRaw,
} from './projectFiles.js';
import { PreviewError, parsePreviewPort, proxyPreview } from './preview.js';
import { PreviewCapture, normaliseCapture, type CaptureRequest } from './previewCapture.js';
import { PreviewStreams, STREAM_BROWSER_ARGS } from './previewStream.js';
import { SopFileError, SopStore, checkProject, sopCardText, sopInfo, sopReport } from './sops.js';
import { config } from './config.js';
import { detectLocalApps, stopLocalApp } from './localPorts.js';
import { REMOTE_HEADER } from './remote.js';
import type { Db } from './db.js';
import { Scanner } from './scanner.js';
import * as store from './store.js';
import { AgentError, AgentSupervisor } from './agents/supervisor.js';
import { registerAgentRoutes } from './agents/routes.js';
import { registerBoardMcp } from './boardMcp.js';
import { PeerMessenger } from './agents/peerMessages.js';
import {
  parsePullRequestNumber,
  pullRequestAction,
  pullRequestActionBody,
  PullRequestActionError,
  pullRequests,
} from './pullRequests.js';
import {
  IssueActionError,
  issueAction,
  issueActionBody,
  issueDetail,
  issues,
  parseIssueNumber,
} from './issues.js';
import { openInFileManager } from './openFolder.js';
import { GH_LOGIN, ghAccountSettingKey, isLoggedIn } from './ghAccount.js';
import { getGitIdentity, gitIdentitySettingKey, validateGitIdentity } from './gitIdentity.js';
import {
  registerAttachmentRoutes,
  registerSessionImageRoutes,
  removeAttachments,
} from './attachments.js';

const idParam = z.coerce.number().int().positive();

const createProjectBody = z.object({
  path: z.string().trim().min(1, 'Folder path is required'),
  name: z.string().trim().max(120).optional(),
});
const createProjectsBatchBody = z.object({
  paths: z.array(z.string().trim().min(1, 'Folder path is required')).min(1).max(50),
});
const updateProjectBody = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    boardPreset: z.enum(BOARD_PRESETS).optional(),
  })
  .refine((b) => b.name !== undefined || b.boardPreset !== undefined, {
    message: 'Nothing to update',
  });
const createCardBody = z.object({
  title: z.string().trim().min(1, 'Title is required').max(200),
  description: z.string().max(20_000).default(''),
  status: z.enum(CARD_STATUSES).default('backlog'),
  issueUrl: z
    .string()
    .regex(
      /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/[1-9]\d*$/,
      'Use a GitHub issue or pull request URL',
    )
    .nullable()
    .optional(),
});
const themeBody = z.object({ theme: z.enum(['system', 'light', 'dark']) });
type ThemePreference = z.infer<typeof themeBody>['theme'];
const projectOrderBody = z.object({ order: z.array(z.number().int().positive()).max(5000) });
/** Modifiers in a fixed order, then one key ("Alt+Shift+C", "Ctrl+ArrowDown", "?"). */
const shortcutCombo = z
  .string()
  .max(40)
  .regex(/^(?:Ctrl\+)?(?:Alt\+)?(?:Shift\+)?(?:Meta\+)?[^+\s]{1,20}$/);
const shortcutsBody = z.object({
  overrides: z.partialRecord(z.enum(SHORTCUT_IDS), shortcutCombo.nullable()),
});

const updateCardBody = z
  .object({
    title: z.string().trim().min(1).max(200),
    description: z.string().max(20_000),
    status: z.enum(CARD_STATUSES),
    position: z.number().finite(),
    // 0 moves the card to no project ("All projects"); a real id assigns it.
    projectId: z.number().int().min(0),
    issueUrl: z
      .string()
      .regex(
        /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/[1-9]\d*$/,
        'Use a GitHub issue or pull request URL',
      )
      .nullable(),
  })
  .partial();

const PREVIEW_LAUNCHES_KEY = 'preview-quick-launches';
const previewLaunchesBody = z.object({
  launches: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(60),
        port: z.number().int().min(1024).max(65535),
        path: z.string().max(200).startsWith('/').default('/'),
        projectId: z.number().int().positive().nullable().default(null),
      }),
    )
    .max(30),
});

class HttpError extends Error {
  constructor(
    public status: 400 | 403 | 404 | 409 | 413 | 415,
    message: string,
  ) {
    super(message);
  }
}

async function parseBody<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  let json: unknown;
  try {
    json = await c.req.json();
  } catch {
    throw new HttpError(400, 'Request body must be valid JSON');
  }
  const result = schema.safeParse(json);
  if (!result.success)
    throw new HttpError(400, result.error.issues[0]?.message ?? 'Invalid request');
  return result.data;
}

function parseId(c: Context, name = 'id'): number {
  const result = idParam.safeParse(c.req.param(name));
  if (!result.success) throw new HttpError(404, 'Not found');
  return result.data;
}

export type AppWithAgents = Hono & {
  cardLinkWriteBack: CardLinkWriteBack;
  supervisor: AgentSupervisor;
  scanner: Scanner;
  orchestrator: OrchestratorService;
  autoCheck: AutoCheck;
  workerMessenger: WorkerMessenger;
  peerMessenger: PeerMessenger;
  goalVerifier: { start(): void; stop(): void };
};

export function createApp(
  db: Db,
  options: {
    allowedHosts?: string[];
    /** Opt-in LAN listener control (server/lan.ts); absent in tests. */
    lan?: {
      status(): LanStatus;
      setEnabled(enabled: boolean): Promise<LanStatus>;
      newCode(): LanStatus;
      signOut(id?: string): LanStatus;
      /** Native preview origin for a signed-in device (PM-1110); null when none is free. */
      leasePreview?(appPort: number, hostHeader: string): Promise<string | null>;
    };
    /** Opt-in Cloudflare Tunnel listener control (server/remote.ts); absent in tests. */
    remote?: {
      status(): RemoteStatus;
      configure(input: RemoteConfig): Promise<RemoteStatus>;
      beginTotp(): RemoteStatus;
      confirmTotp(code: string): Promise<RemoteStatus>;
      setEnabled(enabled: boolean): Promise<RemoteStatus>;
      signOut(id?: string): RemoteStatus;
      /** Native preview origin for an app port (PM-1110); null when off or out of slots. */
      leasePreview?(appPort: number): string | null;
    };
    dataDir?: string;
    /** Run interactive sessions in the session host so they survive server restarts. */
    agentHost?: boolean;
    /** Apply Settings → CPU budget to agent processes (index.ts; tests leave it off). */
    cpuBudget?: boolean;
  } = {},
): AppWithAgents {
  const scanner = new Scanner(db, options.dataDir && path.join(options.dataDir, 'code-cache'));
  // Agent sessions/runs persist in SQLite + log files; the supervisor relaunches
  // supervised work after restarts and reboots (Quil-style). Tests pass a temp
  // dataDir; production passes config.dataDir from index.ts.
  const logDir = path.join(
    options.dataDir ?? path.join(os.tmpdir(), 'projectmanager-agent-logs'),
    'agent-logs',
  );
  const supervisor = new AgentSupervisor(db, logDir, {
    host: options.agentHost ?? false,
    cpuBudget: options.cpuBudget ?? false,
    ...(options.dataDir ? { dataDir: options.dataDir } : {}),
  });
  const app = new Hono().basePath('/api');
  const allowedHosts = new Set(options.allowedHosts ?? ['localhost', '127.0.0.1', '[::1]']);

  // This API can read any folder on the machine, so it only answers same-machine requests:
  //  - Host check blocks DNS-rebinding attacks from web pages.
  //  - Requiring JSON on writes blocks cross-site form posts (CORS is never enabled).
  app.use('*', async (c, next) => {
    const host = (c.req.header('host') ?? '').replace(/:\d+$/, '');
    if (!allowedHosts.has(host)) throw new HttpError(403, 'Forbidden host');
    if (!['GET', 'HEAD', 'DELETE'].includes(c.req.method)) {
      if (!c.req.header('content-type')?.includes('application/json')) {
        throw new HttpError(415, 'Content-Type must be application/json');
      }
    }
    await next();
  });

  // Shrink repeated dashboard payloads over LAN; event streams must flush immediately.
  app.use('*', compress({ threshold: 2048, contentTypeFilter: /^application\/json(?:;|$)/i }));
  // Polled reads revalidate instead of re-downloading (after compress: hashes the plain body).
  app.use('*', jsonEtag);

  app.onError((error, c) => {
    if (error instanceof GrokAccountError) return c.json({ error: error.message }, 400);
    if (c.req.path.includes('/agents/grok-accounts') && error instanceof z.ZodError)
      return c.json({ error: 'Invalid Grok account request.' }, 400);
    if (error instanceof HttpError) return c.json({ error: error.message }, error.status);
    if (error instanceof AgentError) return c.json({ error: error.message }, error.status);
    if (error instanceof PreviewError) return c.json({ error: error.message }, error.status);
    console.error('[api]', error);
    return c.json({ error: 'Internal server error' }, 500);
  });

  app.get('/health', (c) => c.json({ ok: true }));

  // Built-in browser (PM-253, docs/BUILT-IN-BROWSER.md): a read-only view of a dev server on this
  // computer's loopback. This app's own ports are refused so the proxy can't loop into the API.
  const previewHandler = async (c: Context) => {
    const hostPort = Number(/:(\d+)$/.exec(c.req.header('host') ?? '')?.[1]);
    const blocked = new Set<number>([config.port, config.port + 100, ...LAN_PREVIEW_PORTS]);
    for (const own of [hostPort, options.lan?.status().port, options.remote?.status().port]) {
      if (own) blocked.add(own);
    }
    const port = parsePreviewPort(c.req.param('port') ?? '', blocked);
    const prefix = `/api/preview/${port}`;
    const rest = new URL(c.req.url).pathname.slice(prefix.length) || '/';
    console.log('[preview]', port, rest);
    return proxyPreview(c.req.raw, port, rest, new URL(c.req.url).search);
  };
  // Apps listening on this computer (detected) and the saved quick launches (PM-253).
  const ownPorts = () => {
    const blocked = new Set<number>([config.port, config.port + 100]);
    for (const own of [options.lan?.status().port, options.remote?.status().port]) {
      if (own) blocked.add(own);
    }
    return blocked;
  };
  app.get('/local-apps', async (c) => {
    const projects = store
      .listProjects(db, (id) => scanner.state(id))
      .map((p) => ({
        id: p.id,
        path: p.path,
        // A server started with a relative path is matched by its page title (PM-729).
        name: p.name,
      }));
    return c.json({
      apps: await detectLocalApps(projects, ownPorts(), c.req.query('fresh') === '1'),
    });
  });
  // Stops the program on a listed port (PM-270). It ends a process on this computer, so only this
  // computer may ask (the LAN and remote listeners get 403), and only for the pid a fresh detection
  // still sees on that port: never this server, its launcher, its own ports or system services.
  app.post('/local-apps/:port/stop', async (c) => {
    if (c.req.header(LAN_HEADER) || c.req.header(REMOTE_HEADER))
      throw new HttpError(
        403,
        'Programs can only be stopped on the computer running ProjectManager',
      );
    const port = Number(c.req.param('port'));
    const { pid } = await parseBody(c, z.object({ pid: z.number().int().positive() }));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, 'Bad port');
    const projects = store
      .listProjects(db, (id) => scanner.state(id))
      .map((p) => ({ id: p.id, path: p.path }));
    const result = await stopLocalApp(port, pid, projects, ownPorts());
    if (!result.ok) throw new HttpError(409, result.error);
    return c.json({ ok: true });
  });
  app.get('/preview-launches', (c) =>
    c.json({ launches: store.getSetting<PreviewLaunch[]>(db, PREVIEW_LAUNCHES_KEY) ?? [] }),
  );
  app.put('/preview-launches', async (c) => {
    const parsed = previewLaunchesBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new HttpError(400, 'Quick launches need a name and a port');
    store.setSetting(db, PREVIEW_LAUNCHES_KEY, parsed.data.launches);
    return c.json({ launches: parsed.data.launches });
  });
  // The element picker's screenshot (PM-311): a headless browser retakes the page the owner picked
  // from, at the same size and scroll. Read-only like the preview, so every listener may ask.
  const capture = new PreviewCapture(
    options.dataDir ?? path.join(os.tmpdir(), 'projectmanager-capture'),
  );
  // Starting to mark up a page warms the capture browser, so the screenshot is quick (PM-311).
  app.post('/preview-capture/warm', (c) => {
    capture.warm();
    return c.body(null, 204);
  });
  app.post('/preview-capture', async (c) => {
    if (!capture.available) throw new PreviewError(502, 'No Chrome or Edge on this computer');
    const body = (await c.req.json().catch(() => null)) as CaptureRequest | null;
    if (!body || typeof body !== 'object')
      throw new PreviewError(400, 'Expected a capture request');
    const { png, element } = await capture.capture(normaliseCapture(body, ownPorts()));
    return c.body(new Uint8Array(png), 200, {
      'content-type': 'image/png',
      'cache-control': 'no-store',
      // Where the picked element is in this image (measured in the capture), for its box.
      ...(element ? { 'x-pm-element': JSON.stringify(element) } : {}),
    });
  });
  // Streamed preview (PM-693): off this computer the Preview shows a headless browser on this
  // computer instead of the path mode, which cannot load most apps there (see previewStream.ts).
  // Every listener may use it: the gates have already signed the viewer in.
  // A browser of its own (PM-730): it renders at 2x for sharp frames on high-density screens.
  // Streams refuse the element picker's browser's DevTools port as well as their own.
  const streamBlocked = () => {
    const blocked = ownPorts();
    const picker = capture.devtoolsPort;
    if (picker) blocked.add(picker);
    return blocked;
  };
  const streams = new PreviewStreams(
    new PreviewCapture(
      options.dataDir ?? path.join(os.tmpdir(), 'projectmanager-capture'),
      undefined,
      {
        folder: 'stream-browser',
        args: STREAM_BROWSER_ARGS,
      },
    ),
    streamBlocked,
  );
  app.get('/preview-stream', (c) => c.json({ available: streams.available }));
  app.post('/preview-stream', async (c) =>
    c.json(await streams.open(await c.req.json().catch(() => null))),
  );
  app.get('/preview-stream/:id/frame', async (c) => {
    const after = Number(c.req.query('after') ?? 0);
    const next = await streams.frame(
      c.req.param('id'),
      Number.isFinite(after) ? after : 0,
      c.req.raw.signal,
    );
    const headers = {
      'cache-control': 'no-store',
      ...(next
        ? {
            'x-pm-version': String(next.version),
            'x-pm-state': encodeURIComponent(JSON.stringify(next.state)),
          }
        : {}),
    };
    if (!next || !next.frame) return c.body(null, 204, headers);
    return c.body(new Uint8Array(next.frame), 200, { ...headers, 'content-type': next.mime });
  });
  // The pushed feed (PM-727): one event stream instead of a request per frame. `no-transform`
  // and `x-accel-buffering` keep proxies (Cloudflare among them) from holding it back.
  app.get('/preview-stream/:id/feed', (c) =>
    c.body(streams.feed(c.req.param('id'), c.req.raw.signal), 200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
    }),
  );
  app.post('/preview-stream/:id/ack', async (c) => {
    streams.ack(c.req.param('id'), await c.req.json().catch(() => null));
    return c.body(null, 204);
  });
  app.post('/preview-stream/:id/input', async (c) =>
    c.json(await streams.input(c.req.param('id'), await c.req.json().catch(() => null))),
  );
  app.post('/preview-stream/:id/navigate', async (c) => {
    await streams.navigate(c.req.param('id'), await c.req.json().catch(() => null));
    return c.body(null, 204);
  });
  app.post('/preview-stream/:id/resize', async (c) => {
    await streams.resize(c.req.param('id'), await c.req.json().catch(() => null));
    return c.body(null, 204);
  });
  app.post('/preview-stream/:id/close', async (c) => {
    await streams.close(c.req.param('id'));
    return c.body(null, 204);
  });
  // Native remote preview (PM-1110): a signed-in remote session asks for the app's own origin on
  // the tunnel hostname (server/previewOrigin.ts). Anything else, and any refusal, answers
  // `{ origin: null }` and the viewer falls back to the stream. JSON-only like every write, so a
  // page cannot lease a port for itself.
  app.post('/preview-origin', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { port?: unknown } | null;
    const port = typeof body?.port === 'number' ? body.port : NaN;
    // A tunnel request carries both markers, so the remote one is checked first.
    if (c.req.header(REMOTE_HEADER)) {
      if (!options.remote?.leasePreview) return c.json({ origin: null });
      parsePreviewPort(String(port), ownPorts()); // A PreviewError is answered with its status.
      return c.json({ origin: options.remote.leasePreview(port) });
    }
    if (c.req.header(LAN_HEADER) && options.lan?.leasePreview) {
      parsePreviewPort(String(port), ownPorts());
      const host = c.req.header(LAN_HOST_HEADER) ?? '';
      return c.json({ origin: await options.lan.leasePreview(port, host) });
    }
    return c.json({ origin: null });
  });
  app.get('/preview/:port', previewHandler);
  app.get('/preview/:port/*', previewHandler);

  registerAgentRoutes(app, db, supervisor, options.dataDir ?? process.cwd());
  const cardLinkWriteBack = new CardLinkWriteBack(db);
  app.get('/projects/:id/card-linking', (c) => {
    const id = parseId(c);
    if (!store.getProjectRow(db, id)) throw new HttpError(404, 'Project not found');
    return c.json({
      writeBack: store.getSetting<CardLinkOptions>(db, cardLinkingKey(id))?.writeBack ?? false,
      authorized: writeBackAuthorized(db, id),
      lastResult: store.getSetting(db, `card-link-result:${id}`) ?? null,
    });
  });
  app.put('/projects/:id/card-linking', async (c) => {
    const id = parseId(c);
    if (!store.getProjectRow(db, id)) throw new HttpError(404, 'Project not found');
    const body = await parseBody(c, z.object({ writeBack: z.boolean() }).strict());
    store.setSetting(db, cardLinkingKey(id), body);
    return c.json(body);
  });
  // The SOPs (PM-316) are data: server/sops.default.yml, or the owner's copy in data/sops.yml.
  // One store, shared by Settings > SOPs and the agents' audit tools.
  const sopStore = new SopStore(options.dataDir ?? null);
  const orchestrator = new OrchestratorService(db, supervisor, options.dataDir ?? null, () =>
    store.listProjects(db, (id) => scanner.state(id)),
  );
  // Card images live beside the agent logs: <dataDir>/attachments/<cardId>/.
  const attachmentsRoot = path.join(path.dirname(logDir), 'attachments');
  const videoThumbs = new VideoThumbs(path.join(path.dirname(logDir), 'video-thumbs'));
  const orchestratorChat = new OrchestratorChat(
    db,
    supervisor,
    orchestrator,
    () => store.listProjects(db, (id) => scanner.state(id)),
    options.dataDir ?? null,
    sopStore,
    attachmentsRoot,
  );
  const autoCheck = new AutoCheck({
    db,
    dataDir: options.dataDir ?? null,
    listSessions: () => supervisor.listAllSessions(),
    policy: (id) => orchestrator.state().instances.find((i) => i.id === id),
    instances: () => orchestrator.state().instances,
    chatSession: (id) => orchestratorChat.session(id),
    check: (id, focus) => orchestratorChat.check(id, focus),
    record: (id, message) =>
      orchestrator.record({ orchestratorId: id, action: 'auto-check', message }),
  });
  // Independent goal verification (PM-472): finished verifier runs are read every 20 seconds.
  let verifyTimer: NodeJS.Timeout | undefined;
  const goalVerifier = {
    start() {
      if (verifyTimer) return;
      verifyTimer = setInterval(() => {
        try {
          orchestratorChat.collectVerifications();
        } catch (e) {
          console.error('[orchestrator] goal verification:', (e as Error).message);
        }
      }, 20_000);
      verifyTimer.unref();
    },
    stop() {
      clearInterval(verifyTimer);
      verifyTimer = undefined;
    },
  };
  // Messages between orchestrators and their worker sessions (PM-432), delivered when idle.
  const workerMessenger = new WorkerMessenger({
    db,
    instances: () => orchestrator.state().instances,
    getSession: (id) => supervisor.getSession(id),
    chatSession: (id) => orchestratorChat.session(id),
    send: (id, text) => supervisor.sendInput(id, `\x1b[200~${text}\x1b[201~\r`, false),
    record: (orchestratorId, action, message, cardId) =>
      orchestrator.record({ orchestratorId, action, message, ...(cardId ? { cardId } : {}) }),
  });
  // Cross-session messaging across all projects and providers (Claude, Codex, Grok, Antigravity, OpenCode).
  const peerMessenger = new PeerMessenger({
    db,
    listAllSessions: () => supervisor.listAllSessions(),
    getSession: (id) => supervisor.getSession(id),
    send: (id, text) => supervisor.sendInput(id, `\x1b[200~${text}\x1b[201~\r`, false),
  });
  registerOrchestratorRoutes(app, orchestrator, orchestratorChat);
  registerAttachmentRoutes(app, db, attachmentsRoot);
  registerSessionImageRoutes(app, db, attachmentsRoot);
  registerBoardMcp(app, db, attachmentsRoot, orchestratorChat, sopStore, peerMessenger);

  // ---- Projects -------------------------------------------------------------------------------

  app.get('/projects', (c) => c.json(store.listProjects(db, (id) => scanner.state(id))));

  app.post('/projects', async (c) => {
    const body = await parseBody(c, createProjectBody);
    const folder = resolveFolder(body.path);
    const existing = store.findProjectByPath(db, folder);
    if (existing) throw new HttpError(409, `Already tracking this folder as "${existing.name}"`);
    const id = store.insertProject(db, body.name || path.basename(folder) || folder, folder);
    scanner.start(id);
    return c.json(store.getProject(db, id, scanner.state(id)), 201);
  });

  // Track several folders in one request. Per-folder failures (missing folder,
  // already tracked) are reported in `skipped` instead of failing the whole batch.
  app.post('/projects/batch', async (c) => {
    const body = await parseBody(c, createProjectsBatchBody);
    const added: NonNullable<ReturnType<typeof store.getProject>>[] = [];
    const skipped: { path: string; reason: string }[] = [];
    const seen = new Set<string>();
    for (const raw of body.paths) {
      const input = raw.trim();
      if (!input || seen.has(input.toLowerCase())) continue;
      seen.add(input.toLowerCase());
      let folder: string;
      try {
        folder = resolveFolder(input);
      } catch (e) {
        skipped.push({
          path: input,
          reason: e instanceof HttpError ? e.message : 'Invalid folder',
        });
        continue;
      }
      const existing = store.findProjectByPath(db, folder);
      if (existing) {
        skipped.push({ path: input, reason: `Already tracking this folder as "${existing.name}"` });
        continue;
      }
      const id = store.insertProject(db, path.basename(folder) || folder, folder);
      scanner.start(id);
      const created = store.getProject(db, id, scanner.state(id));
      if (created) added.push(created);
    }
    return c.json({ added, skipped }, 201);
  });

  // The gh account chosen for a project in the Pull requests tab (null: automatic, i.e. the
  // repo owner's account when it is logged in, else gh's active one). See server/ghAccount.ts.
  const ghAccountOverride = (projectId: number) =>
    store.getSetting<string>(db, ghAccountSettingKey(projectId));

  app.put('/projects/:id/pull-requests/account', async (c) => {
    const project = store.getProjectRow(db, parseId(c));
    if (!project) throw new HttpError(404, 'Project not found');
    const { account } = await parseBody(
      c,
      z.object({ account: z.string().regex(GH_LOGIN, 'Not a GitHub login').nullable() }),
    );
    if (account === null) store.deleteSetting(db, ghAccountSettingKey(project.id));
    else {
      if (!(await isLoggedIn(account)))
        throw new HttpError(400, `${account} is not logged in to gh. Run gh auth login first.`);
      store.setSetting(db, ghAccountSettingKey(project.id), account);
    }
    return c.json({ override: account });
  });

  // The commit author agents use in a project's sessions and runs (PM-186). With the gh account
  // above it is the project's git identity; neither is written to the project folder.
  app.get('/projects/:id/git-identity', (c) => {
    const project = store.getProjectRow(db, parseId(c));
    if (!project) throw new HttpError(404, 'Project not found');
    return c.json(getGitIdentity(db, project.id));
  });

  app.put('/projects/:id/git-identity', async (c) => {
    const project = store.getProjectRow(db, parseId(c));
    if (!project) throw new HttpError(404, 'Project not found');
    const body = await parseBody(
      c,
      z.object({ name: z.string().max(200).nullable(), email: z.string().max(300).nullable() }),
    );
    const checked = validateGitIdentity(body);
    if (!checked.ok) throw new HttpError(400, checked.error);
    if (checked.value.name === null) store.deleteSetting(db, gitIdentitySettingKey(project.id));
    else store.setSetting(db, gitIdentitySettingKey(project.id), checked.value);
    return c.json(checked.value);
  });

  // ---- Files tab (PM-252): read-only tree and previews --------------------------------------
  const projectRoot = (c: Context) => {
    const project = store.getProjectRow(db, parseId(c));
    if (!project) throw new HttpError(404, 'Project not found');
    return project.path;
  };
  const fileErrors = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      if (error instanceof FileAccessError) throw new HttpError(error.status, error.message);
      throw error;
    }
  };

  app.get('/projects/:id/branches', async (c) => {
    const root = projectRoot(c);
    try {
      return c.json(await projectBranches(root));
    } catch (error) {
      console.error('[branches]', error);
      return c.json({ error: 'Could not read Git branches' }, 500);
    }
  });

  app.get('/projects/:id/tree', async (c) => {
    const root = projectRoot(c);
    return c.json(await fileErrors(() => listFolder(root, c.req.query('path') ?? '')));
  });

  // The folder previewer (PM-286): entries with sizes and times, one level or the whole tree below.
  app.get('/projects/:id/folder-info', async (c) => {
    const root = projectRoot(c);
    const limit = Number.parseInt(c.req.query('limit') ?? '', 10);
    return c.json(
      await fileErrors(() =>
        folderInfo(root, c.req.query('path') ?? '', {
          recursive: c.req.query('recursive') === '1',
          limit: Number.isFinite(limit) ? limit : DEFAULT_FOLDER_LIMIT,
          offset: Number(c.req.query('offset') ?? 0),
          refresh: c.req.query('refresh') === '1',
          includeDotDirs: c.req.query('dotDirs') === '1',
          types: (c.req.query('types') ?? '')
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean),
        }),
      ),
    );
  });

  app.get('/projects/:id/file', async (c) => {
    const root = projectRoot(c);
    return c.json(await fileErrors(() => previewFile(root, c.req.query('path') ?? '')));
  });

  // The Files context menu (PM-259): rename, open in the system app, reveal in the file manager.
  // These change files or start programs on the host, so only this computer may ask: requests
  // through the LAN or remote listener are refused, like open-folder.
  const hostOnly = (c: Context) => {
    if (c.req.header(LAN_HEADER) || c.req.header(REMOTE_HEADER))
      throw new HttpError(
        403,
        'Files can only be renamed or opened on the computer running ProjectManager',
      );
  };
  app.post('/projects/:id/files/rename', async (c) => {
    hostOnly(c);
    const root = projectRoot(c);
    const { path: rel, name } = await parseBody(
      c,
      z.object({ path: z.string().min(1).max(4096), name: z.string().max(300) }),
    );
    return c.json({ path: await fileErrors(() => renameEntry(root, rel, name)) });
  });
  app.post('/projects/:id/files/open', async (c) => {
    const { path: rel, mode } = await parseBody(
      c,
      z.object({ path: z.string().max(4096), mode: z.enum(['open', 'reveal', 'run']) }),
    );
    // "Run in terminal" also answers a remote session (owner's decision): it is signed in through
    // Cloudflare Access and an authenticator code, and can already run commands in its agent
    // terminals. Never a LAN device, and opening or revealing stays on this computer.
    if (!(mode === 'run' && c.req.header(REMOTE_HEADER))) hostOnly(c);
    const root = projectRoot(c);
    await fileErrors(() => openEntry(root, rel, mode));
    return c.body(null, 204);
  });

  // Pins change only this app's metadata. Authenticated LAN and remote listeners have the same
  // pin actions as the host; project file actions retain their separate access checks.
  const pinError = <T>(run: () => T): T => {
    try {
      return run();
    } catch (error) {
      throw new HttpError(400, (error as Error).message);
    }
  };
  // SOPs (PM-316): our shared standard, checked read-only against every project folder. Waivers
  // record a deliberate exception and live here, never in the project.
  app.get('/sops', async (c) => {
    const report: SopReport = await sopReport(db, sopStore.current());
    return c.json(report);
  });
  // The editable file. Saving changes the audit standard, so only this computer may change it;
  // a file that does not validate is refused with the line of the first problem.
  const sopsHostOnly = (c: Context) => {
    if (c.req.header(LAN_HEADER) || c.req.header(REMOTE_HEADER))
      throw new HttpError(403, 'SOPs can only be edited on the computer running ProjectManager');
  };
  app.get('/sops/file', (c) => {
    const { yaml, custom } = sopStore.source();
    return c.json({ yaml, custom, path: sopStore.file });
  });
  app.put('/sops/file', async (c) => {
    sopsHostOnly(c);
    const { yaml } = await parseBody(c, z.object({ yaml: z.string().max(256 * 1024) }));
    try {
      sopStore.save(yaml);
    } catch (e) {
      if (e instanceof SopFileError) throw new HttpError(400, e.message);
      throw e;
    }
    return c.body(null, 204);
  });
  app.delete('/sops/file', (c) => {
    sopsHostOnly(c);
    sopStore.reset();
    return c.body(null, 204);
  });
  // Who can run an audit of a project: its running sessions, and the chat of every orchestrator
  // whose scope includes it. Without a project: every orchestrator chat (each audits its scope).
  app.get('/sops/sessions', (c) => {
    const raw = c.req.query('projectId');
    const projectId = raw ? Number(raw) : null;
    if (projectId !== null && !Number.isInteger(projectId))
      throw new HttpError(400, 'Expected a project id');
    const instances = new Map(orchestrator.state().instances.map((i) => [i.id, i]));
    const sessions: SopAuditor[] = [];
    for (const s of supervisor.listAllSessions()) {
      if (s.status !== 'running') continue;
      if (s.orchestratorId) {
        const instance = instances.get(s.orchestratorId);
        if (!instance) continue;
        const all = instance.projectIds.length === 0;
        if (projectId !== null && !all && !instance.projectIds.includes(projectId)) continue;
        sessions.push({
          id: s.id,
          name: instance.name,
          terminal: s.terminal,
          kind: 'orchestrator',
          providerId: s.providerId,
          scope: all ? 'All projects' : `${instance.projectIds.length} projects`,
          lastInputAt: s.lastInputAt ?? null,
        });
      } else if (projectId !== null && s.projectId === projectId) {
        sessions.push({
          id: s.id,
          name: s.name,
          terminal: s.terminal,
          kind: 'session',
          providerId: s.providerId,
          scope: 'This project',
          lastInputAt: s.lastInputAt ?? null,
        });
      }
    }
    // The project's own sessions first, orchestrators at the bottom (the owner's call), each
    // group most recently messaged first; the first one is preselected.
    sessions.sort(
      (a, b) =>
        Number(a.kind === 'orchestrator') - Number(b.kind === 'orchestrator') ||
        (b.lastInputAt ?? '').localeCompare(a.lastInputAt ?? ''),
    );
    return c.json({ sessions });
  });
  const sopFor = (c: Context) => {
    const sop = sopStore
      .current()
      .sops.find((s) => s.enabled !== false && s.id === c.req.param('sopId'));
    if (!sop) throw new HttpError(404, 'No such SOP');
    return sop;
  };
  app.put('/projects/:id/sops/:sopId/waiver', async (c) => {
    const sop = sopFor(c);
    projectRoot(c);
    const { reason } = await parseBody(c, z.object({ reason: z.string().trim().min(1).max(500) }));
    store.setSopWaiver(db, parseId(c), sop.id, reason);
    return c.body(null, 204);
  });
  app.delete('/projects/:id/sops/:sopId/waiver', (c) => {
    const sop = sopFor(c);
    if (!store.removeSopWaiver(db, parseId(c), sop.id)) throw new HttpError(404, 'No waiver');
    return c.body(null, 204);
  });
  // The text of a card for a gap, from a fresh check, for the board's new-card dialog (PM-322).
  app.get('/projects/:id/sops/:sopId/draft', async (c) => {
    const sop = sopFor(c);
    const result = (await checkProject([sop], projectRoot(c)))[sop.id]!;
    if (result.state !== 'fail') throw new HttpError(409, 'This project already meets that SOP');
    return c.json(sopCardText(sopInfo([sop])[0]!, result.detail));
  });
  // A card asking an agent to bring this project up to the SOP, from a fresh check.
  app.post('/projects/:id/sops/:sopId/card', async (c) => {
    const sop = sopFor(c);
    const root = projectRoot(c);
    const result = (await checkProject([sop], root))[sop.id]!;
    if (result.state !== 'fail') throw new HttpError(409, 'This project already meets that SOP');
    const info = sopInfo([sop])[0]!;
    const card = store.insertCard(db, parseId(c), {
      ...sopCardText(info, result.detail),
      status: 'todo',
    });
    return c.json(card, 201);
  });
  app.get('/projects/:id/file-pins', (c) => {
    const root = projectRoot(c);
    const pins: FilePin[] = store.listFilePinRows(db, parseId(c)).map((row) => {
      // What is there now: a plain stat inside the project (the path was validated when pinned).
      let kind: FilePin['kind'] = null;
      try {
        const stats = statSync(path.join(root, ...row.path.split('/')));
        kind = stats.isDirectory() ? 'dir' : stats.isFile() ? 'file' : null;
      } catch {
        // Missing here: shown dimmed, with a remove action.
      }
      return {
        id: row.id,
        path: row.path,
        scope: row.project_id === null ? 'all' : 'project',
        kind,
      };
    });
    return c.json({ pins });
  });
  app.post('/projects/:id/file-pins', async (c) => {
    const root = projectRoot(c);
    const { path: raw, scope } = await parseBody(
      c,
      z.object({ path: z.string().max(4096), scope: z.enum(['project', 'all']) }),
    );
    const clean = pinError(() => store.cleanPinPath(raw));
    // Pinning something that is not there would only make a dead row: refuse it for this project.
    if (!existsSync(path.join(root, ...clean.split('/'))))
      throw new HttpError(404, 'That file or folder is not in this project');
    const added = pinError(() => store.addFilePin(db, scope === 'all' ? null : parseId(c), clean));
    return c.json({ id: added.id }, 201);
  });
  app.delete('/file-pins/:id', (c) => {
    if (!store.removeFilePin(db, parseId(c))) throw new HttpError(404, 'Pin not found');
    return c.body(null, 204);
  });
  app.post('/file-pins/:id/move', async (c) => {
    const { direction } = await parseBody(c, z.object({ direction: z.enum(['up', 'down']) }));
    store.moveFilePin(db, parseId(c), direction);
    return c.body(null, 204);
  });

  // Bytes for image previews and a previewed page's own styles and images. Never runnable on
  // this origin: a sandbox CSP and nosniff, so an .html or .svg can't script the app.
  // `?opaque=1&p=<base64url path>` is the Files preview's own read (PM-597): the same bytes under
  // a type download managers ignore, with no file extension anywhere in the URL.
  app.get('/projects/:id/media', async (c) => {
    const root = projectRoot(c);
    const opaque = c.req.query('opaque') === '1';
    return await fileErrors(async () =>
      streamMedia(
        root,
        opaque ? decodeMediaPath(c.req.query('p') ?? '') : (c.req.query('path') ?? ''),
        c.req.raw,
        { opaque },
      ),
    );
  });

  // Any project file as a download, streamed, of any size (PM-652).
  app.get('/projects/:id/download', async (c) => {
    const root = projectRoot(c);
    return await fileErrors(() => streamDownload(root, c.req.query('path') ?? ''));
  });

  // A small JPEG frame of a video for the Files grid and the player's poster (PM-647). 404 when
  // ffmpeg is missing or cannot read the file; the grid then keeps its icon.
  app.get('/projects/:id/video-thumb', async (c) => {
    const root = projectRoot(c);
    const thumb = await fileErrors(() => videoThumbs.thumb(root, c.req.query('path') ?? ''));
    if (!thumb) throw new HttpError(404, 'No thumbnail for this video');
    const headers = {
      'content-security-policy': "sandbox; default-src 'none'",
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-cache',
      etag: thumb.etag,
    };
    if (c.req.header('if-none-match') === thumb.etag) return c.body(null, 304, headers);
    return c.body(new Uint8Array(thumb.bytes), 200, { ...headers, 'content-type': 'image/jpeg' });
  });

  app.get('/projects/:id/raw', async (c) => {
    const root = projectRoot(c);
    const requested = c.req.query('path') ?? '';
    // A validator, so a browser that has the file asks "changed?" and gets an empty 304 (thumbnails
    // are shown again and again, over the LAN and the tunnel too).
    const meta = await fileErrors(() => rawMeta(root, requested));
    const etag = rawEtag(meta);
    const headers = {
      'content-security-policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-cache',
      etag,
      'last-modified': new Date(meta.mtimeMs).toUTCString(),
    };
    if (c.req.header('if-none-match') === etag) return c.body(null, 304, headers);
    const { bytes, type } = await fileErrors(() => readRaw(root, requested));
    return c.body(new Uint8Array(bytes), 200, { ...headers, 'content-type': type });
  });

  app.get('/projects/:id/pull-requests', async (c) => {
    const project = store.getProjectRow(db, parseId(c));
    if (!project) throw new HttpError(404, 'Project not found');
    const state = c.req.query('state') ?? 'open';
    if (state !== 'open' && state !== 'closed')
      throw new HttpError(400, 'state must be open or closed');
    return c.json(await pullRequests(project.path, state, ghAccountOverride(project.id)));
  });

  // Act on one pull request (merge, close, branches…) through gh in the project folder. The
  // number and the action are validated here; pullRequests.ts re-reads the PR before acting.
  app.post('/projects/:id/pull-requests/:number/actions', async (c) => {
    const project = store.getProjectRow(db, parseId(c));
    if (!project) throw new HttpError(404, 'Project not found');
    const number = parsePullRequestNumber(c.req.param('number'));
    if (number === null) throw new HttpError(400, 'Pull request number must be a positive integer');
    const body = await parseBody(c, pullRequestActionBody);
    try {
      return c.json(
        await pullRequestAction(project.path, number, body, ghAccountOverride(project.id)),
      );
    } catch (error) {
      if (error instanceof PullRequestActionError)
        return c.json({ error: error.message }, error.status);
      throw error;
    }
  });

  // Issues view of the GitHub tab (PM-1112): same gh account and project folder as the PRs.
  app.get('/projects/:id/issues', async (c) => {
    const project = store.getProjectRow(db, parseId(c));
    if (!project) throw new HttpError(404, 'Project not found');
    const state = c.req.query('state') ?? 'open';
    if (state !== 'open' && state !== 'closed')
      throw new HttpError(400, 'state must be open or closed');
    return c.json(await issues(project.path, state, ghAccountOverride(project.id)));
  });

  app.get('/projects/:id/issues/:number', async (c) => {
    const project = store.getProjectRow(db, parseId(c));
    if (!project) throw new HttpError(404, 'Project not found');
    const number = parseIssueNumber(c.req.param('number'));
    if (number === null) throw new HttpError(400, 'Issue number must be a positive integer');
    try {
      return c.json(await issueDetail(project.path, number, ghAccountOverride(project.id)));
    } catch (error) {
      if (error instanceof IssueActionError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });

  app.post('/projects/:id/issues/:number/actions', async (c) => {
    const project = store.getProjectRow(db, parseId(c));
    if (!project) throw new HttpError(404, 'Project not found');
    const number = parseIssueNumber(c.req.param('number'));
    if (number === null) throw new HttpError(400, 'Issue number must be a positive integer');
    const body = await parseBody(c, issueActionBody);
    try {
      return c.json(await issueAction(project.path, number, body, ghAccountOverride(project.id)));
    } catch (error) {
      if (error instanceof IssueActionError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });

  app.get('/projects/:id', (c) => {
    const id = parseId(c);
    const project = store.getProject(db, id, scanner.state(id));
    if (!project) throw new HttpError(404, 'Project not found');
    return c.json(project);
  });

  app.patch('/projects/:id', async (c) => {
    const id = parseId(c);
    const body = await parseBody(c, updateProjectBody);
    if (!store.getProjectRow(db, id)) throw new HttpError(404, 'Project not found');
    if (body.name !== undefined) store.renameProject(db, id, body.name);
    if (body.boardPreset !== undefined) store.setBoardPreset(db, id, body.boardPreset);
    return c.json(store.getProject(db, id, scanner.state(id)));
  });

  app.delete('/projects/:id', async (c) => {
    const id = parseId(c);
    // Only removes tracking data; files on disk are never touched.
    if (!store.getProjectRow(db, id)) throw new HttpError(404, 'Project not found');
    await supervisor.stopHostedProjectRuns(id);
    if (!store.deleteProject(db, id)) {
      if (store.getProjectRow(db, id))
        throw new HttpError(
          409,
          'Project still has active hosted workers; stop them before removing it',
        );
      throw new HttpError(404, 'Project not found');
    }
    store.deleteSetting(db, ghAccountSettingKey(id));
    store.deleteSetting(db, gitIdentitySettingKey(id));
    scanner.forget(id);
    await supervisor.onProjectDeleted(id);
    return c.body(null, 204);
  });

  app.post('/projects/:id/scan', (c) => {
    const id = parseId(c);
    const row = store.getProjectRow(db, id);
    if (!row) throw new HttpError(404, 'Project not found');
    if (!existsSync(row.path)) throw new HttpError(409, 'Folder no longer exists on disk');
    scanner.start(id);
    return c.json(store.getProject(db, id, scanner.state(id)), 202);
  });

  // Opens the project folder in the OS file manager. Uses the stored path, never request data.
  app.post('/projects/:id/open-folder', (c) => {
    // A window opening on this computer would surprise whoever tapped it on their phone.
    if (c.req.header(LAN_HEADER))
      throw new HttpError(403, 'Folders open on the computer running ProjectManager');
    const row = store.getProjectRow(db, parseId(c));
    if (!row) throw new HttpError(404, 'Project not found');
    if (!existsSync(row.path)) throw new HttpError(409, 'Folder no longer exists on disk');
    openInFileManager(row.path);
    return c.body(null, 204);
  });

  // ---- Cards ----------------------------------------------------------------------------------

  app.get('/projects/:id/cards', (c) => {
    const id = parseId(c);
    if (!store.getProjectRow(db, id)) throw new HttpError(404, 'Project not found');
    return c.json(store.listCards(db, id));
  });

  app.post('/projects/:id/cards', async (c) => {
    const id = parseId(c);
    const body = await parseBody(c, createCardBody);
    if (!store.getProjectRow(db, id)) throw new HttpError(404, 'Project not found');
    return c.json(store.insertCard(db, id, body), 201);
  });

  app.get('/cards', (c) => c.json(store.listAllCards(db)));
  app.get('/cards/in-flight', (c) => c.json(store.listCardsInFlight(db)));

  // A card that belongs to no project (the "All projects" save target, PM-138).
  app.post('/cards', async (c) => {
    const body = await parseBody(c, createCardBody);
    return c.json(store.insertCard(db, 0, body), 201);
  });

  app.patch('/cards/:id', async (c) => {
    const id = parseId(c);
    const body = await parseBody(c, updateCardBody);
    if (
      body.projectId !== undefined &&
      body.projectId > 0 &&
      !store.getProjectRow(db, body.projectId)
    )
      throw new HttpError(404, 'Project not found');
    const card = store.updateCard(db, id, body);
    if (!card) throw new HttpError(404, 'Card not found');
    return c.json(card);
  });

  app.delete('/cards/:id', (c) => {
    const id = parseId(c);
    if (!store.deleteCard(db, id)) throw new HttpError(404, 'Card not found');
    // A deleted card's images go with it (no orphaned files in the data folder).
    removeAttachments(attachmentsRoot, id);
    return c.body(null, 204);
  });

  // Create the card's GitHub issue in its project's repository and link it back.
  // Outward-facing on purpose: the only caller is the explicit per-card action in the UI.
  app.post('/cards/:id/github-issue', async (c) => {
    const id = parseId(c);
    const card = store.getCard(db, id);
    if (!card) throw new HttpError(404, 'Card not found');
    if (!card.projectId) throw new HttpError(400, 'Card has no project, so no repository');
    if (card.issueUrl) throw new HttpError(409, 'Card already links an issue');
    const project = store.getProjectRow(db, card.projectId);
    if (!project) throw new HttpError(404, 'Project not found');
    try {
      const { url } = await createCardIssue(project.path, card, ghAccountOverride(project.id));
      return c.json(store.updateCard(db, id, { issueUrl: url }), 201);
    } catch (error) {
      if (error instanceof GitHubIssueError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });

  // ---- LAN access (opt-in; server/lan.ts) --------------------------------------------------------
  // Only this computer may see or change LAN settings: requests arriving through the LAN
  // listener are marked by its gate and refused here, so a LAN device can't read the key,
  // turn access off for others, or re-key.
  const lanOnly = (c: Context) => {
    if (c.req.header(LAN_HEADER))
      throw new HttpError(403, 'LAN settings can only be changed on this computer');
    if (!options.lan) throw new HttpError(404, 'LAN access is not available');
    return options.lan;
  };
  app.get('/lan', (c) => c.json(lanOnly(c).status()));
  app.put('/lan', async (c) => {
    const lan = lanOnly(c);
    const { enabled } = await parseBody(c, z.object({ enabled: z.boolean() }));
    return c.json(await lan.setEnabled(enabled));
  });
  app.post('/lan/new-code', (c) => c.json(lanOnly(c).newCode()));
  app.delete('/lan/devices/:id', (c) => c.json(lanOnly(c).signOut(c.req.param('id'))));
  app.delete('/lan/devices', (c) => c.json(lanOnly(c).signOut()));

  // ---- Remote access through a Cloudflare Tunnel (opt-in; server/remote.ts) ---------------------
  // Same rule as LAN, stricter: the Cloudflare details, the authenticator secret and the session
  // list are answered on this computer only. Requests through the remote listener carry both
  // markers and are refused here, so enrolment can never happen from the internet.
  const remoteOnly = (c: Context) => {
    if (c.req.header(LAN_HEADER) || c.req.header(REMOTE_HEADER))
      throw new HttpError(403, 'Remote access settings can only be changed on this computer');
    if (!options.remote) throw new HttpError(404, 'Remote access is not available');
    return options.remote;
  };
  const failAsBadRequest = async <T>(run: () => T | Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : 'Request failed');
    }
  };
  app.get('/remote', (c) => c.json(remoteOnly(c).status()));
  app.put('/remote/config', async (c) => {
    const remote = remoteOnly(c);
    const body = await parseBody(
      c,
      z.object({
        team: z.string().max(63),
        aud: z.string().max(64),
        hostname: z.string().max(253),
        emails: z.array(z.string().max(254)).max(20),
        longSessionEmails: z.array(z.string().max(254)).max(20).optional(),
      }),
    );
    return c.json(await failAsBadRequest(() => remote.configure(body)));
  });
  app.post('/remote/totp', (c) => c.json(remoteOnly(c).beginTotp()));
  app.post('/remote/totp/confirm', async (c) => {
    const remote = remoteOnly(c);
    const { code } = await parseBody(c, z.object({ code: z.string().max(16) }));
    return c.json(await failAsBadRequest(() => remote.confirmTotp(code)));
  });
  app.put('/remote', async (c) => {
    const remote = remoteOnly(c);
    const { enabled } = await parseBody(c, z.object({ enabled: z.boolean() }));
    return c.json(await failAsBadRequest(() => remote.setEnabled(enabled)));
  });
  app.delete('/remote/sessions/:id', (c) => c.json(remoteOnly(c).signOut(c.req.param('id'))));
  app.delete('/remote/sessions', (c) => c.json(remoteOnly(c).signOut()));

  // ---- Preferences ------------------------------------------------------------------------------
  // The colour theme lives in the database as well as the browser: browser storage is tied to the
  // exact origin, so a launcher port fallback (5180 → 5181) or a cleared browser would lose it.

  app.get('/preferences/theme', (c) =>
    // null until first saved: the client then uploads its browser copy instead of being reset.
    c.json({ theme: store.getSetting<ThemePreference>(db, 'theme') ?? null }),
  );

  app.put('/preferences/theme', async (c) => {
    const { theme } = await parseBody(c, themeBody);
    store.setSetting(db, 'theme', theme);
    return c.json({ theme });
  });

  // The sidebar's "Custom order": the full list of project ids, in the order the user arranged.
  app.get('/preferences/project-order', (c) =>
    c.json({ order: store.getSetting<number[]>(db, 'project_order') ?? [] }),
  );

  app.put('/preferences/project-order', async (c) => {
    const { order } = await parseBody(c, projectOrderBody);
    const unique = [...new Set(order)];
    store.setSetting(db, 'project_order', unique);
    return c.json({ order: unique });
  });

  // Keyboard shortcuts (PM-244): only the keys changed from the defaults (the client owns those).
  app.get('/preferences/shortcuts', (c) =>
    c.json({ overrides: store.getSetting<ShortcutOverrides>(db, 'shortcuts') ?? {} }),
  );

  app.put('/preferences/shortcuts', async (c) => {
    const { overrides } = await parseBody(c, shortcutsBody);
    store.setSetting(db, 'shortcuts', overrides);
    return c.json({ overrides });
  });

  // ---- Folder browser (for the "Add project" dialog) -----------------------------------------

  app.get('/fs/browse', (c) => {
    const requested = c.req.query('path');
    return c.json(browse(db, requested ? resolveFolder(requested) : os.homedir()));
  });

  return Object.assign(app, {
    cardLinkWriteBack,
    supervisor,
    scanner,
    orchestrator,
    autoCheck,
    workerMessenger,
    peerMessenger,
    goalVerifier,
  });
}

function resolveFolder(input: string): string {
  const expanded = input.startsWith('~') ? path.join(os.homedir(), input.slice(1)) : input;
  if (!path.isAbsolute(expanded)) throw new HttpError(400, 'Use an absolute folder path');
  let resolved: string;
  try {
    resolved = realpathSync.native(path.resolve(expanded));
    if (!statSync(resolved).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new HttpError(400, `Folder not found: ${input}`);
  }
  return resolved;
}

const HIDDEN_DIRS = new Set(['$RECYCLE.BIN', 'System Volume Information', 'node_modules']);

function browse(db: Db, dir: string): DirectoryListing {
  // One query for all tracked paths: the picker marks entries that are already
  // tracked so they can't be queued again. Case-insensitive like findProjectByPath.
  const tracked = new Set(
    (db.prepare('SELECT path FROM projects').all() as { path: string }[]).map((r) =>
      r.path.toLowerCase(),
    ),
  );
  const trackedName = (folder: string): string | null =>
    store.findProjectByPath(db, folder)?.name ?? null;
  let entries: DirectoryEntry[];
  try {
    entries = readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !HIDDEN_DIRS.has(d.name))
      .map((d) => {
        const full = path.join(dir, d.name);
        return {
          name: d.name,
          path: full,
          isGitRepo: existsSync(path.join(full, '.git')),
          isTracked: tracked.has(full.toLowerCase()),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  } catch {
    throw new HttpError(403, `Cannot read folder: ${dir}`);
  }
  const parent = path.dirname(dir);
  return {
    path: dir,
    parent: parent === dir ? null : parent,
    entries,
    roots: filesystemRoots(),
    home: os.homedir(),
    trackedAs: trackedName(dir),
  };
}

function filesystemRoots(): string[] {
  if (process.platform !== 'win32') return ['/'];
  const roots: string[] = [];
  for (let code = 65; code <= 90; code++) {
    const drive = `${String.fromCharCode(code)}:\\`;
    if (existsSync(drive)) roots.push(drive);
  }
  return roots;
}
