import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveArgv } from './resolve.js';
import {
  brokenReason,
  forgetProviderHealth,
  providerBroken,
  providerStatuses,
} from './providers.js';

vi.mock('./resolve.js', () => ({
  resolveArgv: vi.fn(),
  ResolveError: class ResolveError extends Error {},
}));

const cli = (script: string) =>
  vi.mocked(resolveArgv).mockResolvedValue([process.execPath, '-e', script, '--']);

beforeEach(() => {
  forgetProviderHealth();
  vi.mocked(resolveArgv).mockReset();
});

describe('brokenReason', () => {
  it('names the error line a failed CLI printed', () => {
    const stderr = [
      'file:///x/codex.js:108',
      '  throw new Error(',
      'Error: Missing optional dependency @openai/codex-win32-x64. Reinstall Codex',
      '    at findCodexExecutable',
    ].join('\n');
    expect(brokenReason('Codex', stderr)).toBe(
      'Codex is installed but does not start: Missing optional dependency @openai/codex-win32-x64. Reinstall Codex',
    );
    expect(brokenReason('Codex', '')).toBe('Codex is installed but does not start');
  });
});

describe('providerBroken', () => {
  it('reports a CLI that exits with an error, and clears once it runs again', async () => {
    cli("console.error('Error: Missing optional dependency x'); process.exit(1)");
    expect(await providerBroken('codex')).toContain('Missing optional dependency x');
    // A fix is noticed once the health memory is dropped (Settings refresh, a failed launch).
    cli('process.exit(0)');
    forgetProviderHealth('codex');
    expect(await providerBroken('codex')).toBeNull();
  });

  it('shows a broken CLI as unavailable with the reason, so nothing launches onto it', async () => {
    cli("console.error('Error: Missing optional dependency x'); process.exit(1)");
    const status = (await providerStatuses(true)).find((p) => p.id === 'codex');
    expect(status?.available).toBe(false);
    expect(status?.unavailableReason).toContain('Codex is installed but does not start');
  });

  it('does not probe shells, custom commands or CLIs without a safe --version', async () => {
    cli('process.exit(1)');
    expect(await providerBroken('shell')).toBeNull();
    expect(await providerBroken('custom')).toBeNull();
    expect(await providerBroken('antigravity')).toBeNull();
    expect(vi.mocked(resolveArgv)).not.toHaveBeenCalled();
  });
});
