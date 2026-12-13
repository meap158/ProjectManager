import { describe, expect, it } from 'vitest';
import { orchestratorHead, parseOrchestratorMessage } from './orchestratorMessage.js';

describe('parseOrchestratorMessage', () => {
  it('reads a message and a reply back', () => {
    expect(parseOrchestratorMessage(`${orchestratorHead('Games')}\n\nTake PM-1`)).toEqual({
      orchestrator: 'Games',
      replyTo: null,
      body: 'Take PM-1',
    });
    expect(parseOrchestratorMessage(`${orchestratorHead('Games', 7)}\n\nSQLite`)).toMatchObject({
      replyTo: 7,
      body: 'SQLite',
    });
  });
  it('ignores the owner typing the same opening without the notice', () => {
    expect(parseOrchestratorMessage('Message from the orchestrator "X". do it')).toBeNull();
    expect(parseOrchestratorMessage('hello')).toBeNull();
  });
});
