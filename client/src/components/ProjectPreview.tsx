import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import type {
  LocalApp,
  PreviewLaunch,
  PreviewStreamState,
  ProjectSummary,
} from '../../../shared/types';
import { api } from '../api';
import { ConfirmDelete } from './ConfirmDelete';
import { ContextMenu, type ContextMenuItem } from './ContextMenu';
import { Dropdown } from './Dropdown';
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  BookmarkIcon,
  GlobeIcon,
  RefreshIcon,
  MoreVerticalIcon,
} from './icons';
import { LoadingMark } from './LoadingMark';
import { PreviewPickDialog } from './PreviewPickDialog';
import { PreviewStream, streamPath, type StreamControl } from './PreviewStream';
import { useShortcut, useShortcutProps, useShortcutTitle } from '../shortcuts';
import { probeOrigin } from '../lib/probeOrigin';
import { PreviewMarkup, type Markup } from './PreviewMarkup';
import { PreviewTabStrip, type StripTab, type TabCommand } from './PreviewTabStrip';
import {
  MAX_TABS,
  createTabsReducer,
  initialTabs,
  parseTabs,
  serializeTabs,
  targetOf,
  type PreviewTarget,
  type TabsState,
} from './previewTabs';
import './project-preview.css';

// Preview (PM-253, docs/BUILT-IN-BROWSER.md): a dev server on this computer's localhost, shown
// through the server's read-only /api/preview proxy so it also works from a phone or the remote
// listener. A list of apps beside a small browser: tabs, back / forward / reload, one
// address field and a bookmark, like the built-in browser in Claude's desktop app. On phones it is
// the list or the browser, with an "Apps" button back. It is a global page (top bar Preview), not
// a project tab: a dev server is not owned by one project. The page runs in a sandbox WITHOUT
// allow-same-origin, so it gets an opaque origin and cannot reach this app's API or cookies. Never
// offer "open in a new tab" for the proxied address: a top-level tab would run it as this origin.
//
// The list refreshes every 5 s while the page is open and visible (paused in a background tab),
// and the refresh button reads the machine right now. Sections fold and the sort is remembered
// per browser (localStorage; the page works without it).

export type { PreviewTarget };

/** Reads "3000", ":3000/docs", "localhost:3000/a?b=1" or "http://127.0.0.1:3000/"; null if not one. */
export function parsePreviewTarget(input: string): PreviewTarget | null {
  const match =
    /^\s*(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\])?:?(\d{4,5})(\/[^\s]*)?\s*$/i.exec(
      input,
    );
  if (!match) return null;
  const port = Number(match[1]);
  if (port < 1024 || port > 65535) return null;
  return { port, path: match[2] ?? '/' };
}

/** The read-only path mode: an address under this app (LAN, remote, any host but this computer). */
export const previewSrc = (t: PreviewTarget) => `/api/preview/${t.port}${t.path}`;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Where the frame loads from and what it may do. Opened on this computer, the app gets its own
 * origin (`p<port>.localhost`): root-absolute URLs, cookies, forms and live-reload sockets work
 * as on its own port, and it is a different origin from this app, so it cannot reach this app.
 * Anywhere else (a phone on the LAN, the remote listener) there is no such host name, so it is
 * the read-only path mode in a sandbox with no origin of its own.
 */
export function previewFrame(
  target: PreviewTarget,
  loc: Pick<Location, 'protocol' | 'hostname' | 'port'> = window.location,
  /** A remote session's own origin for this app on the tunnel host (PM-1110), when it has one. */
  nativeOrigin?: string | null,
): { src: string; sandbox: string; ownOrigin: boolean } {
  if (nativeOrigin) {
    // The app runs from the root of an origin of its own, so it works as on its own port and is
    // still a different origin from this app (no allow-same-origin on this app's behalf).
    return {
      src: `${nativeOrigin}${target.path}`,
      sandbox: 'allow-scripts allow-forms allow-popups allow-modals allow-same-origin',
      ownOrigin: true,
    };
  }
  if (loc.protocol === 'http:' && LOCAL_HOSTS.has(loc.hostname)) {
    const port = loc.port ? `:${loc.port}` : '';
    return {
      src: `http://p${target.port}.localhost${port}${target.path}`,
      sandbox: 'allow-scripts allow-forms allow-popups allow-modals allow-same-origin',
      ownOrigin: true,
    };
  }
  return {
    src: previewSrc(target),
    sandbox: 'allow-scripts allow-forms allow-popups',
    ownOrigin: false,
  };
}

/** How an address reads in the address field. */
export const targetText = (t: PreviewTarget) =>
  `localhost:${t.port}${t.path === '/' ? '' : t.path}`;
const POLL_MS = 5000;
/** How long "Stopped …" stays up. */
const STOPPED_NOTE_MS = 4000;
/** A page title can be a whole sentence; the note names the app briefly and the port exactly. */
const NOTE_NAME_MAX = 28;

export function stoppedNote(name: string, port: number): string {
  const clean = name.replace(/\s+/g, ' ').trim();
  const short =
    clean.length > NOTE_NAME_MAX ? `${clean.slice(0, NOTE_NAME_MAX - 1).trimEnd()}…` : clean;
  return `Stopped ${short || 'the app'} (:${port}).`;
}

export type PreviewSort = 'port' | 'name' | 'name-desc' | 'project';
export const PREVIEW_SORTS: { value: PreviewSort; label: string }[] = [
  { value: 'port', label: 'Port, low to high' },
  { value: 'name', label: 'Name A–Z' },
  { value: 'name-desc', label: 'Name Z–A' },
  { value: 'project', label: 'Project A–Z' },
];

/** The app's display name: its page title, else the project, else the program. */
export function appName(app: LocalApp, projects: ReadonlyMap<number, string>): string {
  const project = app.projectId !== null ? projects.get(app.projectId) : null;
  return app.title ?? project ?? (app.name.replace(/\.exe$/i, '') || 'app');
}

/** A sorted copy; ties fall back to the port so the order never jumps between refreshes. */
export function sortApps(
  apps: LocalApp[],
  sort: PreviewSort,
  projects: ReadonlyMap<number, string> = new Map(),
): LocalApp[] {
  const text = (value: string) => value.toLocaleLowerCase();
  const name = (a: LocalApp) => text(appName(a, projects));
  const project = (a: LocalApp) => text((a.projectId !== null && projects.get(a.projectId)) || '');
  const byPort = (a: LocalApp, b: LocalApp) => a.port - b.port;
  const compare: Record<PreviewSort, (a: LocalApp, b: LocalApp) => number> = {
    port: byPort,
    name: (a, b) => name(a).localeCompare(name(b)) || byPort(a, b),
    'name-desc': (a, b) => name(b).localeCompare(name(a)) || byPort(a, b),
    project: (a, b) =>
      project(a).localeCompare(project(b)) || name(a).localeCompare(name(b)) || byPort(a, b),
  };
  return [...apps].sort(compare[sort]);
}

export type PreviewGroupId = 'apps' | 'services' | 'other';

/** A front end: it answers "/" with a web page. Having an icon also counts, which keeps this right
 * against a server that predates the `web` field. */
function isWebApp(a: LocalApp): boolean {
  return a.web || !!a.icon;
}

/**
 * Your projects' running apps in two groups, the way a dev stack falls out: a server that serves a
 * page with an icon is the front end you open in a browser ("Apps", first); one without is usually
 * an API or back end ("Services"). Anything not started from one of your projects, mostly system
 * services, comes last. Each group is in the chosen order.
 */
export function groupApps(
  apps: LocalApp[],
  sort: PreviewSort = 'port',
  projects: ReadonlyMap<number, string> = new Map(),
): { id: PreviewGroupId; heading: string; hint: string; apps: LocalApp[] }[] {
  const sorted = sortApps(apps, sort, projects);
  const mine = sorted.filter((a) => a.projectId !== null);
  return [
    {
      id: 'apps' as const,
      heading: 'Apps',
      hint: 'From your projects, serving a web page: the front end',
      apps: mine.filter(isWebApp),
    },
    {
      id: 'services' as const,
      heading: 'Services',
      hint: 'From your projects, no web page: usually an API or back end',
      apps: mine.filter((a) => !isWebApp(a)),
    },
    {
      id: 'other' as const,
      heading: 'Other on this computer',
      hint: 'Not started from one of your projects',
      apps: sorted.filter((a) => a.projectId === null),
    },
  ].filter((g) => g.apps.length > 0);
}

type GroupKey = PreviewGroupId | 'saved';

/** Your projects' apps are what you came for; the rest is mostly system services, so it starts
 * closed. When nothing belongs to a project, it opens instead so the list is never just a closed
 * heading. A choice the person made always wins. */
export function isGroupOpen(
  id: GroupKey,
  chosen: Partial<Record<GroupKey, boolean>>,
  hasProjectApps: boolean,
): boolean {
  return chosen[id] ?? (id === 'other' ? !hasProjectApps : true);
}

const SORT_KEY = 'pm-preview-sort';
const OPEN_KEY = 'pm-preview-open';

function readSort(): PreviewSort {
  try {
    const saved = localStorage.getItem(SORT_KEY);
    if (PREVIEW_SORTS.some((s) => s.value === saved)) return saved as PreviewSort;
  } catch {
    // Storage unavailable: the default sort.
  }
  return 'port';
}

const APPS_KEY = 'pm.preview.apps';

/** The last list this browser saw: shown at once while the first scan answers, so a slow link
 * (LAN, remote) shows apps instead of "Looking for local apps…". The scan replaces it. */
function readApps(): LocalApp[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(APPS_KEY) ?? 'null');
    if (Array.isArray(saved)) return saved.slice(0, 100) as LocalApp[];
  } catch {
    // Storage unavailable or damaged: start empty.
  }
  return [];
}

function saveApps(apps: LocalApp[]): void {
  try {
    localStorage.setItem(APPS_KEY, JSON.stringify(apps));
  } catch {
    // Storage unavailable: nothing is remembered.
  }
}

function readOpen(): Partial<Record<GroupKey, boolean>> {
  try {
    const saved = JSON.parse(localStorage.getItem(OPEN_KEY) ?? 'null') as Record<
      string,
      unknown
    > | null;
    const out: Partial<Record<GroupKey, boolean>> = {};
    for (const key of ['apps', 'services', 'other', 'saved'] as const) {
      if (typeof saved?.[key] === 'boolean') out[key] = saved[key];
    }
    return out;
  } catch {
    return {};
  }
}

function remember(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Remembering is a convenience only.
  }
}

/** The app's own icon through the proxy, over a lettered tile that shows until it has loaded (or
 * when the app has no icon), so a row never has a blank where its icon should be. */
function AppIcon({ app, label }: { app: LocalApp; label: string }) {
  const [state, setState] = useState<'loading' | 'loaded' | 'failed'>('loading');
  const showImage = !!app.icon && state !== 'failed';
  return (
    <span className="preview-icon preview-icon-wrap" aria-hidden="true">
      {state !== 'loaded' && (
        <span className="preview-icon-fallback">{label.slice(0, 1).toUpperCase()}</span>
      )}
      {showImage && (
        <img
          className={`preview-icon-img${state === 'loaded' ? ' is-loaded' : ''}`}
          src={app.icon!.startsWith('data:') ? app.icon! : `/api/preview/${app.port}${app.icon}`}
          alt=""
          onLoad={() => setState('loaded')}
          onError={() => setState('failed')}
        />
      )}
    </span>
  );
}

/** A section heading that folds its rows, with the row count beside it. */
function GroupHead({
  title,
  hint,
  count,
  open,
  onToggle,
}: {
  title: string;
  hint?: string;
  count: number;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <h3 className="preview-group-title">
      <button
        type="button"
        className="preview-group-head"
        aria-expanded={open}
        title={hint}
        onClick={onToggle}
      >
        <span className="preview-chevron" aria-hidden="true">
          ▸
        </span>
        <span className="preview-group-name">{title}</span>
        <span className="preview-group-count">{count}</span>
      </button>
    </h3>
  );
}

const TABS_KEY = 'pm-preview-tabs';
const makeId = () => `t${Math.random().toString(36).slice(2, 9)}`;
const tabsReducer = createTabsReducer(makeId);

function startTabs(link: PreviewTarget | null): TabsState {
  let saved: TabsState | null = null;
  try {
    saved = parseTabs(localStorage.getItem(TABS_KEY), makeId);
  } catch {
    // Storage unavailable: start with one blank tab.
  }
  const base = saved ?? initialTabs(null, makeId());
  return link ? tabsReducer(base, { type: 'link', target: link }) : base;
}

const addressOf = (t: PreviewTarget) => `http://localhost:${t.port}${t.path}`;

type AppCommand = 'open' | 'open-tab' | 'copy' | 'project' | 'stop';

/** The menu on a listed app (PM-270): open it, copy its address, go to its project, or stop it. */
export function appMenuItems(app: LocalApp): ContextMenuItem<AppCommand>[] {
  return [
    { command: 'open', label: 'Open' },
    { command: 'open-tab', label: 'Open in new tab' },
    { command: 'copy', label: 'Copy address', divider: true },
    ...(app.projectId !== null ? [{ command: 'project' as const, label: 'Go to project' }] : []),
    { command: 'stop', label: 'Stop process…', divider: true },
  ];
}

export function PreviewWorkspace() {
  const [params, setParams] = useSearchParams();
  const [state, dispatch] = useReducer(tabsReducer, undefined, () =>
    startTabs(parsePreviewTarget(params.get('preview') ?? '')),
  );
  const active = state.tabs.find((t) => t.id === state.activeId) ?? state.tabs[0]!;
  const target = targetOf(active);
  // What is typed in the address field. Switching tabs drops it (the id no longer matches).
  const [draft, setDraft] = useState<{ id: string; text: string } | null>(null);
  // Off this computer, pages are streamed from a browser on it when it has Chrome or Edge (PM-693).
  const [streamable, setStreamable] = useState(false);
  const [streamStates, setStreamStates] = useState<Record<string, PreviewStreamState>>({});
  const streamControls = useRef(new Map<string, StreamControl>());
  const onStreamState = useCallback((id: string, next: PreviewStreamState | null) => {
    setStreamStates((prev) => {
      if (next) return { ...prev, [id]: next };
      if (!(id in prev)) return prev;
      const rest = { ...prev };
      delete rest[id];
      return rest;
    });
  }, []);
  const onStreamControl = useCallback((id: string, control: StreamControl | null) => {
    if (control) streamControls.current.set(id, control);
    else streamControls.current.delete(id);
  }, []);
  const onStreamLoaded = useCallback((id: string) => dispatch({ type: 'loaded', id }), []);
  // Remote sessions run the app natively on an origin of its own when the server can lease one
  // (PM-1110). 'pending' while asking; null when refused, and then the stream below takes over.
  const [origins, setOrigins] = useState<Record<number, string | null | 'pending'>>({});
  const originAsked = useRef(new Set<string>());
  // Plain HTTP (the LAN) is no secure context: an app that needs service workers or crypto.subtle
  // can be switched to the stream for this tab's port.
  const [forcedStream, setForcedStream] = useState<ReadonlySet<number>>(new Set());
  const nativeOf = (port: number) => {
    const o = origins[port];
    return typeof o === 'string' && o !== 'pending' && !forcedStream.has(port) ? o : null;
  };
  const streamed = (t: PreviewTarget) =>
    streamable &&
    (origins[t.port] === null ||
      (forcedStream.has(t.port) && typeof origins[t.port] === 'string')) &&
    !previewFrame(t).ownOrigin;
  const activeStream = target && streamed(target) ? (streamStates[active.id] ?? null) : null;
  const streamedPath = activeStream ? streamPath(activeStream.url) : null;
  const shownTarget =
    target && streamedPath !== null ? { port: target.port, path: streamedPath } : target;
  const text = draft?.id === active.id ? draft.text : shownTarget ? targetText(shownTarget) : '';
  const [error, setError] = useState<string | null>(null);
  /**
   * Phones show the list or the page, one at a time. "Apps" shows the list while the page stays
   * loaded behind it (it used to empty the tab, losing its place); opening something, or "Page",
   * shows the page again. Desktop always shows both, so this never applies there.
   */
  const [listing, setListing] = useState(false);
  const [apps, setApps] = useState<LocalApp[]>(readApps);
  const [loaded, setLoaded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [launches, setLaunches] = useState<PreviewLaunch[]>([]);
  const [projects, setProjects] = useState<Map<number, string>>(new Map());
  const [sort, setSortState] = useState<PreviewSort>(readSort);
  const [chosenOpen, setChosenOpen] = useState(readOpen);
  const [appMenu, setAppMenu] = useState<{
    app: LocalApp;
    x: number;
    y: number;
    anchor?: HTMLElement;
  } | null>(null);
  const [listNote, setListNote] = useState<{ text: string; error: boolean } | null>(null);
  // A confirmation fades on its own; an error stays until the next action.
  useEffect(() => {
    if (!listNote || listNote.error) return;
    const timer = setTimeout(() => setListNote(null), STOPPED_NOTE_MS);
    return () => clearTimeout(timer);
  }, [listNote]);
  const navigate = useNavigate();
  const addressRef = useRef<HTMLInputElement>(null);
  const focusAddress = useRef(false);
  const closeAppMenu = useCallback(() => setAppMenu(null), []);

  const load = useCallback((fresh = false) => {
    setRefreshing(true);
    return api
      .localApps(fresh)
      .then((r) => {
        setApps(r.apps);
        saveApps(r.apps);
      })
      .catch(() => undefined)
      .finally(() => {
        setLoaded(true);
        setRefreshing(false);
      });
  }, []);

  // Detected apps change as servers start and stop. Poll while the page is visible; a background
  // tab stops asking, and coming back refreshes at once.
  useEffect(() => {
    const tick = () => {
      if (!document.hidden) void load();
    };
    tick();
    const timer = setInterval(tick, POLL_MS);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [load]);
  useEffect(() => {
    if (previewFrame({ port: 1024, path: '/' }).ownOrigin) return;
    void api
      .previewStreamAvailable()
      .then((r) => setStreamable(r.available))
      .catch(() => undefined);
  }, []);
  // Ask for each open tab's native origin, again after a reload or when this page comes back to
  // the front (a lease lapses after 30 idle minutes and its port may then serve another app). The
  // server answers null off the remote listener. A reachability probe guards the answer: a network
  // that blocks the alternate port gets the stream instead of a blank frame.
  const [shownAgain, setShownAgain] = useState(0);
  useEffect(() => {
    const onShow = () => {
      if (!document.hidden) setShownAgain((n) => n + 1);
    };
    document.addEventListener('visibilitychange', onShow);
    return () => document.removeEventListener('visibilitychange', onShow);
  }, []);
  const wantedKey = state.tabs
    .map((t) => {
      const port = targetOf(t)?.port;
      return port === undefined ? null : `${port}:${t.reloads}`;
    })
    .filter((entry): entry is string => entry !== null)
    .join(',');
  useEffect(() => {
    if (previewFrame({ port: 1024, path: '/' }).ownOrigin) return;
    for (const entry of wantedKey ? wantedKey.split(',') : []) {
      const [port = 0] = entry.split(':').map(Number);
      const key = `${entry}:${shownAgain}`;
      if (originAsked.current.has(key)) continue;
      originAsked.current.add(key);
      setOrigins((prev) => (prev[port] === undefined ? { ...prev, [port]: 'pending' } : prev));
      void api
        .previewOrigin(port)
        .then((r) => (r.origin ? probeOrigin(r.origin).then((ok) => (ok ? r.origin : null)) : null))
        .catch(() => null)
        .then((origin) =>
          setOrigins((prev) => {
            const current = prev[port];
            // A refusal never takes a working native preview away mid-session.
            const keep = typeof current === 'string' && current !== 'pending' ? current : null;
            return { ...prev, [port]: origin ?? keep };
          }),
        );
    }
  }, [wantedKey, shownAgain]);
  useEffect(() => {
    void api
      .previewLaunches()
      .then((r) => setLaunches(r.launches))
      .catch(() => undefined);
    void api
      .listProjects()
      .then((list: ProjectSummary[]) => setProjects(new Map(list.map((p) => [p.id, p.name]))))
      .catch(() => undefined);
  }, []);

  // The open tabs survive a reload of the page (per browser).
  useEffect(() => {
    remember(TABS_KEY, serializeTabs(state));
  }, [state]);

  // The link always shows the page in the active tab, and a new blank tab starts in the address field.
  const targetKey = target ? `${target.port}${target.path}` : '';
  useEffect(() => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (targetKey) next.set('preview', targetKey);
        else next.delete('preview');
        return next;
      },
      { replace: true },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey]);
  useEffect(() => {
    if (focusAddress.current && !targetOf(active)) addressRef.current?.focus();
    focusAddress.current = false;
  }, [active]);

  const setSort = (next: PreviewSort) => {
    setSortState(next);
    remember(SORT_KEY, next);
  };

  /** Opens an address: in the active tab, or in a tab of its own (Ctrl, ⌘ or middle click). */
  const open = (next: PreviewTarget, inNewTab = false) => {
    setDraft(null);
    setError(null);
    setListing(false);
    if (inNewTab) dispatch({ type: 'new', target: next });
    else dispatch({ type: 'navigate', id: active.id, target: next });
  };
  const newTab = (afterId?: string) => {
    focusAddress.current = true;
    dispatch({ type: 'new', target: null, afterId });
  };
  const step = (delta: -1 | 1) => {
    setDraft(null);
    setError(null);
    if (activeStream) streamControls.current.get(active.id)?.run(delta < 0 ? 'back' : 'forward');
    else dispatch({ type: 'step', id: active.id, delta });
  };
  const reload = () => {
    if (activeStream) streamControls.current.get(active.id)?.run('reload');
    else dispatch({ type: 'reload', id: active.id });
  };

  const go = (event: FormEvent) => {
    event.preventDefault();
    const next = parsePreviewTarget(text);
    if (!next) {
      setError('Enter a localhost port between 1024 and 65535, like 3000 or localhost:5173/docs.');
      return;
    }
    open(next);
  };

  const persist = (next: PreviewLaunch[]) => {
    const before = launches;
    setLaunches(next);
    api.savePreviewLaunches(next).catch((e: Error) => {
      setLaunches(before);
      setError(e.message);
    });
  };
  const saved = target
    ? launches.find((l) => l.port === target.port && l.path === target.path)
    : undefined;
  const running = target ? apps.find((a) => a.port === target.port) : undefined;
  const toggleSaved = () => {
    if (!target) return;
    if (saved) {
      persist(launches.filter((l) => l !== saved));
      return;
    }
    const name = (running ? appName(running, projects) : null) ?? `localhost:${target.port}`;
    persist([
      ...launches,
      { name, port: target.port, path: target.path, projectId: running?.projectId ?? null },
    ]);
  };

  const groups = useMemo(() => groupApps(apps, sort, projects), [apps, sort, projects]);
  const hasProjectApps = groups.some((g) => g.id !== 'other');
  const groupOpen = (id: GroupKey) => isGroupOpen(id, chosenOpen, hasProjectApps);
  const toggleGroup = (id: GroupKey) => {
    setChosenOpen((prev) => {
      const next = { ...prev, [id]: !isGroupOpen(id, prev, hasProjectApps) };
      remember(OPEN_KEY, JSON.stringify(next));
      return next;
    });
  };
  const sortedLaunches = useMemo(() => {
    const text = (v: string) => v.toLocaleLowerCase();
    return [...launches].sort((a, b) =>
      sort === 'port'
        ? a.port - b.port
        : sort === 'name-desc'
          ? text(b.name).localeCompare(text(a.name))
          : text(a.name).localeCompare(text(b.name)) || a.port - b.port,
    );
  }, [launches, sort]);

  // What each tab shows in the strip: the app's own title and icon, else its address.
  const stripTabs: StripTab[] = state.tabs.map((tab) => {
    const t = targetOf(tab);
    const app = t ? apps.find((a) => a.port === t.port) : undefined;
    return {
      id: tab.id,
      title: !t ? 'New tab' : app ? appName(app, projects) : `localhost:${t.port}`,
      pinned: tab.pinned,
      loading: tab.loading,
      blank: !t,
      address: t ? addressOf(t) : null,
    };
  });
  const appOfTab = new Map(
    state.tabs.flatMap((tab) => {
      const t = targetOf(tab);
      const app = t ? apps.find((a) => a.port === t.port) : undefined;
      return app ? [[tab.id, app] as const] : [];
    }),
  );

  const runCommand = (command: TabCommand, id: string) => {
    const index = state.tabs.findIndex((t) => t.id === id);
    const tab = state.tabs[index];
    if (!tab) return;
    if (command === 'new-right') newTab(id);
    else if (command === 'reload') dispatch({ type: 'reload', id });
    else if (command === 'duplicate') dispatch({ type: 'duplicate', id });
    else if (command === 'pin') dispatch({ type: 'pin', id });
    else if (command === 'reopen') dispatch({ type: 'reopen' });
    else if (command === 'close') dispatch({ type: 'close', id });
    else if (command === 'close-others') dispatch({ type: 'closeOthers', id });
    else if (command === 'close-right') dispatch({ type: 'closeRight', id });
    else if (command === 'move-left') dispatch({ type: 'move', id, to: index - 1 });
    else if (command === 'move-right') dispatch({ type: 'move', id, to: index + 1 });
    else if (command === 'copy') {
      const t = targetOf(tab);
      // Clipboard access can be refused (it needs a secure page and a gesture): then nothing happens.
      if (t) void navigator.clipboard?.writeText(addressOf(t)).catch(() => undefined);
    }
  };

  const frame = target ? previewFrame(target, window.location, nativeOf(target.port)) : null;

  // Element picker and markup (PM-311): while on, a toolbar floats over the page (PreviewMarkup):
  // pick an element with the page's injected picker, draw marks over the page, then Add to chat
  // opens the dialog that sends them to a session. A markup belongs to the tab and page it began
  // on: switching either ends it.
  const pickKey = `${active.id}|${target?.port}|${target?.path}`;
  const [pickingFor, setPickingFor] = useState<string | null>(null);
  const picking = pickingFor === pickKey;
  const setPicking = (on: boolean) => setPickingFor(on ? pickKey : null);
  const [markup, setMarkup] = useState<Markup | null>(null);
  const activeId = active.id;
  const activeFrame = useCallback(
    () => document.getElementById(`preview-panel-${activeId}`) as HTMLIFrameElement | null,
    [activeId],
  );
  const stopPicking = useCallback(() => setPickingFor(null), []);
  useEffect(() => {
    if (!picking) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape' && !(e.target instanceof HTMLInputElement)) stopPicking();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [picking, stopPicking]);
  // Expand (as in the Claude app's browser, Ctrl+Shift+\): the browser fills the whole window,
  // over the top bar, sidebar and apps list, until the same button or key restores the layout.
  const [expanded, setExpanded] = useState(false);
  useShortcut('preview.expand', () => {
    setExpanded((v) => !v);
    return true;
  });
  const expandKeys = useShortcutProps('preview.expand');
  const expandTitle = useShortcutTitle(
    'preview.expand',
    expanded ? 'Restore the layout' : 'Expand to fill the window',
  );
  const pickedApp = target ? (apps.find((a) => a.port === target.port) ?? null) : null;

  /** A click opens in the active tab; Ctrl, ⌘ or a middle click opens a new tab, like a link. */
  const rowOpen = (next: PreviewTarget) => ({
    onClick: (event: MouseEvent) => open(next, event.ctrlKey || event.metaKey),
    onAuxClick: (event: MouseEvent) => {
      if (event.button === 1) {
        event.preventDefault();
        open(next, true);
      }
    },
  });

  const stopApp = async (app: LocalApp, name: string) => {
    setListNote(null);
    try {
      await api.stopLocalApp(app.port, app.pid);
      setListNote({ text: stoppedNote(name, app.port), error: false });
    } catch (e) {
      setListNote({ text: e instanceof Error ? e.message : 'Could not stop it', error: true });
    }
    await load(true);
  };
  /** The hidden confirmation trigger is invoked only after choosing Stop from the menu. */
  const askStop = (app: LocalApp) =>
    document
      .querySelector<HTMLButtonElement>(`[data-stop="${app.port}:${app.pid}"] button`)
      ?.click();
  const runAppCommand = (command: AppCommand, app: LocalApp) => {
    const next = { port: app.port, path: '/' };
    if (command === 'open') open(next);
    else if (command === 'open-tab') open(next, true);
    else if (command === 'copy')
      void navigator.clipboard
        ?.writeText(`http://localhost:${app.port}/`)
        .then(() => setListNote({ text: `Copied http://localhost:${app.port}/`, error: false }));
    else if (command === 'project' && app.projectId !== null)
      navigate(`/projects/${app.projectId}`);
    else if (command === 'stop') askStop(app);
  };
  const rowMenu = (app: LocalApp) => ({
    onContextMenu: (event: MouseEvent) => {
      event.preventDefault();
      setAppMenu({ app, x: event.clientX, y: event.clientY });
    },
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
      event.preventDefault();
      const box = event.currentTarget.getBoundingClientRect();
      setAppMenu({ app, x: box.left + 16, y: box.bottom });
    },
  });

  return (
    <div
      className={`project-preview${target && !listing ? ' has-target' : ''}${
        target && listing ? ' is-listing' : ''
      }${expanded ? ' is-expanded' : ''}`}
    >
      <section className="panel preview-list-panel" aria-label="Local apps">
        <div className="preview-list-tools">
          <Dropdown
            label="Sort apps"
            value={sort}
            options={PREVIEW_SORTS}
            onChange={(value) => setSort(value as PreviewSort)}
          />
          <button
            type="button"
            className={`btn btn-sm btn-icon preview-refresh${refreshing ? ' is-spinning' : ''}`}
            onClick={() => void load(true)}
            aria-label="Refresh the list of apps"
            title="Look again now. The list also refreshes every 5 seconds while this page is open."
          >
            <RefreshIcon />
          </button>
        </div>
        {listNote && (
          <p
            className={
              listNote.error ? 'error-banner preview-list-note' : 'faint preview-list-note'
            }
            role={listNote.error ? 'alert' : 'status'}
          >
            {listNote.text}
          </p>
        )}
        {appMenu && (
          <ContextMenu
            anchor={appMenu.anchor}
            x={appMenu.x}
            y={appMenu.y}
            label={`${appName(appMenu.app, projects)} actions`}
            items={appMenuItems(appMenu.app)}
            onPick={(command) => {
              const app = appMenu.app;
              setAppMenu(null);
              runAppCommand(command, app);
            }}
            onClose={closeAppMenu}
          />
        )}
        {groups.map((group) => (
          <div key={group.id} className="preview-group">
            <GroupHead
              title={group.heading}
              hint={group.hint}
              count={group.apps.length}
              open={groupOpen(group.id)}
              onToggle={() => toggleGroup(group.id)}
            />
            {groupOpen(group.id) && (
              <ul className="preview-rows">
                {group.apps.map((app) => {
                  const name = appName(app, projects);
                  const project = app.projectId !== null ? projects.get(app.projectId) : null;
                  return (
                    <li key={`${app.port}:${app.pid}`} className="preview-app">
                      <button
                        type="button"
                        className={`preview-row${target?.port === app.port ? ' is-active' : ''}`}
                        {...rowOpen({ port: app.port, path: '/' })}
                        {...rowMenu(app)}
                        title={[
                          project,
                          app.command || app.name,
                          'Ctrl-click: new tab · right click or Shift+F10: more',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      >
                        <AppIcon app={app} label={name} />
                        <span className="preview-row-text">
                          <span className="preview-row-name">{name}</span>
                          <span className="preview-row-sub">:{app.port}</span>
                        </span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-icon preview-app-actions"
                        aria-label={`Actions for ${name}`}
                        title={`Actions for ${name}`}
                        aria-haspopup="menu"
                        aria-expanded={
                          appMenu?.app.port === app.port && appMenu.app.pid === app.pid
                        }
                        data-app-actions={`${app.port}:${app.pid}`}
                        onClick={(event) => {
                          if (appMenu?.app.port === app.port && appMenu.app.pid === app.pid) {
                            setAppMenu(null);
                            return;
                          }
                          const box = event.currentTarget.getBoundingClientRect();
                          setAppMenu({
                            app,
                            x: box.right,
                            y: box.bottom,
                            anchor: event.currentTarget,
                          });
                        }}
                      >
                        <MoreVerticalIcon size={15} />
                      </button>
                      <span data-stop={`${app.port}:${app.pid}`}>
                        <ConfirmDelete
                          small
                          hideTrigger
                          onDismiss={() =>
                            document
                              .querySelector<HTMLButtonElement>(
                                `[data-app-actions="${app.port}:${app.pid}"]`,
                              )
                              ?.focus()
                          }
                          label={`Stop ${name}`}
                          heading={`Stop ${name}?`}
                          message={`This ends process ${app.pid}${app.name ? ` (${app.name})` : ''} listening on port ${app.port}, and the processes it started. Unsaved work in that app is lost.${app.command ? ` Command: ${app.command}` : ''}`}
                          confirmLabel="Stop process"
                          onConfirm={() => stopApp(app, name)}
                        />
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ))}
        {groups.length === 0 && (
          <p className="faint preview-empty">
            {loaded
              ? 'No local apps found. Start a dev server and it appears here.'
              : 'Looking for local apps…'}
          </p>
        )}
        {sortedLaunches.length > 0 && (
          <div className="preview-group">
            <GroupHead
              title="Quick launches"
              hint="Addresses you saved"
              count={sortedLaunches.length}
              open={groupOpen('saved')}
              onToggle={() => toggleGroup('saved')}
            />
            {groupOpen('saved') && (
              <ul className="preview-rows">
                {sortedLaunches.map((l) => (
                  <li key={`${l.port}${l.path}`} className="preview-saved">
                    <button
                      type="button"
                      className={`preview-row${
                        target?.port === l.port && target.path === l.path ? ' is-active' : ''
                      }`}
                      {...rowOpen({ port: l.port, path: l.path })}
                      title="Ctrl-click: new tab"
                    >
                      <span className="preview-icon preview-icon-wrap" aria-hidden="true">
                        <span className="preview-icon-fallback">
                          {l.name.slice(0, 1).toUpperCase()}
                        </span>
                      </span>
                      <span className="preview-row-text">
                        <span className="preview-row-name">{l.name}</span>
                        <span className="preview-row-sub">
                          :{l.port}
                          {l.path !== '/' ? l.path : ''}
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-icon btn-ghost"
                      aria-label={`Remove quick launch ${l.name}`}
                      onClick={() => persist(launches.filter((x) => x !== l))}
                    >
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      <section className="preview-browser" aria-label="Preview">
        <PreviewTabStrip
          tabs={stripTabs}
          activeId={active.id}
          canReopen={state.closed.length > 0}
          atCap={state.tabs.length >= MAX_TABS}
          icon={(tab) => {
            const app = appOfTab.get(tab.id);
            return app ? (
              <AppIcon app={app} label={tab.title} />
            ) : (
              <GlobeIcon size={14} className="preview-tab-globe" />
            );
          }}
          onActivate={(id) => {
            setListing(false);
            dispatch({ type: 'activate', id });
          }}
          onNew={() => newTab()}
          onMove={(id, to) => dispatch({ type: 'move', id, to })}
          onCommand={runCommand}
          trailing={
            <button
              type="button"
              className={`preview-tool preview-expand${expanded ? ' is-on' : ''}`}
              aria-label={expanded ? 'Restore the layout' : 'Expand'}
              aria-pressed={expanded}
              title={expandTitle}
              {...expandKeys}
              onClick={() => setExpanded((v) => !v)}
            >
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                {expanded ? (
                  <path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7" />
                ) : (
                  <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
                )}
              </svg>
            </button>
          }
        />
        <form className="preview-toolbar" onSubmit={go}>
          <button
            type="button"
            className="btn btn-sm preview-back"
            aria-pressed={listing}
            title={listing ? 'Back to the page, as you left it' : 'Your apps (the page stays open)'}
            onClick={() => setListing((on) => !on)}
          >
            {listing ? 'Page' : 'Apps'}
          </button>
          <button
            type="button"
            className="preview-tool"
            aria-label="Back"
            title="Back"
            disabled={activeStream ? !activeStream.canGoBack : active.trail.index <= 0}
            onClick={() => step(-1)}
          >
            <ArrowLeftIcon size={15} />
          </button>
          <button
            type="button"
            className="preview-tool preview-forward"
            aria-label="Forward"
            title="Forward"
            disabled={
              activeStream
                ? !activeStream.canGoForward
                : active.trail.index >= active.trail.stack.length - 1
            }
            onClick={() => step(1)}
          >
            <ArrowRightIcon size={15} />
          </button>
          <button
            type="button"
            className="preview-tool"
            aria-label="Reload"
            title="Reload"
            disabled={!target}
            onClick={reload}
          >
            <RefreshIcon size={15} />
          </button>
          {streamable && target && typeof origins[target.port] === 'string' && (
            <button
              type="button"
              className={`preview-tool${forcedStream.has(target.port) ? ' is-on' : ''}`}
              aria-pressed={forcedStream.has(target.port)}
              aria-label="Use the streamed view for this app"
              title="Use the streamed view (for apps that need service workers, the clipboard or the camera)"
              onClick={() =>
                setForcedStream((prev) => {
                  const next = new Set(prev);
                  if (!next.delete(target.port)) next.add(target.port);
                  return next;
                })
              }
            >
              <svg
                viewBox="0 0 24 24"
                width="16"
                height="16"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="3" y="4" width="18" height="12" rx="2" />
                <path d="M8 20h8M12 16v4" />
              </svg>
            </button>
          )}
          <input
            ref={addressRef}
            className="input preview-address"
            value={text}
            onChange={(e) => setDraft({ id: active.id, text: e.target.value })}
            placeholder="Type a localhost port or address"
            aria-label="Local address to preview"
            inputMode="url"
            enterKeyHint="go"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
          <button
            type="button"
            className={`preview-tool${picking ? ' is-on' : ''}`}
            aria-label={picking ? 'Stop marking up' : 'Select an element or draw on the page'}
            aria-pressed={picking}
            title={
              picking
                ? 'Stop marking up (Esc)'
                : 'Select an element or draw on the page, then add it to a chat'
            }
            disabled={!target}
            onClick={() => {
              setPicking(!picking);
            }}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M12.034 12.681a.498.498 0 0 1 .647-.647l9 3.5a.5.5 0 0 1-.033.943l-3.444 1.068a1 1 0 0 0-.66.66l-1.067 3.443a.5.5 0 0 1-.943.033z" />
              <path d="M5 3a2 2 0 0 0-2 2M19 3a2 2 0 0 1 2 2M5 21a2 2 0 0 1-2-2M9 3h1M9 21h2M14 3h1M3 9v1M21 9v2M3 14v1" />
            </svg>
          </button>
          <button
            type="button"
            className={`preview-tool${saved ? ' is-on' : ''}`}
            aria-label={saved ? 'Remove from quick launches' : 'Save to quick launches'}
            aria-pressed={!!saved}
            title={saved ? 'Saved in Quick launches (click to remove)' : 'Save to Quick launches'}
            disabled={!target}
            onClick={toggleSaved}
          >
            <BookmarkIcon size={15} filled={!!saved} />
          </button>
        </form>
        {error && (
          <div className="error-banner preview-error" role="alert">
            {error}
          </div>
        )}
        {markup && (
          <PreviewPickDialog
            page={markup.page}
            snapshot={markup.snapshot}
            element={markup.element}
            marks={markup.marks}
            projectId={pickedApp?.projectId ?? null}
            projectNames={projects}
            onClose={() => setMarkup(null)}
          />
        )}
        <div className="preview-stage">
          {/* Every open page keeps its own frame, hidden when it is not the shown tab, so switching
              tabs keeps each page as you left it (scroll, forms, a running app). */}
          {state.tabs.map((tab) => {
            const t = targetOf(tab);
            if (!t) return null;
            const f = previewFrame(t, window.location, nativeOf(t.port));
            // Off this computer, wait for the answer about a native origin before loading anything.
            if (!f.ownOrigin && (origins[t.port] === undefined || origins[t.port] === 'pending'))
              return null;
            if (streamed(t))
              return (
                <PreviewStream
                  key={`${tab.id}:${tab.reloads}:${t.port}`}
                  tabId={tab.id}
                  target={t}
                  shown={tab.id === active.id && !listing}
                  title={`Preview of localhost:${t.port}`}
                  control={onStreamControl}
                  onState={onStreamState}
                  onLoaded={onStreamLoaded}
                />
              );
            return (
              <iframe
                key={`${tab.id}:${tab.reloads}`}
                id={`preview-panel-${tab.id}`}
                role="tabpanel"
                aria-labelledby={`preview-tab-${tab.id}`}
                className={`preview-frame${tab.id === active.id ? '' : ' is-hidden'}`}
                title={`Preview of localhost:${t.port}`}
                src={f.src}
                sandbox={f.sandbox}
                referrerPolicy="no-referrer"
                onLoad={() => dispatch({ type: 'loaded', id: tab.id })}
              />
            );
          })}
          {picking && (
            <PreviewMarkup
              frame={activeFrame}
              fallbackPage={() => {
                const f = activeFrame();
                if (!target || !f) return null;
                return {
                  url: `http://localhost:${target.port}${target.path}`,
                  title: `Preview of localhost:${target.port}`,
                  viewport: {
                    width: f.clientWidth,
                    height: f.clientHeight,
                    dark: matchMedia('(prefers-color-scheme: dark)').matches,
                  },
                  scroll: { x: 0, y: 0, inner: null },
                };
              }}
              onAdd={(m) => {
                setPicking(false);
                setMarkup(m);
              }}
              onClose={stopPicking}
              onError={setError}
            />
          )}
          {target && frame && active.loading && (
            <div className="preview-loading" role="status">
              <LoadingMark />
              <span>Opening localhost:{target.port}…</span>
            </div>
          )}
          {!target && (
            <div className="preview-empty-state">
              <GlobeIcon size={26} />
              <strong>Browse localhost</strong>
              <span>
                {streamable
                  ? 'Pick an app from the list, or type a port above. A browser on your computer opens it and you see and use its screen here.'
                  : 'Pick an app from the list, or type a port above. Read-only and isolated from ProjectManager, so it works from your phone too.'}
              </span>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
