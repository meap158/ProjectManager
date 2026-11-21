#!/usr/bin/env node
// Owner Pages (owner pages standard, goal 2): the pages the owner reads, built from the project's
// own data into a local folder (ProjectManager: the git-ignored `References/owner-pages/`).
//
//   node scripts/owner-pages.mjs           write index.html, owner-desk.html and roadmap.html
//   node scripts/owner-pages.mjs --init    write an empty owner-desk.json and a starter config
//   node scripts/owner-pages.mjs --check   validate the data and the page sizes, write nothing
//
// Every project's pages read the same way: a hub with a "Needs you now" strip, the Owner desk
// grouped by urgency with Completed folded, and a Roadmap summary. Each project keeps its own
// look through `owner-pages.config.json` in its root (name, colours, fonts, extra pages).
//
// Portable: no dependencies. Copy this file and `owner-pages-static.mjs` into a project's
// `scripts/` folder, add a config, and run it. The desk lists work only a person can do:
// accounts, credentials, approvals, real-device checks and decisions. Generated HTML is never
// edited by hand; the agent edits the data and rebuilds. The pages are UTF-8 (declared in every
// page and written as UTF-8), work opened straight from the filesystem, and need no server.
// A `code` span in ROADMAP.md renders as code on the roadmap page.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  COMPLETED_SHOWN,
  PRIORITIES,
  STATUSES,
  esc,
  isOpen,
  linkify,
  nextAction,
  normalise,
  renderDeskBody,
  summary,
} from './owner-pages-static.mjs';

export { STATUSES, PRIORITIES, isOpen, linkify, summary };

/** A page is trimmed or split above this size (about 200 KB), so it opens quickly on a phone. */
export const PAGE_LIMIT = 200 * 1024;

// ---- the data ---------------------------------------------------------------------------------

/** UTF-8 read as Windows-1252 leaves marks like these ("â€”", "Â·") in the text. */
const BROKEN_TEXT = /\u00e2\u20ac|\u00c2[\u00a0-\u00bf]|\u00c3[\u0080-\u00bf]/;

const TEXT_FIELDS = ['title', 'why', 'accept', 'agent', 'deps', 'links', 'evidence', 'category'];

/** Problems with the desk data, as readable lines (empty when it is fine). */
export function validateDesk(data) {
  const problems = [];
  if (!data || typeof data !== 'object' || !Array.isArray(data.tasks))
    return ['The file must be an object with a "tasks" array'];
  const seen = new Set();
  data.tasks.forEach((task, i) => {
    const at = `Task ${i + 1}${task?.id ? ` (${task.id})` : ''}`;
    for (const key of ['id', 'title', 'category', 'priority', 'status', 'why', 'accept'])
      if (typeof task?.[key] !== 'string' || !task[key].trim())
        problems.push(`${at}: "${key}" is missing`);
    if (task?.id && seen.has(task.id)) problems.push(`${at}: the id is used twice`);
    seen.add(task?.id);
    if (task?.status && !normalise(task.status, STATUSES))
      problems.push(`${at}: status must be one of ${STATUSES.join(', ')}`);
    if (task?.priority && !normalise(task.priority, PRIORITIES))
      problems.push(`${at}: priority must be one of ${PRIORITIES.join(', ')}`);
    if (!Array.isArray(task?.steps) || task.steps.some((s) => typeof s !== 'string'))
      problems.push(`${at}: "steps" must be a list of text`);
    if (normalise(task?.status, STATUSES) === 'Completed' && !String(task.evidence ?? '').trim())
      problems.push(`${at}: a Completed task needs "evidence" (what showed it was done)`);
    const text = [...TEXT_FIELDS.map((k) => task?.[k]), ...(task?.steps ?? [])].join('\n');
    if (BROKEN_TEXT.test(text))
      problems.push(
        `${at}: the text has broken characters (UTF-8 read as Windows-1252); save the data file as UTF-8`,
      );
  });
  return problems;
}

/** The tasks with their status and priority in the canonical form, and steps always a list. */
export function cleanTasks(data) {
  return data.tasks.map((t) => ({
    ...t,
    status: normalise(t.status, STATUSES) ?? t.status,
    priority: normalise(t.priority, PRIORITIES) ?? t.priority,
    steps: t.steps ?? [],
  }));
}

// ---- the config: a project's own look and extra pages -----------------------------------------

/** ProjectManager's tokens (client/src/styles.css, DESIGN.md): what a project gets by default. */
export const DEFAULT_DESIGN = {
  fontSans: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
  fontMono: "ui-monospace, 'Cascadia Code', 'SF Mono', Menlo, Consolas, monospace",
  light: {
    bg: '#e9e8e3',
    surface: '#f3f2ee',
    'surface-2': '#eae9e4',
    'surface-hover': '#e3e2dc',
    border: '#d8d6cf',
    'border-strong': '#c4c2ba',
    text: '#0b0b0b',
    'text-2': '#4d4c49',
    'text-3': '#66655f',
    accent: '#1f64b8',
    'accent-text': '#ffffff',
    'accent-soft': '#dde8f7',
    danger: '#b82f2f',
    'danger-soft': '#f5e1e0',
    good: '#0b7a0b',
    'on-danger': '#ffffff',
    'on-good': '#ffffff',
    warn: '#8a5a00',
  },
  dark: {
    bg: '#121211',
    surface: '#1a1a19',
    'surface-2': '#232321',
    'surface-hover': '#2a2a28',
    border: '#2e2e2b',
    'border-strong': '#3d3d39',
    text: '#e4e3dd',
    'text-2': '#a8a79f',
    'text-3': '#8f8e86',
    accent: '#7fa8e0',
    'accent-text': '#10161f',
    'accent-soft': '#1d2633',
    danger: '#e0807c',
    'danger-soft': '#3a1d1d',
    good: '#3fbf3f',
    'on-danger': '#1a0a0a',
    'on-good': '#0b1a0b',
    warn: '#d9a032',
  },
};

const COLOUR = /^(#[0-9a-fA-F]{3,8}|(rgb|hsl|oklch|color-mix)a?\([-\w\s%.,/#()]*\))$/;
const FONT = /^[\w\s,'"-]{1,200}$/;
const SLUG = /^[a-z0-9._-]{1,60}$/i;

/** Problems with a project's config (empty when it is fine). Colours and fonts become CSS. */
export function validateConfig(config) {
  if (config === null || typeof config !== 'object' || Array.isArray(config))
    return ['owner-pages.config.json must be an object'];
  const problems = [];
  if (
    config.project !== undefined &&
    (typeof config.project !== 'string' || !config.project.trim())
  )
    problems.push('"project" must be the project name');
  for (const mode of ['light', 'dark'])
    for (const [name, value] of Object.entries(config.design?.[mode] ?? {})) {
      if (!/^[a-z0-9-]{1,30}$/.test(name))
        problems.push(`design.${mode}: "${name}" is not a token name`);
      else if (typeof value !== 'string' || !COLOUR.test(value.trim()))
        problems.push(`design.${mode}.${name}: "${value}" is not a colour`);
    }
  for (const key of ['fontSans', 'fontMono'])
    if (config.design?.[key] !== undefined && !FONT.test(String(config.design[key])))
      problems.push(`design.${key} has characters a font list does not use`);
  if (config.ticksKey !== undefined && !SLUG.test(String(config.ticksKey)))
    problems.push('"ticksKey" must be a short plain key, for example pm.owner-desk.ticks');
  (config.pages ?? []).forEach((page, i) => {
    if (!page?.file || !page?.title) problems.push(`pages[${i}] needs a "file" and a "title"`);
    else if (/^\s*(javascript|data|vbscript):/i.test(page.file))
      problems.push(`pages[${i}]: "${page.file}" is not a page address`);
  });
  return problems;
}

/** The config merged over the defaults. A missing file is fine: the defaults apply. */
export function loadConfig(rootDir) {
  const file = join(rootDir, 'owner-pages.config.json');
  const base = {
    project: 'Project',
    purpose: 'What this project needs from you, in one place.',
    nextLabel: 'Next',
    outDir: join('References', 'owner-pages'),
    dataFile: 'owner-desk.json',
    localOnly: true,
    notBuilt: 'QA scorecard and Feature parity are not built for this project.',
    pages: [],
  };
  if (!existsSync(file)) return { config: { ...base, design: DEFAULT_DESIGN }, problems: [] };
  let given;
  try {
    given = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    return {
      config: { ...base, design: DEFAULT_DESIGN },
      problems: [`owner-pages.config.json is not valid JSON: ${error.message}`],
    };
  }
  const problems = validateConfig(given);
  const design = {
    fontSans: given.design?.fontSans ?? DEFAULT_DESIGN.fontSans,
    fontMono: given.design?.fontMono ?? DEFAULT_DESIGN.fontMono,
    light: { ...DEFAULT_DESIGN.light, ...(given.design?.light ?? {}) },
    dark: { ...DEFAULT_DESIGN.dark, ...(given.design?.dark ?? {}) },
  };
  return { config: { ...base, ...given, design }, problems };
}

// ---- the shared shell: one stylesheet, a project's tokens, three themes -----------------------

const tokenBlock = (tokens) =>
  Object.entries(tokens)
    .map(([k, v]) => `--${k}: ${v.trim()};`)
    .join(' ');

function tokensCss(design) {
  const dark = tokenBlock(design.dark);
  return `
:root { color-scheme: light dark; --font-sans: ${design.fontSans}; --font-mono: ${design.fontMono};
  ${tokenBlock(design.light)} --focus: var(--accent); --radius-sm: 4px; --radius: 8px; --radius-lg: 12px;
  --shadow: 0 1px 2px rgb(0 0 0 / 0.05), 0 1px 3px rgb(0 0 0 / 0.06); }
:root[data-theme='light'] { color-scheme: light; }
@media (prefers-color-scheme: dark) { :root:not([data-theme='light']) { color-scheme: dark; ${dark} } }
:root[data-theme='dark'] { color-scheme: dark; ${dark} }`;
}

const SHELL_CSS = `
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; scroll-padding-top: 68px; }
html, body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.55 var(--font-sans); }
a { color: var(--accent); text-underline-offset: 2px; }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.skip { position: absolute; left: 8px; top: -60px; display: inline-flex; align-items: center; min-height: 44px; padding: 0 14px; background: var(--accent); color: var(--accent-text); border-radius: var(--radius-sm); z-index: 10; }
.skip:focus { top: 8px; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.topbar { position: sticky; top: 0; z-index: 5; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px;
  padding: 6px 16px; background: var(--surface); border-bottom: 1px solid var(--border); }
.brand { display: inline-flex; align-items: center; min-height: 44px; color: var(--text); font-weight: 650; text-decoration: none; margin-right: 4px; }
.topbar nav { display: flex; flex: 1; flex-wrap: wrap; gap: 2px; min-width: 0; }
.topbar nav a, .btn { display: inline-flex; align-items: center; min-height: 44px; padding: 0 12px; border-radius: 999px;
  color: var(--text-2); text-decoration: none; font-weight: 550; }
.topbar nav a[aria-current='page'] { background: var(--accent-soft); color: var(--text); }
.topbar nav a:hover { background: var(--surface-hover); }
.btn { font: inherit; font-weight: 550; border: 1px solid var(--border-strong); border-radius: var(--radius-sm); background: var(--surface); cursor: pointer; }
.btn:hover { background: var(--surface-hover); }
button, select, input { font: inherit; color: var(--text); }
main { max-width: 920px; margin: 0 auto; padding: 24px 16px 40px; }
h1 { margin: 0 0 4px; font-size: 26px; line-height: 1.2; letter-spacing: -0.01em; }
h2 { margin: 28px 0 8px; font-size: 18px; }
.lede, .note, .empty, footer { color: var(--text-2); }
.note { font-size: 13.5px; max-width: 70ch; }
footer { max-width: 920px; margin: 0 auto; padding: 0 16px 40px; font-size: 12.5px; }
.tiles { display: flex; flex-wrap: wrap; gap: 10px; margin: 16px 0 8px; }
.tile { min-width: 110px; padding: 8px 16px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); color: var(--text-2); }
.tile b { display: block; color: var(--text); font-size: 24px; line-height: 1.2; }
.strip { margin: 16px 0; padding: 14px 16px; border: 1px solid var(--border-strong); border-left: 4px solid var(--accent); border-radius: var(--radius); background: var(--surface); }
.strip.alert { border-left-color: var(--danger); background: var(--danger-soft); }
.strip h2 { margin: 0 0 4px; font-size: 16px; }
.strip p { margin: 4px 0; }
.next { margin: 4px 0 12px; }
.filters { display: flex; flex-wrap: wrap; gap: 10px; align-items: end; margin: 12px 0; }
.filters label { display: grid; gap: 2px; font-size: 12.5px; color: var(--text-3); }
.filters select, .filters input { min-height: 44px; padding: 0 10px; background: var(--surface); border: 1px solid var(--border-strong); border-radius: var(--radius-sm); }
.group { margin: 16px 0; }
.group > summary { display: flex; align-items: center; gap: 8px; min-height: 44px; padding: 0 4px; cursor: pointer; font-size: 17px; font-weight: 650; }
.g-count { padding: 0 9px; border-radius: 999px; background: var(--surface-2); color: var(--text-2); font-size: 13px; font-weight: 600; }
.g-title { margin: 0; font-size: inherit; font-weight: inherit; }
.g-blocking > summary .g-title { color: var(--danger); }
.task { margin: 10px 0; padding: 12px 16px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow); }
.task.blocking { border-color: var(--danger); }
.task.ticked h3 { text-decoration: line-through; color: var(--text-3); }
.task-head { display: flex; align-items: flex-start; gap: 4px; }
.tick { display: inline-grid; place-items: center; flex: none; width: 44px; height: 44px; margin: -8px 0 -8px -12px; cursor: pointer; }
.tick input { width: 20px; height: 20px; accent-color: var(--accent); }
.task h3 { margin: 0; padding-top: 4px; font-size: 16px; line-height: 1.35; min-width: 0; overflow-wrap: anywhere; }
.task-id { color: var(--text-3); font-weight: 600; margin-right: 4px; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0 4px; }
.chip { display: inline-flex; gap: 4px; padding: 1px 10px; border-radius: 999px; background: var(--surface-2); color: var(--text-2); font-size: 12.5px; font-weight: 600; }
.chip.blk { background: var(--danger); color: var(--on-danger, #fff); }
.chip.st[data-st='Completed'] { background: var(--good); color: var(--on-good, #fff); }
.chip.st[data-st='Blocked'] { background: var(--danger-soft); color: var(--danger); }
.chip.st[data-st='In Progress'] { background: var(--accent-soft); color: var(--accent); }
.task dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 14px; margin: 8px 0 0; font-size: 14px; }
.task dt { color: var(--text-3); font-weight: 600; }
.task dd { margin: 0; overflow-wrap: anywhere; }
.task ol { margin: 0; padding-left: 20px; }
.evidence { padding: 2px 10px; border-left: 3px solid var(--good); background: var(--surface-2); border-radius: 0 var(--radius-sm) var(--radius-sm) 0; }
.empty { padding: 24px; text-align: center; border: 1px dashed var(--border-strong); border-radius: var(--radius); }
a.card { display: block; margin: 10px 0; padding: 14px 16px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); color: inherit; text-decoration: none; box-shadow: var(--shadow); }
a.card:hover { border-color: var(--border-strong); background: var(--surface-hover); }
a.card b { color: var(--accent); font-size: 16px; }
.sub { color: var(--text-2); font-size: 14px; }
.phase { margin: 8px 0; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); }
.phase > summary { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; min-height: 44px; padding: 6px 14px; cursor: pointer; font-weight: 600; }
.group > summary, .phase > summary { list-style: none; }
.group > summary::-webkit-details-marker, .phase > summary::-webkit-details-marker { display: none; }
.group > summary::before, .phase > summary::before { content: '\\25b8'; flex: none; width: 1em; color: var(--text-3); }
.group[open] > summary::before, .phase[open] > summary::before { content: '\\25be'; }
.phase-body { padding: 0 14px 12px; }
.phase-body dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 14px; margin: 0; }
.phase-body dt { color: var(--text-3); font-weight: 600; } .phase-body dd { margin: 0; }
.phase.current { border-color: var(--accent); }
code { font-family: var(--font-mono); font-size: 13px; padding: 1px 5px; background: var(--surface-2); border-radius: var(--radius-sm); }
@media (max-width: 560px) {
  html { scroll-padding-top: 124px; } main { padding-top: 16px; } .brand { flex: 1 1 0; } .topbar .btn { order: 2; } .topbar nav { order: 3; flex: 0 0 100%; flex-wrap: nowrap; overflow-x: auto; } .topbar nav a { padding: 0 10px; white-space: nowrap; } h1 { font-size: 22px; }
  .task dl, .phase-body dl { grid-template-columns: minmax(0, 1fr); gap: 0; } .task dt, .phase-body dt { margin-top: 8px; }
}
@media print { .topbar, .filters, .skip, .tick { display: none; } .group > * { break-inside: avoid; } }`;

/** The saved choice (light, dark or system) is applied before first paint, so nothing flashes. */
const THEME_BOOT = `try{var t=localStorage.getItem('owner-pages.theme');if(t==='light'||t==='dark')document.documentElement.dataset.theme=t}catch(e){}`;

const THEME_SCRIPT = `(function(){var b=document.getElementById('theme'),d=document.documentElement,K='owner-pages.theme',O=['system','light','dark'];
function cur(){var t;try{t=localStorage.getItem(K)}catch(e){}return t==='light'||t==='dark'?t:'system'}
function show(){var c=cur();b.textContent='Theme: '+c.charAt(0).toUpperCase()+c.slice(1);}
b.addEventListener('click',function(){var n=O[(O.indexOf(cur())+1)%3];try{if(n==='system')localStorage.removeItem(K);else localStorage.setItem(K,n)}catch(e){}
if(n==='system')d.removeAttribute('data-theme');else d.dataset.theme=n;show()});show()})();`;

function shell({ config, title, current, pages, body, script = '', stamp }) {
  const link = (href, label, key) =>
    `<a href="${esc(href)}"${current === key ? ' aria-current="page"' : ''}>${esc(label)}</a>`;
  const nav = [
    link('index.html', 'Hub', 'index'),
    link('owner-desk.html', 'Owner desk', 'desk'),
    link('roadmap.html', 'Roadmap', 'roadmap'),
    ...pages.map((p) => link(p.file, p.title, p.file)),
  ].join('');
  const where = config.localOnly ? ' Local only: do not publish this folder.' : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${esc(title)}</title>
<script>${THEME_BOOT}</script>
<style>${tokensCss(config.design)}${SHELL_CSS}</style>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="topbar"><a class="brand" href="index.html">${esc(config.project)}</a>
<nav aria-label="Owner pages">${nav}</nav>
<button class="btn" id="theme" type="button" aria-label="Choose the colour theme: light, dark or system">Theme</button></header>
<main id="main">${body}</main>
<footer>Generated ${esc(stamp)} by <code>owner-pages.mjs</code>.${where} Do not edit by hand: change the data and rebuild.</footer>
<script>${THEME_SCRIPT}</script>
${script}
</body>
</html>
`;
}

// ---- the hub ----------------------------------------------------------------------------------

/** The cards of the hub, in the standard's order; absent pages are named once in a line. */
export function renderHub({ config, tasks, roadmap, stamp }) {
  const counts = summary(tasks);
  const next = nextAction(tasks);
  const open = counts.pending + counts.blocked;
  const strip = `<section class="strip${counts.blocking ? ' alert' : ''}" aria-labelledby="needs">
<h2 id="needs">Needs you now</h2>
${
  open
    ? `<p><b>${counts.blocking}</b> blocking the agent, <b>${open}</b> open in all (${counts.pending} pending, ${counts.blocked} blocked).</p>` +
      (next
        ? `<p>Next: <a href="owner-desk.html#${esc(next.id)}">${esc(next.id)} · ${esc(next.title)}</a></p>`
        : '')
    : '<p>Nothing needs you right now.</p>'
}
</section>`;
  const card = (href, title, about) =>
    `<a class="card" href="${esc(href)}"><b>${esc(title)}</b><br><span class="sub">${esc(about)}</span></a>`;
  const byId = (id) => config.pages.find((p) => p.id === id);
  const fixed = [
    card(
      'owner-desk.html',
      'Owner desk',
      `Every action only you can take, with exact steps and what done looks like. ${counts.completed} of ${counts.total} done.`,
    ),
    card(
      'roadmap.html',
      'Roadmap',
      roadmap
        ? `${roadmap.done} of ${roadmap.phases.length} phases done${roadmap.draft ? '. Draft until you confirm it' : ''}.`
        : 'Vision, scope and phases (ROADMAP.md).',
    ),
  ];
  const optional = [
    byId('qa') &&
      card(byId('qa').file, byId('qa').title, byId('qa').about ?? 'How the offerings score.'),
    byId('parity') &&
      card(
        byId('parity').file,
        byId('parity').title,
        byId('parity').about ?? 'How the offerings compare.',
      ),
  ].filter(Boolean);
  const more = config.pages
    .filter((p) => p.id !== 'qa' && p.id !== 'parity')
    .map((p) => card(p.file, p.title, p.about ?? ''));
  const missing = !byId('qa') && !byId('parity');
  return shell({
    config,
    title: `${config.project} owner pages`,
    current: 'index',
    pages: config.pages,
    stamp,
    body: `<h1>${esc(config.project)} owner pages</h1>
<p class="lede">${esc(config.purpose)}</p>
${strip}
${fixed.join('')}${optional.join('')}
${missing ? `<p class="note">${esc(config.notBuilt)}</p>` : ''}
${more.length ? `<h2>More</h2>${more.join('')}` : ''}`,
  });
}

// ---- the roadmap ------------------------------------------------------------------------------

const cells = (line) =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());

/**
 * Draft only when the roadmap says so about itself: a heading with the word, a "Status: Draft"
 * style line, or a line that is just "Draft". A passing mention ("drafted from ...") does not count.
 */
export function isDraft(lines) {
  return lines.some(
    (line) =>
      /^#{1,3}\s.*\bdraft\b/i.test(line) ||
      /^[>*_\s-]*(status|state)[*_\s]*[:=-][*_\s]*draft\b/i.test(line) ||
      /^[>*_\s]*draft[*_\s.!]*$/i.test(line),
  );
}

/** The phases table and the vision out of ROADMAP.md (null when the file has no phase table). */
export function parseRoadmap(markdown) {
  const lines = markdown.replace(/^\uFEFF/, '').split(/\r?\n/);
  const section = (name) => {
    const start = lines.findIndex((l) => new RegExp(`^##\\s+${name}\\b`, 'i').test(l));
    if (start < 0) return [];
    const end = lines.findIndex((l, i) => i > start && /^##\s/.test(l));
    return lines.slice(start + 1, end < 0 ? undefined : end);
  };
  const vision = section('Vision')
    .join(' ')
    .replace(/\s+/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .trim();
  const table = section('Phases').filter((l) => l.trim().startsWith('|'));
  const head = isDraft(lines.slice(0, 40));
  const base = {
    title: (lines.find((l) => /^#\s/.test(l)) ?? '# Roadmap').replace(/^#\s+/, ''),
    vision,
    draft: head,
  };
  if (table.length < 3) return { ...base, phases: [], done: 0 };
  const header = cells(table[0]);
  // The status column is the one headed "Status" in any letter case (or "Status (...)"), else the last.
  const found = header.findIndex((h) => /^status\b/i.test(h));
  const statusAt = found >= 0 ? found : header.length - 1;
  const phases = table.slice(2).map((row) => {
    const values = cells(row);
    const fields = Object.fromEntries(header.map((h, i) => [h, values[i] ?? '']));
    const status = values[statusAt] ?? '';
    return {
      name: values[0] ?? '',
      fields,
      header,
      statusHeader: header[statusAt],
      status,
      done: /^done\b/i.test(status),
    };
  });
  return { ...base, phases, done: phases.filter((p) => p.done).length };
}

/** A roadmap status in the standard wording (leading word only): Done is Completed, In Progress is In progress. */
const STATUS_WORDS = [
  [/^done\b/i, 'Completed'],
  [/^complete\b/i, 'Completed'],
  [/^in progress\b/i, 'In progress'],
  [/^not started\b/i, 'Not started'],
  [/^not applicable\b/i, 'Not applicable'],
];
const standardStatus = (value) => {
  const text = String(value ?? '');
  for (const [pattern, word] of STATUS_WORDS)
    if (pattern.test(text)) return text.replace(pattern, word);
  return text;
};

/** Escaped, linked text with a Markdown `code` span shown as code (escaping comes first). */
const inline = (value) => linkify(value).replace(/`([^`]+)`/g, '<code>$1</code>');

export function renderRoadmap({ config, roadmap, stamp }) {
  const phases = roadmap?.phases ?? [];
  const currentIndex = phases.findIndex((p) => !p.done);
  const list = phases
    .map((p, i) => {
      const rows = p.header
        .slice(1)
        .filter((h) => h !== p.statusHeader && p.fields[h])
        .map((h) => `<dt>${esc(h)}</dt><dd>${inline(p.fields[h])}</dd>`)
        .join('');
      return (
        `<details class="phase${i === currentIndex ? ' current' : ''}"${i === currentIndex ? ' open' : ''}>` +
        `<summary><span>${inline(p.name)}</span><span class="chip"><span>${inline(standardStatus(p.status) || 'No status')}</span></span></summary>` +
        `<div class="phase-body"><dl>${rows}</dl></div></details>`
      );
    })
    .join('');
  return shell({
    config,
    title: `${config.project} roadmap`,
    current: 'roadmap',
    pages: config.pages,
    stamp,
    body: `<h1>Roadmap${roadmap?.draft ? ' <span class="chip">Draft</span>' : ''}</h1>
<p class="lede">${inline(roadmap?.vision || 'The plan and where it stands.')}</p>
<p class="note">${roadmap?.draft ? 'This roadmap is a draft until you confirm it. ' : ''}The full text is <a href="../../ROADMAP.md">ROADMAP.md</a> in the project root; this page is its summary.</p>
${
  phases.length
    ? `<div class="tiles"><div class="tile"><b>${roadmap.done} of ${phases.length}</b>Phases done</div></div><h2>Phases</h2>${list}`
    : '<p class="empty">ROADMAP.md has no phase table to summarise yet.</p>'
}`,
  });
}

// ---- the desk ---------------------------------------------------------------------------------

/** Filters, search and the owner's ticks on top of the finished HTML. Nothing depends on them. */
const DESK_SCRIPT = (ticksKey) => `<script>
(function () {
  var KEY = ${JSON.stringify(ticksKey)}, ticks = {};
  try { ticks = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { ticks = {}; }
  var tasks = [].slice.call(document.querySelectorAll('.task'));
  var ctl = function (id) { return document.getElementById(id); };
  var fs = ctl('fs'), fp = ctl('fp'), fc = ctl('fc'), q = ctl('q');
  function save() { try { localStorage.setItem(KEY, JSON.stringify(ticks)); } catch (e) {} }
  function apply() {
    var s = fs && fs.value, p = fp && fp.value, c = fc && fc.value, t = q ? q.value.trim().toLowerCase() : '';
    var shown = 0;
    tasks.forEach(function (el) {
      var ok = (!s || el.dataset.status === s) && (!p || el.dataset.priority === p) &&
        (!c || el.dataset.category === c) && (!t || el.dataset.text.indexOf(t) >= 0);
      el.hidden = !ok;
      if (ok) shown++;
      var done = !!ticks[el.dataset.id];
      el.classList.toggle('ticked', done);
      var box = el.querySelector('input[data-tick]'); if (box) box.checked = done;
    });
    [].slice.call(document.querySelectorAll('.group')).forEach(function (g) {
      var n = g.querySelectorAll('.task:not([hidden])').length, count = g.querySelector('.g-count');
      count.textContent = n === +count.dataset.total ? n : n + ' of ' + count.dataset.total;
      g.hidden = n === 0;
      if (n && (s || p || c || t)) g.open = true;
    });
    var none = ctl('none'); if (none) none.hidden = shown !== 0;
    var say = ctl('shown'); if (say) say.textContent = shown + ' of ' + tasks.length + ' tasks shown';
  }
  [fs, fp, fc].forEach(function (el) { if (el) el.addEventListener('change', apply); });
  if (q) q.addEventListener('input', apply);
  document.addEventListener('change', function (e) {
    var id = e.target && e.target.getAttribute && e.target.getAttribute('data-tick'); if (!id) return;
    if (e.target.checked) ticks[id] = true; else delete ticks[id];
    save(); apply();
  });
  // A link to one task opens the group that holds it.
  function reveal() {
    var el = location.hash && document.getElementById(decodeURIComponent(location.hash.slice(1)));
    var g = el && el.closest && el.closest('details'); if (g) g.open = true;
  }
  addEventListener('hashchange', reveal); reveal(); apply();
})();
</script>`;

export function renderDesk({ config, tasks, stamp }) {
  return shell({
    config,
    title: `${config.project} owner desk`,
    current: 'desk',
    pages: config.pages,
    stamp,
    body: `<h1>Owner desk</h1>
<p class="lede">Work only you can do: accounts, credentials, approvals, real-device checks and decisions.</p>
${renderDeskBody(tasks, { nextLabel: config.nextLabel, completedShown: config.completedShown ?? COMPLETED_SHOWN })}`,
    script: DESK_SCRIPT(
      config.ticksKey ??
        `owner-pages.ticks.${config.project.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
    ),
  });
}

// ---- command line -----------------------------------------------------------------------------

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

/**
 * The owner's own calendar day (YYYY-MM-DD), as the dates in the data are: the UTC day is
 * yesterday for the first hours of a morning east of Greenwich.
 */
export function localDay(now = new Date()) {
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

export function run(argv = process.argv.slice(2), rootDir = root, log = console.log) {
  const { config, problems: configProblems } = loadConfig(rootDir);
  if (configProblems.length) {
    log(
      `owner-pages.config.json has ${configProblems.length} problem(s):\n- ${configProblems.join('\n- ')}`,
    );
    return 1;
  }
  const outDir = join(rootDir, config.outDir);
  const dataFile = join(outDir, config.dataFile);
  if (argv.includes('--init')) {
    const starter = join(rootDir, 'owner-pages.config.json');
    if (!existsSync(starter))
      writeFileSync(
        starter,
        JSON.stringify({ project: config.project, pages: [] }, null, 2) + '\n',
        'utf8',
      );
    if (existsSync(dataFile)) return (log(`${dataFile} already exists; left as it is.`), 0);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      dataFile,
      JSON.stringify({ project: config.project, tasks: [] }, null, 2) + '\n',
      'utf8',
    );
    return (log(`Wrote an empty ${dataFile}`), 0);
  }
  if (!existsSync(dataFile)) {
    log(`No ${dataFile}. Run "node scripts/owner-pages.mjs --init" to start an empty desk.`);
    return 1;
  }
  let data;
  try {
    data = JSON.parse(readFileSync(dataFile, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    log(`${config.dataFile} is not valid JSON: ${error.message}`);
    return 1;
  }
  const roadmapFile = join(rootDir, 'ROADMAP.md');
  if (!existsSync(roadmapFile)) {
    log(
      'ROADMAP.md is missing from the project root. The roadmap is part of the owner pages (standard, PM-289).',
    );
    return 1;
  }
  const problems = validateDesk(data);
  if (problems.length) {
    log(`${config.dataFile} has ${problems.length} problem(s):\n- ${problems.join('\n- ')}`);
    return 1;
  }
  const tasks = cleanTasks(data);
  const counts = summary(tasks);
  const stamp = localDay();
  const roadmap = parseRoadmap(readFileSync(roadmapFile, 'utf8'));
  const pages = {
    'index.html': renderHub({ config, tasks, roadmap, stamp }),
    'owner-desk.html': renderDesk({ config, tasks, stamp }),
    'roadmap.html': renderRoadmap({ config, roadmap, stamp }),
  };
  const heavy = Object.entries(pages).filter(([, html]) => Buffer.byteLength(html) > PAGE_LIMIT);
  const sizes = Object.entries(pages)
    .map(([name, html]) => `${name} ${Math.round(Buffer.byteLength(html) / 1024)} KB`)
    .join(', ');
  if (argv.includes('--check')) {
    log(
      `${config.dataFile} is valid: ${counts.total} tasks, ${counts.pending} pending, ${counts.blocked} blocked, ${counts.completed} completed. Pages: ${sizes}.`,
    );
    if (heavy.length) {
      log(
        `Too large (over ${PAGE_LIMIT / 1024} KB): ${heavy.map(([n]) => n).join(', ')}. Shorten the text or close tasks.`,
      );
      return 1;
    }
    return 0;
  }
  mkdirSync(outDir, { recursive: true });
  for (const [name, html] of Object.entries(pages)) writeFileSync(join(outDir, name), html, 'utf8');
  if (heavy.length)
    log(`Warning: over ${PAGE_LIMIT / 1024} KB: ${heavy.map(([n]) => n).join(', ')}.`);
  log(
    `Wrote ${join(outDir, 'index.html')}, owner-desk.html and roadmap.html (${counts.total} tasks; ${sizes}).`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = run();
}
