import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api } from '../api';
import { OrchestratorPending } from '../components/OrchestratorPending';
import { OrchestratorProviderRecovery } from '../components/OrchestratorProviderRecovery';
import { OrchestratorNextStep } from '../components/OrchestratorNextStep';
import { Dropdown } from '../components/Dropdown';
import { ConfirmDelete } from '../components/ConfirmDelete';
import { PROVIDER_LABELS } from '../components/icons';
import type { AgentSession, ProjectSummary } from '../../../shared/types';
import type {
  OrchestratorConfig,
  OrchestratorModelTarget,
  OrchestratorState,
  OrchestratorCardSummary,
  OrchestratorEvent,
} from '../../../shared/orchestrator';
import { projectAttention } from '../../../shared/projectAttention';
import { sessionOwnsCard } from '../../../shared/sessionCards';
import './orchestrator.css';
import { serialPoll } from '../lib/serialPoll';
import { RunCard } from '../components/RunCard';
import { useOrchestratorRuns } from '../components/useOrchestratorRuns';
import { OrchestratorChat } from '../components/OrchestratorChat';
import { OrchestratorGoals } from '../components/OrchestratorGoals';
import { CardDialog } from '../components/CardDialog';
import type { Card } from '../../../shared/types';
import { collapseButtonProps, useCollapsed } from '../useCollapsed';

const defaults: Omit<OrchestratorConfig, 'id'> = {
  name: 'Orchestrator',
  enabled: false,
  projectIds: [],
  providers: ['codex', 'claude'],
  maxWorkers: 4,
  maxWorkersPerProject: 1,
  maxWorkersPerProvider: 2,
  reservePercent: 10,
  allowUnknownQuota: false,
  quotaMaxAgeMs: 3600000,
  followDashboardAttention: true,
  pruneDashboardAttention: true,
  delegateToSessions: true,
};

function actionBadgeClass(action: string): string {
  switch (action) {
    case 'dispatched':
      return 'badge badge-done';
    case 'dispatching':
      return 'badge badge-tracked';
    case 'error':
      return 'badge badge-danger';
    case 'review':
      return 'badge badge-attention';
    case 'pruned':
      return 'badge badge-done';
    case 'follow-up':
      return 'badge badge-attention';
    default:
      return 'badge';
  }
}

const WAIT_REASON_LABELS: Record<string, string> = {
  active_worker: 'In progress',
  review_required: 'Needs review',
  assignment_reserved: 'Reserved',
  retry_cooldown: 'Cooldown',
  retry_budget_exhausted: 'Budget exhausted',
  project_capacity: 'Project busy',
  managed_capacity: 'Worker limit',
  global_capacity: 'Host limit',
  provider_capacity: 'Provider limit',
  quota_exceeded: 'Quota reserve',
  quota_unknown: 'Quota unknown',
  no_provider_available: 'No provider',
};

function formatEventTime(isoString: string): string {
  try {
    const d = new Date(isoString);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return isoString;
  }
}

export function OrchestratorPage() {
  const [state, setState] = useState<OrchestratorState>({ instances: [], events: [] });
  const [search, setSearch] = useSearchParams();
  const requestedOwner = search.get('orchestrator');
  const selectedInstance =
    state.instances.find((item) => item.id === requestedOwner) ?? state.instances[0];
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  /** A card opened from a link on this page, shown in the card dialog in place (PM-457). */
  const [openCard, setOpenCard] = useState<Card | null>(null);
  const [cardError, setCardError] = useState('');
  const [runRefresh, setRunRefresh] = useState(0);
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [inFlightCards, setInFlightCards] = useState<OrchestratorCardSummary[]>([]);
  // Collapsed orchestrators and panels (PM-90), remembered in this browser.
  const { isCollapsed, toggle } = useCollapsed('pm.orchestrator.collapsed');
  const [draft, setDraft] = useState<Omit<OrchestratorConfig, 'id'> & { id?: string }>(defaults);
  /**
   * How the draft's scope is chosen (PM-528): every project, every project but some (new ones
   * join), or only the listed ones. Set from the orchestrator when the form opens.
   */
  const [scopeMode, setScopeMode] = useState<'all' | 'except' | 'only'>('all');
  /** Opens the form on an orchestrator, or on a new one, with its scope mode (PM-528). */
  const openDraft = (next: Omit<OrchestratorConfig, 'id'> & { id?: string }) => {
    const excluded = next.excludedProjectIds?.length ?? 0;
    // An "all except" scope arrives expanded; edit it as chosen.
    setDraft(excluded ? { ...next, projectIds: [] } : next);
    setScopeMode(excluded ? 'except' : next.projectIds.length ? 'only' : 'all');
  };
  /** The projects in the draft's scope, for Serve first. */
  const draftScope = (id: number) =>
    scopeMode === 'except'
      ? !(draft.excludedProjectIds ?? []).includes(id)
      : !draft.projectIds.length || draft.projectIds.includes(id);
  const [showForm, setShowForm] = useState(false);
  const [error, setError] = useState('');
  const [refreshWarning, setRefreshWarning] = useState('');
  const [actionResult, setActionResult] = useState<{
    message: string;
    cards: number[];
    runs: number[];
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const linkedRun = Number(search.get('run'));
  const runFeed = useOrchestratorRuns(
    selectedInstance?.id,
    runRefresh,
    busy,
    Number.isSafeInteger(linkedRun) && linkedRun > 0 ? linkedRun : undefined,
    'history',
  );
  const liveFeed = useOrchestratorRuns(selectedInstance?.id, runRefresh, busy, undefined, 'live');
  const reviewFeed = useOrchestratorRuns(
    selectedInstance?.id,
    runRefresh,
    busy,
    undefined,
    'review',
  );
  const runs = runFeed.runs;
  const [preview, setPreview] = useState<{
    id: string;
    data: Awaited<ReturnType<typeof api.previewOrchestrator>>;
  } | null>(null);
  const [historyFilter, setHistoryFilter] = useState<
    'all' | 'dispatched' | 'wait' | 'pruned' | 'error'
  >('all');
  const [historyLimit, setHistoryLimit] = useState(25);
  /** The Activity entry open in a dialog (PM-452). */
  const [openEvent, setOpenEvent] = useState<OrchestratorEvent | null>(null);
  const refreshEpoch = useRef(0);
  const performing = useRef(false);

  useEffect(() => {
    let active = true;
    const load = async () => {
      if (performing.current) return;
      const epoch = ++refreshEpoch.current;
      const current = () => active && epoch === refreshEpoch.current && !performing.current;
      try {
        const next = await api.orchestratorOverview();
        if (!current()) return;
        setState(next.state);
        setLoaded(true);
        if (next.projects !== null) setProjects(next.projects);
        if (next.sessions !== null) setSessions(next.sessions);
        if (next.cards !== null) setInFlightCards(next.cards);
        setRefreshWarning(
          next.unavailable.length
            ? `Could not refresh ${next.unavailable.join(', ')}. Displayed data may be out of date; retrying automatically.`
            : '',
        );
      } catch (e) {
        if (current())
          setRefreshWarning(
            `Could not refresh Orchestrators: ${(e as Error).message}. Displayed data may be out of date; retrying automatically.`,
          );
      }
    };
    const stop = serialPoll(load, 5000, { pauseWhenHidden: true });
    return () => {
      active = false;
      stop();
    };
  }, []);

  const perform = async (action: () => Promise<unknown>) => {
    if (performing.current) return;
    performing.current = true;
    refreshEpoch.current++;
    setBusy(true);
    setError('');
    setActionResult(null);
    try {
      await action();
      const next = await api.orchestratorOverview();
      setState(next.state);
      if (next.projects !== null) setProjects(next.projects);
      if (next.sessions !== null) setSessions(next.sessions);
      if (next.cards !== null) setInFlightCards(next.cards);
      setRunRefresh((value) => value + 1);
      setRefreshWarning(
        next.unavailable.length
          ? `Could not refresh ${next.unavailable.join(', ')}. Displayed data may be out of date; retrying automatically.`
          : '',
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      performing.current = false;
      refreshEpoch.current++;
      setBusy(false);
    }
  };

  const resolvePending = (instance: OrchestratorConfig, projectId?: number) =>
    perform(async () => {
      const { result } = await (projectId
        ? api.resolveOrchestratorAttention(instance.id, projectId)
        : api.resolveOrchestratorAttention(instance.id));
      const count = result.dispatchedRuns.length;
      setActionResult({
        cards: result.resolvedCards,
        runs: result.dispatchedRuns,
        message: count
          ? `${count} run${count === 1 ? '' : 's'} dispatched. Results will need review.`
          : !result.resolvedCards.length
            ? 'No pending Dashboard issues found in this scope.'
            : !instance.enabled
              ? 'Follow-ups queued. This orchestrator is paused; start it to let it run them.'
              : instance.strategy === 'observe'
                ? 'Follow-ups queued. It is set to watch only; switch it to start workers to run them.'
                : 'Follow-ups queued; no worker started yet. Preview plan shows what is holding them.',
      });
    });
  const isFormVisible = showForm || Boolean(draft.id) || state.instances.length === 0;
  const hasRunning = state.instances.some((i) => i.enabled);

  const selectedEvents = state.events.filter(
    (event) => !selectedInstance || event.orchestratorId === selectedInstance.id,
  );
  const allCount = selectedEvents.length;
  const dispatchedCount = selectedEvents.filter(
    (e) => e.action === 'dispatched' || e.action === 'dispatching',
  ).length;
  const waitCount = selectedEvents.filter(
    (e) => e.action === 'wait' || e.action === 'review',
  ).length;
  const prunedCount = selectedEvents.filter((e) => e.action === 'pruned').length;
  const errorCount = selectedEvents.filter((e) => e.action === 'error').length;

  const filteredEvents = selectedEvents.filter((e) => {
    if (selectedInstance && e.orchestratorId !== selectedInstance.id) return false;
    if (historyFilter === 'dispatched')
      return e.action === 'dispatched' || e.action === 'dispatching';
    if (historyFilter === 'wait') return e.action === 'wait' || e.action === 'review';
    if (historyFilter === 'pruned') return e.action === 'pruned';
    if (historyFilter === 'error') return e.action === 'error';
    return true;
  });

  const reversedEvents = [...filteredEvents].reverse();
  const visibleEvents = reversedEvents.slice(0, historyLimit);

  /**
   * Card links on this page (goal chips, Activity, Working now, plan preview, Needs you) open the
   * card dialog here instead of leaving for the Board (PM-457). A modified or middle click keeps
   * the link's own behaviour, so the Board still opens in a new tab when asked.
   */
  function openCardInPlace(event: MouseEvent) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    const anchor = (event.target as HTMLElement).closest('a[href]');
    const href = anchor?.getAttribute('href') ?? '';
    const match = /^\/board\?(?:.*&)?card=(\d+)/.exec(href);
    if (!match) return;
    event.preventDefault();
    const id = Number(match[1]);
    setCardError('');
    api
      .listAllCards()
      .then((cards) => {
        const found = cards.find((c) => c.id === id);
        if (found) setOpenCard(found);
        else setCardError(`PM-${id} no longer exists`);
      })
      .catch((e: unknown) =>
        setCardError(e instanceof Error ? e.message : 'Could not open the card'),
      );
  }

  return (
    <main className="page orchestrator-page" onClickCapture={openCardInPlace}>
      <div className="page-head">
        <div>
          <h1>Orchestrators</h1>
          <p className="faint orchestrator-intro">
            Each one keeps its projects' boards moving, starts workers within your limits and shows
            what needs you.
          </p>
        </div>
      </div>
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}

      {refreshWarning && (
        <p className="error-banner" role="alert">
          {refreshWarning}
        </p>
      )}
      {actionResult && (
        <section className="panel orchestrator-action-result" aria-label="Action result">
          <p role="status">{actionResult.message}</p>
          <div className="orchestrator-result-links">
            {actionResult.cards.map((id) => (
              <Link key={id} className="btn btn-sm" to={`/board?card=${id}`}>
                Task PM-{id}
              </Link>
            ))}
            {actionResult.runs.map((id) => (
              <Link
                key={id}
                className="btn btn-sm"
                to={
                  runs.find((run) => run.id === id)?.cardId
                    ? `/board?card=${runs.find((run) => run.id === id)!.cardId}`
                    : '/workspace'
                }
              >
                Run #{id}
              </Link>
            ))}
            <button type="button" className="btn btn-sm" onClick={() => setActionResult(null)}>
              Dismiss result
            </button>
          </div>
        </section>
      )}

      {/* The orchestrators */}
      <section className="panel orchestrator-masters-panel">
        <div className="panel-header">
          <div className="panel-title-group">
            <h2>Your orchestrators</h2>
            {state.instances.length > 0 && <span className="badge">{state.instances.length}</span>}
            {state.status?.executing && (
              <span className="badge badge-in-progress" title="Orchestrator check in progress">
                <span className="in-progress-dot" /> Checking…
              </span>
            )}
            {!state.status?.executing && state.status?.lastTickAt && (
              <span
                className="faint"
                style={{ fontSize: '12px', marginLeft: '6px' }}
                title={`Last checked at ${state.status.lastTickAt}`}
              >
                Checked {formatEventTime(state.status.lastTickAt)}
              </span>
            )}
          </div>
          <div className="panel-actions">
            {state.instances.length > 0 && !isFormVisible && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => {
                  openDraft(defaults);
                  setShowForm(true);
                }}
              >
                + New orchestrator
              </button>
            )}
            <button
              className="btn btn-sm"
              disabled={busy || Boolean(state.status?.executing) || !hasRunning}
              title={
                !hasRunning
                  ? 'Start an orchestrator to check for tasks'
                  : 'Check every running orchestrator now'
              }
              onClick={() => void perform(() => api.tickOrchestrators())}
            >
              {busy || state.status?.executing ? 'Checking…' : 'Check all now'}
            </button>
          </div>
        </div>

        {!loaded ? (
          <p className="faint">Loading…</p>
        ) : !state.instances.length ? (
          <p className="faint">Create an orchestrator to look after your projects' boards.</p>
        ) : (
          <div className="orchestrator-workspace">
            <nav className="orchestrator-picker" aria-label="Choose orchestrator">
              {state.instances.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  aria-pressed={selectedInstance?.id === item.id}
                  onClick={() => {
                    setSearch({ orchestrator: item.id });
                    setPreview(null);
                    setActionResult(null);
                    setHistoryLimit(25);
                  }}
                >
                  <span className="orchestrator-picker-name">
                    <span
                      className={`orchestrator-status-dot ${item.enabled ? 'active' : ''}`}
                      aria-hidden="true"
                    />
                    <strong>{item.name}</strong>
                  </span>
                  <span>
                    {item.enabled
                      ? item.strategy === 'observe'
                        ? 'Watching'
                        : 'Running'
                      : 'Paused'}
                    {' · '}
                    {item.excludedProjectIds?.length
                      ? `All but ${item.excludedProjectIds.length} project${item.excludedProjectIds.length === 1 ? '' : 's'}`
                      : item.projectIds.length === 1
                        ? '1 project'
                        : item.projectIds.length
                          ? `${item.projectIds.length} projects`
                          : 'All projects'}
                  </span>
                </button>
              ))}
            </nav>
            <div className="orchestrator-instances-list">
              {state.instances
                .filter((item) => item.id === selectedInstance?.id)
                .map((instance) => {
                  const scopedProjects = instance.projectIds.length
                    ? projects.filter((p) => instance.projectIds.includes(p.id))
                    : projects;
                  const scopedProjectIds = new Set(scopedProjects.map((p) => p.id));

                  const scopeNames = instance.excludedProjectIds?.length
                    ? `All projects except ${instance.excludedProjectIds
                        .map((id) => projects.find((p) => p.id === id)?.name ?? `Project ${id}`)
                        .join(', ')}`
                    : instance.projectIds.length
                      ? instance.projectIds
                          .map((id) => projects.find((p) => p.id === id)?.name ?? `Project ${id}`)
                          .join(', ')
                      : 'All projects';
                  const providerNames = instance.providers
                    .map((id) => PROVIDER_LABELS[id] ?? id)
                    .join(', ');

                  const todoCount = scopedProjects.reduce(
                    (acc, p) => acc + (p.cardCounts?.todo ?? 0),
                    0,
                  );
                  const inProgressCount = scopedProjects.reduce(
                    (acc, p) => acc + (p.cardCounts?.in_progress ?? 0),
                    0,
                  );
                  const reviewCount = scopedProjects.reduce(
                    (acc, p) => acc + (p.cardCounts?.review ?? 0),
                    0,
                  );
                  const doneCount = scopedProjects.reduce(
                    (acc, p) => acc + (p.cardCounts?.done ?? 0),
                    0,
                  );
                  const totalCards = todoCount + inProgressCount + reviewCount + doneCount;
                  const donePercent =
                    totalCards > 0 ? Math.round((doneCount / totalCards) * 100) : 0;

                  const activeRuns = liveFeed.runs.filter(
                    (r) =>
                      (scopedProjectIds.has(r.projectId) || r.orchestratorId === instance.id) &&
                      (r.status === 'running' || r.status === 'queued'),
                  );
                  const activeRunCards = new Set(
                    (liveFeed.liveAssignments ?? activeRuns)
                      .map((run) => run.cardId)
                      .filter((id) => id != null),
                  );
                  const activeSessions = sessions.filter(
                    (s) =>
                      scopedProjectIds.has(s.projectId) &&
                      s.status === 'running' &&
                      !s.orchestratorId,
                  );
                  const chatSession =
                    sessions
                      .filter((s) => s.orchestratorId === instance.id)
                      .sort((a, b) => b.id - a.id)[0] ?? null;
                  const collapsed = isCollapsed(instance.id);
                  const section = (key: string) => ({
                    collapsed: isCollapsed(`${instance.id}:${key}`),
                    toggle: () => toggle(`${instance.id}:${key}`),
                  });
                  const progressSection = section('progress');
                  const attentionSection = section('attention');
                  const workSection = section('work');
                  const scopedInFlightCards = inFlightCards.filter((c) =>
                    scopedProjectIds.has(c.projectId),
                  );
                  const liveAssignments = liveFeed.liveAssignments ?? activeRuns;
                  const liveWorkersCount =
                    (liveFeed.summary?.live ?? activeRuns.length) + activeSessions.length;
                  // Cards in progress with no live worker still count as being worked on; cards
                  // in Review wait for a person and show in Board, so they are left out here.
                  // A session staffs every card in its queue (PM-1088), not only its focus.
                  const unstaffedCards = scopedInFlightCards.filter(
                    (c) =>
                      c.status === 'in_progress' &&
                      !activeRunCards.has(c.id) &&
                      !activeSessions.some((s) => sessionOwnsCard(s, c.id)),
                  );
                  const totalBeingWorkedOnCount = liveWorkersCount + unstaffedCards.length;

                  const scopedProjectAttention = scopedProjects.flatMap((p) =>
                    projectAttention(p).map((item) => ({ project: p, ...item })),
                  );
                  const reviewRunsInScope = reviewFeed.runs.filter(
                    (r) =>
                      (scopedProjectIds.has(r.projectId) || r.orchestratorId === instance.id) &&
                      (r.status === 'failed' || r.status === 'succeeded') &&
                      !r.validation,
                  );
                  const totalAttentionCount =
                    scopedProjectAttention.length +
                    (reviewFeed.summary?.awaitingReview ?? reviewRunsInScope.length);

                  const beingWorkedOnAttentionCount = scopedProjectAttention.filter(
                    ({ project: p }) => {
                      return (
                        liveAssignments.some((r) => r.projectId === p.id) ||
                        activeSessions.some((s) => s.projectId === p.id) ||
                        scopedInFlightCards.some(
                          (c) =>
                            c.projectId === p.id && c.title.toLowerCase().includes('attention'),
                        )
                      );
                    },
                  ).length;

                  return (
                    <article
                      className="orchestrator-instance"
                      key={instance.id}
                      data-collapsed={collapsed || undefined}
                    >
                      <div className="orchestrator-instance-head">
                        <div className="orchestrator-instance-title">
                          <button
                            {...collapseButtonProps(instance.name, collapsed, () =>
                              toggle(instance.id),
                            )}
                          />
                          <span
                            className={`orchestrator-status-dot ${instance.enabled ? 'active' : ''}`}
                            title={instance.enabled ? 'Running' : 'Paused'}
                          />
                          <h3>{instance.name}</h3>
                          <span className={instance.enabled ? 'badge badge-done' : 'badge'}>
                            {!instance.enabled
                              ? 'Paused'
                              : instance.strategy === 'observe'
                                ? 'Watching'
                                : 'Running'}
                          </span>
                        </div>
                        <div className="orchestrator-actions">
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={busy}
                            onClick={() =>
                              void perform(() =>
                                api.saveOrchestrator({ ...instance, enabled: !instance.enabled }),
                              )
                            }
                          >
                            {instance.enabled ? 'Pause' : 'Start'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={busy || Boolean(state.status?.executing) || !instance.enabled}
                            title={
                              instance.enabled
                                ? "Check this orchestrator's boards now"
                                : 'Start it to check'
                            }
                            onClick={() => void perform(() => api.tickOrchestrators(instance.id))}
                          >
                            {busy || state.status?.executing ? 'Checking…' : 'Check now'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={busy}
                            onClick={() => {
                              openDraft(instance);
                              setShowForm(true);
                            }}
                          >
                            Edit
                          </button>
                          <ConfirmDelete
                            label={`Delete ${instance.name}`}
                            text="Delete"
                            heading={`Delete orchestrator "${instance.name}"?`}
                            message="This removes the orchestrator and its settings. Workers it started keep running until they finish."
                            confirmLabel="Delete orchestrator"
                            onConfirm={() =>
                              perform(async () => {
                                await api.deleteOrchestrator(instance.id);
                                if (draft.id === instance.id) {
                                  setDraft(defaults);
                                  setShowForm(false);
                                }
                              })
                            }
                          />
                        </div>
                      </div>
                      <p className="orchestrator-instance-about">
                        Looks after <strong>{scopeNames}</strong> · works with {providerNames} · up
                        to {instance.maxWorkers} run workers ({instance.maxWorkersPerProject} per
                        project, {instance.maxWorkersPerProvider} per provider; sessions follow the
                        project CLI limit) · keeps {instance.reservePercent}% quota in reserve
                      </p>
                      <div className="orchestrator-pills">
                        <span className="orchestrator-pill">
                          {instance.strategy === 'observe'
                            ? 'Watch only: suggests, never starts workers'
                            : 'Starts workers on its own'}
                        </span>
                        {instance.followDashboardAttention && (
                          <span
                            className="orchestrator-pill orchestrator-pill-accent"
                            title="Turns Dashboard issues (uncommitted, unpushed, stale…) into follow-up tasks"
                          >
                            Follows up Dashboard issues
                          </span>
                        )}
                        {instance.pruneDashboardAttention && (
                          <span
                            className="orchestrator-pill"
                            title="Removes follow-up tasks once their issue is resolved"
                          >
                            Cleans up resolved issues
                          </span>
                        )}
                        {instance.allowUnknownQuota && (
                          <span
                            className="orchestrator-pill orchestrator-pill-warning"
                            title="Starts workers even when a provider's remaining quota is unknown"
                          >
                            ⚠ Unknown quota allowed
                          </span>
                        )}
                      </div>

                      {collapsed && (
                        <p className="orchestrator-instance-summary">
                          {todoCount} to do · {inProgressCount} in progress · {reviewCount} review ·{' '}
                          {totalAttentionCount} need you · {liveWorkersCount} live worker
                          {liveWorkersCount === 1 ? '' : 's'}
                        </p>
                      )}
                      <OrchestratorChat
                        instance={instance}
                        session={chatSession}
                        disabled={busy}
                        onChanged={() => void perform(async () => undefined)}
                      />
                      <OrchestratorGoals
                        instance={instance}
                        projects={scopedProjects.map((p) => ({ id: p.id, name: p.name }))}
                        allProjectIds={projects.map((p) => p.id)}
                      />

                      {(runs.some((run) => run.orchestratorId === instance.id) ||
                        runFeed.error ||
                        runFeed.previous) && (
                        <details
                          className="orchestrator-owned-runs"
                          id={`orchestrator-runs-${instance.id}`}
                          open={Boolean(
                            search.get('run') &&
                            runs.some(
                              (run) =>
                                run.orchestratorId === instance.id &&
                                String(run.id) === search.get('run'),
                            ),
                          )}
                        >
                          <summary>
                            Dispatched runs (
                            {runs.filter((run) => run.orchestratorId === instance.id).length} shown)
                          </summary>
                          {runs
                            .filter((run) => run.orchestratorId === instance.id)
                            .map((run) => (
                              <RunCard
                                key={run.id}
                                run={run}
                                now={Date.now()}
                                onChanged={() => void perform(async () => undefined)}
                                onDeleted={() => void perform(async () => undefined)}
                              />
                            ))}
                          {runFeed.error && (
                            <p role="alert" className="error-banner">
                              {runFeed.error}
                            </p>
                          )}
                          {(runFeed.previous || runFeed.next) && (
                            <nav
                              className="orchestrator-result-links"
                              aria-label="Run history pages"
                            >
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={runFeed.loading || !runFeed.previous}
                                onClick={runFeed.previous}
                              >
                                Previous
                              </button>
                              <span>History page {runFeed.page}</span>
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={runFeed.loading || !runFeed.next}
                                onClick={runFeed.next}
                              >
                                Next
                              </button>
                            </nav>
                          )}
                          {!runFeed.loading &&
                            !runs.some((run) => run.orchestratorId === instance.id) && (
                              <p className="faint">
                                Runs started by this orchestrator appear here, with output and
                                review controls.
                              </p>
                            )}
                        </details>
                      )}

                      {/* Needs you: issues and failures in scope */}
                      <div
                        className="orchestrator-scope-section orchestrator-attention-section"
                        data-collapsed={attentionSection.collapsed || undefined}
                      >
                        <div className="orchestrator-scope-section-head">
                          <div className="orchestrator-section-title-group">
                            <button
                              {...collapseButtonProps(
                                'Needs you',
                                attentionSection.collapsed,
                                attentionSection.toggle,
                              )}
                            />
                            <span
                              className={`orchestrator-pulse-dot ${totalAttentionCount > 0 ? 'warning' : 'clean'}`}
                              aria-hidden="true"
                            />
                            <span className="orchestrator-subheading">Needs you</span>
                            <span
                              className={
                                totalAttentionCount > 0 ? 'badge badge-danger' : 'badge badge-done'
                              }
                            >
                              {totalAttentionCount > 0
                                ? `${totalAttentionCount} issue${totalAttentionCount === 1 ? '' : 's'}`
                                : reviewFeed.error
                                  ? 'Unavailable'
                                  : reviewFeed.loading
                                    ? 'Checking'
                                    : 'Clean'}
                            </span>
                            {beingWorkedOnAttentionCount > 0 && (
                              <span
                                className="badge badge-in-progress"
                                title="Items with active workers resolving them"
                              >
                                {`${beingWorkedOnAttentionCount} being worked on`}
                              </span>
                            )}
                          </div>
                          <div className="orchestrator-section-actions">
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={busy || scopedProjectAttention.length === 0}
                              title={
                                scopedProjectAttention.length
                                  ? 'Create follow-up tasks for project issues within this orchestrator?s limits'
                                  : 'No project issues to fix; review run results individually'
                              }
                              onClick={() => void resolvePending(instance)}
                            >
                              Fix all
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busy}
                              title="Remove follow-up tasks whose issue is already resolved"
                              onClick={() =>
                                void perform(() => api.pruneOrchestratorAttention(instance.id))
                              }
                            >
                              Clear resolved
                            </button>
                          </div>
                        </div>
                        <RunFeedPages feed={reviewFeed} label="Review" />
                        {totalAttentionCount === 0 && !reviewFeed.loading && !reviewFeed.error ? (
                          <p className="faint orchestrator-attention-clean">
                            ✓ Nothing needs you right now.
                          </p>
                        ) : (
                          <div className="orchestrator-attention-grid">
                            {scopedProjectAttention.map(({ project: p, kind, detail }) => {
                              const runningRun = liveAssignments.find((r) => r.projectId === p.id);
                              const runningSession = activeSessions.find(
                                (s) => s.projectId === p.id,
                              );
                              const inFlightAttentionCard = scopedInFlightCards.find(
                                (c) =>
                                  c.projectId === p.id &&
                                  c.title.toLowerCase().includes('attention'),
                              );
                              const isWorkedOn = Boolean(
                                runningRun || runningSession || inFlightAttentionCard,
                              );

                              return (
                                <div
                                  key={`att-${p.id}-${kind}`}
                                  className="orchestrator-attention-item"
                                >
                                  <span
                                    className={`badge${kind === 'Folder missing' || kind === 'Scan failed' ? ' badge-danger' : ' badge-attention'}`}
                                  >
                                    {kind}
                                  </span>
                                  <div className="attention-item-info">
                                    <Link
                                      to={`/projects/${p.id}`}
                                      className="attention-proj truncate"
                                    >
                                      {p.name}
                                    </Link>
                                    <span
                                      className="attention-detail faint truncate"
                                      title={detail}
                                    >
                                      {detail}
                                    </span>
                                  </div>
                                  <div className="attention-item-actions">
                                    {isWorkedOn ? (
                                      <>
                                        <span
                                          className="badge badge-in-progress"
                                          title="Currently being worked on"
                                        >
                                          <span
                                            className="orchestrator-pulse-dot pulse in-progress-dot"
                                            aria-hidden="true"
                                          />
                                          Being worked on
                                        </span>
                                        {runningRun && (
                                          <Link
                                            to={
                                              activeRuns.find((r) => r.id === runningRun.id)
                                                ?.orchestratorId
                                                ? `/orchestrators?orchestrator=${activeRuns.find((r) => r.id === runningRun.id)?.orchestratorId}&run=${runningRun.id}#orchestrator-runs-${activeRuns.find((r) => r.id === runningRun.id)?.orchestratorId}`
                                                : '/workspace'
                                            }
                                            className="worker-action-link"
                                            title="Open terminal"
                                          >
                                            Terminal →
                                          </Link>
                                        )}
                                        {runningSession && !runningRun && (
                                          <Link
                                            to={`/workspace?open=${runningSession.id}`}
                                            className="worker-action-link"
                                            title="Open session"
                                          >
                                            Session →
                                          </Link>
                                        )}
                                      </>
                                    ) : (
                                      <>
                                        <button
                                          type="button"
                                          className="btn btn-xs btn-primary attention-resolve-btn"
                                          disabled={busy}
                                          title="Create a follow-up task and let this orchestrator start a worker on it (within its limits)"
                                          onClick={() => void resolvePending(instance, p.id)}
                                        >
                                          Fix
                                        </button>
                                        <button
                                          type="button"
                                          className="btn btn-xs link-button faint"
                                          disabled={busy}
                                          title="Hide this issue without running an agent"
                                          onClick={() =>
                                            void perform(async () => {
                                              await api.dismissOrchestratorAttention(p.id, [kind]);
                                              await api.pruneOrchestratorAttention(
                                                instance.id,
                                                p.id,
                                              );
                                            })
                                          }
                                        >
                                          Dismiss
                                        </button>
                                      </>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                            {reviewRunsInScope.map((run) => {
                              const proj = projects.find((p) => p.id === run.projectId);
                              return (
                                <div key={`fail-${run.id}`} className="orchestrator-attention-item">
                                  <span
                                    className={
                                      run.status === 'failed'
                                        ? 'badge badge-danger'
                                        : 'badge badge-attention'
                                    }
                                  >
                                    {run.status === 'failed' ? 'Failed run' : 'Needs review'}
                                  </span>
                                  <div className="attention-item-info">
                                    <span className="attention-proj truncate">
                                      {proj?.name ?? `Project ${run.projectId}`}
                                    </span>
                                    <span
                                      className="attention-detail faint truncate"
                                      title={run.error ?? run.name}
                                    >
                                      {run.name}:{' '}
                                      {run.error ??
                                        (run.status === 'failed'
                                          ? 'Execution failed'
                                          : 'Finished; review before accepting')}
                                    </span>
                                  </div>
                                  <div className="attention-item-actions">
                                    {run.status === 'failed' && (
                                      <button
                                        type="button"
                                        className="btn btn-xs btn-primary attention-resolve-btn"
                                        disabled={
                                          busy ||
                                          (run.cardId != null && activeRunCards.has(run.cardId))
                                        }
                                        title={
                                          run.cardId != null && activeRunCards.has(run.cardId)
                                            ? 'This task already has an active worker; stop it before retrying'
                                            : 'Retry failed run'
                                        }
                                        onClick={() => void perform(() => api.retryRun(run.id))}
                                      >
                                        Retry
                                      </button>
                                    )}
                                    <Link
                                      to={
                                        run.orchestratorId
                                          ? `/orchestrators?orchestrator=${run.orchestratorId}&run=${run.id}#orchestrator-runs-${run.orchestratorId}`
                                          : `/projects/${run.projectId}?tab=agents`
                                      }
                                      className="worker-action-link"
                                      title="Inspect run and review its result"
                                    >
                                      Review →
                                    </Link>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                        <OrchestratorPending
                          runOwners={
                            new Map(
                              runs
                                .filter((run) => run.orchestratorId)
                                .map((run) => [run.id, run.orchestratorId!]),
                            )
                          }
                          masterId={instance.id}
                          busy={busy}
                          canRun={instance.enabled && instance.strategy !== 'observe'}
                          onFollowUp={(id) => void resolvePending(instance, id)}
                        />
                      </div>

                      {/* Board progress in scope */}
                      <div
                        className="orchestrator-scope-section"
                        data-collapsed={progressSection.collapsed || undefined}
                      >
                        <div className="orchestrator-scope-section-head">
                          <div className="orchestrator-section-title-group">
                            <button
                              {...collapseButtonProps(
                                'Board',
                                progressSection.collapsed,
                                progressSection.toggle,
                              )}
                            />
                            <span className="orchestrator-subheading">Board</span>
                          </div>
                          <div className="orchestrator-section-actions">
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busy}
                              onClick={() =>
                                void perform(async () =>
                                  setPreview({
                                    id: instance.id,
                                    data: await api.previewOrchestrator(instance.id),
                                  }),
                                )
                              }
                            >
                              Preview plan
                            </button>
                            <Link
                              to={
                                instance.projectIds.length === 1
                                  ? `/board?project=${instance.projectIds[0]}`
                                  : '/board'
                              }
                              className="orchestrator-section-link"
                            >
                              View board →
                            </Link>
                          </div>
                        </div>
                        <div className="orchestrator-scope-stats">
                          <div className="orchestrator-scope-stat">
                            <span className="stat-label">To do</span>
                            <span className="stat-num num">{todoCount}</span>
                          </div>
                          <div className="orchestrator-scope-stat">
                            <span className="stat-label">In progress</span>
                            <span className="stat-num num">{inProgressCount}</span>
                          </div>
                          <div className="orchestrator-scope-stat">
                            <span className="stat-label">Review</span>
                            <span className="stat-num num">{reviewCount}</span>
                          </div>
                          <div className="orchestrator-scope-stat">
                            <span className="stat-label">Done</span>
                            <span className="stat-num num">{doneCount}</span>
                          </div>
                        </div>
                        {totalCards > 0 && (
                          <div
                            className="orchestrator-progress-bar"
                            role="progressbar"
                            aria-valuenow={donePercent}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            title={`${donePercent}% completed (${doneCount}/${totalCards} cards)`}
                          >
                            {doneCount > 0 && (
                              <div
                                className="orchestrator-progress-seg seg-done"
                                style={{ width: `${(doneCount / totalCards) * 100}%` }}
                                title={`Done: ${doneCount}`}
                              />
                            )}
                            {reviewCount > 0 && (
                              <div
                                className="orchestrator-progress-seg seg-review"
                                style={{ width: `${(reviewCount / totalCards) * 100}%` }}
                                title={`Review: ${reviewCount}`}
                              />
                            )}
                            {inProgressCount > 0 && (
                              <div
                                className="orchestrator-progress-seg seg-in-progress"
                                style={{ width: `${(inProgressCount / totalCards) * 100}%` }}
                                title={`In progress: ${inProgressCount}`}
                              />
                            )}
                            {todoCount > 0 && (
                              <div
                                className="orchestrator-progress-seg seg-todo"
                                style={{ width: `${(todoCount / totalCards) * 100}%` }}
                                title={`To do: ${todoCount}`}
                              />
                            )}
                          </div>
                        )}
                      </div>

                      {preview?.id === instance.id && (
                        <section className="orchestrator-plan-preview" aria-label="Plan preview">
                          <div className="orchestrator-plan-preview-head">
                            <div className="orchestrator-plan-preview-title">
                              <h4>Plan preview</h4>
                              <span className="badge">
                                Snapshot {formatEventTime(preview.data.at)}
                              </span>
                            </div>
                            <button
                              type="button"
                              className="link-button"
                              onClick={() => setPreview(null)}
                            >
                              Close preview
                            </button>
                          </div>
                          <p className="orchestrator-plan-preview-desc">
                            No work was started.{' '}
                            {instance.strategy === 'observe'
                              ? 'Observe reports these proposals only.'
                              : !instance.enabled
                                ? 'Paused; start to allow dispatch.'
                                : 'Actual dispatch rechecks quota and capacity before assigning work.'}
                          </p>
                          {preview.data.summary && (
                            <p className="faint">
                              {preview.data.total} tasks: {preview.data.summary.dispatch} ready,{' '}
                              {preview.data.summary.review} review, {preview.data.summary.wait}{' '}
                              waiting. Showing{' '}
                              {preview.data.decisions.length ? (preview.data.offset ?? 0) + 1 : 0}-
                              {(preview.data.offset ?? 0) + preview.data.decisions.length}.
                            </p>
                          )}
                          {!preview.data.decisions.length ? (
                            <p className="orchestrator-preview-empty">No board tasks in scope.</p>
                          ) : (
                            <ul className="orchestrator-plan-decisions-list">
                              {preview.data.decisions.map((d) => (
                                <li key={d.cardId} className="orchestrator-plan-decision-item">
                                  {/* What happens, which card and agent; why and what to do; how
                                      busy and how many tries (PM-451). */}
                                  <div className="plan-decision-head">
                                    <span
                                      className={
                                        d.action === 'dispatch'
                                          ? 'badge badge-done'
                                          : d.action === 'review'
                                            ? 'badge badge-attention'
                                            : 'badge'
                                      }
                                    >
                                      {d.action === 'dispatch'
                                        ? 'Will dispatch'
                                        : d.action === 'review'
                                          ? 'Review'
                                          : d.waitReason
                                            ? (WAIT_REASON_LABELS[d.waitReason] ?? 'Wait')
                                            : 'Wait'}
                                    </span>
                                    <Link
                                      to={`/board?project=${d.projectId}&card=${d.cardId}`}
                                      className="event-card-link"
                                      title={`Open card PM-${d.cardId}`}
                                    >
                                      PM-{d.cardId}
                                    </Link>
                                    {d.providerId && (
                                      <span className="badge">
                                        {PROVIDER_LABELS[d.providerId] ?? d.providerId}
                                      </span>
                                    )}
                                  </div>
                                  <div className="plan-decision-body">
                                    <span className="plan-decision-reason">{d.reason}</span>
                                    <OrchestratorNextStep decision={d} />
                                    {d.providerBlockers?.length ? (
                                      <ul>
                                        {d.providerBlockers.map((blocker) => (
                                          <li key={blocker.providerId}>
                                            {PROVIDER_LABELS[blocker.providerId] ??
                                              blocker.providerId}
                                            : <OrchestratorProviderRecovery blocker={blocker} />
                                          </li>
                                        ))}
                                      </ul>
                                    ) : null}
                                  </div>
                                  {(Boolean(d.occupancy?.externalWorkers) || Boolean(d.retry)) && (
                                    <div className="plan-decision-meta faint">
                                      {d.occupancy && d.occupancy.externalWorkers > 0 && (
                                        <span>
                                          Workers: {d.occupancy.managedWorkers} own ·{' '}
                                          {d.occupancy.externalWorkers} others
                                        </span>
                                      )}
                                      {d.retry && (
                                        <span>
                                          Tries: {d.retry.attemptsUsed} of 3
                                          {d.retry.blocker ? ` · ${d.retry.blocker}` : ''}
                                          {d.retry.retryAt
                                            ? ` · cooldown until ${formatEventTime(d.retry.retryAt)}`
                                            : ''}
                                        </span>
                                      )}
                                    </div>
                                  )}
                                </li>
                              ))}
                            </ul>
                          )}
                          {(preview.data.total ?? 0) > (preview.data.limit ?? 100) && (
                            <div className="orchestrator-result-links">
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={busy || !preview.data.offset}
                                onClick={() =>
                                  void perform(async () =>
                                    setPreview({
                                      id: instance.id,
                                      data: await api.previewOrchestrator(
                                        instance.id,
                                        Math.max(
                                          0,
                                          (preview.data.offset ?? 0) - (preview.data.limit ?? 100),
                                        ),
                                      ),
                                    }),
                                  )
                                }
                              >
                                Previous tasks
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={
                                  busy ||
                                  (preview.data.offset ?? 0) + preview.data.decisions.length >=
                                    (preview.data.total ?? 0)
                                }
                                onClick={() =>
                                  void perform(async () =>
                                    setPreview({
                                      id: instance.id,
                                      data: await api.previewOrchestrator(
                                        instance.id,
                                        (preview.data.offset ?? 0) + (preview.data.limit ?? 100),
                                      ),
                                    }),
                                  )
                                }
                              >
                                Next tasks
                              </button>
                            </div>
                          )}
                        </section>
                      )}

                      {/* Being worked on in scope */}
                      <div
                        className="orchestrator-scope-section"
                        data-collapsed={workSection.collapsed || undefined}
                      >
                        <div className="orchestrator-scope-section-head">
                          <div className="orchestrator-section-title-group">
                            <button
                              {...collapseButtonProps(
                                'Working now',
                                workSection.collapsed,
                                workSection.toggle,
                              )}
                            />
                            <span
                              className={`orchestrator-pulse-dot ${totalBeingWorkedOnCount > 0 ? 'pulse' : ''}`}
                              aria-hidden="true"
                            />
                            <span className="orchestrator-subheading">Working now</span>
                            <span
                              className={totalBeingWorkedOnCount > 0 ? 'badge badge-done' : 'badge'}
                            >
                              {`${totalBeingWorkedOnCount} active`}
                            </span>
                          </div>
                          <Link to="/workspace" className="orchestrator-section-link">
                            All terminals →
                          </Link>
                        </div>
                        <RunFeedPages feed={liveFeed} label="Live workers" />
                        {totalBeingWorkedOnCount === 0 && !liveFeed.loading && !liveFeed.error ? (
                          <p className="faint orchestrator-workers-empty">
                            Nothing is being worked on right now.
                          </p>
                        ) : (
                          <div className="orchestrator-workers-grid">
                            {activeRuns.map((run) => {
                              const proj = projects.find((p) => p.id === run.projectId);
                              return (
                                <div key={`run-${run.id}`} className="orchestrator-worker-card">
                                  <div className="worker-card-head">
                                    <span
                                      className={`worker-dot ${run.status === 'running' ? 'running' : 'queued'}`}
                                      title={run.status === 'running' ? 'Running' : 'Queued'}
                                    />
                                    <span
                                      className="worker-name truncate"
                                      title={run.name || `Run #${run.id}`}
                                    >
                                      {run.name || `Run #${run.id}`}
                                    </span>
                                    <span className="badge">
                                      {PROVIDER_LABELS[run.providerId] ?? run.providerId}
                                    </span>
                                  </div>
                                  <div className="worker-card-meta">
                                    {proj && (
                                      <span className="worker-proj truncate">{proj.name}</span>
                                    )}
                                    {run.cardId && (
                                      <Link
                                        to={`/board?project=${run.projectId}&card=${run.cardId}`}
                                        className="event-card-link"
                                        title={`View card PM-${run.cardId}`}
                                      >
                                        {`PM-${run.cardId}`}
                                      </Link>
                                    )}
                                    <Link
                                      to="/workspace"
                                      className="worker-action-link"
                                      title="Open workspace"
                                    >
                                      Workspace →
                                    </Link>
                                  </div>
                                </div>
                              );
                            })}
                            {activeSessions.map((session) => {
                              const proj = projects.find((p) => p.id === session.projectId);
                              return (
                                <div
                                  key={`session-${session.id}`}
                                  className="orchestrator-worker-card"
                                >
                                  <div className="worker-card-head">
                                    <span className="worker-dot running" title="Running" />
                                    <span
                                      className="worker-name truncate"
                                      title={session.name || `Session #${session.id}`}
                                    >
                                      {session.name || `Session #${session.id}`}
                                    </span>
                                    <span className="badge">
                                      {PROVIDER_LABELS[session.providerId] ?? session.providerId}
                                    </span>
                                  </div>
                                  <div className="worker-card-meta">
                                    {proj && (
                                      <span className="worker-proj truncate">{proj.name}</span>
                                    )}
                                    {session.cardId && (
                                      <Link
                                        to={`/board?project=${session.projectId}&card=${session.cardId}`}
                                        className="event-card-link"
                                        title={`View card PM-${session.cardId}`}
                                      >
                                        {`PM-${session.cardId}`}
                                      </Link>
                                    )}
                                    <Link
                                      to={`/workspace?open=${session.id}`}
                                      className="worker-action-link"
                                      title="Open terminal in workspace"
                                    >
                                      Terminal →
                                    </Link>
                                  </div>
                                </div>
                              );
                            })}
                            {unstaffedCards.map((card) => (
                              <div key={`card-${card.id}`} className="orchestrator-worker-card">
                                <div className="worker-card-head">
                                  <span
                                    className="worker-dot queued"
                                    title="In progress, no live worker"
                                  />
                                  <span className="worker-name truncate" title={card.title}>
                                    {card.title}
                                  </span>
                                  <span className="badge">No worker</span>
                                </div>
                                <div className="worker-card-meta">
                                  <span className="worker-proj truncate">{card.projectName}</span>
                                  <Link
                                    to={`/board?project=${card.projectId}&card=${card.id}`}
                                    className="event-card-link"
                                    title={`View card ${card.key}`}
                                  >
                                    {card.key}
                                  </Link>
                                  <Link
                                    to={`/board?project=${card.projectId}&card=${card.id}`}
                                    className="worker-action-link"
                                    title="Open board"
                                  >
                                    Board →
                                  </Link>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </article>
                  );
                })}
            </div>
          </div>
        )}
      </section>

      {/* Configuration: a modal dialog over the page when orchestrators exist (PM-73); inline as
          the page's first-run content when there are none yet. */}
      {isFormVisible && (
        <OrchestratorFormShell
          modal={state.instances.length > 0}
          title={draft.id ? 'Edit orchestrator' : 'New orchestrator'}
          onClose={() => {
            setDraft(defaults);
            setShowForm(false);
          }}
        >
          <section className="panel orchestrator-form-panel">
            <div className="panel-header">
              <div>
                <h2>{draft.id ? 'Edit orchestrator' : 'New orchestrator'}</h2>
                <p className="faint" style={{ margin: '4px 0 0' }}>
                  {draft.id
                    ? `Updating configuration for "${draft.name}"`
                    : 'Choose the projects it looks after, which agents it may start and how many at once.'}
                </p>
              </div>
              {/* Save at the top too, so a long form saves without scrolling (PM-549). */}
              <div className="orchestrator-form-header-actions">
                {state.instances.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      setDraft(defaults);
                      setShowForm(false);
                    }}
                  >
                    Cancel edit
                  </button>
                )}
                <button
                  type="submit"
                  form="orchestrator-form"
                  className="btn btn-sm btn-primary"
                  disabled={busy}
                >
                  Save
                </button>
              </div>
            </div>
            <form
              id="orchestrator-form"
              className="orchestrator-form"
              onSubmit={(event) => {
                event.preventDefault();
                void perform(async () => {
                  // The scope as the chosen mode means it (PM-528).
                  const {
                    excludedProjectIds: _excluded,
                    chatModel: rawChatModel,
                    chatBackups: rawChatBackups,
                    workerModels: rawWorkerModels,
                    ...rest
                  } = draft;
                  void _excluded;
                  const cleanTarget = (t: OrchestratorModelTarget): OrchestratorModelTarget => ({
                    providerId: t.providerId,
                    ...(t.model?.trim() ? { model: t.model.trim() } : {}),
                    ...(t.reasoningEffort?.trim()
                      ? { reasoningEffort: t.reasoningEffort.trim() }
                      : {}),
                  });
                  const modelFields = {
                    ...(rawChatModel ? { chatModel: cleanTarget(rawChatModel) } : {}),
                    ...(rawChatBackups?.length
                      ? { chatBackups: rawChatBackups.map(cleanTarget) }
                      : {}),
                    ...(rawWorkerModels?.length
                      ? { workerModels: rawWorkerModels.map(cleanTarget) }
                      : {}),
                  };
                  const excluded = (draft.excludedProjectIds ?? []).filter((id) =>
                    projects.some((p) => p.id === id),
                  );
                  await api.saveOrchestrator(
                    scopeMode === 'except' && excluded.length
                      ? { ...rest, ...modelFields, projectIds: [], excludedProjectIds: excluded }
                      : scopeMode === 'all' || scopeMode === 'except'
                        ? { ...rest, ...modelFields, projectIds: [] }
                        : { ...rest, ...modelFields },
                  );
                  setDraft(defaults);
                  setShowForm(false);
                });
              }}
            >
              <div className="orchestrator-form-section">
                <h3 className="orchestrator-form-section-title">What it looks after</h3>
                <div className="orchestrator-form-grid">
                  <label>
                    Name
                    <input
                      className="input"
                      required
                      maxLength={120}
                      value={draft.name}
                      onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                    />
                  </label>
                  <label>
                    Project scope
                    <Dropdown
                      label="Project scope"
                      value={scopeMode}
                      onChange={(mode) => setScopeMode(mode)}
                      options={[
                        { value: 'all', label: 'All projects', sub: 'Every project, new ones too' },
                        {
                          value: 'except',
                          label: 'All projects except…',
                          sub: 'Every project but the ones you leave out; new ones join',
                        },
                        {
                          value: 'only',
                          label: 'Only these projects',
                          sub: 'Just the ones you pick',
                        },
                      ]}
                    />
                  </label>
                  {scopeMode === 'except' && (
                    <ScopeProjectList
                      heading="Left out"
                      empty="Nothing left out yet, so it looks after every project."
                      addLabel="Leave out a project…"
                      removeVerb="Stop leaving out"
                      ids={draft.excludedProjectIds ?? []}
                      projects={projects}
                      onChange={(excludedProjectIds) => setDraft({ ...draft, excludedProjectIds })}
                    />
                  )}
                  {scopeMode === 'only' && (
                    <ScopeProjectList
                      heading="Looks after"
                      empty="No projects picked yet. Until you add one it looks after every project."
                      addLabel="Add a project…"
                      removeVerb="Remove"
                      ids={draft.projectIds}
                      projects={projects}
                      onChange={(projectIds) => setDraft({ ...draft, projectIds })}
                    />
                  )}
                  <label>
                    Serve first
                    <Dropdown
                      label="Serve first"
                      value={0}
                      onChange={() => {}}
                      multiple={{
                        values: (draft.priorityProjectIds ?? []).filter(draftScope),
                        allValue: 0,
                        onChange: (priorityProjectIds) =>
                          setDraft({ ...draft, priorityProjectIds }),
                      }}
                      options={[
                        { value: 0, label: 'No priority (take turns)' },
                        ...projects
                          .filter((p) => draftScope(p.id))
                          .map((p) => ({ value: p.id, label: p.name })),
                      ]}
                    />
                    <span className="faint">
                      Their cards get workers before any other project's. The rest take turns.
                    </span>
                  </label>
                </div>
              </div>

              <div className="orchestrator-form-section">
                <h3 className="orchestrator-form-section-title">Workers it may start</h3>
                <div className="orchestrator-form-grid">
                  <label>
                    Worker providers
                    <Dropdown
                      label="Worker providers"
                      value="all"
                      onChange={() => {}}
                      multiple={{
                        values: draft.providers,
                        allValue: 'all',
                        onChange: (providers) =>
                          setDraft({
                            ...draft,
                            providers: providers.length ? providers : ['codex'],
                          }),
                      }}
                      options={[
                        { value: 'all', label: 'Reset to Codex' },
                        ...['codex', 'claude', 'antigravity', 'grok', 'opencode'].map((id) => ({
                          value: id,
                          label: PROVIDER_LABELS[id] ?? id,
                        })),
                      ]}
                    />
                  </label>
                  <label>
                    Total run workers
                    <input
                      className="input"
                      type="number"
                      required
                      min={1}
                      max={32}
                      value={draft.maxWorkers}
                      onChange={(e) => setDraft({ ...draft, maxWorkers: Number(e.target.value) })}
                    />
                  </label>
                  <label>
                    Run workers per project
                    <input
                      className="input"
                      type="number"
                      required
                      min={1}
                      max={8}
                      value={draft.maxWorkersPerProject}
                      onChange={(e) =>
                        setDraft({ ...draft, maxWorkersPerProject: Number(e.target.value) })
                      }
                    />
                  </label>
                  <label>
                    Run workers per provider
                    <input
                      className="input"
                      type="number"
                      required
                      min={1}
                      max={16}
                      value={draft.maxWorkersPerProvider}
                      onChange={(e) =>
                        setDraft({ ...draft, maxWorkersPerProvider: Number(e.target.value) })
                      }
                    />
                  </label>
                </div>
              </div>

              <div className="orchestrator-form-section">
                <details
                  open={Boolean(
                    draft.chatModel || draft.chatBackups?.length || draft.workerModels?.length,
                  )}
                >
                  <summary
                    className="orchestrator-form-section-title"
                    style={{ cursor: 'pointer' }}
                  >
                    Main and backup models (optional)
                  </summary>
                  <p className="faint" style={{ fontSize: 12, margin: '6px 0 10px' }}>
                    Pin specific models and ordered fallbacks for the orchestrator chat and workers.
                    When a model hits its limit or fails, the orchestrator moves to the next healthy
                    backup automatically.
                  </p>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'end' }}>
                      <label style={{ minWidth: 140 }}>
                        Main chat provider
                        <select
                          className="input"
                          value={draft.chatModel?.providerId ?? ''}
                          onChange={(e) => {
                            const providerId = e.target.value;
                            setDraft({
                              ...draft,
                              chatModel: providerId
                                ? {
                                    providerId,
                                    model: draft.chatModel?.model,
                                    reasoningEffort: draft.chatModel?.reasoningEffort,
                                  }
                                : undefined,
                            });
                          }}
                        >
                          <option value="">First available</option>
                          {['codex', 'claude', 'antigravity', 'grok', 'opencode'].map((id) => (
                            <option key={id} value={id}>
                              {PROVIDER_LABELS[id] ?? id}
                            </option>
                          ))}
                        </select>
                      </label>
                      {draft.chatModel && (
                        <>
                          <label style={{ flex: 1, minWidth: 140 }}>
                            Main chat model
                            <input
                              className="input"
                              placeholder="CLI default"
                              value={draft.chatModel.model ?? ''}
                              onChange={(e) =>
                                setDraft({
                                  ...draft,
                                  chatModel: { ...draft.chatModel!, model: e.target.value },
                                })
                              }
                            />
                          </label>
                          <label style={{ width: 110 }}>
                            Effort
                            <input
                              className="input"
                              placeholder="default"
                              value={draft.chatModel.reasoningEffort ?? ''}
                              onChange={(e) =>
                                setDraft({
                                  ...draft,
                                  chatModel: {
                                    ...draft.chatModel!,
                                    reasoningEffort: e.target.value,
                                  },
                                })
                              }
                            />
                          </label>
                        </>
                      )}
                    </div>

                    {(
                      [
                        {
                          key: 'chatBackups' as const,
                          title: 'Chat backup models',
                          addLabel: 'Add chat backup',
                        },
                        {
                          key: 'workerModels' as const,
                          title: 'Worker model failover order',
                          addLabel: 'Add worker model',
                        },
                      ] as const
                    ).map(({ key, title, addLabel }) => {
                      const list = draft[key] ?? [];
                      const updateList = (next: OrchestratorModelTarget[]) =>
                        setDraft({ ...draft, [key]: next.length ? next : undefined });
                      return (
                        <div key={key} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          <div
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                            }}
                          >
                            <span style={{ fontSize: 12, fontWeight: 600 }}>{title}</span>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={list.length >= 8}
                              onClick={() =>
                                updateList([...list, { providerId: draft.providers[0] ?? 'codex' }])
                              }
                            >
                              {addLabel}
                            </button>
                          </div>
                          {list.map((entry, idx) => (
                            <div
                              key={`${key}-${idx}`}
                              style={{
                                display: 'flex',
                                gap: 6,
                                flexWrap: 'wrap',
                                alignItems: 'center',
                              }}
                            >
                              <select
                                className="input"
                                aria-label={`${title} ${idx + 1} provider`}
                                style={{ width: 130 }}
                                value={entry.providerId}
                                onChange={(e) =>
                                  updateList(
                                    list.map((item, i) =>
                                      i === idx ? { ...item, providerId: e.target.value } : item,
                                    ),
                                  )
                                }
                              >
                                {['codex', 'claude', 'antigravity', 'grok', 'opencode'].map(
                                  (id) => (
                                    <option key={id} value={id}>
                                      {PROVIDER_LABELS[id] ?? id}
                                    </option>
                                  ),
                                )}
                              </select>
                              <input
                                className="input"
                                aria-label={`${title} ${idx + 1} model`}
                                style={{ flex: 1, minWidth: 130 }}
                                placeholder="Model ID (optional)"
                                value={entry.model ?? ''}
                                onChange={(e) =>
                                  updateList(
                                    list.map((item, i) =>
                                      i === idx ? { ...item, model: e.target.value } : item,
                                    ),
                                  )
                                }
                              />
                              <input
                                className="input"
                                aria-label={`${title} ${idx + 1} effort`}
                                style={{ width: 92 }}
                                placeholder="Effort"
                                value={entry.reasoningEffort ?? ''}
                                onChange={(e) =>
                                  updateList(
                                    list.map((item, i) =>
                                      i === idx
                                        ? { ...item, reasoningEffort: e.target.value }
                                        : item,
                                    ),
                                  )
                                }
                              />
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={idx === 0}
                                aria-label={`Move ${title} ${idx + 1} up`}
                                onClick={() => {
                                  const next = [...list];
                                  [next[idx - 1], next[idx]] = [next[idx]!, next[idx - 1]!];
                                  updateList(next);
                                }}
                              >
                                Up
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={idx === list.length - 1}
                                aria-label={`Move ${title} ${idx + 1} down`}
                                onClick={() => {
                                  const next = [...list];
                                  [next[idx + 1], next[idx]] = [next[idx]!, next[idx + 1]!];
                                  updateList(next);
                                }}
                              >
                                Down
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm"
                                aria-label={`Remove ${title} ${idx + 1}`}
                                onClick={() => updateList(list.filter((_, i) => i !== idx))}
                              >
                                Remove
                              </button>
                            </div>
                          ))}
                        </div>
                      );
                    })}

                    <label className="checkbox-line">
                      <input
                        type="checkbox"
                        checked={draft.autoReturnToPrimary !== false}
                        onChange={(e) =>
                          setDraft({ ...draft, autoReturnToPrimary: e.target.checked })
                        }
                      />
                      <span>Return chat to primary model automatically once its limit resets</span>
                    </label>
                  </div>
                </details>
              </div>

              <div className="orchestrator-form-section">
                <h3 className="orchestrator-form-section-title">How it works</h3>
                <label>
                  Strategy
                  <Dropdown
                    label="Strategy"
                    value={draft.strategy ?? 'autonomous'}
                    options={[
                      {
                        value: 'observe' as const,
                        label: 'Watch only',
                        sub: 'Shows what is ready and suggests next steps; never starts workers',
                      },
                      {
                        value: 'autonomous' as const,
                        label: 'Start workers on its own',
                        sub: 'Starts ready tasks within your limits and quota; finished work waits for your review',
                      },
                    ]}
                    onChange={(strategy) => setDraft({ ...draft, strategy })}
                  />
                </label>
                <div className="orchestrator-form-grid">
                  <label>
                    Quota reserve (%)
                    <input
                      className="input"
                      type="number"
                      required
                      min={0}
                      max={90}
                      value={draft.reservePercent}
                      onChange={(e) =>
                        setDraft({ ...draft, reservePercent: Number(e.target.value) })
                      }
                    />
                  </label>
                </div>
                <div className="orchestrator-checkboxes">
                  <label className="orchestrator-checkbox">
                    <input
                      type="checkbox"
                      checked={draft.allowUnknownQuota}
                      onChange={(e) => setDraft({ ...draft, allowUnknownQuota: e.target.checked })}
                    />
                    Allow workers when quota is unknown
                  </label>
                  <label className="orchestrator-checkbox">
                    <input
                      type="checkbox"
                      checked={draft.followDashboardAttention ?? false}
                      onChange={(e) =>
                        setDraft({ ...draft, followDashboardAttention: e.target.checked })
                      }
                    />
                    Follow up Dashboard issues (uncommitted, unpushed, stale…)
                  </label>
                  <label className="orchestrator-checkbox">
                    <input
                      type="checkbox"
                      checked={draft.pruneDashboardAttention ?? true}
                      onChange={(e) =>
                        setDraft({ ...draft, pruneDashboardAttention: e.target.checked })
                      }
                    />
                    Remove follow-up tasks once their issue is resolved
                  </label>
                  <label className="orchestrator-checkbox">
                    <input
                      type="checkbox"
                      checked={draft.delegateToSessions ?? true}
                      onChange={(e) => setDraft({ ...draft, delegateToSessions: e.target.checked })}
                    />
                    Chat may hand cards to CLI sessions (an idle one, or a new one within the worker
                    limits)
                  </label>
                  <label className="orchestrator-checkbox">
                    <input
                      type="checkbox"
                      checked={draft.superviseSessions ?? false}
                      onChange={(e) => setDraft({ ...draft, superviseSessions: e.target.checked })}
                    />
                    Auto-continue enrolled sessions while quota permits
                  </label>
                  <p className="faint">
                    Applies to sessions handed cards by this orchestrator, or enrolled in chat.
                    Pauses for questions, drafts, quota waits and completed cards. Stopped sessions
                    need an explicit wake request.
                  </p>
                  <label className="orchestrator-checkbox">
                    <input
                      type="checkbox"
                      checked={draft.autoCheck ?? false}
                      onChange={(e) => setDraft({ ...draft, autoCheck: e.target.checked })}
                    />
                    Check on its own (ask the chat to check pending work when something changes)
                  </label>
                  <p className="faint">
                    Automatic checks run only while the chat is open and idle, at most 4 an hour and
                    5 minutes apart, plus a 30-minute fallback when the board changed. Pause stops
                    them. Each one shows in Activity with its trigger.
                  </p>
                  <label className="orchestrator-checkbox">
                    <input
                      type="checkbox"
                      checked={draft.planFromGoals ?? false}
                      onChange={(e) => setDraft({ ...draft, planFromGoals: e.target.checked })}
                    />
                    Draft the next cards when a project has nothing to do
                  </label>
                  <p className="faint">
                    With Check on its own, the chat reads the project's ROADMAP.md and Backlog and
                    adds up to 3 cards to To do, citing where each came from. A missing or Draft
                    roadmap gives Backlog cards only. It asks again only after the roadmap or the
                    board changes, at most 6 times a day.
                  </p>
                  <label className="orchestrator-checkbox">
                    <input
                      type="checkbox"
                      checked={draft.acceptReviews ?? false}
                      onChange={(e) => setDraft({ ...draft, acceptReviews: e.target.checked })}
                    />
                    Accept finished work itself
                  </label>
                  <p className="faint">
                    The chat verifies each Review card against its requirements and moves it to Done
                    with the evidence, which accepts its finished runs, or back to To do with what
                    is missing. Anything that needs your judgment stays in Review.
                  </p>
                  <label className="orchestrator-checkbox">
                    <input
                      type="checkbox"
                      checked={draft.gitAutonomy ?? false}
                      onChange={(e) => setDraft({ ...draft, gitAutonomy: e.target.checked })}
                    />
                    Git on its own: push, pull requests, merges and branches
                  </label>
                  <p className="faint">
                    The chat pushes verified work and merges pull requests whose checks pass without
                    asking, as each project's own commit author and GitHub account. Force pushes,
                    discarding uncommitted work, deleting the main branch, skipping hooks and
                    deleting repositories are always refused.
                  </p>
                </div>
              </div>

              <p className="faint">
                Saved paused by default. Start authorizes board tasks to run with your agent
                permission settings. Completed work stays available for review.
              </p>
              <div className="orchestrator-actions">
                <button className="btn btn-primary" disabled={busy}>
                  Save{draft.enabled ? ' active orchestrator' : ' orchestrator'}
                </button>
                {state.instances.length > 0 && (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setDraft(defaults);
                      setShowForm(false);
                    }}
                  >
                    Cancel edit
                  </button>
                )}
              </div>
            </form>
          </section>
        </OrchestratorFormShell>
      )}
      <section
        className="panel orchestrator-history-panel"
        data-collapsed={isCollapsed('history') || undefined}
      >
        <div className="orchestrator-history-header">
          <div className="orchestrator-history-title">
            <button
              {...collapseButtonProps('Activity', isCollapsed('history'), () => toggle('history'))}
            />
            <h2>Activity</h2>
            {allCount > 0 && <span className="badge">{allCount}</span>}
          </div>
          {allCount > 0 && (
            <button
              type="button"
              className="link-button faint"
              disabled={busy}
              onClick={() => void perform(() => api.clearOrchestratorEvents())}
            >
              Clear activity
            </button>
          )}
        </div>

        {!allCount ? (
          <p className="faint">What your orchestrators do shows up here.</p>
        ) : (
          <>
            <div className="orchestrator-history-filters" role="group" aria-label="Filter activity">
              <button
                type="button"
                className={`work-chip${historyFilter === 'all' ? ' active' : ''}`}
                onClick={() => setHistoryFilter('all')}
              >
                All <span className="work-chip-count num">{allCount}</span>
              </button>
              {(dispatchedCount > 0 || historyFilter === 'dispatched') && (
                <button
                  type="button"
                  className={`work-chip${historyFilter === 'dispatched' ? ' active' : ''}`}
                  onClick={() => setHistoryFilter('dispatched')}
                >
                  Started work <span className="work-chip-count num">{dispatchedCount}</span>
                </button>
              )}
              {(waitCount > 0 || historyFilter === 'wait') && (
                <button
                  type="button"
                  className={`work-chip${historyFilter === 'wait' ? ' active' : ''}`}
                  onClick={() => setHistoryFilter('wait')}
                >
                  Waiting <span className="work-chip-count num">{waitCount}</span>
                </button>
              )}
              {prunedCount > 0 && (
                <button
                  type="button"
                  className={`work-chip${historyFilter === 'pruned' ? ' active' : ''}`}
                  onClick={() => setHistoryFilter('pruned')}
                >
                  Cleaned up <span className="work-chip-count num">{prunedCount}</span>
                </button>
              )}
              {errorCount > 0 && (
                <button
                  type="button"
                  className={`work-chip${historyFilter === 'error' ? ' active' : ''}`}
                  onClick={() => setHistoryFilter('error')}
                >
                  Errors <span className="work-chip-count num">{errorCount}</span>
                </button>
              )}
            </div>

            {!visibleEvents.length ? (
              <p className="faint">Nothing matches this filter.</p>
            ) : (
              <ul className="orchestrator-events">
                {visibleEvents.map((event, index) => {
                  const owner = state.instances.find((i) => i.id === event.orchestratorId);
                  return (
                    <li key={`${event.at}-${index}`}>
                      <div className="event-meta">
                        <time dateTime={event.at} title={new Date(event.at).toLocaleString()}>
                          {formatEventTime(event.at)}
                        </time>
                        <span className={actionBadgeClass(event.action)}>{event.action}</span>
                        {event.cardId && (
                          <Link
                            to={`/board?card=${event.cardId}`}
                            className="event-card-link"
                            title={`View card PM-${event.cardId}`}
                          >
                            PM-{event.cardId}
                          </Link>
                        )}
                        {Boolean(event.count && event.count > 1) && (
                          <span
                            className="event-count-badge"
                            title={`Repeated ${event.count} times`}
                          >
                            {event.count}×
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        className="event-body event-open"
                        title="Open to read it in full"
                        onClick={() => setOpenEvent(event)}
                      >
                        <span className="event-msg">{event.message}</span>
                        {state.instances.length > 1 && owner && (
                          <span className="event-orchestrator-name faint">({owner.name})</span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}

            {reversedEvents.length > historyLimit && (
              <div className="orchestrator-history-footer">
                <button
                  type="button"
                  className="link-button"
                  onClick={() => setHistoryLimit((prev) => prev + 25)}
                >
                  Show older ({reversedEvents.length - historyLimit} more)
                </button>
              </div>
            )}
          </>
        )}
      </section>
      {cardError && (
        <p role="alert" className="error-banner">
          {cardError}
        </p>
      )}
      {openCard && (
        <CardDialog
          card={openCard}
          projectId={openCard.projectId}
          projects={projects}
          onClose={() => setOpenCard(null)}
          onSaved={() => setOpenCard(null)}
          onDeleted={() => setOpenCard(null)}
        />
      )}
      {openEvent && (
        <ActivityEventDialog
          event={openEvent}
          orchestratorName={
            state.instances.find((i) => i.id === openEvent.orchestratorId)?.name ?? null
          }
          onClose={() => setOpenEvent(null)}
        />
      )}
    </main>
  );
}

/**
 * One Activity entry in full (PM-452): when and which orchestrator, the action and card, and the
 * whole text. The list shows a one-line summary; the text the orchestrator actually wrote (a
 * message to a session, a goal note, a git command) is read on demand by the entry's detailId.
 */
function ActivityEventDialog({
  event,
  orchestratorName,
  onClose,
}: {
  event: OrchestratorEvent;
  orchestratorName: string | null;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);
  useEffect(() => {
    let active = true;
    // Newer entries carry a detailId; older ones are looked up in the goal and message stores.
    (event.detailId
      ? api.orchestratorEventDetail(event.detailId)
      : api.orchestratorEventText(event.orchestratorId, event.action, event.message)
    )
      .then((r) => active && setDetail(r.text))
      .catch(() => active && setMissing(true));
    return () => {
      active = false;
    };
  }, [event]);
  const loading = detail === null && !missing;
  /** The summary already says it all: nothing more to show. */
  const sameAsSummary = detail !== null && event.message.includes(detail.trim());
  return (
    <dialog
      ref={ref}
      className="confirm-dialog activity-event-dialog"
      aria-labelledby="activity-event-title"
      onClose={onClose}
    >
      <div className="dialog-body">
        <h2 id="activity-event-title">
          <span className={actionBadgeClass(event.action)}>{event.action}</span>
          {event.cardId && (
            <Link to={`/board?card=${event.cardId}`} className="event-card-link">
              PM-{event.cardId}
            </Link>
          )}
        </h2>
        <p className="faint activity-event-when">
          <time dateTime={event.at}>{new Date(event.at).toLocaleString()}</time>
          {orchestratorName ? ` · ${orchestratorName}` : ''}
          {event.count && event.count > 1 ? ` · repeated ${event.count} times` : ''}
        </p>
        <p className="activity-event-summary">{event.message}</p>
        {loading && <p className="faint">Loading the full text…</p>}
        {detail !== null && !sameAsSummary && <pre className="activity-event-text">{detail}</pre>}
        {missing && event.detailId && (
          <p className="faint">The full text has aged out; only the summary above is kept.</p>
        )}
      </div>
      <div className="dialog-footer">
        <button type="button" className="btn btn-sm" autoFocus onClick={() => ref.current?.close()}>
          Close
        </button>
      </div>
    </dialog>
  );
}

/**
 * Hosts the orchestrator form: a modal dialog (Esc / Cancel close it, focus stays inside) when
 * there are orchestrators to return to, the plain inline panel otherwise.
 */
function OrchestratorFormShell({
  modal,
  title,
  onClose,
  children,
}: {
  modal: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (modal && dialog && !dialog.open) dialog.showModal();
  }, [modal]);
  if (!modal) return <>{children}</>;
  return (
    <dialog ref={ref} className="orchestrator-form-dialog" aria-label={title} onClose={onClose}>
      {children}
    </dialog>
  );
}

/**
 * The projects a scope leaves out or picks, shown as removable chips with a searchable picker
 * to add more (PM-549). The list is always visible, so what the scope means is never hidden
 * behind a closed dropdown.
 */
function ScopeProjectList({
  heading,
  empty,
  addLabel,
  removeVerb,
  ids,
  projects,
  onChange,
}: {
  heading: string;
  empty: string;
  addLabel: string;
  removeVerb: string;
  ids: number[];
  projects: ProjectSummary[];
  onChange: (ids: number[]) => void;
}) {
  const chosen = ids
    .map((id) => projects.find((p) => p.id === id))
    .filter((p): p is ProjectSummary => Boolean(p));
  const rest = projects.filter((p) => !ids.includes(p.id));
  return (
    <div className="orchestrator-scope-list" role="group" aria-label={heading}>
      <span className="orchestrator-scope-list-heading">
        {heading}
        {chosen.length > 0 && <span className="faint"> · {chosen.length}</span>}
      </span>
      {chosen.length ? (
        <ul className="selected-list">
          {chosen.map((p) => (
            <li key={p.id} className="chip">
              {p.name}
              <button
                type="button"
                className="chip-x"
                aria-label={`${removeVerb} ${p.name}`}
                title={`${removeVerb} ${p.name}`}
                onClick={() => onChange(ids.filter((id) => id !== p.id))}
              >
                ✕
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="faint orchestrator-scope-list-empty">{empty}</p>
      )}
      {rest.length > 0 && (
        <div className="orchestrator-scope-list-add">
          <Dropdown
            label={addLabel}
            value={0}
            searchable
            searchPlaceholder="Find a project"
            onChange={(id) => id && onChange([...ids, id])}
            options={[
              { value: 0, label: addLabel },
              ...rest.map((p) => ({ value: p.id, label: p.name })),
            ]}
          />
        </div>
      )}
    </div>
  );
}

function RunFeedPages({
  feed,
  label,
}: {
  feed: ReturnType<typeof useOrchestratorRuns>;
  label: string;
}) {
  return (
    <div>
      {feed.error && (
        <p role="alert" className="error-banner">
          {feed.error}
        </p>
      )}
      {(feed.previous || feed.next) && (
        <nav className="orchestrator-result-links" aria-label={`${label} pages`}>
          <button
            type="button"
            className="btn btn-sm"
            disabled={feed.loading || !feed.previous}
            onClick={feed.previous}
          >
            Previous
          </button>
          <span>
            {label} page {feed.page}
          </span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={feed.loading || !feed.next}
            onClick={feed.next}
          >
            Next
          </button>
        </nav>
      )}
    </div>
  );
}
