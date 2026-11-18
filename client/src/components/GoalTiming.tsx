import { useEffect, useState } from 'react';
import type { OrchestratorGoal } from '../../../shared/orchestrator';

function duration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** Wall time includes paused and blocked periods; closure stays fixed after later edits. */
export function GoalTiming({ goal }: { goal: OrchestratorGoal }) {
  const closed = goal.status === 'achieved' || goal.status === 'dropped';
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (closed) return;
    const refresh = () => setNow(Date.now());
    refresh();
    const timer = setInterval(refresh, 60_000);
    return () => clearInterval(timer);
  }, [closed]);
  const opened = Date.parse(goal.createdAt);
  const end = closed ? Date.parse(goal.closedAt ?? goal.updatedAt) : now;
  const estimated = closed && !goal.closedAt;
  const date = (value: string) => {
    const parsed = new Date(value);
    if (!Number.isFinite(parsed.getTime())) return <span>Date unavailable</span>;
    return (
      <time dateTime={value} title={parsed.toLocaleString()}>
        {parsed.toLocaleString(undefined, {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        })}
      </time>
    );
  };
  return (
    <span className="orchestrator-goal-timing" aria-label="Goal timing">
      <span>Opened {date(goal.createdAt)}</span>
      {closed && (
        <span
          title={
            estimated
              ? 'Estimated from the last update; older goals did not record closure separately.'
              : undefined
          }
        >
          Closed {estimated ? '≈' : ''}
          {date(goal.closedAt ?? goal.updatedAt)}
        </span>
      )}
      <span title="Wall time since opening, including paused and blocked periods">
        {Number.isFinite(opened) && Number.isFinite(end)
          ? `${estimated ? '≈' : ''}${duration(end - opened)} ${closed ? 'total' : 'elapsed'}`
          : 'Duration unavailable'}
      </span>
    </span>
  );
}
