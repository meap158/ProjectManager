import { useCallback, useEffect, useRef, useState } from 'react';
import type { Card } from '../../../shared/types';
import type { Issue, IssueDetail, IssueListState, IssuesResult } from '../../../shared/issues';
import { api } from '../api';
import { formatRelative } from '../format';
import { ConfirmDelete } from './ConfirmDelete';
import { RenderedFrame } from './ProjectFiles';

const noop = () => undefined;

/** Issue text through the Files tab's sandboxed Markdown renderer (scripts off, no app access). */
function IssueMarkdown({
  projectId,
  name,
  source,
}: {
  projectId: number;
  name: string;
  source: string;
}) {
  return (
    <RenderedFrame
      projectId={projectId}
      path={name}
      source={source}
      markdown
      inline
      onOpenFile={noop}
    />
  );
}

/**
 * The Issues view of the GitHub tab (PM-1112): a project's GitHub issues, with comment, close and
 * reopen through gh, and "Create card", which puts the issue on the board (linked through the
 * card's issueUrl) so an agent can resolve it like any other card. Issue text is untrusted: it is
 * only ever rendered as plain text.
 */

const lists = new Map<string, IssuesResult>();
const listKey = (projectId: number, state: IssueListState) => `${projectId}:${state}`;

export function prefetchIssues(projectId: number): void {
  void api.issues(projectId, 'open').then(
    (result) => {
      if (!result.error) lists.set(listKey(projectId, 'open'), result);
    },
    () => undefined,
  );
}

function labelStyle(color: string) {
  return { borderColor: `#${color}` };
}

export function IssuesPanel({
  projectId,
  visible,
  onOpenCount,
}: {
  projectId: number;
  visible: boolean;
  /** Told how many issues are open whenever the open list loads (the GitHub tab's badge). */
  onOpenCount?: (count: number) => void;
}) {
  const [listState, setListState] = useState<IssueListState>('open');
  const key = listKey(projectId, listState);
  const [loaded, setLoaded] = useState<{ key: string; value: IssuesResult | null } | null>(null);
  const result = loaded?.key === key ? loaded.value : (lists.get(key) ?? null);
  const [busyState, setBusy] = useState(false);
  const busy = busyState || (visible && loaded?.key !== key);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (listState === 'open' && result && !result.error) onOpenCount?.(result.issues.length);
  }, [listState, result, onOpenCount]);
  const [message, setMessage] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<number | null>(null);
  const [cards, setCards] = useState<Card[]>([]);

  const load = useCallback(
    (state: IssueListState) => {
      const k = listKey(projectId, state);
      return Promise.all([api.issues(projectId, state), api.listCards(projectId).catch(() => [])])
        .then(
          ([next, projectCards]) => {
            if (!next.error) lists.set(k, next);
            setLoaded({ key: k, value: next });
            setCards(projectCards);
            setError(null);
          },
          (e: Error) => {
            setLoaded({ key: k, value: lists.get(k) ?? null });
            setError(e.message);
          },
        )
        .finally(() => setBusy(false));
    },
    [projectId, setLoaded, setCards, setError, setBusy],
  );

  const fetched = useRef<string | null>(null);
  useEffect(() => {
    if (!visible || fetched.current === key) return;
    fetched.current = key;
    void load(listState);
  }, [visible, key, listState, load]);

  const cardFor = (issue: Issue) => cards.find((c) => c.issueUrl === issue.url) ?? null;

  const createCard = async (issue: Issue) => {
    const card = await api.addCard(projectId, {
      title: issue.title,
      description: `GitHub issue #${issue.number}: ${issue.url}`,
      status: 'todo',
      issueUrl: issue.url,
    });
    setMessage(`Added ${card.key ?? 'a card'} to the board for #${issue.number}.`);
    setCards((current) => [...current, card]);
  };

  const noun = listState === 'open' ? 'open issues' : 'closed issues';
  return (
    <section className="panel" aria-label="Issues" aria-busy={busy}>
      <div className="panel-header">
        <h2>Issues</h2>
        <div className="actions" style={{ alignItems: 'center' }}>
          <div className="segmented" role="group" aria-label="Show issues">
            {(['open', 'closed'] as const).map((state) => (
              <button
                key={state}
                type="button"
                className={listState === state ? 'is-active' : undefined}
                aria-pressed={listState === state}
                onClick={() => {
                  if (state === listState) return;
                  setListState(state);
                  setError(null);
                  setExpanded(null);
                  setMessage(null);
                }}
              >
                {state === 'open' ? 'Open' : 'Closed'}
              </button>
            ))}
          </div>
          <button
            className="btn btn-sm"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void load(listState);
            }}
          >
            {busy ? 'Loading…' : 'Refresh issues'}
          </button>
        </div>
      </div>
      <div className="pr-body">
        {(error || result?.error) && (
          <div className="error-banner" role="alert">
            {error || result?.error}
          </div>
        )}
        {result?.account?.login && (
          <p className="faint">
            Acting as <strong>{result.account.login}</strong>. Change the account on the Pull
            requests view.
          </p>
        )}
        {message && (
          <div className="notice" role="status">
            <span>{message}</span>
            <button className="btn btn-sm btn-ghost" onClick={() => setMessage(null)}>
              Dismiss
            </button>
          </div>
        )}
        {result?.disabled && <p className="faint">This repository has issues turned off.</p>}
        {result && !result.error && !result.disabled && result.issues.length === 0 && (
          <p className="faint">No {noun}.</p>
        )}
        {!!result?.issues.length && (
          <div style={{ overflowX: 'auto' }}>
            <table className="table pr-table issues-table">
              <thead>
                <tr>
                  <th>Issue</th>
                  <th>Author</th>
                  <th>Assignees</th>
                  <th>Comments</th>
                  <th>Updated</th>
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {result.issues.map((issue) => {
                  const open = expanded === issue.number;
                  const card = cardFor(issue);
                  return (
                    <IssueRow
                      key={issue.number}
                      projectId={projectId}
                      issue={issue}
                      open={open}
                      card={card}
                      onToggle={() => setExpanded(open ? null : issue.number)}
                      onCreateCard={() => createCard(issue)}
                      onChanged={(text) => {
                        setMessage(text);
                        setBusy(true);
                        void load(listState);
                      }}
                    />
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {result && (
          <p className="faint">
            Up to 100 {noun} · Fetched {formatRelative(result.fetchedAt)}
            {busy && ' · updating…'}
          </p>
        )}
      </div>
    </section>
  );
}

function IssueRow({
  projectId,
  issue,
  open,
  card,
  onToggle,
  onCreateCard,
  onChanged,
}: {
  projectId: number;
  issue: Issue;
  open: boolean;
  card: Card | null;
  onToggle: () => void;
  onCreateCard: () => Promise<void>;
  onChanged: (message: string) => void;
}) {
  return (
    <>
      <tr>
        <td>
          <a href={issue.url} target="_blank" rel="noreferrer">
            #{issue.number} {issue.title}
          </a>
          {issue.labels.map((l) => (
            <span key={l.name} className="badge" style={labelStyle(l.color)}>
              {l.name}
            </span>
          ))}
          {card && <span className="badge">On the board: {card.key}</span>}
        </td>
        <td>{issue.author ?? ''}</td>
        <td>{issue.assignees.join(', ')}</td>
        <td>{issue.commentCount}</td>
        <td>{formatRelative(issue.updatedAt)}</td>
        <td>
          <button
            type="button"
            className="btn btn-sm"
            aria-expanded={open}
            aria-label={`Actions for issue #${issue.number}`}
            onClick={onToggle}
          >
            Actions
          </button>
        </td>
      </tr>
      {open && (
        <tr className="pr-details-row">
          <td colSpan={6}>
            <IssueDetails
              projectId={projectId}
              issue={issue}
              card={card}
              onCreateCard={onCreateCard}
              onChanged={onChanged}
            />
          </td>
        </tr>
      )}
    </>
  );
}

function IssueDetails({
  projectId,
  issue,
  card,
  onCreateCard,
  onChanged,
}: {
  projectId: number;
  issue: Issue;
  card: Card | null;
  onCreateCard: () => Promise<void>;
  onChanged: (message: string) => void;
}) {
  const [detail, setDetail] = useState<IssueDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [comment, setComment] = useState('');
  const isOpen = issue.state === 'OPEN';

  useEffect(() => {
    let live = true;
    api.issueDetail(projectId, issue.number).then(
      (d) => live && setDetail(d),
      (e: Error) => live && setError(e.message),
    );
    return () => {
      live = false;
    };
  }, [projectId, issue.number]);

  const run = async (work: () => Promise<string | void>) => {
    setWorking(true);
    setError(null);
    try {
      const message = await work();
      if (message) onChanged(message);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setWorking(false);
    }
  };

  return (
    <div className="pr-actions">
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}
      {!detail && !error && <p className="faint">Loading…</p>}
      {detail && (
        <>
          {detail.body.trim() ? (
            <IssueMarkdown
              projectId={projectId}
              name={`issue-${issue.number}.md`}
              source={detail.body}
            />
          ) : (
            <p className="faint">No description.</p>
          )}
          {detail.comments.map((c, i) => (
            <div key={`${c.createdAt}-${i}`}>
              <p className="faint" style={{ margin: 0 }}>
                {c.author ?? 'someone'} · {formatRelative(c.createdAt)}
              </p>
              <IssueMarkdown
                projectId={projectId}
                name={`issue-${issue.number}-comment-${i + 1}.md`}
                source={c.body}
              />
            </div>
          ))}
        </>
      )}
      <div className="pr-action-row">
        <label className="sr-only" htmlFor={`issue-comment-${issue.number}`}>
          Comment on issue #{issue.number}
        </label>
        <textarea
          id={`issue-comment-${issue.number}`}
          className="input"
          rows={3}
          maxLength={8000}
          placeholder="Write a comment"
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          style={{ width: '100%' }}
        />
      </div>
      <div className="pr-action-row">
        <button
          type="button"
          className="btn btn-sm"
          disabled={working || !comment.trim()}
          onClick={() =>
            run(async () => {
              const done = await api.issueAction(projectId, issue.number, {
                action: 'comment',
                body: comment.trim(),
              });
              setComment('');
              return done.message;
            })
          }
        >
          Comment
        </button>
        {!card && (
          <button
            type="button"
            className="btn btn-sm"
            disabled={working}
            onClick={() => run(onCreateCard)}
          >
            Create card
          </button>
        )}
        {isOpen ? (
          <>
            <ConfirmDelete
              small
              tone="primary"
              icon={null}
              label={`Close issue #${issue.number} as completed`}
              text="Close as completed"
              heading={`Close #${issue.number} as completed?`}
              message="The issue is marked completed on GitHub. You can reopen it from here."
              confirmLabel="Close issue"
              disabled={working}
              onConfirm={() =>
                run(
                  async () =>
                    (
                      await api.issueAction(projectId, issue.number, {
                        action: 'close',
                        reason: 'completed',
                      })
                    ).message,
                )
              }
            />
            <ConfirmDelete
              small
              tone="primary"
              icon={null}
              label={`Close issue #${issue.number} as not planned`}
              text="Close as not planned"
              heading={`Close #${issue.number} as not planned?`}
              message="The issue is marked not planned on GitHub. You can reopen it from here."
              confirmLabel="Close issue"
              disabled={working}
              onConfirm={() =>
                run(
                  async () =>
                    (
                      await api.issueAction(projectId, issue.number, {
                        action: 'close',
                        reason: 'not planned',
                      })
                    ).message,
                )
              }
            />
          </>
        ) : (
          <button
            type="button"
            className="btn btn-sm"
            disabled={working}
            onClick={() =>
              run(
                async () =>
                  (await api.issueAction(projectId, issue.number, { action: 'reopen' })).message,
              )
            }
          >
            Reopen
          </button>
        )}
      </div>
    </div>
  );
}
