import { describe, expect, it } from 'vitest';
import {
  chatScreenFailure,
  classifyFailoverError,
  effectiveChatModels,
  effectiveWorkerModels,
  OrchestratorFailoverGate,
} from './failoverGate.js';
import { planOrchestration } from './planner.js';
import {
  buildDispatchArgv,
  buildInteractiveArgv,
  getProvider,
  nativeModelArgs,
} from '../agents/providers.js';

describe('OrchestratorFailoverGate', () => {
  it('classifies usage limits, overload, auth failures, and unavailable models', () => {
    expect(classifyFailoverError("You've hit your weekly limit. Try again later.")).toBe(
      'usage_limit',
    );
    expect(classifyFailoverError('API Error: 429 rate limit exceeded')).toBe('usage_limit');
    expect(classifyFailoverError('API Error: 529 overloaded_error')).toBe('overloaded');
    expect(classifyFailoverError('API Error: Connection error.')).toBe('overloaded');
    expect(classifyFailoverError('Error: Please sign in to continue')).toBe('auth_refused');
    expect(
      classifyFailoverError(
        "There's an issue with the selected model (claude-opus). It may not exist.",
      ),
    ).toBe('model_unavailable');
    expect(classifyFailoverError('TypeScript compilation failed on line 12')).toBeNull();
  });

  it('holds specific models without blocking sibling backup models on the same provider', () => {
    const gate = new OrchestratorFailoverGate();
    const now = Date.UTC(2026, 11, 14, 0, 0, 0);
    gate.hold({ providerId: 'claude', model: 'claude-opus' }, 'usage_limit', {
      resetsAt: new Date(now + 60_000).toISOString(),
      now,
    });
    expect(gate.isHeld({ providerId: 'claude', model: 'claude-opus' }, now)).toBe(true);
    expect(gate.isHeld({ providerId: 'claude', model: 'claude-sonnet' }, now)).toBe(false);
    // Clears after reset + 30s grace.
    expect(gate.isHeld({ providerId: 'claude', model: 'claude-opus' }, now + 91_000)).toBe(false);
  });

  it('applies provider-wide holds to all models on that provider and backs off auth failures', () => {
    const gate = new OrchestratorFailoverGate();
    const now = Date.UTC(2026, 11, 14, 0, 0, 0);
    gate.hold({ providerId: 'codex' }, 'auth_refused', { now });
    expect(gate.isHeld({ providerId: 'codex', model: 'gpt-5.4' }, now)).toBe(true);
    const firstUntil = Date.parse(gate.getHold({ providerId: 'codex' }, now)!.until!);
    gate.hold({ providerId: 'codex' }, 'auth_refused', { now: now + 1000 });
    const secondUntil = Date.parse(gate.getHold({ providerId: 'codex' }, now + 1000)!.until!);
    expect(secondUntil).toBeGreaterThan(firstUntil);
  });

  it('falls through ordered workerModels across same-provider and cross-provider backups', () => {
    const gate = new OrchestratorFailoverGate();
    const now = Date.UTC(2026, 11, 14, 0, 0, 0);
    const policy = {
      id: 'orch-1',
      projectIds: [1],
      providers: ['claude', 'codex'],
      workerModels: [
        { providerId: 'claude', model: 'claude-opus', reasoningEffort: 'high' },
        { providerId: 'claude', model: 'claude-sonnet', reasoningEffort: 'medium' },
        { providerId: 'codex', model: 'gpt-5.4' },
      ],
      maxWorkers: 4,
      maxWorkersPerProject: 2,
      maxWorkersPerProvider: 2,
      reservePercent: 10,
      allowUnknownQuota: true,
      quotaMaxAgeMs: 600_000,
    };
    const snapshot = {
      cards: [
        {
          id: 10,
          projectId: 1,
          key: 'PM-10',
          title: 'Build feature',
          description: '',
          status: 'todo' as const,
          position: 0,
          createdAt: new Date(now).toISOString(),
          updatedAt: new Date(now).toISOString(),
        },
      ],
      runs: [],
      sessions: [],
      availableProviders: ['claude', 'codex'],
      limits: [],
      failoverGate: gate,
    };

    expect(planOrchestration(policy, snapshot, now)[0]).toMatchObject({
      action: 'dispatch',
      providerId: 'claude',
      model: 'claude-opus',
      reasoningEffort: 'high',
    });

    gate.hold({ providerId: 'claude', model: 'claude-opus' }, 'usage_limit', { now });
    expect(planOrchestration(policy, snapshot, now)[0]).toMatchObject({
      action: 'dispatch',
      providerId: 'claude',
      model: 'claude-sonnet',
      reasoningEffort: 'medium',
    });

    gate.hold({ providerId: 'claude', model: 'claude-sonnet' }, 'overloaded', { now });
    expect(planOrchestration(policy, snapshot, now)[0]).toMatchObject({
      action: 'dispatch',
      providerId: 'codex',
      model: 'gpt-5.4',
    });
  });

  it('builds deduplicated chat and worker model chains and safe CLI model flags', () => {
    expect(
      effectiveChatModels({
        providers: ['codex', 'claude'],
        chatModel: { providerId: 'claude', model: 'claude-opus' },
        chatBackups: [
          { providerId: 'claude', model: 'claude-opus' },
          { providerId: 'codex', model: 'gpt-5.4' },
        ],
      }),
    ).toEqual([
      { providerId: 'claude', model: 'claude-opus' },
      { providerId: 'codex', model: 'gpt-5.4' },
    ]);
    expect(effectiveWorkerModels({ providers: ['codex', 'grok'] })).toEqual([
      { providerId: 'codex' },
      { providerId: 'grok' },
    ]);
    expect(nativeModelArgs('claude', 'claude-sonnet', 'high')).toEqual([
      '--model',
      'claude-sonnet',
      '--effort',
      'high',
    ]);
    expect(nativeModelArgs('grok', 'grok-4', 'medium')).toEqual([
      '-m',
      'grok-4',
      '--reasoning-effort',
      'medium',
    ]);
    expect(nativeModelArgs('codex', 'gpt-5.4', 'high')).toEqual([
      '-m',
      'gpt-5.4',
      '-c',
      'model_reasoning_effort="high"',
    ]);
    // Unsafe characters are ignored.
    expect(nativeModelArgs('claude', 'bad model; rm -rf /', 'bad effort')).toEqual([]);

    const claude = getProvider('claude')!;
    expect(
      buildInteractiveArgv(claude, { model: 'claude-sonnet', reasoningEffort: 'low' }),
    ).toEqual(['claude', '--model', 'claude-sonnet', '--effort', 'low']);
    const codex = getProvider('codex')!;
    expect(
      buildDispatchArgv(codex, 'Fix bug', 'edit', [], null, {
        model: 'gpt-5.4',
        reasoningEffort: 'medium',
      }),
    ).toContain('gpt-5.4');
  });
});

describe('chatScreenFailure', () => {
  const limit = "You've hit your usage limit. Try again later.";
  it('sees a limit at the bottom of an idle chat', () => {
    expect(chatScreenFailure(`earlier work\n${limit}`, 'idle')).toBe('usage_limit');
    expect(chatScreenFailure(`earlier work\n${limit}`, 'input')).toBe('usage_limit');
  });
  it('ignores a chat that is working', () => {
    expect(chatScreenFailure(limit, 'running')).toBeNull();
  });
  it('ignores a limit that only appears far up the screen', () => {
    const talk = 'We discussed the 429 rate limit handling in the worker.\n';
    expect(chatScreenFailure(talk + 'ok\n'.repeat(900), 'idle')).toBeNull();
  });
});
