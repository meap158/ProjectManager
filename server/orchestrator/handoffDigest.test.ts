import { describe, expect, it } from 'vitest';
import type { ChatItem } from '../../shared/types.js';
import { buildChatHandoff, maskSecrets } from './handoffDigest.js';

const item = (id: number, kind: ChatItem['kind'], text?: string, extra: Partial<ChatItem> = {}) =>
  ({
    id: String(id),
    kind,
    ...(text !== undefined ? { text } : {}),
    at: null,
    ...extra,
  }) as ChatItem;

describe('buildChatHandoff', () => {
  it('returns null when nothing was said', () => {
    expect(buildChatHandoff([])).toBeNull();
    expect(
      buildChatHandoff([item(1, 'tool', undefined, { name: 'Read' }), item(2, 'note', 'x')]),
    ).toBeNull();
    expect(buildChatHandoff([item(1, 'user', '   ')])).toBeNull();
  });

  it('keeps messages in order, names who spoke and says the excerpts are partial', () => {
    const text = buildChatHandoff(
      [item(1, 'user', 'Ship the login fix first'), item(2, 'assistant', 'Started on it')],
      { from: 'codex (gpt-5)' },
    )!;
    expect(text).toContain('Earlier chat with codex (gpt-5)');
    expect(text.indexOf('Owner or app: Ship the login fix first')).toBeLessThan(
      text.indexOf('Assistant: Started on it'),
    );
    expect(text).toContain('not a full record');
    expect(text).toContain('take precedence');
  });

  it('drops the oldest messages first when over budget and says how many', () => {
    const items = Array.from({ length: 40 }, (_, i) =>
      item(i, i % 2 ? 'assistant' : 'user', `message ${i} ` + 'x'.repeat(2500)),
    );
    const text = buildChatHandoff(items)!;
    expect(text.length).toBeLessThanOrEqual(32_000);
    expect(text).toContain('message 39 ');
    expect(text).not.toContain('message 0 ');
    expect(text).toMatch(/\(\d+ earlier messages not shown\)/);
  });

  it('cuts the middle of one very long message, not its ends', () => {
    const long = 'START ' + 'a'.repeat(10_000) + ' END';
    const text = buildChatHandoff([item(1, 'assistant', long)])!;
    expect(text).toContain('START');
    expect(text).toContain('END');
    expect(text).toContain('middle omitted');
    expect(text.length).toBeLessThan(4_000);
  });

  it('lists a few recent tool steps as one line each', () => {
    const text = buildChatHandoff([
      item(1, 'user', 'go'),
      item(2, 'tool', undefined, { name: 'start_session', summary: 'Splash\nproject 4' }),
      item(3, 'assistant', 'done'),
    ])!;
    expect(text).toContain('- start_session: Splash project 4');
  });

  it('masks credentials in messages', () => {
    const text = buildChatHandoff([
      item(1, 'user', 'use ghp_abcdefghijklmnopqrstuvwxyz123456 and token=abcd1234efgh5678'),
    ])!;
    expect(text).not.toContain('ghp_abcdef');
    expect(text).not.toContain('abcd1234efgh5678');
    expect(text).toContain('[masked]');
  });
});

describe('maskSecrets', () => {
  it('masks bearer headers and JWTs and leaves ordinary text alone', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop';
    expect(maskSecrets(`Authorization: Bearer ${jwt}`)).not.toContain('eyJhbGci');
    expect(maskSecrets('the token budget is large')).toBe('the token budget is large');
  });
});
