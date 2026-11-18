#!/usr/bin/env node
// The Owner desk as plain HTML (owner pages standard, goal 2). `owner-pages.mjs` calls these
// renderers, so the desk is already in the file when it is opened: a viewer that does not run
// scripts (a preview pane, a sandboxed frame, a text export) shows every task, and the page's own
// script only adds filters, the owner's ticks and the theme on top.
//
// Portable on purpose: no dependencies, and no project names in here. About twenty projects hold a
// copy of this file beside `owner-pages.mjs`; each tells them apart through its own
// `owner-pages.config.json`.
//
//   node scripts/owner-pages-static.mjs <project folder> [<project folder> ...]
//
// rebuilds those projects' pages with their own generator (the static HTML is part of the build).
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// ---- text -------------------------------------------------------------------------------------

export const esc = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** Escaped text with http(s) addresses made into links (the only markup a field can carry). */
export const linkify = (value) =>
  esc(value).replace(
    /https?:\/\/[^\s<]+[^\s<.,;:)'"]/g,
    (url) => `<a href="${url}" target="_blank" rel="noreferrer noopener">${url}</a>`,
  );

// ---- vocabulary: the same words on every project's pages --------------------------------------

/** Data values (what the JSON holds) in the order they are listed. */
export const STATUSES = ['Not Started', 'In Progress', 'Blocked', 'Completed', 'Not Applicable'];
export const PRIORITIES = ['High', 'Medium', 'Low'];

/** What the pages show for each status. Colour is never the only signal: each has a mark too. */
export const STATUS_LABELS = {
  'Not Started': 'Not started',
  'In Progress': 'In progress',
  Blocked: 'Blocked',
  Completed: 'Completed',
  'Not Applicable': 'Not applicable',
};
const STATUS_MARKS = {
  'Not Started': '○',
  'In Progress': '◐',
  Blocked: '■',
  Completed: '✓',
  'Not Applicable': '–',
};

/** The canonical data value for a status or priority typed in any letter case, else null. */
export const normalise = (value, allowed) => {
  const wanted = String(value ?? '')
    .trim()
    .toLowerCase();
  return allowed.find((candidate) => candidate.toLowerCase() === wanted) ?? null;
};

const OPEN = new Set(['Not Started', 'In Progress', 'Blocked']);
export const isOpen = (task) => OPEN.has(task.status);

/** The groups of the desk, in this order. */
export const GROUP_TITLES = {
  blocking: 'Blocking now',
  next: 'Next',
  later: 'Later',
  completed: 'Completed',
  na: 'Not applicable',
};

// ---- grouping ---------------------------------------------------------------------------------

const byNewest = (a, b) =>
  String(b.updated ?? '').localeCompare(String(a.updated ?? '')) ||
  String(b.id).localeCompare(String(a.id));
const byPriority = (a, b) =>
  PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) ||
  String(a.id).localeCompare(String(b.id), undefined, { numeric: true });

/**
 * The desk's groups: "Blocking now" (open and blocking the agent), "Next" (the rest that matters),
 * "Later" (low priority), then "Completed" (newest first) and "Not applicable". A completed task
 * never sits in an open group, so old housekeeping cannot bury what needs the owner.
 */
export function groupTasks(tasks, { nextLabel = GROUP_TITLES.next } = {}) {
  const groups = [
    { key: 'blocking', title: GROUP_TITLES.blocking, tasks: [] },
    { key: 'next', title: nextLabel, tasks: [] },
    { key: 'later', title: GROUP_TITLES.later, tasks: [] },
    { key: 'completed', title: GROUP_TITLES.completed, tasks: [] },
    { key: 'na', title: GROUP_TITLES.na, tasks: [] },
  ];
  const into = (key, task) => groups.find((g) => g.key === key).tasks.push(task);
  for (const task of tasks) {
    if (task.status === 'Completed') into('completed', task);
    else if (task.status === 'Not Applicable') into('na', task);
    else if (task.blocking) into('blocking', task);
    else if (task.priority === 'Low') into('later', task);
    else into('next', task);
  }
  for (const group of groups)
    group.tasks.sort(group.key === 'completed' || group.key === 'na' ? byNewest : byPriority);
  return groups;
}

/** The first thing the owner should do: blocking work first, then by priority. */
export function nextAction(tasks) {
  return (
    groupTasks(tasks)
      .filter((g) => g.key === 'blocking' || g.key === 'next' || g.key === 'later')
      .flatMap((g) => g.tasks)[0] ?? null
  );
}

export function summary(tasks) {
  const count = (status) => tasks.filter((t) => t.status === status).length;
  return {
    pending: count('Not Started') + count('In Progress'),
    blocked: count('Blocked'),
    completed: count('Completed'),
    blocking: tasks.filter((t) => t.blocking && isOpen(t)).length,
    total: tasks.length,
  };
}

// ---- one task ---------------------------------------------------------------------------------

/** The task's fields, in the standard's fixed order and under its fixed labels. */
export function renderTask(task) {
  const open = isOpen(task);
  const blocking = task.blocking && open;
  // Empty fields are left out, and so are values that only say "nothing" (None, n/a, a dash).
  const EMPTY = /^\s*(none|n\/a|nil|nothing|-|–|—)\.?\s*$/i;
  const field = (label, value) =>
    value && !EMPTY.test(String(value)) ? `<dt>${label}</dt><dd>${linkify(value)}</dd>` : '';
  const steps = (task.steps ?? []).length
    ? `<dt>Steps</dt><dd><ol>${task.steps.map((s) => `<li>${linkify(s)}</li>`).join('')}</ol></dd>`
    : '';
  const dates = [
    task.created ? `Created ${esc(task.created)}` : '',
    task.updated ? `Updated ${esc(task.updated)}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const text = [task.id, task.title, task.why, ...(task.steps ?? [])].join(' ').toLowerCase();
  return (
    `<article class="task${blocking ? ' blocking' : ''}" id="${esc(task.id)}" data-id="${esc(task.id)}"` +
    ` data-status="${esc(task.status)}" data-priority="${esc(task.priority)}"` +
    ` data-category="${esc(task.category)}" data-text="${esc(text)}">` +
    `<header class="task-head"><label class="tick"><input type="checkbox" data-tick="${esc(task.id)}">` +
    `<span class="sr">I have done ${esc(task.id)}</span></label>` +
    `<h3><span class="task-id">${esc(task.id)}</span> ${esc(task.title)}</h3></header>` +
    `<p class="chips"><span class="chip st" data-st="${esc(task.status)}"><span aria-hidden="true">${STATUS_MARKS[task.status] ?? ''}</span> ${esc(STATUS_LABELS[task.status] ?? task.status)}</span>` +
    (blocking ? ' <span class="chip blk">Blocking the agent</span>' : '') +
    (task.priority ? ` <span class="chip">${esc(task.priority)} priority</span>` : '') +
    (task.category ? ` <span class="chip">${esc(task.category)}</span>` : '') +
    `</p><dl>` +
    field('Why it needs you', task.why) +
    steps +
    field('Done when', task.accept) +
    field('Agent continues with', task.agent) +
    field('Depends on', task.deps) +
    field('Links', task.links) +
    (task.evidence ? `<dt>Evidence</dt><dd class="evidence">${linkify(task.evidence)}</dd>` : '') +
    (dates ? `<dt>Dates</dt><dd>${dates}</dd>` : '') +
    `</dl></article>`
  );
}

// ---- the desk ---------------------------------------------------------------------------------

/** Completed tasks shown on the page; older ones stay in the data file (keeps the page small). */
export const COMPLETED_SHOWN = 40;
/** The desk is searchable once it is long enough to need it. */
export const SEARCH_FROM = 15;

const options = (values) =>
  values.map((v) => `<option value="${esc(v)}">${esc(STATUS_LABELS[v] ?? v)}</option>`).join('');

/**
 * The whole desk body: counters, the next action, the filters, and the groups. Completed and
 * not-applicable groups are folded; the others are open.
 */
export function renderDeskBody(tasks, { nextLabel, completedShown = COMPLETED_SHOWN } = {}) {
  const counts = summary(tasks);
  const next = nextAction(tasks);
  const tile = (n, label, cls = '') => `<div class="tile${cls}"><b>${n}</b>${label}</div>`;
  const distinct = (key, list) => {
    const found = [...new Set(tasks.map((t) => t[key]).filter(Boolean))];
    return list ? list.filter((v) => found.includes(v)) : found.sort();
  };
  const priorities = distinct('priority', PRIORITIES);
  const categories = distinct('category');
  const filters =
    `<div class="filters" role="search" aria-label="Filter tasks">` +
    `<label>Status <select id="fs"><option value="">All</option>${options(STATUSES)}</select></label>` +
    (priorities.length > 1
      ? `<label>Priority <select id="fp"><option value="">All</option>${options(priorities)}</select></label>`
      : '') +
    (categories.length > 1
      ? `<label>Category <select id="fc"><option value="">All</option>${options(categories)}</select></label>`
      : '') +
    (tasks.length > SEARCH_FROM
      ? `<label>Search <input id="q" type="search" placeholder="Title, steps or reason"></label>`
      : '') +
    `</div>`;
  const groups = groupTasks(tasks, nextLabel ? { nextLabel } : {})
    .filter((g) => g.tasks.length)
    .map((g) => {
      const folded = g.key === 'completed' || g.key === 'na';
      const shown = g.key === 'completed' ? g.tasks.slice(0, completedShown) : g.tasks;
      const omitted = g.tasks.length - shown.length;
      return (
        `<details class="group g-${g.key}" data-group="${g.key}"${folded ? '' : ' open'}>` +
        `<summary><h2 class="g-title">${esc(g.title)}</h2> <span class="g-count" data-total="${g.tasks.length}">${g.tasks.length}</span></summary>` +
        shown.map(renderTask).join('') +
        (omitted > 0
          ? `<p class="note">${omitted} older completed task${omitted === 1 ? '' : 's'} not shown here. They stay in the desk's data file.</p>`
          : '') +
        `</details>`
      );
    })
    .join('');
  return (
    `<div class="tiles" aria-label="Task counts">${tile(counts.pending, 'Pending')}${tile(counts.blocked, 'Blocked')}${tile(counts.completed, 'Completed')}</div>` +
    `<p class="next" id="next-action">${
      next
        ? `<b>Next open action:</b> <a href="#${esc(next.id)}">${esc(next.id)} · ${esc(next.title)}</a>`
        : '<b>Next open action:</b> none. Nothing needs you right now.'
    }</p>` +
    `<p class="note">Your ticks (“I have done this”) are kept in this browser only. Statuses come from the desk's data file, which the agent keeps up to date.</p>` +
    (tasks.length ? filters : '') +
    `<p class="sr" id="shown" role="status" aria-live="polite"></p>` +
    (tasks.length
      ? `<div id="list">${groups}</div><p class="empty" id="none" hidden>No tasks match these filters.</p>`
      : `<p class="empty">Nothing needs you right now. The agent adds a task here when it genuinely needs you: an account, a credential, an approval, a real-device check or a decision.</p>`)
  );
}

// ---- command line -----------------------------------------------------------------------------

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const folders = process.argv.slice(2);
  if (!folders.length)
    console.log('Usage: node scripts/owner-pages-static.mjs <project folder> ...');
  for (const folder of folders) {
    const generator = join(resolve(folder), 'scripts', 'owner-pages.mjs');
    if (!existsSync(generator)) {
      console.log(`${folder}: no scripts/owner-pages.mjs`);
      continue;
    }
    const { run } = await import(pathToFileURL(generator).href);
    process.exitCode = Math.max(process.exitCode ?? 0, run([], resolve(folder)));
  }
}
