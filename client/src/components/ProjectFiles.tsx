import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { useSearchParams } from 'react-router';
import { marked } from 'marked';
import { mediaKind } from '../../../shared/media';
import type {
  FilePin,
  FilePreview,
  FolderItem,
  FolderListing,
  TreeEntry,
} from '../../../shared/types';
import { api } from '../api';
import { THEME_EVENT } from '../theme';
import { formatBytes, formatRelative } from '../format';
import { AUTO_LOAD_BYTES, downloadManagersPossible, loadOpaqueMedia } from '../lib/opaqueMedia';
import { ContextMenu, type ContextMenuItem } from './ContextMenu';
import { ConfirmDelete } from './ConfirmDelete';
import { DownloadIcon, MoreIcon, RefreshIcon } from './icons';
import { FolderView } from './FolderView';
import { ChevronIcon, FileTypeIcon, iconFor } from './fileIcons';
import './project-files.css';

// The project page's Files tab (PM-252): a VS Code style explorer. The tree loads one folder at
// a time; git-ignored entries are greyed. Previews: Markdown and HTML render in a sandboxed
// frame (no scripts, no access to this app), images show as images, other text with line
// numbers. Read only. The open file is in the URL (?tab=files&file=…), so it can be linked.

/** More lines than this are cut in the source view (the DOM, not the file, is the limit). */
const MAX_LINES = 5_000;
const RENDERED = new Set(['md', 'markdown', 'mdx', 'html', 'htm']);

const extOf = (p: string) => /\.([^./]+)$/.exec(p)?.[1]?.toLowerCase() ?? '';
const parentOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

/** What the Files context menu can do with one entry. */
export type FileCommand =
  | 'open'
  | 'open-system'
  | 'reveal'
  | 'copy-path'
  | 'copy-relative'
  | 'pin-project'
  | 'pin-all'
  | 'unpin-project'
  | 'unpin-all'
  | 'rename';

/** Whether an entry is already pinned, in each scope (PM-284). */
export interface PinState {
  project: boolean;
  all: boolean;
}

/** The menu for one entry (pure, so the labels and order are testable). */
export function fileMenuItems(
  entry: TreeEntry,
  isOpen: boolean,
  pinned: PinState = { project: false, all: false },
): ContextMenuItem<FileCommand>[] {
  return [
    {
      command: 'open',
      label:
        entry.kind === 'dir' ? (isOpen ? 'Collapse folder' : 'Expand folder') : 'Open in preview',
    },
    {
      command: 'open-system',
      label:
        entry.kind === 'file' && /\.(bat|cmd)$/i.test(entry.name)
          ? 'Run in terminal…'
          : 'Open in system app',
    },
    { command: 'reveal', label: 'Reveal in file manager' },
    { command: 'copy-path', label: 'Copy path', divider: true },
    { command: 'copy-relative', label: 'Copy relative path' },
    {
      command: pinned.project ? 'unpin-project' : 'pin-project',
      label: pinned.project ? 'Unpin from this project' : 'Pin to this project',
      divider: true,
    },
    {
      command: pinned.all ? 'unpin-all' : 'pin-all',
      label: pinned.all ? 'Unpin from all projects' : 'Pin to all projects (this path)',
    },
    { command: 'rename', label: 'Rename…', divider: true },
  ];
}

/** An absolute path in the project's own style (a Windows path gets backslashes, else slashes). */
export function absolutePath(projectPath: string, rel: string): string {
  const BACKSLASH = String.fromCharCode(92);
  const sep = projectPath.includes(BACKSLASH) && !projectPath.includes('/') ? BACKSLASH : '/';
  const root = projectPath.replace(/[/\\]+$/, '');
  return rel ? `${root}${sep}${rel.split('/').join(sep)}` : root;
}

/** "a/b" after "a" became "z" → "z/b"; other paths come back unchanged. */
export function remapPath(path: string, from: string, to: string): string {
  if (path === from) return to;
  return path.startsWith(`${from}/`) ? `${to}${path.slice(from.length)}` : path;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Not a secure page (the LAN address over http): fall back to a hidden field.
    const field = document.createElement('textarea');
    field.value = text;
    field.setAttribute('readonly', '');
    field.style.position = 'fixed';
    field.style.opacity = '0';
    document.body.appendChild(field);
    field.select();
    const ok = document.execCommand('copy');
    field.remove();
    return ok;
  }
}

/** The root and every folder above a file ("a/b/c.ts" → "", "a", "a/b"). */
export function foldersTo(file: string | null): string[] {
  const parts = file ? file.split('/').slice(0, -1) : [];
  return ['', ...parts.map((_, i) => parts.slice(0, i + 1).join('/'))];
}

interface Row {
  entry: TreeEntry;
  level: number;
}

/**
 * Focuses a tree row without the browser's own scroll (which can move the page and the tree), then
 * scrolls the tree only as far as needed to show it: a visible row never moves (PM-268).
 */
/**
 * Scrolls a tree row into view by moving the tree's own scroller, and only when the row is outside
 * it. `scrollIntoView` would also scroll the page (and every ancestor) to bring the row up, which is
 * the jump people feel when they pick something in the tree.
 */
function revealInTree(row: HTMLElement) {
  const tree = row.closest<HTMLElement>('.files-tree');
  if (!tree) return;
  const box = tree.getBoundingClientRect();
  const at = row.getBoundingClientRect();
  if (at.top < box.top) tree.scrollTop -= box.top - at.top;
  else if (at.bottom > box.bottom) tree.scrollTop += at.bottom - box.bottom;
}

function focusQuietly(row: HTMLElement) {
  row.focus({ preventScroll: true });
  revealInTree(row);
}

export function ProjectFiles({
  projectId,
  projectPath,
}: {
  projectId: number;
  /** The project's folder on disk, for "Copy path". */
  projectPath?: string;
}) {
  const [params, setParams] = useSearchParams();
  const openFile = params.get('file');
  // A selected folder (PM-286): the right pane shows its contents instead of a file.
  const openDir = params.get('dir');
  const [folders, setFolders] = useState<Map<string, FolderListing>>(new Map());
  // Open at first: the root, and the way to the linked file or folder.
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set(foldersTo(openFile ?? (openDir ? `${openDir}/x` : null))),
  );
  const [focused, setFocused] = useState<string | null>(openFile);
  const [filter, setFilter] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const treeRef = useRef<HTMLUListElement>(null);
  const typeahead = useRef({ text: '', at: 0 });
  const [pins, setPins] = useState<FilePin[]>([]);
  const [pinsOpen, setPinsOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('pm.files.pinsOpen') !== '0';
    } catch {
      return true;
    }
  });
  const [pinMenu, setPinMenu] = useState<{ id: number; x: number; y: number } | null>(null);
  const [menu, setMenu] = useState<{ path: string; x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [launcher, setLauncher] = useState<TreeEntry | null>(null);

  const say = (text: string) => {
    setNotice(text);
    setTimeout(() => setNotice((now) => (now === text ? null : now)), 2000);
  };
  /** Puts focus back on a row (after the menu or a rename closes). */
  const focusRow = (path: string) =>
    setTimeout(() => {
      const rows = treeRef.current?.querySelectorAll<HTMLElement>('[data-path]') ?? [];
      const row = [...rows].find((r) => r.dataset.path === path);
      if (row) focusQuietly(row);
    }, 0);

  const loadPins = useCallback(async () => {
    try {
      setPins((await api.filePins(projectId)).pins);
    } catch {
      // Pins are a convenience: the tree keeps working without them.
    }
  }, [projectId]);
  useEffect(() => {
    let current = true;
    api
      .filePins(projectId)
      .then((result) => current && setPins(result.pins))
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [projectId]);

  const load = useCallback(
    async (path: string) => {
      try {
        const listing = await api.projectFolder(projectId, path);
        setFolders((prev) => new Map(prev).set(path, listing));
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [projectId],
  );

  // Reads the folders open at first show (later ones load as they're expanded).
  const firstOpen = useRef(expanded);
  useEffect(() => {
    for (const path of firstOpen.current) void load(path);
  }, [load]);

  const rows = useMemo(() => {
    const out: Row[] = [];
    const needle = filter.trim().toLowerCase();
    const matches = (entry: TreeEntry): boolean => {
      if (!needle) return true;
      if (entry.name.toLowerCase().includes(needle)) return true;
      if (entry.kind !== 'dir') return false;
      return folders.get(entry.path)?.entries.some(matches) ?? false;
    };
    const walk = (path: string, level: number) => {
      for (const entry of folders.get(path)?.entries ?? []) {
        if (!matches(entry)) continue;
        out.push({ entry, level });
        if (
          entry.kind === 'dir' &&
          (expanded.has(entry.path) || (needle && folders.has(entry.path)))
        )
          walk(entry.path, level + 1);
      }
    };
    walk('', 1);
    return out;
  }, [folders, expanded, filter]);

  // The tree follows the open file, however it was reached (a link in a preview, the address, a
  // pin): its folders open, the row is marked, and it scrolls into view without taking focus.
  const foldersRef = useRef(folders);
  useEffect(() => {
    foldersRef.current = folders;
  }, [folders]);
  // State that follows a prop is set while rendering (React's pattern), not from an effect.
  const treeTarget = openFile ?? openDir;
  const [syncedFile, setSyncedFile] = useState(treeTarget);
  if (treeTarget !== syncedFile) {
    setSyncedFile(treeTarget);
    if (treeTarget) {
      // A folder's own row is opened too; a file's folders are.
      const above = foldersTo(openFile ? treeTarget : `${treeTarget}/x`);
      setExpanded((prev) =>
        above.every((p) => prev.has(p)) ? prev : new Set([...prev, ...above]),
      );
      setFocused(treeTarget);
    }
  }
  // The first file's folders are loaded by the mount effect above; this reads the ones a later
  // file needs.
  const filesChanged = useRef(false);
  useEffect(() => {
    if (!filesChanged.current) {
      filesChanged.current = true;
      return;
    }
    const target = openFile ?? openDir;
    if (!target) return;
    for (const p of foldersTo(openFile ? target : `${target}/x`))
      if (!foldersRef.current.has(p)) void load(p);
  }, [openFile, openDir, load]);
  // The row of what is open is brought into view once per target: expanding some other folder
  // redraws the rows, and that must not pull the tree back to the open file.
  const revealed = useRef<string | null>(null);
  useEffect(() => {
    const target = openFile ?? openDir;
    if (!target || revealed.current === target) return;
    const row = [...(treeRef.current?.querySelectorAll<HTMLElement>('[data-path]') ?? [])].find(
      (el) => el.dataset.path === target,
    );
    if (!row) return; // Not drawn yet (its folder is still loading): tried again when the rows change.
    revealed.current = target;
    revealInTree(row);
  }, [openFile, openDir, rows]);

  const toggle = (entry: TreeEntry, open?: boolean) => {
    const next = new Set(expanded);
    const willOpen = open ?? !next.has(entry.path);
    if (willOpen) {
      next.add(entry.path);
      if (!folders.has(entry.path)) void load(entry.path);
    } else next.delete(entry.path);
    setExpanded(next);
  };

  const select = (entry: TreeEntry) => {
    setFocused(entry.path);
    if (entry.kind === 'dir') {
      toggle(entry);
      goDir(entry.path);
    } else
      setParams((p) => {
        // A file from the tree replaces the folder previewer.
        const next = Object.fromEntries(p);
        delete next.dir;
        return { ...next, tab: 'files', file: entry.path };
      });
  };

  /** Shows a folder's contents, keeping the active filters, sort and layout across folders and items. */
  const goDir = useCallback(
    (path: string) =>
      setParams((p) => {
        const next = Object.fromEntries(p);
        delete next.file;
        return { ...next, tab: 'files', dir: path };
      }),
    [setParams],
  );

  const entryAt = (path: string) => rows.find((r) => r.entry.path === path)?.entry;

  const pinStateOf = (path: string): PinState => ({
    project: pins.some((p) => p.path === path && p.scope === 'project'),
    all: pins.some((p) => p.path === path && p.scope === 'all'),
  });

  /** Shows a pinned item in the tree: opens the folders above it, then the file or folder. */
  const openPin = (pin: FilePin) => {
    if (!pin.kind) {
      say('This project has no such file or folder');
      return;
    }
    // The same as picking it in the tree: a folder shows its contents (with the filters it had), a
    // file its preview, and the tree follows either way.
    setFocused(pin.path);
    if (pin.kind === 'dir') {
      goDir(pin.path);
      return;
    }
    setParams((q) => {
      const next = Object.fromEntries(q);
      delete next.dir;
      return { ...next, tab: 'files', file: pin.path };
    });
  };

  /**
   * A link inside a previewed page: show that file as if it had been picked in the tree. The path
   * comes from a frame, so it is re-checked: a relative path inside the project, nothing else.
   */
  const openFromPreview = useCallback(
    (raw: string) => {
      const target = joinPath('', raw);
      if (!target) return;
      setFocused(target);
      setParams((q) => ({ ...Object.fromEntries(q), tab: 'files', file: target }), {
        replace: false,
      });
    },
    [setParams],
  );

  const togglePins = () => {
    setPinsOpen((open) => {
      try {
        localStorage.setItem('pm.files.pinsOpen', open ? '0' : '1');
      } catch {
        // Not remembered; fine.
      }
      return !open;
    });
  };

  /** Moves a pin within its scope (the Pinned list is project pins, then all-project pins). */
  const movePin = async (pin: FilePin, direction: 'up' | 'down') => {
    try {
      await api.moveFilePin(pin.id, direction);
      await loadPins();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const run = async (command: FileCommand, entry: TreeEntry) => {
    setError(null);
    try {
      switch (command) {
        case 'open':
          select(entry);
          break;
        case 'open-system':
          if (entry.kind === 'file' && /\.(bat|cmd)$/i.test(entry.name)) {
            setLauncher(entry);
            return;
          }
          await api.openProjectFile(projectId, entry.path, 'open');
          break;
        case 'reveal':
          await api.openProjectFile(projectId, entry.path, 'reveal');
          break;
        case 'copy-path':
        case 'copy-relative': {
          const text =
            command === 'copy-relative' || !projectPath
              ? entry.path
              : absolutePath(projectPath, entry.path);
          say((await copyText(text)) ? 'Copied to the clipboard' : 'Could not copy');
          break;
        }
        case 'pin-project':
        case 'pin-all':
          await api.pinFile(projectId, entry.path, command === 'pin-all' ? 'all' : 'project');
          await loadPins();
          say(command === 'pin-all' ? 'Pinned in every project with this path' : 'Pinned');
          break;
        case 'unpin-project':
        case 'unpin-all': {
          const scope = command === 'unpin-all' ? 'all' : 'project';
          const pin = pins.find((p) => p.path === entry.path && p.scope === scope);
          if (pin) await api.unpinFile(pin.id);
          await loadPins();
          say('Unpinned');
          break;
        }
        case 'rename':
          setRenaming(entry.path);
          return;
      }
    } catch (e) {
      setError((e as Error).message);
    }
    focusRow(entry.path);
  };

  /** Renames in place; the tree, the open file and the address follow the new name. */
  const submitRename = async (entry: TreeEntry, name: string) => {
    setRenaming(null);
    if (name === entry.name) return focusRow(entry.path);
    setError(null);
    try {
      const { path: next } = await api.renameProjectFile(projectId, entry.path, name);
      const old = entry.path;
      setFolders((prev) => {
        const kept = new Map<string, FolderListing>();
        for (const [key, listing] of prev) {
          // The renamed folder's cached listings are stale; its parent is read again below.
          if (key !== old && !key.startsWith(`${old}/`) && key !== parentOf(old))
            kept.set(key, listing);
        }
        return kept;
      });
      setExpanded((prev) => new Set([...prev].map((p) => remapPath(p, old, next))));
      setFocused(next);
      if (openFile && remapPath(openFile, old, next) !== openFile)
        setParams((q) => ({ ...Object.fromEntries(q), file: remapPath(openFile, old, next) }), {
          replace: true,
        });
      await load(parentOf(old));
      for (const p of expanded) {
        if (p === old || p.startsWith(`${old}/`)) void load(remapPath(p, old, next));
      }
      say(`Renamed to ${name}`);
      focusRow(next);
    } catch (e) {
      setError((e as Error).message);
      focusRow(entry.path);
    }
  };

  const openMenuFor = (path: string, x: number, y: number) => {
    setFocused(path);
    setMenu({ path, x, y });
  };

  // Roving focus: the focused row is the one tab stop; arrow keys move it (WAI-ARIA tree).
  useEffect(() => {
    if (!focused) return;
    // Compared, not put in a selector: file names can hold any character.
    const el = [...(treeRef.current?.querySelectorAll<HTMLElement>('[data-path]') ?? [])].find(
      (row) => row.dataset.path === focused,
    );
    if (el && el !== document.activeElement && treeRef.current?.contains(document.activeElement))
      focusQuietly(el);
  }, [focused, rows]);

  const onKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    // Nothing focused yet: the first row is the tab stop, so keys act from there.
    const current = focused ?? rows[0]?.entry.path;
    const index = rows.findIndex((r) => r.entry.path === current);
    const row = rows[index];
    const move = (i: number) => {
      const target = rows[Math.max(0, Math.min(rows.length - 1, i))];
      if (target) setFocused(target.entry.path);
    };
    // Alt+P pins the row to this project, Alt+Shift+P to every project (toggling), as VS Code's
    // own keyboard-first tree does for its commands. Alt keeps it out of type-ahead.
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'p' && row) {
      const state = pinStateOf(row.entry.path);
      const all = e.shiftKey;
      void run(
        all
          ? state.all
            ? 'unpin-all'
            : 'pin-all'
          : state.project
            ? 'unpin-project'
            : 'pin-project',
        row.entry,
      );
      e.preventDefault();
      return;
    }
    switch (e.key) {
      case 'ArrowDown':
        move(index + 1);
        break;
      case 'ArrowUp':
        move(index - 1);
        break;
      case 'Home':
        move(0);
        break;
      case 'End':
        move(rows.length - 1);
        break;
      case 'ArrowRight':
        if (row?.entry.kind === 'dir') {
          if (!expanded.has(row.entry.path)) toggle(row.entry, true);
          else move(index + 1);
        }
        break;
      case 'ArrowLeft':
        if (row?.entry.kind === 'dir' && expanded.has(row.entry.path)) toggle(row.entry, false);
        else if (row) setFocused(parentOf(row.entry.path) || row.entry.path);
        break;
      case 'Enter':
      case ' ':
        if (row) select(row.entry);
        break;
      case 'F2':
        if (row) setRenaming(row.entry.path);
        break;
      case 'ContextMenu':
      case 'F10': {
        if (e.key === 'F10' && !e.shiftKey) return;
        const el = [...e.currentTarget.querySelectorAll<HTMLElement>('[data-path]')].find(
          (item) => item.dataset.path === row?.entry.path,
        );
        const box = el?.getBoundingClientRect();
        if (row && box) openMenuFor(row.entry.path, box.left + 24, box.bottom);
        break;
      }
      default: {
        // Type-ahead, as in VS Code: letters typed quickly jump to the next visible row whose name
        // starts with them (a repeated letter cycles). Never inside the rename box.
        if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return;
        if ((e.target as HTMLElement).closest('input, textarea')) return;
        const now = e.timeStamp;
        const typed = typeahead.current;
        typed.text = now - typed.at > 700 ? e.key.toLowerCase() : typed.text + e.key.toLowerCase();
        typed.at = now;
        const cycling = typed.text.length > 1 && [...typed.text].every((c) => c === typed.text[0]);
        const needle = cycling ? typed.text[0]! : typed.text;
        const from = cycling || typed.text.length === 1 ? index + 1 : index;
        const order = [...rows.slice(from), ...rows.slice(0, from)];
        const hit = order.find((r) => r.entry.name.toLowerCase().startsWith(needle));
        if (hit) setFocused(hit.entry.path);
        break;
      }
    }
    e.preventDefault();
  };

  const refresh = () => {
    setError(null);
    for (const path of expanded) void load(path);
  };

  // Desktop, a folder open: the tree and the folder previewer fill the screen from where they start
  // and each scrolls on its own, so the path and filters stay in view (Finder, VS Code). Measured,
  // because the project header above can change height (a long path, a banner).
  const paneRef = useRef<HTMLDivElement>(null);
  const [paneHeight, setPaneHeight] = useState(0);
  useEffect(() => {
    const el = paneRef.current;
    const scroller = el?.closest<HTMLElement>('.app-main');
    if (!el || !scroller) return;
    const measure = () => {
      const top =
        el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      const bottom = parseFloat(getComputedStyle(scroller).paddingBottom) || 0;
      // A few px short of the bottom: rounding must never leave the page a sliver of scroll.
      setPaneHeight(
        Math.max(320, Math.floor(scroller.clientHeight - top - Math.max(bottom, 12) - 6)),
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const header = el.closest('main')?.firstElementChild;
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    if (header && header !== el) observer.observe(header);
    return () => observer.disconnect();
  }, []);

  const root = folders.get('');
  return (
    <div
      ref={paneRef}
      className={`project-files${openFile || openDir !== null ? ' has-file' : ''}${
        // The project root is a folder view too: one layout from Project to any subfolder, no jump.
        !openFile ? ' is-folder' : ''
      }`}
      style={paneHeight ? ({ '--files-pane-h': `${paneHeight}px` } as CSSProperties) : undefined}
    >
      <section className="panel files-tree-panel" aria-label="Files">
        <div className="files-toolbar">
          <input
            type="search"
            className="input files-filter"
            placeholder="Filter files…"
            aria-label="Filter files in open folders"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <button
            type="button"
            className="btn"
            onClick={refresh}
            title="Read the open folders again"
            aria-label="Refresh"
          >
            <span className="files-tool-icon" aria-hidden="true">
              <RefreshIcon size={15} />
            </span>
            <span className="files-tool-text">Refresh</span>
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => setExpanded(new Set(['']))}
            title="Collapse all folders"
            aria-label="Collapse"
          >
            <svg
              className="files-tool-icon"
              viewBox="0 0 16 16"
              width="15"
              height="15"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M4 7l4-4 4 4M4 13l4-4 4 4" />
            </svg>
            <span className="files-tool-text">Collapse</span>
          </button>
        </div>
        {error && <div className="error-banner">{error}</div>}
        {pins.length > 0 && (
          <section className="files-pins" aria-label="Pinned">
            <button
              type="button"
              className="files-pins-head"
              aria-expanded={pinsOpen}
              onClick={togglePins}
            >
              <span className={`files-chevron${pinsOpen ? ' is-open' : ''}`} aria-hidden="true">
                <ChevronIcon size={12} />
              </span>
              Pinned <span className="faint num">{pins.length}</span>
            </button>
            {pinsOpen && (
              <ul className="files-pin-list">
                {pins.map((pin) => {
                  const name = pin.path.split('/').pop() ?? pin.path;
                  return (
                    <li key={pin.id} className={`files-pin${pin.kind ? '' : ' is-missing'}`}>
                      <button
                        type="button"
                        className="files-pin-open"
                        onClick={() => void openPin(pin)}
                        title={pin.kind ? pin.path : `${pin.path} (not in this project)`}
                      >
                        <span className="files-icon" aria-hidden="true">
                          <FileTypeIcon
                            spec={iconFor({ name, kind: pin.kind === 'dir' ? 'dir' : 'file' })}
                            size={16}
                          />
                        </span>
                        <span className="files-name">{name}</span>
                        {pin.path !== name && (
                          <span className="faint files-meta files-pin-path">{pin.path}</span>
                        )}
                        {pin.scope === 'all' && <span className="files-pin-badge">All</span>}
                        {!pin.kind && <span className="faint files-meta">missing</span>}
                      </button>
                      <button
                        type="button"
                        className="files-more"
                        aria-label={`Actions for pinned ${name}`}
                        aria-haspopup="menu"
                        onClick={(e) => {
                          const box = e.currentTarget.getBoundingClientRect();
                          setPinMenu({ id: pin.id, x: box.right - 8, y: box.bottom });
                        }}
                      >
                        <MoreIcon size={14} />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}
        {notice && (
          <p className="faint files-notice" role="status">
            {notice}
          </p>
        )}
        {!root ? (
          <div className="skeleton" style={{ height: 160 }} />
        ) : rows.length === 0 ? (
          <p className="faint files-empty">
            {filter ? 'No matches in the open folders.' : 'This folder is empty.'}
          </p>
        ) : (
          <ul
            className="files-tree"
            role="tree"
            aria-label="Project files"
            ref={treeRef}
            onKeyDown={onKeyDown}
          >
            {rows.map(({ entry, level }) => {
              const isOpen = entry.kind === 'dir' && expanded.has(entry.path);
              const isCurrent = entry.path === (openFile ?? openDir);
              const tabStop = (focused ?? rows[0]?.entry.path) === entry.path;
              return (
                <li
                  key={entry.path}
                  role="treeitem"
                  data-path={entry.path}
                  aria-level={level}
                  aria-expanded={entry.kind === 'dir' ? isOpen : undefined}
                  aria-selected={isCurrent}
                  tabIndex={tabStop ? 0 : -1}
                  className={`files-row${entry.ignored ? ' is-ignored' : ''}${isCurrent ? ' is-current' : ''}`}
                  // The indent step is CSS (--depth), so touch screens can widen it.
                  style={{ '--depth': level - 1 } as CSSProperties}
                  onClick={() => select(entry)}
                  onFocus={() => setFocused(entry.path)}
                  onContextMenu={(e: MouseEvent) => {
                    e.preventDefault();
                    openMenuFor(entry.path, e.clientX, e.clientY);
                  }}
                  title={entry.ignored ? `${entry.path} (ignored by git)` : entry.path}
                >
                  <span
                    className={`files-chevron${isOpen ? ' is-open' : ''}`}
                    aria-hidden="true"
                    // A wide target on its own: on touch the caret toggles, the name opens.
                    onClick={(e) => {
                      if (entry.kind !== 'dir') return;
                      e.stopPropagation();
                      setFocused(entry.path);
                      toggle(entry);
                    }}
                  >
                    {entry.kind === 'dir' && <ChevronIcon size={12} />}
                  </span>
                  <span className="files-icon" aria-hidden="true">
                    <FileTypeIcon spec={iconFor(entry, isOpen)} size={16} />
                  </span>
                  {renaming === entry.path ? (
                    <RenameField
                      name={entry.name}
                      onSubmit={(name) => void submitRename(entry, name)}
                      onCancel={() => {
                        setRenaming(null);
                        focusRow(entry.path);
                      }}
                    />
                  ) : (
                    <span className="files-name">{entry.name}</span>
                  )}
                  {entry.symlink && <span className="faint files-meta">link</span>}
                  {entry.kind === 'file' && entry.size !== null && (
                    <span className="faint files-meta num">{formatBytes(entry.size)}</span>
                  )}
                  <button
                    type="button"
                    className="files-more"
                    tabIndex={-1}
                    aria-label={`Actions for ${entry.name}`}
                    aria-haspopup="menu"
                    onClick={(e) => {
                      e.stopPropagation();
                      const box = e.currentTarget.getBoundingClientRect();
                      openMenuFor(entry.path, box.right - 8, box.bottom);
                    }}
                  >
                    <MoreIcon size={14} />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {[...folders.values()].some((f) => f.truncated) && (
          <p className="faint files-empty">
            Some folders have more entries than shown (5,000 max).
          </p>
        )}
      </section>
      {launcher && (
        <ConfirmDelete
          hideTrigger
          open
          tone="primary"
          icon={null}
          label={`Run ${launcher.name}`}
          heading={`Run ${launcher.name} in terminal?`}
          message={`Runs ${launcher.path} on this computer, with its containing folder as the working directory.`}
          confirmLabel="Run in terminal"
          onDismiss={() => {
            focusRow(launcher.path);
            setLauncher(null);
          }}
          onConfirm={async () => {
            try {
              await api.openProjectFile(projectId, launcher.path, 'run');
              say(`Launched ${launcher.name}`);
            } catch (error) {
              setError((error as Error).message);
            }
          }}
        />
      )}
      {pinMenu &&
        pins.find((p) => p.id === pinMenu.id) &&
        (() => {
          const pin = pins.find((p) => p.id === pinMenu.id)!;
          const sameScope = pins.filter((p) => p.scope === pin.scope);
          const at = sameScope.findIndex((p) => p.id === pin.id);
          return (
            <ContextMenu
              label={`Actions for pinned ${pin.path}`}
              x={pinMenu.x}
              y={pinMenu.y}
              items={[
                { command: 'open', label: pin.kind === 'dir' ? 'Show in tree' : 'Open in preview' },
                { command: 'up', label: 'Move up', disabled: at <= 0, divider: true },
                { command: 'down', label: 'Move down', disabled: at >= sameScope.length - 1 },
                { command: 'unpin', label: 'Unpin', divider: true },
              ]}
              onClose={() => setPinMenu(null)}
              onPick={(command) => {
                setPinMenu(null);
                if (command === 'open') void openPin(pin);
                else if (command === 'up' || command === 'down') void movePin(pin, command);
                else
                  void api
                    .unpinFile(pin.id)
                    .then(loadPins)
                    .catch((e: Error) => setError(e.message));
              }}
            />
          );
        })()}
      {menu && entryAt(menu.path) && (
        <ContextMenu
          label={`Actions for ${entryAt(menu.path)!.name}`}
          x={menu.x}
          y={menu.y}
          items={fileMenuItems(entryAt(menu.path)!, expanded.has(menu.path), pinStateOf(menu.path))}
          onClose={() => {
            setMenu(null);
            focusRow(menu.path);
          }}
          onPick={(command) => {
            const entry = entryAt(menu.path)!;
            setMenu(null);
            void run(command, entry);
          }}
        />
      )}
      <section className="panel files-preview-panel" aria-label="Preview">
        {openFile ? (
          <FileView
            projectId={projectId}
            path={openFile}
            onOpenFile={openFromPreview}
            onOpenDir={goDir}
            onClose={() =>
              setParams((p) => {
                const next = Object.fromEntries(p);
                delete next.file;
                return next;
              })
            }
          />
        ) : (
          // Nothing chosen yet: the whole project, so the tab opens on something useful.
          <FolderView
            projectId={projectId}
            dir={openDir ?? ''}
            onOpenFile={(path) =>
              // From a folder's contents: the folder stays in the address, so Back returns to it.
              setParams((p) => ({ ...Object.fromEntries(p), tab: 'files', file: path }))
            }
            onOpenDir={goDir}
            renderFile={(item, openFile) => (
              <LightboxFile projectId={projectId} item={item} onOpenFile={openFile} />
            )}
            onClose={() =>
              setParams((p) => {
                const next = Object.fromEntries(p);
                delete next.dir;
                return next;
              })
            }
          />
        )}
      </section>
    </div>
  );
}

/**
 * The name field of a row being renamed (VS Code style): the name without its extension is
 * selected, Enter renames, Escape cancels, and leaving the field cancels too, so a rename only
 * happens on purpose. Keys stay in the field instead of moving through the tree.
 */
function RenameField({
  name,
  onSubmit,
  onCancel,
}: {
  name: string;
  onSubmit: (name: string) => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    const input = ref.current;
    if (!input) return;
    input.focus();
    const dot = name.lastIndexOf('.');
    input.setSelectionRange(0, dot > 0 ? dot : name.length);
  }, [name]);
  const finish = (submit: boolean) => {
    if (done.current) return;
    done.current = true;
    if (submit) onSubmit(ref.current?.value ?? name);
    else onCancel();
  };
  return (
    <input
      ref={ref}
      className="input files-rename"
      defaultValue={name}
      aria-label={`New name for ${name}`}
      spellCheck={false}
      autoComplete="off"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          finish(true);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          finish(false);
        }
      }}
      onBlur={() => finish(false)}
    />
  );
}

function FileView({
  projectId,
  path,
  onClose,
  onOpenFile,
  onOpenDir,
}: {
  projectId: number;
  path: string;
  onClose: () => void;
  onOpenFile: (path: string) => void;
  onOpenDir: (path: string) => void;
}) {
  // The file on screen stays until the next one has arrived (no blank pane, no skeleton flash),
  // dimmed a little meanwhile; the header already names the new file.
  const [shown, setShown] = useState<{ path: string; preview: FilePreview } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rendered, setRendered] = useState(RENDERED.has(extOf(path)));
  const [copied, setCopied] = useState(false);
  const preview = shown?.preview ?? null;
  const shownPath = shown?.path ?? path;
  const ext = extOf(shownPath);
  const loading = shown !== null && shown.path !== path && !error;

  useEffect(() => {
    let current = true;
    api.projectFile(projectId, path).then(
      (next) => {
        if (!current) return;
        setError(null);
        setShown({ path, preview: next });
        setRendered(RENDERED.has(extOf(path)));
      },
      (e: Error) => current && setError(e.message),
    );
    return () => {
      current = false;
    };
  }, [projectId, path]);

  const crumbs = path.split('/');
  return (
    <div className="files-view" aria-busy={loading}>
      <div className="files-view-head">
        <button type="button" className="btn btn-sm files-back" onClick={onClose}>
          ← Files
        </button>
        {/* Each folder in the path opens that folder, as the folder view's path does (PM-647). */}
        <nav className="files-crumbs truncate" aria-label="File path" title={path}>
          <button type="button" className="fv-crumb" onClick={() => onOpenDir('')}>
            Project
          </button>
          {crumbs.map((c, i) => {
            const dir = crumbs.slice(0, i + 1).join('/');
            return (
              <span key={dir}>
                <span className="faint"> / </span>
                {i === crumbs.length - 1 ? (
                  <b aria-current="page">{c}</b>
                ) : (
                  <button type="button" className="fv-crumb" onClick={() => onOpenDir(dir)}>
                    {c}
                  </button>
                )}
              </span>
            );
          })}
        </nav>
        {preview && (
          <span className="faint files-meta num">
            {formatBytes(preview.size)} · {formatRelative(preview.mtime)}
          </span>
        )}
        <span className="actions">
          {preview?.kind === 'html' && (
            <a className="btn btn-sm" href={api.projectRawUrl(projectId, shownPath)} download>
              Download source
            </a>
          )}
          {preview?.kind === 'text' && RENDERED.has(ext) && (
            <span className="session-view-switch" role="group" aria-label="View">
              <button type="button" aria-pressed={rendered} onClick={() => setRendered(true)}>
                Preview
              </button>
              <button type="button" aria-pressed={!rendered} onClick={() => setRendered(false)}>
                Source
              </button>
            </span>
          )}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              void navigator.clipboard?.writeText(path).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              });
            }}
          >
            {copied ? 'Copied' : 'Copy path'}
          </button>
        </span>
      </div>
      {error ? (
        <div className="error-banner">{error}</div>
      ) : !preview ? (
        <div className="skeleton" style={{ height: 240 }} />
      ) : (
        <FileBody
          projectId={projectId}
          path={shownPath}
          preview={preview}
          rendered={rendered}
          loading={loading}
          onOpenFile={onOpenFile}
        />
      )}
    </div>
  );
}

/** A file's preview by kind: shared by the file view and the lightbox (PM-652). */
function FileBody({
  projectId,
  path,
  preview,
  rendered,
  loading,
  onOpenFile,
}: {
  projectId: number;
  path: string;
  preview: FilePreview;
  rendered: boolean;
  loading: boolean;
  onOpenFile: (path: string) => void;
}) {
  const ext = extOf(path);
  return preview.kind === 'html' ? (
    <RenderedFrame
      projectId={projectId}
      path={path}
      source={preview.content}
      markdown={false}
      onOpenFile={onOpenFile}
      loading={loading}
    />
  ) : preview.kind === 'image' ? (
    <div className={`files-image${loading ? ' is-loading' : ''}`}>
      <img src={api.projectRawUrl(projectId, path)} alt={path} />
    </div>
  ) : preview.kind === 'video' || preview.kind === 'audio' ? (
    <MediaPreview
      key={`${projectId}:${path}`}
      projectId={projectId}
      path={path}
      kind={preview.kind}
      size={preview.size}
    />
  ) : preview.kind === 'binary' ? (
    <p className="faint files-empty">Binary file: no preview.</p>
  ) : preview.kind === 'too-large' ? (
    <p className="faint files-empty">
      Too large to preview ({formatBytes(preview.size)};{' '}
      {formatBytes(preview.maxBytes ?? 2 * 1024 * 1024)} max).
    </p>
  ) : preview.kind !== 'text' ? null : rendered && RENDERED.has(ext) ? (
    <RenderedFrame
      projectId={projectId}
      path={path}
      source={preview.content}
      markdown={ext !== 'html' && ext !== 'htm'}
      onOpenFile={onOpenFile}
      loading={loading}
    />
  ) : (
    <div className={loading ? 'files-stale' : undefined}>
      <SourceView content={preview.content} />
    </div>
  );
}

/**
 * One file in the folder lightbox (PM-652). Video and audio go straight to the player from what
 * the folder listing already knows (no extra request); other kinds read their preview once, and
 * markdown and HTML show rendered.
 */
export function LightboxFile({
  projectId,
  item,
  onOpenFile,
}: {
  projectId: number;
  item: FolderItem;
  onOpenFile: (path: string) => void;
}) {
  const media = mediaKind(item.name);
  const [state, setState] = useState<{ path: string; preview?: FilePreview; error?: string }>({
    path: item.path,
  });
  useEffect(() => {
    if (media) return;
    let current = true;
    api.projectFile(projectId, item.path).then(
      (preview) => current && setState({ path: item.path, preview }),
      (e: Error) => current && setState({ path: item.path, error: e.message }),
    );
    return () => {
      current = false;
    };
  }, [projectId, item.path, media]);
  if (media)
    return (
      <MediaPreview
        key={`${projectId}:${item.path}`}
        projectId={projectId}
        path={item.path}
        kind={media}
        size={item.size ?? 0}
      />
    );
  if (state.path !== item.path || (!state.preview && !state.error))
    return <div className="skeleton" style={{ height: 240 }} />;
  if (state.error) return <div className="error-banner">{state.error}</div>;
  return (
    <FileBody
      projectId={projectId}
      path={item.path}
      preview={state.preview!}
      rendered
      loading={false}
      onOpenFile={onOpenFile}
    />
  );
}

function SourceView({ content }: { content: string }) {
  const lines = content.split(/\r?\n/);
  const shown = lines.length > MAX_LINES ? lines.slice(0, MAX_LINES) : lines;
  return (
    <>
      {lines.length > MAX_LINES && (
        <p className="faint files-empty">
          Showing the first {MAX_LINES.toLocaleString()} of {lines.length.toLocaleString()} lines.
        </p>
      )}
      <pre className="files-source" tabIndex={0} aria-label="File contents">
        {shown.map((line, i) => (
          <div key={i} className="files-line">
            <span className="files-ln" aria-hidden="true">
              {i + 1}
            </span>
            <code>{line || ' '}</code>
          </div>
        ))}
      </pre>
    </>
  );
}

/** The app's resolved theme ("light" / "dark"), following switches so a frame can redraw. */
// An external store rather than state plus an effect: React reads the theme again once it has
// subscribed, so a switch between the first render and the subscription is not missed.
const readTheme = () => document.documentElement.dataset.theme ?? 'light';
const subscribeTheme = (onChange: () => void) => {
  window.addEventListener(THEME_EVENT, onChange);
  return () => window.removeEventListener(THEME_EVENT, onChange);
};
function useDocumentTheme(): string {
  return useSyncExternalStore(subscribeTheme, readTheme);
}

/**
 * Markdown (rendered) or an HTML file, in a frame that can't run scripts or reach this app
 * (sandbox without scripts or same-origin, plus a CSP). Relative images and styles load from
 * the project; links open in a new tab.
 */
export function RenderedFrame({
  projectId,
  path,
  source,
  markdown,
  onOpenFile,
  loading = false,
  inline = false,
}: {
  projectId: number;
  path: string;
  source: string;
  markdown: boolean;
  /** A link in the page to another project file: open it in place, like a click in the tree. */
  onOpenFile: (path: string) => void;
  /** The next file is being fetched: this one stays, dimmed. */
  loading?: boolean;
  /** Sized to its content on every screen, for short text inside another panel (PM-1112). */
  inline?: boolean;
}) {
  const theme = useDocumentTheme();
  const doc = useMemo(() => {
    const nonce = newNonce();
    const dir = parentOf(path);
    const rawBase = `${location.origin}/api/projects/${projectId}/raw?path=`;
    const css = getComputedStyle(document.documentElement);
    const color = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
    // A frame's scrollbar is the page's own, so it stayed light inside the dark app. In dark,
    // only the scrollbar follows the app (an HTML file keeps its own colours otherwise), like
    // the Preview browser's framed pages.
    const scrollbar =
      theme === 'dark'
        ? `<style>html{scrollbar-color:${color('--border-strong', '#3d3d39')} ${color('--surface', '#1a1a19')}}</style>`
        : '';
    const head = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; img-src ${location.origin} https: data:; style-src 'unsafe-inline' ${location.origin}; font-src ${location.origin} data:"><base target="_blank">${scrollbar}`;
    const pageBase = `${location.origin}/projects/${projectId}`;
    if (!markdown)
      return buildFrameDocument(rewriteRelative(source, rawBase, dir, pageBase), head, nonce);
    const body = marked.parse(source, { async: false, gfm: true }) as string;
    // Rendered Markdown wears the app's colours throughout, so its form controls match too.
    const style = `<style>
      html{color-scheme:${theme === 'dark' ? 'dark' : 'light'}}
      body{font:14px/1.6 system-ui,sans-serif;max-width:860px;margin:0 auto;padding:16px 20px;color:${color('--text', '#222')};background:${color('--surface', '#fff')}}
      a{color:${color('--accent', '#3b5bdb')}} img{max-width:100%}
      pre,code{font-family:ui-monospace,Consolas,monospace;font-size:12.5px;background:${color('--surface-2', '#f4f4f4')};border-radius:4px}
      pre{padding:10px;overflow:auto} code{padding:1px 4px} pre code{padding:0}
      table{border-collapse:collapse} th,td{border:1px solid ${color('--border', '#ddd')};padding:4px 8px}
      blockquote{margin:0;padding-left:12px;border-left:3px solid ${color('--border', '#ddd')};color:${color('--text-2', '#555')}}
      h1,h2{border-bottom:1px solid ${color('--border', '#ddd')};padding-bottom:4px}
    </style>`;
    return buildFrameDocument(
      `<!doctype html><html><head></head><body>${rewriteRelative(body, rawBase, dir, pageBase)}</body></html>`,
      `${head}${style}`,
      nonce,
    );
  }, [projectId, path, source, markdown, theme]);

  // Two stacked frames, swapped when the new page has loaded. A frame that is reloaded in place
  // blanks (white, in the dark app) for a moment; this way the old page stays up until the new
  // one is painted, then they trade places. Setting state while rendering is React's pattern for
  // state derived from props.
  const [slots, setSlots] = useState<[string, string]>(() => [doc, '']);
  const [active, setActive] = useState<0 | 1>(0);
  const [waiting, setWaiting] = useState<0 | 1 | null>(null);
  if (slots[active] === doc) {
    if (waiting !== null) setWaiting(null);
  } else if (waiting === null || slots[waiting] !== doc) {
    const next: 0 | 1 = active === 0 ? 1 : 0;
    setSlots((prev) => (next === 0 ? [doc, prev[1]] : [prev[0], doc]));
    setWaiting(next);
  }
  const activeSlot = useRef<0 | 1>(0);
  useEffect(() => {
    activeSlot.current = active;
  }, [active]);
  // A frame that never reports a load (blocked, very slow) must not leave the old page up for good.
  useEffect(() => {
    if (waiting === null) return;
    const timer = setTimeout(() => {
      setActive(waiting);
      setWaiting(null);
    }, FRAME_SWAP_MS);
    return () => clearTimeout(timer);
  }, [waiting]);
  const frameRefs = [useRef<HTMLIFrameElement>(null), useRef<HTMLIFrameElement>(null)];
  // Which slot a message comes from, or null for a stranger. Only the visible frame may ask to
  // open a file, and only with a path string (re-checked by the caller). The frame's origin is
  // opaque, so the source window is the identity check. Either slot may report its content
  // height; the app only uses it on phones (see below).
  const slotOf = (source: unknown): 0 | 1 | null => {
    if (source !== null && source !== undefined) {
      if (source === frameRefs[0]?.current?.contentWindow) return 0;
      if (source === frameRefs[1]?.current?.contentWindow) return 1;
    }
    return null;
  };
  useEffect(() => {
    const onMessage = (event: globalThis.MessageEvent) => {
      const slot = slotOf(event.source);
      if (slot === null) return;
      const data = event.data as { pmFile?: unknown; pmHeight?: unknown } | null;
      if (data && typeof data.pmFile === 'string') {
        if (slot !== activeSlot.current) return;
        onOpenFile(data.pmFile);
        return;
      }
      if (data && typeof data.pmHeight === 'number' && isFinite(data.pmHeight)) {
        // Phones size the frame to its content and let the page scroll; the desktop frame keeps
        // its measured height and scrolls inside, so the report is ignored there.
        if (!inline && (!window.matchMedia || !window.matchMedia(MOBILE_PREVIEW_QUERY).matches))
          return;
        const frame = frameRefs[slot]?.current;
        if (!frame || data.pmHeight <= 0 || data.pmHeight > 20000) return;
        frame.style.height = `${String(Math.round(data.pmHeight))}px`;
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
    // The refs are stable objects.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onOpenFile, inline]);

  // Crossing to a phone asks the frames to report their content height again (their CSS height
  // becomes content-driven there); crossing back to desktop clears the inline height so the
  // measured CSS height applies again.
  useEffect(() => {
    if (!window.matchMedia || inline) return;
    const query = window.matchMedia(MOBILE_PREVIEW_QUERY);
    const onChange = () => {
      for (const ref of frameRefs) {
        const frame = ref.current;
        if (!frame) continue;
        if (query.matches) frame.contentWindow?.postMessage({ pmMeasure: true }, '*');
        else frame.style.height = '';
      }
    };
    if (typeof query.addEventListener === 'function') query.addEventListener('change', onChange);
    else query.addListener(onChange);
    return () => {
      if (typeof query.removeEventListener === 'function')
        query.removeEventListener('change', onChange);
      else query.removeListener(onChange);
    };
    // The refs are stable objects.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className={`files-frames${loading ? ' is-loading' : ''}${inline ? ' is-inline' : ''}`}>
      {([0, 1] as const).map((slot) =>
        slots[slot] ? (
          <iframe
            key={slot}
            ref={frameRefs[slot]}
            className={`files-frame${slot === active ? '' : ' is-behind'}`}
            title={slot === active ? `Preview of ${path}` : undefined}
            aria-hidden={slot === active ? undefined : true}
            tabIndex={slot === active ? 0 : -1}
            // allow-scripts is only for the one nonce'd click script (the CSP blocks every other
            // script, and the markup has them stripped); there is no allow-same-origin, so the page
            // has no access to this app. Top navigation on a click stays as the fallback if the
            // script cannot run.
            sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation"
            referrerPolicy="no-referrer"
            srcDoc={slots[slot]}
            onLoad={() => {
              if (slot === waiting) {
                setActive(slot);
                setWaiting(null);
              }
            }}
          />
        ) : null,
      )}
    </div>
  );
}

/** A path relative to a project folder, with "." and ".." resolved (null if it leaves). */
export function joinPath(dir: string, rel: string): string | null {
  const out = dir ? dir.split('/') : [];
  for (const part of rel.split(/[?#]/)[0]!.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!out.length) return null;
      out.pop();
    } else out.push(decodeURIComponent(part));
  }
  return out.join('/');
}

/** Relative images and stylesheets load the project's own files (other links stay as written). */
/**
 * Where a link inside a previewed page should go. A relative link (or one starting with "/", which
 * like GitHub means the project's root) names another file of this project, so it becomes this app's
 * own address for that file: left as written, the browser resolved it against the app's page and
 * landed on /projects/<name>. Web addresses, mail links and in-page "#" links are left alone
 * (null); a path that would leave the project becomes an inert "#"; a folder opens the Files tab.
 */
function resolveProjectLink(
  url: string,
  dir: string,
): { target: string | null; folder: boolean } | null {
  const value = url.trim();
  if (
    !value ||
    value.startsWith('#') ||
    value.startsWith('//') ||
    /^[a-z][a-z0-9+.-]*:/i.test(value)
  )
    return null;
  const path = value.split(/[?#]/)[0]!;
  const target = path.startsWith('/') ? joinPath('', path.slice(1)) : joinPath(dir, path);
  return { target, folder: target === '' || path.endsWith('/') };
}

export function projectLinkHref(url: string, dir: string, pageBase: string): string | null {
  const link = resolveProjectLink(url, dir);
  if (!link) return null;
  if (link.target === null) return '#';
  if (link.folder) return `${pageBase}?tab=files`;
  return `${pageBase}?tab=files&file=${encodeURIComponent(link.target)}`;
}

export function rewriteRelative(
  html: string,
  rawBase: string,
  dir: string,
  pageBase?: string,
): string {
  const asset = (url: string) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|#|\/)/i.test(url)) return url;
    const target = joinPath(dir, url);
    return target === null ? url : `${rawBase}${encodeURIComponent(target)}`;
  };
  // <picture>/<img srcset>: "url 2x, url 640w" candidates (a README's light/dark images).
  const withSrcset = html.replace(/\bsrcset="([^"]+)"/gi, (_m, set: string) => {
    const candidates = set.split(',').map((candidate) => {
      const [url = '', ...descriptor] = candidate.trim().split(/\s+/);
      return [asset(url), ...descriptor].join(' ');
    });
    return `srcset="${candidates.join(', ')}"`;
  });
  // Links to other files of the project open that file in the Files tab, in this same tab: the
  // anchor targets the top window, which the frame may only do on a click (sandbox
  // allow-top-navigation-by-user-activation; the frame runs no scripts, so nothing else can
  // navigate). An inert link stays in the frame; web and mail links keep the base's new-tab target.
  const withLinks = pageBase
    ? withSrcset.replace(/<a\b[^>]*>/gi, (tag) => {
        const found = /\shref="([^"]*)"/i.exec(tag);
        const href = found ? projectLinkHref(found[1]!, dir, pageBase) : null;
        if (href === null) return tag;
        const link = resolveProjectLink(found![1]!, dir);
        // data-pm-file lets the frame's click handler ask the app to switch files in place.
        const file =
          link && link.target && !link.folder ? ` data-pm-file="${escapeAttr(link.target)}"` : '';
        const base = tag
          .replace(/\shref="[^"]*"/i, ` href="${href}"`)
          .replace(/\starget="[^"]*"/i, '')
          .replace(/\sdata-pm-file="[^"]*"/i, '')
          .replace(/\/?>$/, '');
        return `${base} target="${href === '#' ? '_self' : '_top'}"${file}>`;
      })
    : withSrcset;
  return withLinks.replace(
    /\b(src|href)="(?![a-z][a-z0-9+.-]*:|#|\/\/|\/)([^"]+)"/gi,
    (match, attr: string, url: string) => {
      const isAsset = attr.toLowerCase() === 'src' || /\.css$/i.test(url.split(/[?#]/)[0]!);
      const target = isAsset ? joinPath(dir, url) : null;
      return target === null ? match : `${attr}="${rawBase}${encodeURIComponent(target)}"`;
    },
  );
}

/** The longest the old page waits for the new one to report that it has loaded. */
const FRAME_SWAP_MS = 1500;

/** Below this width the preview frame is sized to its content (see the height report above). */
const MOBILE_PREVIEW_QUERY = '(max-width: 768px)';

const escapeAttr = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * The frame's one script. It runs because it carries the page's nonce; every other script is
 * removed below and blocked by the CSP. On a plain left click on a link to another project file it
 * asks the app to open that file in place (no page load); modified clicks keep their normal
 * behaviour. It sends only a path string, which the app re-validates.
 *
 * It also reports the page's own height, so phones can size the frame to its content and let the
 * page scroll instead of trapping the page in a fixed box: the app ignores the report on desktop,
 * where the frame keeps its measured height. Phones ask again after a breakpoint change.
 */
const FRAME_SCRIPT = `document.addEventListener('click',function(e){
if(e.defaultPrevented||e.button!==0||e.ctrlKey||e.metaKey||e.shiftKey||e.altKey)return;
var a=e.target&&e.target.closest?e.target.closest('a[data-pm-file]'):null;
if(!a)return;
e.preventDefault();
parent.postMessage({pmFile:a.getAttribute('data-pm-file')},'*');
});
(function(){
var scheduled=false;
function measure(){scheduled=false;var h=document.documentElement;var b=document.body;var v=Math.max(h?h.scrollHeight:0,h?h.offsetHeight:0,b?b.scrollHeight:0);if(isFinite(v)&&v>0)parent.postMessage({pmHeight:Math.round(v)},'*');}
function schedule(){if(scheduled)return;scheduled=true;if(window.requestAnimationFrame)window.requestAnimationFrame(measure);else setTimeout(measure,0);}
window.addEventListener('load',schedule);
if(document.fonts&&document.fonts.ready){try{document.fonts.ready.then(schedule);}catch(err2){}}
window.addEventListener('resize',schedule);
window.addEventListener('message',function(e){if(e.data&&e.data.pmMeasure)schedule();});
if(window.ResizeObserver){try{var ro=new ResizeObserver(schedule);ro.observe(document.documentElement);if(document.body)ro.observe(document.body);}catch(err){}}
schedule();
})();`;

/**
 * Turns previewed markup into the frame's document. The markup is parsed (an inert document,
 * nothing runs or loads), every script, inline event handler and javascript: address is removed,
 * the policy and base come first in the head, and the one click script is added last. Done on the
 * parsed tree rather than with patterns, so odd markup (a script before the head, a missing head)
 * cannot slip past the policy. Defence in depth: the sandbox has no same-origin, and the CSP only
 * allows the script carrying this render's nonce.
 */
export function buildFrameDocument(markup: string, headMarkup: string, nonce: string): string {
  const doc = new DOMParser().parseFromString(markup, 'text/html');
  doc.querySelectorAll('script').forEach((el) => el.remove());
  doc.querySelectorAll('*').forEach((el) => {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on')) el.removeAttribute(attr.name);
      else if (
        (name === 'href' || name === 'src' || name === 'action' || name === 'formaction') &&
        /^\s*(?:javascript|vbscript):/i.test(attr.value)
      )
        el.removeAttribute(attr.name);
    }
  });
  const holder = doc.createElement('template');
  holder.innerHTML = headMarkup;
  doc.head.prepend(holder.content);
  const script = doc.createElement('script');
  script.setAttribute('nonce', nonce);
  script.textContent = FRAME_SCRIPT;
  doc.body.append(script);
  return `<!doctype html>${doc.documentElement.outerHTML}`;
}

const newNonce = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID().replace(/-/g, '')
    : `${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;

/**
 * Video and audio previews read so download managers leave them alone (PM-597): the bytes come
 * opaquely and play from a blob (see lib/opaqueMedia.ts). Small files load at once; larger ones
 * wait for Load preview, with progress and Cancel, or can be streamed directly on request.
 * Phones and tablets stream directly from the start: they have no download managers to avoid.
 */
function MediaPreview({
  projectId,
  path,
  kind,
  size,
}: {
  projectId: number;
  path: string;
  kind: 'video' | 'audio';
  size: number;
}) {
  const [failed, setFailed] = useState(false);
  // 'wait': large file, nothing read yet. 'stream': the direct stream, chosen by the owner or
  // used from the start on phones and tablets, where no download manager can take it over.
  const [mode, setMode] = useState<'wait' | 'load' | 'stream'>(() =>
    !downloadManagersPossible() ? 'stream' : size <= AUTO_LOAD_BYTES ? 'load' : 'wait',
  );
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  const src = api.projectMediaUrl(projectId, path);
  useEffect(() => {
    if (mode !== 'load') return;
    const controller = new AbortController();
    let created: string | null = null;
    loadOpaqueMedia(projectId, path, { signal: controller.signal, onProgress: setLoaded })
      .then((blob) => {
        created = URL.createObjectURL(blob);
        setBlobUrl(created);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setProblem(error instanceof Error ? error.message : 'The file could not be read.');
      });
    return () => {
      controller.abort();
      if (created) URL.revokeObjectURL(created);
    };
  }, [mode, projectId, path]);
  const playable = mode === 'stream' ? src : blobUrl;
  const fileName = path.slice(path.lastIndexOf('/') + 1);
  // Saves the copy the player already holds when there is one, so the file is not sent twice;
  // otherwise the direct file (a download manager taking that one over is what a download wants).
  const download = (
    <a
      className="files-media-download"
      href={blobUrl ?? src}
      download={fileName}
      title={`Download ${fileName}`}
      aria-label={`Download ${fileName}`}
    >
      <DownloadIcon size={16} />
    </a>
  );
  if (!playable)
    return (
      <div
        className="files-media files-media-pending"
        role="group"
        aria-label="Media preview preparation"
      >
        <div className="files-media-heading">
          <strong>
            {problem
              ? 'Preview unavailable'
              : mode === 'load'
                ? 'Loading preview'
                : `${kind === 'video' ? 'Video' : 'Audio'} preview`}
          </strong>
          <span className="files-media-size">{formatBytes(size)}</span>
        </div>
        {problem ? (
          <div className="error-banner">{problem}</div>
        ) : mode === 'load' ? (
          <>
            <div className="files-media-progress-label" role="status" aria-live="off">
              <span>
                {formatBytes(loaded)} of {formatBytes(size)}
              </span>
              {size > 0 && <span>{Math.min(100, Math.round((loaded / size) * 100))}%</span>}
            </div>
            <progress
              max={size || undefined}
              value={loaded}
              aria-label={`Loading ${kind} preview`}
            />
            <div className="files-media-actions">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setLoaded(0);
                  setMode('wait');
                }}
              >
                Cancel
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="files-media-description">
              Load the full file before playback, or stream it to start sooner.
            </p>
            <span className="files-media-actions">
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => setMode('load')}
              >
                Load preview
              </button>
              <button
                type="button"
                className="btn btn-sm"
                title="Plays while it loads; a download manager such as IDM may take it over"
                onClick={() => setMode('stream')}
              >
                Stream instead
              </button>
              <a className="btn btn-sm" href={src} download={fileName}>
                <DownloadIcon size={14} /> Download
              </a>
            </span>
          </>
        )}
      </div>
    );
  return (
    <div className={`files-media files-media-${kind}`}>
      {download}
      {kind === 'video' ? (
        <video
          controls
          controlsList="nodownload"
          playsInline
          preload="metadata"
          poster={api.projectVideoThumbUrl(projectId, path)}
          src={playable}
          aria-label={`Video preview: ${path}`}
          onError={() => setFailed(true)}
        />
      ) : (
        <audio
          controls
          controlsList="nodownload"
          preload="metadata"
          src={playable}
          aria-label={`Audio preview: ${path}`}
          onError={() => setFailed(true)}
        />
      )}
      {failed && (
        <div className="error-banner">
          This browser could not play this format.{' '}
          <a href={src} download>
            Download the file
          </a>{' '}
          to play it on your device.
        </div>
      )}
    </div>
  );
}
