// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROBE_PATH, probeOrigin } from './probeOrigin';

type FakeImage = { onload: (() => void) | null; onerror: (() => void) | null; src: string };

describe('probeOrigin', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function stubImage(): FakeImage[] {
    const made: FakeImage[] = [];
    vi.stubGlobal(
      'Image',
      class {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        src = '';
        constructor() {
          made.push(this);
        }
      },
    );
    return made;
  }

  it('asks the origin for the reserved probe image and is true when it loads', async () => {
    const made = stubImage();
    const result = probeOrigin('https://pm.example.com:8443');
    expect(made[0]!.src.startsWith(`https://pm.example.com:8443${PROBE_PATH}?`)).toBe(true);
    made[0]!.onload!();
    await expect(result).resolves.toBe(true);
  });

  it('is false when the port is unreachable or blocked (error)', async () => {
    const made = stubImage();
    const result = probeOrigin('https://pm.example.com:8443');
    made[0]!.onerror!();
    await expect(result).resolves.toBe(false);
  });

  it('is false when nothing answers in time', async () => {
    vi.useFakeTimers();
    stubImage();
    const result = probeOrigin('https://pm.example.com:8443', 4000);
    await vi.advanceTimersByTimeAsync(4001);
    await expect(result).resolves.toBe(false);
  });
});
