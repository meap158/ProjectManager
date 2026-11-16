import { expect, it } from 'vitest';
import {
  DRAFT_HOLD_MS,
  ownerDrafting,
  draftKeyEffect,
  emptyClaudeInput,
  emptyCodexInput,
  emptyAgentInput,
} from './drafting.js';

it('distinguishes editing from navigation and explicit line clearing', () => {
  for (const key of ['\x1b[D', '\x1b[C', '\x1b[Z', '\x1b'])
    expect(draftKeyEffect(key)).toBe('keep');
  for (const key of ['hello', '\x7f', '\x1b[A', '\t']) expect(draftKeyEffect(key)).toBe('hold');
  for (const key of ['\r', '/model\r', '\x15', '\x03']) expect(draftKeyEffect(key)).toBe('clear');
});
it('requires a complete empty current Claude input box, never a historical prompt or multiline draft', () => {
  const rule = '────────────────────────────────';
  expect(emptyClaudeInput(`${rule}\n> \n${rule}\nauto mode on`)).toBe(true);
  expect(emptyClaudeInput(`${rule}\n❯ \n\n${rule}`)).toBe(true);
  for (const screen of [
    '> ',
    `${rule}\n> draft\n${rule}`,
    `${rule}\n> \nsecond line\n${rule}`,
    `${rule}\n> \n${rule}\n> draft`,
    `${rule}\n> \n${rule}\nA newer response without its input box`,
    `${rule}\n> \n`,
    'unreadable terminal',
  ])
    expect(emptyClaudeInput(screen)).toBe(false);
});

it("counts the input box as the owner's for a while after an unsent key (PM-726)", () => {
  const now = Date.parse('2026-11-13T10:00:00Z');
  const at = (ms: number) => ({ lastKeyAt: new Date(now - ms).toISOString() });
  expect(ownerDrafting(at(1_000), now)).toBe(true);
  expect(ownerDrafting(at(DRAFT_HOLD_MS - 1), now)).toBe(true);
  expect(ownerDrafting(at(DRAFT_HOLD_MS), now)).toBe(false);
  expect(ownerDrafting({ lastKeyAt: null }, now)).toBe(false);
  expect(ownerDrafting(null, now)).toBe(false);
});

it('recognizes the current empty Codex placeholder without accepting drafts or partial screens', () => {
  const footer = 'GPT-6.1-Sol low · S:\\ProjectManager\n← for agents · ? for shortcuts';
  const empty = `Worked for 33s\n\n› Ask Codex to do anything\n\n${footer}`;
  expect(emptyCodexInput(empty)).toBe(true);
  expect(emptyCodexInput(`${empty}    1 warning · f2 to view`)).toBe(true);
  for (const screen of [
    '› Ask Codex to do anything',
    `› my unfinished draft\n${footer}`,
    `› Ask Codex to do anything\nsecond line\n${footer}`,
    `${empty}\n› newer draft`,
    `${empty}\nA newer response`,
    `› \n${footer}`,
    `› Ask Codex to do anything\n${footer.split('\n')[0]}`,
    'unreadable terminal',
  ])
    expect(emptyCodexInput(screen)).toBe(false);
});

it('uses complete provider input regions for every supported agent', () => {
  const rule = '─'.repeat(32);
  const cases = [
    ['claude', `${rule}\n❯ \n${rule}\nauto mode on`, '❯ '],
    ['antigravity', `${rule}\n>\n${rule}\n? for shortcuts    Gemini 4 Hydrogen · xhigh`, '>'],
    [
      'codex',
      '› Ask Codex to do anything\nGPT-6.1-Sol low · project\n← for agents · ? for shortcuts',
      '› Ask Codex to do anything',
    ],
    [
      'grok',
      `╭${rule}╮\n│ ❯    │\n╰${rule} Grok 4.7 (high) ─╯\nShift+Tab:mode │ Ctrl+x:shortcuts`,
      '│ ❯    │',
    ],
    [
      'opencode',
      `Earlier response\n\n┃\n┃\n┃ Build · Muse Spark 1.3 Contributor OpenCode Go\n╹${'▀'.repeat(32)}\nproject  ctrl+p commands`,
      '┃\n┃',
    ],
  ];
  for (const [provider, screen, prompt] of cases) {
    expect(emptyAgentInput(provider!, screen!)).toBe(true);
    expect(emptyAgentInput(provider!, screen!.replace(prompt!, prompt! + 'draft'))).toBe(false);
    expect(emptyAgentInput(provider!, screen! + '\nnew response')).toBe(false);
    expect(emptyAgentInput(provider!, screen!.split('\n').slice(0, -2).join('\n'))).toBe(false);
  }
  expect(emptyAgentInput('shell', '$ ')).toBe(false);
});
