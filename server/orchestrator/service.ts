import { existsSync, readFileSync, statSync } from 'node:fs';
import { SessionSupervision } from './sessionSupervision.js';
import { OrchestratorAssignments } from './assignments.js';
import { randomUUID } from 'node:crypto';
import type { Db } from '../db.js';
import type { AgentSupervisor } from '../agents/supervisor.js';
import {
  getSetting,
  setSetting,
  getCard,
  listSchedulableCards,
  listCardsInFlight,
  cardKey,
  scopeFolders,
  listProjectFolders,
} from '../store.js';
import { resourceBlock } from './resources.js';
import { providerStatuses } from '../agents/providers.js';
import { readLimits } from '../agents/limits.js';
import type {
  OrchestratorOverview,
  OrchestratorCardSummary,
  OrchestratorConfig,
  OrchestratorEvent,
  OrchestratorSituation,
  OrchestratorState,
} from '../../shared/orchestrator.js';
import { buildSituation, cardContext } from './situation.js';
import { listSituationRuns } from './situationRuns.js';
import {
  workspaceRunIds,
  workspaceRunCounts,
  workspaceActionablePage,
  workspaceLiveAssignments,
} from './workspaceRuns.js';
import { planOrchestration, type OrchestratorPlanningSnapshot } from './planner.js';
import {
  classifyFailoverError,
  effectiveWorkerModels,
  OrchestratorFailoverGate,
} from './failoverGate.js';
import { orchestratorSessionIds, ownedCardIds, ownedSessionIds } from './ownedWorkers.js';
import { orchestratorRunLevel } from './runLevel.js';
import { planningRuns } from './planningRuns.js';
import { pendingDatabasePage } from './pendingPage.js';
import { liveRunProjects } from './liveProjects.js';
import { attentionRunIds } from './attentionRuns.js';
import {
  clearDismissedAttention,
  dismissProjectAttention,
  followProjectAttention,
  getDismissedAttention,
  pruneProjectAttention,
} from './attention.js';
import type { ProjectSummary } from '../../shared/types.js';

const KEY = 'master-orchestrators';
const POLICY_REFRESH_BATCH_SIZE = 500;
const OBSERVATION_BATCH_SIZE = 5000;
export class OrchestratorService {
  private owner = randomUUID();
  private executing = false;
  private currentExecution: Promise<void> | null = null;
  private pendingTick: {
    instanceIds: Set<string> | null;
    refreshQuota: boolean;
    promise: Promise<void>;
    resolve: () => void;
    reject: (err: unknown) => void;
  } | null = null;
  private lastTickAt: string | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private started = false;
  private generation = 0;
  private observationQuery?: ReturnType<Db['prepare']>;
  private observationCache = new Map<
    string,
    { raw: string | null; values: Record<string, { action: string; message: string }> }
  >();
  /** Retain a small working set; persisted snapshots remain the source of truth. */
  private cacheObservation(
    id: string,
    snapshot: { raw: string | null; values: Record<string, { action: string; message: string }> },
  ) {
    this.observationCache.delete(id);
    if (snapshot.raw && Buffer.byteLength(snapshot.raw, 'utf8') > 2 * 1024 * 1024) return;
    this.observationCache.set(id, snapshot);
    while (this.observationCache.size > 2)
      this.observationCache.delete(this.observationCache.keys().next().value!);
  }
  private policyQuery?: ReturnType<Db['prepare']>;
  private policyCache?: { raw: string | null; byId: Map<string, OrchestratorConfig> };
  /** Read the persisted value every time; only reuse parsing when its exact bytes match. */
  private currentPolicy(id: string): OrchestratorConfig | undefined {
    this.policyQuery ??= this.db.prepare('SELECT value FROM settings WHERE key = ?');
    const raw = (this.policyQuery.get(KEY) as { value: string } | undefined)?.value ?? null;
    if (!this.policyCache || this.policyCache.raw !== raw) {
      let instances: OrchestratorConfig[] = [];
      try {
        instances = (raw ? (JSON.parse(raw) as OrchestratorState) : null)?.instances ?? [];
      } catch {
        /* Match missing/corrupt settings fallback. */
      }
      this.policyCache = {
        raw,
        byId: new Map(instances.map((instance) => [instance.id, instance])),
      };
    }
    const instance = this.policyCache.byId.get(id);
    return instance && this.withScope(instance);
  }

  /**
   * "All projects except some" (PM-528) as every reader expects it: projectIds listing all
   * projects but the excluded ones, worked out on each read so projects added later join. An
   * exclusion that leaves nothing gives a scope no project matches, never "all".
   */
  private withScope(instance: OrchestratorConfig): OrchestratorConfig {
    const excluded = instance.excludedProjectIds ?? [];
    if (instance.projectIds.length || !excluded.length) return instance;
    const ids = listProjectFolders(this.db)
      .map((p) => p.id)
      .filter((id) => !excluded.includes(id));
    return { ...instance, projectIds: ids.length ? ids : [-1] };
  }

  /** Saves the state with "all except" scopes stored as such, never as the expanded list. */
  private persist(state: OrchestratorState) {
    const { status: _status, ...rest } = state;
    void _status;
    setSetting(this.db, KEY, {
      ...rest,
      instances: state.instances.map((i) =>
        i.excludedProjectIds?.length ? { ...i, projectIds: [] } : i,
      ),
    });
  }

  readonly failoverGate = new OrchestratorFailoverGate();
  private readonly classifiedFailedRuns = new Set<number>();
  readonly sessionSupervision: SessionSupervision;
  constructor(
    private db: Db,
    private supervisor: AgentSupervisor,
    private dataDir: string | null,
    private attentionProjects?: () => ProjectSummary[],
  ) {
    this.sessionSupervision = new SessionSupervision(
      db,
      supervisor,
      dataDir,
      (id) => this.currentPolicy(id),
      (id, action, message, cardId) =>
        this.record({
          orchestratorId: id,
          action,
          message,
          ...(cardId === undefined ? {} : { cardId }),
        }),
    );
  }
  state(): OrchestratorState {
    const saved = getSetting<OrchestratorState>(this.db, KEY) ?? { instances: [], events: [] };
    return {
      ...saved,
      instances: saved.instances.map((instance) => this.withScope(instance)),
      status: {
        executing: this.executing,
        lastTickAt: this.lastTickAt,
        heldTargets: this.failoverGate.snapshot(),
      },
    };
  }
  overview(): OrchestratorOverview {
    const state = this.state();
    const unavailable: OrchestratorOverview['unavailable'] = [];
    const read = <T>(key: OrchestratorOverview['unavailable'][number], get: () => T): T | null => {
      try {
        return get();
      } catch {
        unavailable.push(key);
        return null;
      }
    };
    return {
      version: 1,
      generatedAt: new Date().toISOString(),
      state,
      projects: read('projects', () => this.attentionProjects?.() ?? []),
      sessions: read('sessions', () => {
        const sessions = this.supervisor.listAllSessions();
        const latestChat = new Map<string, number>();
        for (const session of sessions) {
          if (session.orchestratorId && session.id > (latestChat.get(session.orchestratorId) ?? -1))
            latestChat.set(session.orchestratorId, session.id);
        }
        return sessions.filter((session) =>
          session.orchestratorId
            ? latestChat.get(session.orchestratorId) === session.id
            : session.status === 'running',
        );
      }),
      cards: read('cards', () => {
        const rows = this.db
          .prepare(
            `
          SELECT c.id, c.project_id AS projectId, c.title, c.status, p.name AS projectName
          FROM cards c JOIN projects p ON p.id = c.project_id
          WHERE c.status IN ('in_progress', 'review') ORDER BY c.updated_at, c.id
        `,
          )
          .all() as Omit<OrchestratorCardSummary, 'key'>[];
        return rows.map((row) => ({ ...row, key: cardKey(row.id) }));
      }),
      unavailable,
    };
  }
  /**
   * What this orchestrator sees of Home (PM-70): needs attention and being worked on, with the
   * identity to trace each item back. Limited to one master's projects when given.
   */
  situation(
    instanceId?: string,
    includeWork = true,
    projectId?: number,
  ): OrchestratorSituation | null {
    const instance = instanceId ? this.state().instances.find((i) => i.id === instanceId) : null;
    if (instanceId && !instance) return null;
    // A drill-down narrows the configured scope; an empty scope means all projects,
    // so reject disallowed filters before constructing any database projection.
    if (projectId && instance?.projectIds.length && !instance.projectIds.includes(projectId)) {
      return { generatedAt: new Date().toISOString(), needsAttention: [], beingWorkedOn: [] };
    }
    const projectIds = projectId ? [projectId] : instance?.projectIds;
    return buildSituation(
      {
        projects: this.attentionProjects?.() ?? [],
        cards: listCardsInFlight(this.db, projectIds),
        sessions: this.supervisor.listAllSessions(),
        runs: listSituationRuns(this.db, projectIds, includeWork),
        dismissed: (projectId) => getDismissedAttention(this.db, projectId),
        screen: (sessionId) => this.supervisor.sessionScreen(sessionId),
        projectIds,
      },
      includeWork,
    );
  }

  /** Database-backed attention is counted and hydrated only for the requested page. */
  pending(id: string, offset = 0, limit = 20, projectId?: number) {
    const instance = this.state().instances.find((item) => item.id === id);
    if (!instance) return null;
    const now = Date.now();
    if (projectId && instance.projectIds.length && !instance.projectIds.includes(projectId)) {
      return {
        version: 1 as const,
        generatedAt: new Date(now).toISOString(),
        total: 0,
        offset,
        limit,
        items: [],
        nextOffset: null,
      };
    }
    const projectIds = projectId ? [projectId] : instance.projectIds;
    const projects = this.attentionProjects?.() ?? [];
    const sessions = this.supervisor
      .listAllSessions()
      .filter(
        (session) =>
          session.status === 'running' &&
          (!projectIds.length || projectIds.includes(session.projectId)),
      );
    const prefix = buildSituation(
      {
        projects,
        sessions,
        cards: [],
        runs: [],
        projectIds,
        now,
        dismissed: (projectId) => getDismissedAttention(this.db, projectId),
        screen: (sessionId) => this.supervisor.sessionScreen(sessionId),
      },
      false,
    ).needsAttention;
    return pendingDatabasePage(
      this.db,
      projectIds,
      // A session occupies every card it owns (PM-1088), not only its focus.
      sessions.flatMap((session) =>
        session.cards
          ? session.cards.map((c) => c.id)
          : session.cardId == null
            ? []
            : [session.cardId],
      ),
      new Map(projects.map((project) => [project.id, project.name])),
      prefix,
      offset,
      limit,
      now,
    );
  }

  workspaceSummary(id: string) {
    const instance = this.state().instances.find((item) => item.id === id);
    if (!instance) return null;
    return {
      version: 1 as const,
      generatedAt: new Date().toISOString(),
      runs: workspaceRunCounts(this.db, id, instance.projectIds),
    };
  }

  workspaceActionable(
    id: string,
    before?: number,
    limit = 20,
    kind: 'all' | 'live' | 'review' = 'all',
  ) {
    const instance = this.state().instances.find((item) => item.id === id);
    if (!instance) return null;
    const page = workspaceActionablePage(this.db, id, instance.projectIds, before, limit, kind);
    return {
      version: 1 as const,
      generatedAt: new Date().toISOString(),
      ...page,
      summary: workspaceRunCounts(this.db, id, instance.projectIds),
      ...(kind === 'live'
        ? { liveAssignments: workspaceLiveAssignments(this.db, id, instance.projectIds) }
        : {}),
      runs: this.supervisor.getRunsByIds(page.ids),
    };
  }

  /** Selected workspace run feed; old actionable work survives the history page limit. */
  workspaceRuns(id: string, before?: number, limit = 20, focus?: number, historyOnly = false) {
    const instance = this.state().instances.find((item) => item.id === id);
    if (!instance) return null;
    const page = workspaceRunIds(
      this.db,
      id,
      instance.projectIds,
      before,
      limit,
      focus,
      !historyOnly,
    );
    return {
      version: 1 as const,
      generatedAt: new Date().toISOString(),
      ...page,
      runs: this.supervisor.getRunsByIds(page.ids),
    };
  }

  async preview(id: string, offset = 0, limit = 100) {
    const instance = this.state().instances.find((i) => i.id === id);
    if (!instance) return null;
    const providers = await providerStatuses();
    const runs = planningRuns(this.db, instance.projectIds);
    const latestRuns = new Map<number, (typeof runs)[number]>();
    const activeRuns = new Map<number, (typeof runs)[number]>();
    for (const run of runs) {
      if (run.cardId != null && run.id > (latestRuns.get(run.cardId)?.id ?? -1))
        latestRuns.set(run.cardId, run);
      if (
        run.cardId != null &&
        ['queued', 'running'].includes(run.status) &&
        run.id > (activeRuns.get(run.cardId)?.id ?? -1)
      )
        activeRuns.set(run.cardId, run);
    }
    const sessions = this.supervisor.listAllSessions().filter((s) => !s.orchestratorId);
    const decisions = planOrchestration(instance, {
      cards: listSchedulableCards(this.db, instance.projectIds),
      runs,
      sessions,
      ownedSessionIds: ownedSessionIds(this.db, instance.id, sessions),
      orchestratorSessionIds: orchestratorSessionIds(this.db, sessions),
      ownedCardIds: ownedCardIds(this.db, instance.id),
      availableProviders: providers.filter((p) => p.available).map((p) => p.id),
      limits: readLimits(this.dataDir),
      blockedCardIds: new OrchestratorAssignments(this.db).blockedCards(),
      resourceBlock: resourceBlock(scopeFolders(this.db, instance.projectIds)),
      failoverGate: this.failoverGate,
    });
    const page = decisions.slice(offset, offset + limit);
    const retryPlans = new OrchestratorAssignments(this.db).retryPlans(
      Date.now(),
      page.map((decision) => decision.cardId),
    );
    // The level each provider's run would get from Settings (PM-419), looked up once per provider.
    const levels = new Map<string, Awaited<ReturnType<typeof orchestratorRunLevel>>>();
    for (const providerId of new Set(page.map((d) => d.providerId).filter(Boolean)))
      levels.set(providerId!, await orchestratorRunLevel(this.db, providerId!));
    return {
      at: new Date().toISOString(),
      enabled: instance.enabled,
      strategy: instance.strategy ?? 'autonomous',
      total: decisions.length,
      offset,
      limit,
      summary: {
        dispatch: decisions.filter((d) => d.action === 'dispatch').length,
        review: decisions.filter((d) => d.action === 'review').length,
        wait: decisions.filter((d) => d.action === 'wait').length,
      },
      decisions: page.map((decision) => {
        const { waitReason, ...retry } = retryPlans.get(decision.cardId) ?? {
          waitReason: null,
          attemptsUsed: 0,
          attemptsRemaining: 3,
          retryAt: null,
          blocker: null,
        };
        // The planner preserves reservations; preview explains the exact persisted blocker.
        // Live workers and pending reviews keep precedence over retry metadata.
        const explainRetry = decision.waitReason === 'assignment_reserved' && waitReason;
        const activeWorker = decision.waitReason === 'active_worker';
        const latest = activeWorker
          ? activeRuns.get(decision.cardId)
          : latestRuns.get(decision.cardId);
        const inspectRun =
          decision.waitReason === 'review_required' ||
          (explainRetry &&
            (waitReason === 'retry_budget_exhausted' || waitReason === 'retry_cooldown'));
        return {
          ...decision,
          ...((inspectRun || activeWorker) && latest
            ? {
                worker: {
                  runId: latest.id,
                  orchestratorId: latest.orchestratorId ?? null,
                  ...(latest.executionState ? { executionState: latest.executionState } : {}),
                },
              }
            : {}),
          ...(explainRetry ? { waitReason, reason: retry.blocker ?? decision.reason } : {}),
          retry,
          execution: {
            ...((decision.providerId && levels.get(decision.providerId)) || {
              autonomy: 'edit' as const,
            }),
            supervisorAttempts: 1,
            requiresReview: true,
          },
        };
      }),
    };
  }
  save(input: Omit<OrchestratorConfig, 'id'> & { id?: string }): OrchestratorConfig {
    const state = this.state();
    const instance = { ...input, id: input.id ?? randomUUID() };
    const index = state.instances.findIndex((i) => i.id === instance.id);
    if (index < 0) state.instances.push(instance);
    else state.instances[index] = instance;
    this.failoverGate.clearAll();
    this.persist(state);
    return instance;
  }
  clearEvents(): void {
    const state = this.state();
    state.events = [];
    this.db.prepare("DELETE FROM settings WHERE key LIKE 'orchestrator-observations:%'").run();
    this.observationCache.clear();
    this.persist(state);
  }
  delete(id: string): boolean {
    const state = this.state();
    const index = state.instances.findIndex((i) => i.id === id);
    if (index < 0) return false;
    state.instances.splice(index, 1);
    this.db.prepare('DELETE FROM settings WHERE key = ?').run(`orchestrator-observations:${id}`);
    this.observationCache.delete(id);
    this.persist(state);
    return true;
  }
  pruneAttention(
    instanceId?: string,
    projectId?: number,
  ): { prunedCards: number[]; prunedProjects: number[] } {
    const state = this.state();
    const instances = state.instances.filter((i) => !instanceId || i.id === instanceId);
    const projects = this.attentionProjects?.() ?? [];
    const prunedCards: number[] = [];
    const prunedProjects: number[] = [];

    for (const inst of instances) {
      const scopedProjects = inst.projectIds.length
        ? projects.filter(
            (p) => inst.projectIds.includes(p.id) && (!projectId || p.id === projectId),
          )
        : projects.filter((p) => !projectId || p.id === projectId);
      for (const p of scopedProjects) {
        const result = pruneProjectAttention(this.db, p);
        if (result.prunedCardId) {
          prunedCards.push(result.prunedCardId);
          if (!prunedProjects.includes(p.id)) prunedProjects.push(p.id);
          this.event({
            orchestratorId: inst.id,
            cardId: result.prunedCardId,
            action: 'pruned',
            message: `Pruned resolved Dashboard attention follow-up for ${p.name}`,
          });
        }
      }
    }
    return { prunedCards, prunedProjects };
  }
  dismissAttention(
    projectId: number,
    kinds?: string[],
  ): { dismissed: string[]; prunedCardId: number | null } {
    const res = dismissProjectAttention(this.db, projectId, kinds);
    if (res.prunedCardId) {
      for (const inst of this.state().instances) {
        if (!inst.projectIds.length || inst.projectIds.includes(projectId)) {
          this.event({
            orchestratorId: inst.id,
            cardId: res.prunedCardId,
            action: 'pruned',
            message: `Dismissed attention for Project ${projectId}`,
          });
        }
      }
    }
    return res;
  }
  clearDismissedAttention(projectId: number): void {
    clearDismissedAttention(this.db, projectId);
  }
  async resolveAttention(
    orchestratorId?: string,
    projectId?: number,
  ): Promise<{ resolvedCards: number[]; dispatchedRuns: number[] }> {
    const instances = orchestratorId
      ? this.state().instances.filter((i) => i.id === orchestratorId)
      : this.state().instances;
    const projects = this.attentionProjects?.() ?? [];
    const resolvedCards: number[] = [];

    for (const inst of instances) {
      const scopedProjects = inst.projectIds.length
        ? projects.filter(
            (p) => inst.projectIds.includes(p.id) && (!projectId || p.id === projectId),
          )
        : projects.filter((p) => !projectId || p.id === projectId);

      for (const p of scopedProjects) {
        clearDismissedAttention(this.db, p.id);
        const cardId = followProjectAttention(this.db, p);
        const actualCardId =
          cardId ??
          getSetting<{ cardId: number }>(this.db, `orchestrator-attention:${p.id}`)?.cardId;
        if (actualCardId) {
          resolvedCards.push(actualCardId);
        }
      }
    }
    const cardIds = [...new Set(resolvedCards)];
    const previousRuns = new Set(attentionRunIds(this.db, cardIds));
    await this.tick(orchestratorId);
    const dispatchedRuns = attentionRunIds(this.db, cardIds).filter((id) => !previousRuns.has(id));
    return { resolvedCards: cardIds, dispatchedRuns };
  }
  /** Records something done outside a tick (the master's chat, PM-89) in Decision history. */
  record(event: Omit<OrchestratorEvent, 'at'>): void {
    this.event(event);
  }
  private event(event: Omit<OrchestratorEvent, 'at'>) {
    this.events([event]);
  }
  /** Deduplication state outlives the bounded display history. */
  private events(events: (Omit<OrchestratorEvent, 'at'> & { at?: string })[]) {
    if (!events.length) return;
    const observations = new Map<
      string,
      { values: Record<string, { action: string; message: string }>; changed: boolean }
    >();
    let state: OrchestratorState | undefined;
    this.db.exec('SAVEPOINT orchestrator_observations');
    try {
      for (const event of events) {
        let snapshot = observations.get(event.orchestratorId);
        if (!snapshot) {
          this.observationQuery ??= this.db.prepare('SELECT value FROM settings WHERE key = ?');
          const raw =
            (
              this.observationQuery.get(`orchestrator-observations:${event.orchestratorId}`) as
                { value: string } | undefined
            )?.value ?? null;
          let cached = this.observationCache.get(event.orchestratorId);
          if (!cached || cached.raw !== raw) {
            cached = { raw, values: raw ? JSON.parse(raw) : {} };
          }
          this.cacheObservation(event.orchestratorId, cached);
          snapshot = { values: cached.values, changed: false };
          observations.set(event.orchestratorId, snapshot);
        }
        const key = event.cardId === undefined ? 'master' : `card:${event.cardId}`;
        const last = snapshot.values[key];
        const identical = last?.action === event.action && last.message === event.message;
        if (!identical) {
          if (!snapshot.changed) snapshot.values = { ...snapshot.values };
          snapshot.values[key] = { action: event.action, message: event.message };
          snapshot.changed = true;
        }
        if (identical && ['wait', 'review', 'observe'].includes(event.action)) continue;
        state ??= this.state();
        state.events.push({ ...event, count: 1, at: event.at ?? new Date().toISOString() });
      }
      for (const [id, snapshot] of observations)
        if (snapshot.changed)
          setSetting(this.db, `orchestrator-observations:${id}`, snapshot.values);
      if (state) {
        if (state.events.length > 500) state.events = state.events.slice(-500);
        this.persist(state);
      }
      this.db.exec('RELEASE orchestrator_observations');
      for (const [id, snapshot] of observations)
        if (snapshot.changed)
          this.cacheObservation(id, {
            raw: JSON.stringify(snapshot.values),
            values: snapshot.values,
          });
    } catch (error) {
      this.db.exec('ROLLBACK TO orchestrator_observations');
      this.db.exec('RELEASE orchestrator_observations');
      throw error;
    }
  }

  start() {
    if (this.started) return;
    this.started = true;
    const generation = ++this.generation;
    const schedule = () => {
      if (!this.started || generation !== this.generation) return;
      this.timer = setTimeout(() => {
        void this.tick()
          .catch((e: Error) => console.error('[orchestrator]', e.message))
          .finally(schedule);
      }, 30000);
      this.timer.unref();
    };
    schedule();
  }
  stop(): Promise<void> {
    this.started = false;
    this.generation++;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.pendingTick) {
      this.pendingTick.resolve();
      this.pendingTick = null;
    }
    return this.currentExecution ?? Promise.resolve();
  }

  tick(instanceId?: string, options: { refreshQuota?: boolean } = {}): Promise<void> {
    if (!this.executing) {
      this.executing = true;
      const execution = this.runTick(instanceId, options.refreshQuota).finally(() => {
        this.executing = false;
        this.currentExecution = null;
        this.checkPendingTick();
      });
      this.currentExecution = execution;
      return execution;
    }

    if (!this.pendingTick) {
      let resolve!: () => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      this.pendingTick = {
        instanceIds: instanceId ? new Set([instanceId]) : null,
        refreshQuota: options.refreshQuota === true,
        promise,
        resolve,
        reject,
      };
    } else {
      if (!instanceId) this.pendingTick.instanceIds = null;
      else this.pendingTick.instanceIds?.add(instanceId);
    }
    this.pendingTick.refreshQuota ||= options.refreshQuota === true;
    return this.pendingTick.promise;
  }

  private checkPendingTick() {
    if (!this.pendingTick) return;
    const pending = this.pendingTick;
    this.pendingTick = null;
    this.executing = true;
    const execution = this.runTick(pending.instanceIds ?? undefined, pending.refreshQuota)
      .finally(() => {
        this.executing = false;
        this.currentExecution = null;
        this.checkPendingTick();
      })
      .then(() => pending.resolve())
      .catch((err) => pending.reject(err));
    this.currentExecution = execution;
  }

  private async runTick(instanceId?: string | ReadonlySet<string>, refreshQuota = false) {
    // Refresh at execution time, once per coalesced tick rather than once per click.
    if (refreshQuota) readLimits(this.dataDir, Date.now(), true);
    this.lastTickAt = new Date().toISOString();
    await this.execute(instanceId);
  }

  private async execute(instanceId?: string | ReadonlySet<string>) {
    // Paused masters need no provider subprocesses, run-history scans or lease writes.
    if (
      !this.state().instances.some(
        (i) =>
          i.enabled &&
          (!instanceId ||
            (typeof instanceId === 'string' ? i.id === instanceId : instanceId.has(i.id))),
      )
    )
      return;
    const assignments = new OrchestratorAssignments(this.db);
    if (!assignments.lease(this.owner)) return;
    const epoch = assignments.currentLease()?.epoch ?? 1;
    const heartbeat = setInterval(() => assignments.renew(this.owner, epoch), 30000);
    heartbeat.unref();
    try {
      await this.executeLeased(assignments, epoch, instanceId);
    } finally {
      clearInterval(heartbeat);
      assignments.release(this.owner, epoch);
    }
  }

  /**
   * Inspects recently failed orchestrator worker runs and places temporary holds on
   * `(providerId, model)` targets that failed with usage limits, overload, auth, or
   * unavailable-model errors so the planner immediately fails over to the next backup.
   */
  private observeFailedRuns(): void {
    const cutoff = new Date(Date.now() - 10 * 60_000).toISOString();
    const rows = this.db
      .prepare(
        `SELECT id, orchestrator_id, card_id, provider_id, command_json, log_path, error
           FROM agent_runs
          WHERE status = 'failed'
            AND orchestrator_id IS NOT NULL
            AND ended_at >= ?
          ORDER BY id DESC
          LIMIT 25`,
      )
      .all(cutoff) as {
      id: number;
      orchestrator_id: string;
      card_id: number | null;
      provider_id: string;
      command_json: string;
      log_path: string;
      error: string | null;
    }[];
    for (const row of rows) {
      if (this.classifiedFailedRuns.has(row.id)) continue;
      this.classifiedFailedRuns.add(row.id);
      if (this.classifiedFailedRuns.size > 500) {
        this.classifiedFailedRuns.delete(this.classifiedFailedRuns.values().next().value!);
      }
      let tail = row.error ?? '';
      try {
        if (row.log_path && existsSync(row.log_path)) {
          const size = statSync(row.log_path).size;
          const raw = readFileSync(row.log_path, 'utf8');
          tail = `${tail}\n${size > 4000 ? raw.slice(-4000) : raw}`;
        }
      } catch {
        // Ignore unreadable run logs.
      }
      const kind = classifyFailoverError(tail);
      if (!kind) continue;
      let model: string | undefined;
      try {
        const parsed = JSON.parse(row.command_json) as { command?: string[] };
        const cmd = parsed.command ?? [];
        const idx = cmd.findIndex((arg) => arg === '-m' || arg === '--model');
        if (idx >= 0 && typeof cmd[idx + 1] === 'string') model = cmd[idx + 1];
      } catch {
        // Ignore malformed command_json.
      }
      this.failoverGate.hold({ providerId: row.provider_id, model }, kind);
      this.event({
        orchestratorId: row.orchestrator_id,
        ...(row.card_id != null ? { cardId: row.card_id } : {}),
        runId: row.id,
        action: 'failover',
        message: `Held ${model ? `${row.provider_id} (${model})` : row.provider_id} after ${kind.replace('_', ' ')} on run ${row.id}; using backup target`,
      });
    }
  }

  private async executeLeased(
    assignments: OrchestratorAssignments,
    epoch: number,
    instanceId?: string | ReadonlySet<string>,
  ) {
    const generation = this.generation;
    assignments.reconcile();
    this.observeFailedRuns();
    const providers = (await providerStatuses()).filter((p) => p.available).map((p) => p.id);
    if (generation !== this.generation || !assignments.isLeaseValid(this.owner, epoch)) return;
    // Masters with the same scope share an immutable scheduling snapshot until this
    // execution changes cards, claims, or runs. This avoids hydrating the same global
    // portfolio once per master; dispatch checks below always bypass the cache.
    const snapshotCache = new Map<string, OrchestratorPlanningSnapshot>();
    const invalidateSnapshots = () => snapshotCache.clear();
    for (const initial of this.state().instances.filter(
      (i) =>
        i.enabled &&
        (!instanceId ||
          (typeof instanceId === 'string' ? i.id === instanceId : instanceId.has(i.id))),
    )) {
      if (
        initial.strategy !== 'observe' &&
        (initial.followDashboardAttention || initial.pruneDashboardAttention)
      ) {
        const busy = new Set([
          ...this.supervisor
            .listAllSessions()
            .filter((s) => s.status === 'running')
            .map((s) => s.projectId),
          ...liveRunProjects(this.db),
        ]);
        for (const project of this.attentionProjects?.() ?? []) {
          if (
            busy.has(project.id) ||
            (initial.projectIds.length && !initial.projectIds.includes(project.id))
          )
            continue;
          if (initial.pruneDashboardAttention ?? true) {
            const pruneResult = pruneProjectAttention(this.db, project);
            if (pruneResult.prunedCardId) {
              this.event({
                orchestratorId: initial.id,
                cardId: pruneResult.prunedCardId,
                action: 'pruned',
                message: `Pruned resolved Dashboard attention follow-up for ${project.name}`,
              });
            }
          }
          if (initial.followDashboardAttention) {
            const cardId = followProjectAttention(this.db, project);
            if (cardId)
              this.event({
                orchestratorId: initial.id,
                cardId,
                action: 'follow-up',
                message: 'Created Dashboard attention follow-up',
              });
          }
        }
        // Attention follow-up can revise an existing card without returning its ID.
        invalidateSnapshots();
      }
      if (generation !== this.generation || !assignments.isLeaseValid(this.owner, epoch)) return;
      await this.sessionSupervision.tick(
        initial.id,
        () => generation === this.generation && assignments.isLeaseValid(this.owner, epoch),
      );
      if (generation !== this.generation || !assignments.isLeaseValid(this.owner, epoch)) return;
      const scopeKey = [...new Set(initial.projectIds)].sort((a, b) => a - b).join(',');
      const makeSnapshot = () => {
        // Orchestrator chats are not workers; the limits count only this master's own (PM-417).
        const sessions = this.supervisor.listAllSessions().filter((s) => !s.orchestratorId);
        return {
          cards: listSchedulableCards(this.db, initial.projectIds),
          runs: planningRuns(this.db, initial.projectIds),
          sessions,
          ownedSessionIds: ownedSessionIds(this.db, initial.id, sessions),
          orchestratorSessionIds: orchestratorSessionIds(this.db, sessions),
          ownedCardIds: ownedCardIds(this.db, initial.id),
          availableProviders: providers,
          limits: readLimits(this.dataDir),
          blockedCardIds: assignments.blockedCards(),
          resourceBlock: resourceBlock(scopeFolders(this.db, initial.projectIds)),
          failoverGate: this.failoverGate,
        };
      };
      const snapshot = (fresh = false) => {
        if (fresh) return makeSnapshot();
        const cached = snapshotCache.get(scopeKey);
        if (cached) return cached;
        const next = makeSnapshot();
        snapshotCache.set(scopeKey, next);
        return next;
      };
      const decisions = planOrchestration(initial, snapshot());
      const observations: (Omit<OrchestratorEvent, 'at'> & { at: string })[] = [];
      const observe = (event: Omit<OrchestratorEvent, 'at'>) => {
        observations.push({ ...event, at: new Date().toISOString() });
        // Keep the queue bounded while amortizing persisted snapshot/history rewrites.
        if (observations.length >= OBSERVATION_BATCH_SIZE) this.events(observations.splice(0));
      };
      let current = this.currentPolicy(initial.id);
      if (!current?.enabled) continue;
      let decisionsUntilPolicyRefresh = POLICY_REFRESH_BATCH_SIZE;
      for (const decision of decisions) {
        if (generation !== this.generation) return;
        // Waiting/review proposals cannot launch work. Re-read expensive snapshots only
        // for potential dispatches; refresh the policy every bounded observation batch.
        if (decision.action !== 'dispatch') {
          if (decisionsUntilPolicyRefresh <= 0) {
            const latest = this.currentPolicy(initial.id);
            if (!latest?.enabled) break;
            current = latest;
            decisionsUntilPolicyRefresh = POLICY_REFRESH_BATCH_SIZE;
          }
          if (current.strategy === 'observe') {
            observe({
              orchestratorId: initial.id,
              cardId: decision.cardId,
              action: 'observe',
              message: `${decision.action}: ${decision.reason}`,
            });
          } else {
            observe({
              orchestratorId: initial.id,
              cardId: decision.cardId,
              action: decision.action,
              message: decision.reason,
            });
          }
          decisionsUntilPolicyRefresh--;
          continue;
        }

        // Launch proposals always re-read persisted policy; a pause, scope change, or
        // switch to observe-only must take effect before claim/dispatch.
        current = this.currentPolicy(initial.id)!;
        decisionsUntilPolicyRefresh = POLICY_REFRESH_BATCH_SIZE;
        if (!current?.enabled) break;
        if (current.strategy === 'observe') {
          observe({
            orchestratorId: initial.id,
            cardId: decision.cardId,
            action: 'observe',
            message: `Would dispatch: ${decision.reason}`,
          });
          continue;
        }
        this.events(observations.splice(0));
        const fresh = planOrchestration(current, snapshot()).find(
          (d) => d.cardId === decision.cardId,
        );
        if (!fresh || fresh.action !== 'dispatch' || !fresh.providerId) {
          this.event({
            orchestratorId: initial.id,
            cardId: decision.cardId,
            action: fresh?.action ?? 'wait',
            message: fresh?.reason ?? 'Outside current scope',
          });
          continue;
        }
        const task = getCard(this.db, fresh.cardId);
        if (!task) continue;
        // Capture the instructions before any asynchronous dispatch preparation. A newer
        // revision must be planned on a later tick rather than launching this stale intent.
        const taskRevision = {
          title: task.title,
          description: task.description,
          status: task.status,
          updatedAt: task.updatedAt,
        };
        // Fenced lease renewal before claiming
        if (!assignments.renew(this.owner, epoch)) return;
        if (!assignments.claim(fresh.cardId, initial.id, Date.now(), this.owner, epoch)) {
          invalidateSnapshots();
          this.event({
            orchestratorId: initial.id,
            cardId: fresh.cardId,
            action: 'wait',
            message: 'Assignment reserved, awaiting review, or retry cooldown/budget reached',
          });
          continue;
        }
        invalidateSnapshots();
        this.event({
          orchestratorId: initial.id,
          cardId: fresh.cardId,
          action: 'dispatching',
          message: `Assigning to ${fresh.providerId}`,
        });
        const dispatchKey = assignments.dispatchKey(fresh.cardId);
        let superseded = false;
        try {
          // The worker starts from what Home shows about this card and its project.
          const situation = this.situation(initial.id);
          const run = await this.supervisor.dispatchCard(fresh.projectId, fresh.cardId, {
            providerId: fresh.providerId,
            ...(fresh.model ? { model: fresh.model } : {}),
            ...(fresh.reasoningEffort ? { reasoningEffort: fresh.reasoningEffort } : {}),
            // The Settings permission level, as a session would get (PM-419).
            ...(await orchestratorRunLevel(this.db, fresh.providerId!)),
            orchestratorId: initial.id,
            context: situation ? cardContext(situation, fresh.cardId, fresh.projectId) : undefined,
            maxAttempts: 1,
            dispatchKey,
            canCommit: () => {
              superseded = false;
              const policy = this.currentPolicy(initial.id);
              const allowedProviders = policy
                ? new Set(effectiveWorkerModels(policy).map((t) => t.providerId))
                : new Set<string>();
              if (
                generation !== this.generation ||
                !assignments.isLeaseValid(this.owner, epoch) ||
                !policy?.enabled ||
                policy.strategy === 'observe' ||
                !allowedProviders.has(fresh.providerId!)
              )
                return false;
              const latest = snapshot(true);
              const latestTask = latest.cards.find((card) => card.id === fresh.cardId);
              if (
                !latestTask ||
                latestTask.title !== taskRevision.title ||
                latestTask.description !== taskRevision.description ||
                latestTask.status !== taskRevision.status ||
                latestTask.updatedAt !== taskRevision.updatedAt
              ) {
                superseded = true;
                return false;
              }
              // The current dispatch owns this reservation; all other claims stay blocked.
              const blockedCardIds = new Set(latest.blockedCardIds);
              blockedCardIds.delete(fresh.cardId);
              const checked = planOrchestration(
                {
                  ...policy,
                  providers: [fresh.providerId!],
                  workerModels: [
                    {
                      providerId: fresh.providerId!,
                      ...(fresh.model ? { model: fresh.model } : {}),
                      ...(fresh.reasoningEffort ? { reasoningEffort: fresh.reasoningEffort } : {}),
                    },
                  ],
                },
                {
                  ...latest,
                  blockedCardIds,
                  cards: latest.cards.filter((card) => card.id === fresh.cardId),
                },
              )[0];
              return checked?.action === 'dispatch';
            },
          });
          // Fenced lease renewal after dispatch completes
          if (!assignments.renew(this.owner, epoch)) return;
          assignments.assigned(fresh.cardId, run.id, this.owner, epoch);
          invalidateSnapshots();
          this.event({
            orchestratorId: initial.id,
            cardId: fresh.cardId,
            runId: run.id,
            action: 'dispatched',
            message: `Worker ${run.id} started with ${fresh.model ? `${fresh.providerId} (${fresh.model})` : fresh.providerId}`,
          });
        } catch (e) {
          if (
            superseded &&
            dispatchKey &&
            assignments.superseded(fresh.cardId, dispatchKey, this.owner, epoch)
          ) {
            this.event({
              orchestratorId: initial.id,
              cardId: fresh.cardId,
              action: 'wait',
              message:
                'Task changed before launch; the updated instructions will be reconsidered on the next check',
            });
            continue;
          }
          if (!assignments.failed(fresh.cardId, Date.now(), this.owner, epoch)) return;
          invalidateSnapshots();
          this.event({
            orchestratorId: initial.id,
            cardId: fresh.cardId,
            action: 'error',
            message: (e as Error).message,
          });
        }
      }
      // A deleted master must not recreate orphan history from a buffered batch.
      if (this.currentPolicy(initial.id)) this.events(observations);
    }
  }
}
