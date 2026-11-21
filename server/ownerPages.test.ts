import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  isOpen,
  linkify,
  loadConfig,
  localDay,
  parseRoadmap,
  renderDesk,
  renderHub,
  renderRoadmap,
  run,
  summary,
  DEFAULT_DESIGN,
  validateConfig,
  validateDesk,
} from '../scripts/owner-pages.mjs';

// Owner Pages (PM-258): the Owner desk is built from owner-desk.json by a tracked generator.
// The data is local and may hold any text, so it must never become markup, and a bad file must
// be refused with a readable reason instead of writing a broken page.

const tmp = mkdtempSync(path.join(os.tmpdir(), 'pm-owner-pages-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const task = (patch: Record<string, unknown> = {}) => ({
  id: 'DT-001',
  title: 'Restart the server',
  category: 'Operations',
  priority: 'High',
  status: 'Not Started',
  why: 'Only the owner can pick a quiet moment.',
  steps: ['Restart through the launcher.'],
  accept: 'The new build is running.',
  created: '2026-10-25',
  updated: '2026-10-25',
  ...patch,
});

describe('validateDesk', () => {
  it('accepts a well-formed desk, and an empty one', () => {
    expect(validateDesk({ tasks: [task()] })).toEqual([]);
    expect(validateDesk({ tasks: [] })).toEqual([]);
  });

  it('says what is wrong, task by task', () => {
    const problems = validateDesk({
      tasks: [
        task({ id: 'DT-001' }),
        task({ id: 'DT-001', status: 'Done', priority: 'Urgent' }),
        task({ id: 'DT-003', title: '', steps: 'restart' }),
        task({ id: 'DT-004', status: 'Completed' }),
      ],
    });
    const text = problems.join('\n');
    expect(text).toMatch(/DT-001\): the id is used twice/);
    expect(text).toMatch(/status must be one of/);
    expect(text).toMatch(/priority must be one of/);
    expect(text).toMatch(/DT-003\): "title" is missing/);
    expect(text).toMatch(/DT-003\): "steps" must be a list/);
    // Completed is only believable with evidence (the standard's rule).
    expect(text).toMatch(/DT-004\): a Completed task needs "evidence"/);
    expect(validateDesk(null)).toHaveLength(1);
    expect(validateDesk({})).toHaveLength(1);
  });
});

describe('summary', () => {
  it('counts what waits on the owner and what blocks the agent', () => {
    const tasks = [
      task({ id: 'a', status: 'Not Started', blocking: true }),
      task({ id: 'b', status: 'In Progress' }),
      task({ id: 'c', status: 'Blocked', blocking: true }),
      task({ id: 'd', status: 'Completed', blocking: true, evidence: 'seen' }),
      task({ id: 'e', status: 'Not Applicable' }),
    ];
    expect(summary(tasks)).toEqual({ pending: 2, blocked: 1, completed: 1, blocking: 2, total: 5 });
    expect(tasks.filter(isOpen).map((t) => t.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('rendering', () => {
  const config = loadConfig(os.tmpdir()).config;
  const desk = (tasks: unknown[]) =>
    renderDesk({ config, tasks: tasks as never, stamp: '2026-11-17' });

  it('turns web addresses into links and nothing else into markup', () => {
    expect(linkify('See https://example.com/a?b=1&c=2.')).toBe(
      'See <a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noreferrer noopener">https://example.com/a?b=1&amp;c=2</a>.',
    );
    expect(linkify('<img src=x onerror=alert(1)> "quoted"')).toBe(
      '&lt;img src=x onerror=alert(1)&gt; &quot;quoted&quot;',
    );
  });

  it('writes task text as escaped HTML, so no task can add markup or a script', () => {
    const html = desk([task({ title: '</script><b>boom</b> $& $1', why: 'a </script> b' })]);
    expect(html).not.toContain('<b>boom</b>');
    expect(html).toContain('&lt;/script&gt;&lt;b&gt;boom');
    expect(html).toContain('$&amp; $1');
    // Theme boot, theme toggle and the desk script: three closers, none from the data.
    expect(html.match(/<\/script>/g)).toHaveLength(3);
  });

  it('declares UTF-8 and is self-contained, with both themes and a skip link', () => {
    const html = desk([task()]);
    expect(html).toContain('<meta charset="utf-8">');
    expect(html).toContain('Skip to content');
    expect(html).not.toMatch(/<link\b/);
    expect(html).toContain('--bg: #e9e8e3');
    expect(html).toContain("data-theme='dark'");
    expect(html).toContain('--bg: #121211');
    expect(html).toContain('owner-pages.ticks.');
  });

  it('groups the desk: blocking first, completed folded and newest first, none buried', () => {
    const html = desk([
      task({ id: 'DT-001', status: 'Completed', evidence: 'seen', updated: '2026-10-01' }),
      task({ id: 'DT-002', status: 'Completed', evidence: 'seen', updated: '2026-11-01' }),
      task({ id: 'DT-003', blocking: true }),
      task({ id: 'DT-004', priority: 'Low' }),
      task({ id: 'DT-005' }),
    ]);
    const order = [...html.matchAll(/data-group="(\w+)"/g)].map((m) => m[1]);
    expect(order).toEqual(['blocking', 'next', 'later', 'completed']);
    expect(html).toMatch(/data-group="completed">/); // no "open" attribute: folded
    expect(html).toMatch(/data-group="blocking" open>/);
    const done = html.slice(html.indexOf('data-group="completed"'));
    expect(done.indexOf('DT-002')).toBeLessThan(done.indexOf('DT-001'));
    expect(html).toContain('<b>Next open action:</b> <a href="#DT-003">');
  });

  it('uses the standard labels in the standard order, and leaves empty fields out', () => {
    const html = desk([
      task({
        agent: 'Carry on.',
        deps: 'DT-002',
        links: 'https://example.com/x',
        evidence: undefined,
      }),
    ]);
    const labels = [...html.matchAll(/<dt>([^<]+)<\/dt>/g)].map((m) => m[1]);
    expect(labels).toEqual([
      'Why it needs you',
      'Steps',
      'Done when',
      'Agent continues with',
      'Depends on',
      'Links',
      'Dates',
    ]);
    expect(html).toContain('Not started');
    expect(desk([task({ agent: undefined })])).not.toContain('Agent continues with');
    expect(desk([task({ deps: 'None' })])).not.toContain('Depends on');
    expect(desk([task({ deps: 'n/a.' })])).not.toContain('Depends on');
  });

  it('caps the completed tasks shown and says how many are left out', () => {
    const many = Array.from({ length: 45 }, (_, i) =>
      task({ id: `DT-${100 + i}`, status: 'Completed', evidence: 'seen' }),
    );
    expect(desk(many)).toContain('5 older completed tasks not shown');
  });

  it('shows search only on a long desk, and a hub strip for what needs the owner', () => {
    expect(desk([task()])).not.toContain('id="q"');
    const long = Array.from({ length: 16 }, (_, i) => task({ id: `DT-${i}`, title: `T${i}` }));
    expect(desk(long)).toContain('id="q"');
    const roadmap = parseRoadmap(
      `# Roadmap (Draft)

## Phases

| Phase | Delivers | Status |
| --- | --- | --- |
| 1. A | x | Done |
| 2. B | y | Not started |
`,
    );
    expect(roadmap.done).toBe(1);
    const hub = renderHub({
      config,
      tasks: [task({ blocking: true })] as never,
      roadmap,
      stamp: 'x',
    });
    expect(hub).toContain('Needs you now');
    expect(hub).toContain('1</b> blocking');
    expect(hub).toContain('1 of 2 phases done');
    expect(hub).toContain('are not built for this project');
    const page = renderRoadmap({ config, roadmap, stamp: 'x' });
    expect(page).toContain('Draft');
    expect(page.match(/<details class="phase[^"]*" open>/g)).toHaveLength(1);
  });

  it('refuses broken characters in the data, and bad colours in the config', () => {
    expect(validateDesk({ tasks: [task({ title: 'Stepframe â€” done' })] }).join()).toMatch(
      /broken characters/,
    );
    expect(
      validateConfig({ design: { light: { bg: 'red; } body { display:none' } } }).join(),
    ).toMatch(/not a colour/);
    expect(validateConfig({ design: { light: { bg: '#fff' } } })).toEqual([]);
  });
});

describe('chip contrast', () => {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
    return (hi + 0.05) / (lo + 0.05);
  };

  it('every chip pair passes AA (4.5:1) in light and dark with the default tokens', () => {
    for (const mode of ['light', 'dark'] as const) {
      const t = DEFAULT_DESIGN[mode] as Record<string, string>;
      const pairs: Array<[string, string, string]> = [
        ['Blocking the agent', t['on-danger']!, t.danger!],
        ['Completed', t['on-good']!, t.good!],
        ['Blocked', t.danger!, t['danger-soft']!],
        ['In progress', t.accent!, t['accent-soft']!],
        ['plain chip', t['text-2']!, t['surface-2']!],
      ];
      for (const [name, fg, bg] of pairs)
        expect(ratio(fg, bg), `${mode} ${name}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  const desk = (tasks: unknown[]) =>
    renderDesk({ config: loadConfig(os.tmpdir()).config, tasks: tasks as never, stamp: 'x' });

  it('marks a roadmap Draft only when it says so about itself', () => {
    const table = '\n## Phases\n\n| Phase | Status |\n| --- | --- |\n| 1. A | Done |\n';
    expect(parseRoadmap(`# Roadmap\n\nBuilt from a draft source note.\n${table}`).draft).toBe(
      false,
    );
    expect(parseRoadmap(`# Roadmap (Draft)\n${table}`).draft).toBe(true);
    expect(parseRoadmap(`# Roadmap\n\n**Status:** Draft\n${table}`).draft).toBe(true);
    expect(parseRoadmap(`# Roadmap\n\nDRAFT\n${table}`).draft).toBe(true);
    expect(parseRoadmap(`# Roadmap\n\nStatus: confirmed by the owner\n${table}`).draft).toBe(false);
  });

  it('finds the status column in any case and does not show it twice', () => {
    const md =
      '# Roadmap\n\n## Phases\n\n| Phase | Delivers | STATUS |\n| --- | --- | --- |\n| 1. A | x | Done |\n| 2. B | y | Not started |\n';
    const roadmap = parseRoadmap(md);
    expect(roadmap.done).toBe(1);
    expect(roadmap.phases[0]!.status).toBe('Done');
    const html = renderRoadmap({ config: loadConfig(os.tmpdir()).config, roadmap, stamp: 'x' });
    expect(html).toContain('<dt>Delivers</dt>');
    expect(html).not.toContain('<dt>STATUS</dt>');
    // No status header at all: the last column is the status.
    const last = parseRoadmap(
      '# R\n\n## Phases\n\n| Phase | Delivers | State |\n| --- | --- | --- |\n| 1. A | x | Done |\n',
    );
    expect(last.done).toBe(1);
  });

  it('renders backtick spans on the roadmap page as code, after escaping', () => {
    const md =
      '# R\n\n## Vision\n\nUse `npm run x` <b>now</b>.\n\n## Phases\n\n| Phase | Delivers | Status |\n| --- | --- | --- |\n| 1. A | Runs `node a.js` | Done (`ok`) |\n';
    const html = renderRoadmap({
      config: loadConfig(os.tmpdir()).config,
      roadmap: parseRoadmap(md),
      stamp: 'x',
    });
    expect(html).toContain('<code>npm run x</code>');
    expect(html).toContain('<dd>Runs <code>node a.js</code></dd>');
    expect(html).toContain('Completed (<code>ok</code>)');
    expect(html).toContain('&lt;b&gt;now&lt;/b&gt;');
    expect(html).not.toContain('`');
  });

  it('shows a chevron on folded groups and phases, turning when open', () => {
    const html = renderRoadmap({
      config: loadConfig(os.tmpdir()).config,
      roadmap: parseRoadmap(
        '# R\n\n## Phases\n\n| Phase | Status |\n| --- | --- |\n| 1 | Done |\n',
      ),
      stamp: 'x',
    });
    expect(html).toMatch(
      /\.group > summary::before, \.phase > summary::before \{ content: '\\25b8'/,
    );
    expect(html).toMatch(
      /\.group\[open\] > summary::before, \.phase\[open\] > summary::before \{ content: '\\25be'/,
    );
    expect(html).toContain('summary::-webkit-details-marker { display: none; }');
  });

  it('makes the focused skip link a 44 px target', () => {
    const html = renderDesk({
      config: loadConfig(os.tmpdir()).config,
      tasks: [] as never,
      stamp: 'x',
    });
    expect(html).toMatch(/\.skip \{[^}]*display: inline-flex[^}]*min-height: 44px/);
  });

  it('keeps a linked task below the sticky header', () => {
    const html = renderDesk({
      config: loadConfig(os.tmpdir()).config,
      tasks: [] as never,
      stamp: 'x',
    });
    expect(html).toContain('scroll-padding-top: 68px');
    expect(html).toMatch(/@media \(max-width: 560px\) \{\s*html \{ scroll-padding-top: 124px; \}/);
    // The phone header is two rows (name and theme, then a scrolling nav row), never a tall stack.
    expect(html).toContain(
      '.topbar nav { order: 3; flex: 0 0 100%; flex-wrap: nowrap; overflow-x: auto; }',
    );
  });

  it('stamps the owner’s local day, not the UTC day', () => {
    const now = new Date('2026-11-17T00:30:00');
    expect(localDay(now)).toBe('2026-11-17');
    expect(localDay(new Date('2026-11-17T23:45:00'))).toBe('2026-11-17');
  });

  it('tells projects without package.json how to run it', () => {
    const out: string[] = [];
    run([], path.join(tmp, 'nowhere'), (line: string) => void out.push(line));
    expect(out.join('\n')).toContain('node scripts/owner-pages.mjs --init');
    expect(out.join('\n')).not.toContain('npm run');
  });

  it('gives the header brand link a 44 px touch target', () => {
    const html = desk([task()]);
    expect(html).toMatch(/\.brand \{[^}]*display: inline-flex[^}]*min-height: 44px/);
    // The phone rule must not shrink it again.
    expect(html).not.toMatch(/\.brand \{[^}]*min-height: (?!44px)\d+px/);
  });

  it('keeps heading order: h1, then a group h2 above each task h3', () => {
    const html = desk([task({ id: 'DT-001', blocking: true }), task({ id: 'DT-002' })]);
    const levels = [...html.matchAll(/<h([1-3])\b/g)].map((m) => Number(m[1]));
    expect(levels[0]).toBe(1);
    for (let i = 1; i < levels.length; i++)
      expect(levels[i]! - levels[i - 1]!).toBeLessThanOrEqual(1);
    expect(html).toContain('<h2 class="g-title">Blocking now</h2>');
    expect(html).not.toContain('<span class="g-title">');
  });

  it('takes the chip text colours from tokens a project can override', () => {
    const html = renderDesk({
      config: { ...loadConfig(os.tmpdir()).config },
      tasks: [task({ blocking: true })] as never,
      stamp: 'x',
    });
    expect(html).toContain('color: var(--on-danger, #fff)');
    expect(html).toContain('color: var(--on-good, #fff)');
    expect(html).toContain('--on-good: #0b1a0b');
    expect(validateConfig({ design: { dark: { 'on-good': '#000000' } } })).toEqual([]);
  });
});

describe('run', () => {
  const fresh = () => {
    const root = mkdtempSync(path.join(tmp, 'project-'));
    mkdirSync(path.join(root, 'References', 'owner-pages'), { recursive: true });
    // The generator requires a roadmap in the project root (PM-289).
    writeFileSync(path.join(root, 'ROADMAP.md'), '# Roadmap\n');
    return root;
  };
  const lines = () => {
    const out: string[] = [];
    return { out, log: (line: string) => void out.push(line) };
  };

  it('starts an empty desk, then builds the pages, leaving the data alone', () => {
    const root = fresh();
    const { out, log } = lines();
    expect(run(['--init'], root, log)).toBe(0);
    const data = path.join(root, 'References', 'owner-pages', 'owner-desk.json');
    expect(JSON.parse(readFileSync(data, 'utf8'))).toEqual({
      project: 'Project',
      tasks: [],
    });
    // Never overwrites what is there.
    writeFileSync(data, JSON.stringify({ tasks: [task()] }));
    expect(run(['--init'], root, log)).toBe(0);
    expect(JSON.parse(readFileSync(data, 'utf8')).tasks).toHaveLength(1);
    expect(run([], root, log)).toBe(0);
    expect(existsSync(path.join(root, 'References', 'owner-pages', 'owner-desk.html'))).toBe(true);
    expect(
      readFileSync(path.join(root, 'References', 'owner-pages', 'index.html'), 'utf8'),
    ).toContain('Needs you now');
    expect(existsSync(path.join(root, 'References', 'owner-pages', 'roadmap.html'))).toBe(true);
    expect(out.join('\n')).toMatch(/Wrote .*owner-desk\.html and roadmap\.html \(1 tasks;/);
  });

  it('--check validates and writes nothing', () => {
    const root = fresh();
    const dir = path.join(root, 'References', 'owner-pages');
    writeFileSync(path.join(dir, 'owner-desk.json'), JSON.stringify({ tasks: [task()] }));
    const { out, log } = lines();
    expect(run(['--check'], root, log)).toBe(0);
    expect(out[0]).toMatch(/valid: 1 tasks, 1 pending/);
    expect(existsSync(path.join(dir, 'owner-desk.html'))).toBe(false);
  });

  it('refuses a missing, broken or invalid file with a reason, and writes no page', () => {
    const root = fresh();
    const dir = path.join(root, 'References', 'owner-pages');
    const { out, log } = lines();
    expect(run([], root, log)).toBe(1);
    expect(out.at(-1)).toMatch(/--init/);
    writeFileSync(path.join(dir, 'owner-desk.json'), '{ not json');
    expect(run([], root, log)).toBe(1);
    expect(out.at(-1)).toMatch(/not valid JSON/);
    writeFileSync(
      path.join(dir, 'owner-desk.json'),
      JSON.stringify({ tasks: [task({ status: 'Nope' })] }),
    );
    expect(run([], root, log)).toBe(1);
    expect(out.at(-1)).toMatch(/status must be one of/);
    expect(existsSync(path.join(dir, 'owner-desk.html'))).toBe(false);
  });

  it('refuses to build without ROADMAP.md in the project root', () => {
    const root = fresh();
    rmSync(path.join(root, 'ROADMAP.md'));
    const dir = path.join(root, 'References', 'owner-pages');
    writeFileSync(path.join(dir, 'owner-desk.json'), JSON.stringify({ tasks: [task()] }));
    const { out, log } = lines();
    expect(run([], root, log)).toBe(1);
    expect(out.join('\n')).toMatch(/ROADMAP\.md is missing/);
    expect(existsSync(path.join(dir, 'owner-desk.html'))).toBe(false);
  });
});
