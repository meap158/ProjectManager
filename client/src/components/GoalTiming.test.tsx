// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OrchestratorGoal } from '../../../shared/orchestrator';
import { GoalTiming } from './GoalTiming';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
const goal = {
  status: 'active',
  createdAt: '2026-11-18T08:00:00Z',
  updatedAt: '2026-11-18T09:00:00Z',
} as OrchestratorGoal;

it('shows opened time and updates elapsed wall time for an open goal', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-18T10:30:00Z'));
  const view = render(<GoalTiming goal={goal} />);
  expect(view.container.querySelector('time')?.dateTime).toBe(goal.createdAt);
  expect(screen.getByText('2h 30m elapsed')).toBeTruthy();
  act(() => vi.advanceTimersByTime(60_000));
  expect(screen.getByText('2h 31m elapsed')).toBeTruthy();
});
it('uses closure time rather than later edits and keeps completed duration fixed', () => {
  vi.useFakeTimers();
  const view = render(
    <GoalTiming
      goal={{
        ...goal,
        status: 'achieved',
        closedAt: '2026-11-18T10:00:00Z',
        updatedAt: '2026-11-19T10:00:00Z',
      }}
    />,
  );
  expect(screen.getByText('2h 0m total')).toBeTruthy();
  expect(view.container.querySelectorAll('time')[1]?.dateTime).toBe('2026-11-18T10:00:00Z');
  act(() => vi.advanceTimersByTime(86_400_000));
  expect(screen.getByText('2h 0m total')).toBeTruthy();
});
it('labels legacy closure timing as estimated', () => {
  render(<GoalTiming goal={{ ...goal, status: 'dropped' }} />);
  expect(screen.getByText('≈1h 0m total')).toBeTruthy();
  expect(screen.getByTitle(/Estimated from the last update/)).toBeTruthy();
});
