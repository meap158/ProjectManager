import { describe, expect, it } from 'vitest';
import { ChildHealth } from './scanRunner.js';

describe('ChildHealth', () => {
  it('retries a failed child, and only repeated failures move scans in-process for a while', () => {
    const health = new ChildHealth(3, 10 * 60_000);
    const t0 = 1_000_000;
    expect(health.useInline(t0)).toBe(false);
    expect(health.failure(t0)).toBe('retry');
    expect(health.failure(t0)).toBe('retry');
    expect(health.useInline(t0)).toBe(false); // Still trying the child.
    expect(health.failure(t0)).toBe('inline');
    expect(health.useInline(t0 + 9 * 60_000)).toBe(true);
    // After the pause the child is tried again, from a clean count.
    expect(health.useInline(t0 + 10 * 60_000 + 1)).toBe(false);
    expect(health.failure(t0 + 11 * 60_000)).toBe('retry');
  });

  it('a success clears earlier failures, so scattered ones never add up', () => {
    const health = new ChildHealth(3, 60_000);
    expect(health.failure()).toBe('retry');
    expect(health.failure()).toBe('retry');
    health.success();
    expect(health.failure()).toBe('retry');
    expect(health.failure()).toBe('retry');
    expect(health.useInline()).toBe(false);
  });
});
