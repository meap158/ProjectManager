import { useCallback, useState } from 'react';
import { PullRequestsPanel } from './PullRequestsPanel';
import { IssuesPanel } from './IssuesPanel';

type View = 'pulls' | 'issues';

/** The project's GitHub tab (PM-1112): pull requests and issues, one switch apart. */
export function GitHubPanel({ projectId, visible }: { projectId: number; visible: boolean }) {
  const [view, setView] = useState<View>('issues');
  const [counts, setCounts] = useState<Record<View, number | null>>({ issues: null, pulls: null });
  const setIssues = useCallback((n: number) => setCounts((c) => ({ ...c, issues: n })), []);
  const setPulls = useCallback((n: number) => setCounts((c) => ({ ...c, pulls: n })), []);
  return (
    <div className="github-panel">
      <div className="segmented" role="group" aria-label="GitHub view" style={{ marginBottom: 10 }}>
        {(
          [
            ['issues', 'Issues'],
            ['pulls', 'Pull requests'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={view === id ? 'is-active' : undefined}
            aria-pressed={view === id}
            onClick={() => setView(id)}
          >
            {label}
            {!!counts[id] && (
              <span className="badge" style={{ marginLeft: 6 }} aria-label={`${counts[id]} open`}>
                {counts[id] >= 100 ? '100+' : counts[id]}
              </span>
            )}
          </button>
        ))}
      </div>
      <div hidden={view !== 'pulls'}>
        <PullRequestsPanel projectId={projectId} visible={visible} onOpenCount={setPulls} />
      </div>
      <div hidden={view !== 'issues'}>
        <IssuesPanel projectId={projectId} visible={visible} onOpenCount={setIssues} />
      </div>
    </div>
  );
}
