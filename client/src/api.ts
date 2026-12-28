import type { ProjectBranches } from '../../shared/branches';
import type { AntigravityAccountsState } from '../../shared/antigravityAccounts';
import type { NativeAccountsState } from '../../shared/nativeAccounts';
import type {
  OrchestratorOverview,
  OrchestratorChatWork,
  OrchestratorConfig,
  OrchestratorSituation,
  OrchestratorPendingPage,
  OrchestratorPlanDecision,
  OrchestratorState,
  OrchestratorGoal,
  OrchestratorGoalView,
  GoalEvent,
  CardGoal,
} from '../../shared/orchestrator';
import type {
  AgentAutonomy,
  LocalApp,
  PreviewLaunch,
  PreviewStreamState,
  ChatItem,
  AgentInstall,
  AgentOutput,
  AgentPermissions,
  CpuBudget,
  MachineSensors,
  SessionTranscript,
  SlashCommand,
  LanStatus,
  RemoteConfig,
  RemoteStatus,
  AgentProviderStatus,
  AgentTerminal,
  AgentRun,
  AgentSession,
  AgentTokenUsage,
  CardAttachment,
  BoardPreset,
  BulkAddResult,
  Card,
  CardRunSummary,
  CardStatus,
  CardWithProject,
  CodexAccountsState,
  DirectoryListing,
  ProjectDetail,
  PullRequestAction,
  PullRequestActionResult,
  PullRequestListState,
  PullRequestsResult,
  ProjectSummary,
  FilePin,
  SopAuditor,
  SopReport,
  FilePreview,
  FolderInfo,
  FolderListing,
  ShortcutOverrides,
  WorkspaceLayout,
} from '../../shared/types';
import type {
  IssueAction,
  IssueActionResult,
  IssueDetail,
  IssueListState,
  IssuesResult,
} from '../../shared/issues';
import type { ProviderLimits } from '../../shared/limits';
import { handleSignedOut } from './remote';

const pendingReads = new Map<string, Promise<unknown>>();

interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

const UPLOAD_TIMEOUT_MS = 60_000;

/** Share only in-flight reads. Completed results and failures are never cached. */
function request<T>(
  method: string,
  url: string,
  body?: unknown,
  options?: RequestOptions,
): Promise<T> {
  if (method !== 'GET') return performRequest<T>(method, url, body, options);
  const pending = pendingReads.get(url);
  if (pending) return pending as Promise<T>;
  const next = performRequest<T>(method, url, body, options).finally(() => {
    if (pendingReads.get(url) === next) pendingReads.delete(url);
  });
  pendingReads.set(url, next);
  return next;
}

async function performRequest<T>(
  method: string,
  url: string,
  body?: unknown,
  options?: RequestOptions,
): Promise<T> {
  const controller = options?.signal || options?.timeoutMs ? new AbortController() : null;
  let timedOut = false;
  const onCallerAbort = () => controller?.abort();
  if (controller && options?.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer =
    controller && options?.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, options.timeoutMs)
      : null;
  let res: Response;
  try {
    res = await fetch(`/api${url}`, {
      method,
      // Always JSON: the server rejects non-JSON writes as a CSRF guard.
      headers: method === 'GET' ? undefined : { 'Content-Type': 'application/json' },
      body: method === 'GET' || method === 'DELETE' ? undefined : JSON.stringify(body ?? {}),
      ...(controller ? { signal: controller.signal } : {}),
      // The app list skips Chrome's HTTP cache: one request that never finished left its cache
      // entry locked, and every later read of that URL then waited about 20 s behind it while
      // the server answered in milliseconds (the Preview list said "Looking for local apps…").
      cache: method === 'GET' && url.startsWith('/local-apps') ? 'no-store' : undefined,
    });
  } catch (e) {
    if (timedOut) throw new Error('Upload timed out; try again', { cause: e });
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
    if (options?.signal) options.signal.removeEventListener('abort', onCallerAbort);
  }
  if (!res.ok) {
    if (res.status === 401) handleSignedOut();
    const data = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(data?.error ?? `Request failed (${res.status})`);
  }
  if (res.status === 204) return undefined as T;
  if (method !== 'GET' || !STABLE_READS.test(url)) return (await res.json()) as T;
  // Polled lists: an unchanged answer returns the previous object, so setState bails out and the
  // tree below is not re-rendered every few seconds for nothing.
  const text = await res.text();
  const seen = lastReads.get(url);
  if (seen?.text === text) return seen.value as T;
  const value = JSON.parse(text) as T;
  lastReads.set(url, { text, value });
  return value;
}

/** An upload is given up on when no byte has moved, and no answer has come, for this long. */
const UPLOAD_STALL_MS = 30_000;

/**
 * A JSON POST that reports how much of the body has gone out (fetch cannot) and gives up when
 * nothing moves for a while, instead of a fixed total that a slow phone link can run out of.
 * `onProgress` gets 0-99: 100 is only reached by the answer.
 */
function uploadJson<T>(
  url: string,
  body: unknown,
  options: { signal?: AbortSignal; onProgress?: (percent: number) => void },
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stalled = false;
    const onAbort = () => xhr.abort();
    const finish = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    };
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        stalled = true;
        xhr.abort();
      }, UPLOAD_STALL_MS);
    };
    if (options.signal?.aborted) {
      const err = new Error('Upload cancelled');
      err.name = 'AbortError';
      reject(err);
      return;
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });
    xhr.open('POST', `/api${url}`);
    // Always JSON: the server rejects non-JSON writes as a CSRF guard.
    xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.upload.onprogress = (e) => {
      arm();
      if (e.lengthComputable && e.total > 0)
        options.onProgress?.(Math.min(99, Math.floor((e.loaded / e.total) * 100)));
    };
    xhr.upload.onload = arm; // Sent: now waiting for the server's answer.
    xhr.onload = () => {
      finish();
      let data: unknown = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        /* an empty or non-JSON answer */
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data as T);
        return;
      }
      if (xhr.status === 401) handleSignedOut();
      reject(
        new Error((data as { error?: string } | null)?.error ?? `Request failed (${xhr.status})`),
      );
    };
    xhr.onerror = () => {
      finish();
      reject(new Error('Could not reach the server; check the connection and try again'));
    };
    xhr.onabort = () => {
      finish();
      if (stalled) {
        reject(new Error('Upload stalled; check the connection and try again'));
        return;
      }
      const err = new Error('Upload cancelled');
      err.name = 'AbortError';
      reject(err);
    };
    arm();
    xhr.send(JSON.stringify(body ?? {}));
  });
}

const STABLE_READS =
  /^\/(projects|cards|cards\/in-flight|agent-sessions|agent-runs|projects\/\d+\/(cards|agent-sessions))$/;
const lastReads = new Map<string, { text: string; value: unknown }>();

export interface OrchestratorRunPage {
  liveAssignments?: { id: number; projectId: number; cardId: number | null }[];
  version: 1;
  generatedAt: string;
  runs: AgentRun[];
  historyIds?: number[];
  focusFound?: boolean;
  nextBefore: number | null;
  summary?: {
    total: number;
    live: number;
    awaitingReview: number;
    failedReview: number;
    ownedLive: number;
    ownedReview: number;
  };
}

export const api = {
  projectMediaUrl: (id: number, path: string) =>
    `/api/projects/${id}/media?path=${encodeURIComponent(path)}`,
  projectBranches: (id: number) => request<ProjectBranches>('GET', `/projects/${id}/branches`),
  orchestratorHistory: (id: string, before?: number, focus?: number) =>
    request<OrchestratorRunPage>(
      'GET',
      `/orchestrators/${encodeURIComponent(id)}/history-runs?limit=20${before === undefined ? '' : `&before=${before}`}${focus === undefined ? '' : `&focus=${focus}`}`,
    ),
  orchestratorActionable: (id: string, before: number | undefined, kind: 'live' | 'review') =>
    request<OrchestratorRunPage>(
      'GET',
      `/orchestrators/${encodeURIComponent(id)}/actionable-runs?limit=20&kind=${kind}${before === undefined ? '' : `&before=${before}`}`,
    ),

  orchestratorRuns: (id: string, before?: number, focus?: number) =>
    request<{
      version: 1;
      generatedAt: string;
      runs: AgentRun[];
      historyIds: number[];
      focusFound?: boolean;
      nextBefore: number | null;
    }>(
      'GET',
      `/orchestrators/${encodeURIComponent(id)}/runs?limit=20${before === undefined ? '' : `&before=${before}`}${focus === undefined ? '' : `&focus=${focus}`}`,
    ),
  orchestratorPending: (id: string, offset = 0, projectId?: number) =>
    request<OrchestratorPendingPage>(
      'GET',
      `/orchestrators/${encodeURIComponent(id)}/pending?offset=${offset}&limit=10${projectId ? `&projectId=${projectId}` : ''}`,
    ),

  orchestratorSituation: (id: string) =>
    request<OrchestratorSituation>('GET', `/orchestrators/${encodeURIComponent(id)}/situation`),
  orchestrators: () => request<OrchestratorState>('GET', '/orchestrators'),
  /** The full text behind a cut-off Activity entry (PM-452). */
  orchestratorEventDetail: (id: number) =>
    request<{ text: string }>('GET', `/orchestrators/event-details/${id}`),
  /** The orchestrator goals a card is linked to (PM-467). */
  goalsForCard: (cardId: number) =>
    request<CardGoal[]>('GET', `/orchestrators/goals/by-card/${cardId}`),
  /** Ask the chat to follow up on one goal now (PM-456). */
  followUpGoal: (id: string, goalId: number) =>
    request<unknown>(
      'POST',
      `/orchestrators/${encodeURIComponent(id)}/goals/${goalId}/follow-up`,
      {},
    ),
  /** An older entry's full text, found in the goal and message stores (PM-452). */
  orchestratorEventText: (id: string, action: string, message: string) =>
    request<{ text: string }>(
      'GET',
      `/orchestrators/${encodeURIComponent(id)}/event-text?${new URLSearchParams({ action, message })}`,
    ),
  /** Goals achieved or blocked in the last day, across orchestrators (PM-436). */
  goalEvents: () => request<GoalEvent[]>('GET', '/orchestrators/goals/recent'),
  /** Goals (PM-433): newest first. */
  orchestratorGoals: (id: string) =>
    request<OrchestratorGoalView[]>('GET', `/orchestrators/${encodeURIComponent(id)}/goals`),
  /** Projects (none: all of the orchestrator's) and cards to link, as keys like PM-12 (PM-448). */
  addOrchestratorGoal: (
    id: string,
    goal: {
      title: string;
      objective: string;
      doneWhen: string;
      projectIds?: number[];
      cards?: string[];
      /** The acceptance checklist (PM-471). */
      criteria?: string[];
      /** Optional limits per budget window (PM-473). */
      budget?: { checks?: number; days?: number };
    },
  ) =>
    request<OrchestratorGoalView>('POST', `/orchestrators/${encodeURIComponent(id)}/goals`, goal),
  updateOrchestratorGoal: (
    id: string,
    goalId: number,
    change: {
      status?: OrchestratorGoal['status'];
      note?: string;
      linkCards?: string[];
      unlinkCards?: string[];
      projectIds?: number[];
      /** Close it although linked cards are open, after confirming (PM-454). */
      force?: boolean;
      /** With "achieved": accept its linked cards in Review as Done. */
      acceptReview?: boolean;
      /** Criteria the owner confirms as passing (PM-524). */
      confirmCriteria?: number[];
    },
  ) =>
    request<OrchestratorGoal>(
      'PATCH',
      `/orchestrators/${encodeURIComponent(id)}/goals/${goalId}`,
      change,
    ),
  orchestratorOverview: () => request<OrchestratorOverview>('GET', '/orchestrators/overview'),
  previewOrchestrator: (id: string, offset = 0) =>
    request<{
      at: string;
      enabled: boolean;
      strategy: string;
      decisions: OrchestratorPlanDecision[];
      total?: number;
      offset?: number;
      limit?: number;
      summary?: { dispatch: number; review: number; wait: number };
    }>('GET', `/orchestrators/${encodeURIComponent(id)}/preview?offset=${offset}&limit=100`),
  saveOrchestrator: (config: Omit<OrchestratorConfig, 'id'> & { id?: string }) =>
    request<OrchestratorConfig>('POST', '/orchestrators', config),
  tickOrchestrators: (id?: string) =>
    request<OrchestratorState>(
      'POST',
      id ? `/orchestrators/${encodeURIComponent(id)}/tick` : '/orchestrators/tick',
    ),
  clearOrchestratorEvents: () => request<OrchestratorState>('DELETE', '/orchestrators/events'),
  deleteOrchestrator: (id: string) => request<OrchestratorState>('DELETE', `/orchestrators/${id}`),
  /** The master's own chat CLI (PM-89): opens or reopens it. */
  openOrchestratorChat: (id: string, providerId?: string) =>
    request<AgentSession>('POST', `/orchestrators/${encodeURIComponent(id)}/chat`, { providerId }),
  /** Asks the master's chat for a one-time check on pending work (starting it if needed). */
  getOrchestratorChatWork: (id: string) =>
    request<OrchestratorChatWork | null>(
      'GET',
      `/orchestrators/${encodeURIComponent(id)}/chat-work`,
    ),
  orchestratorChatState: (id: string) =>
    request<{ running: boolean; state: 'running' | 'idle' | 'input' | null }>(
      'GET',
      `/orchestrators/${encodeURIComponent(id)}/chat-state`,
    ),
  /** Messages one in-scope card to the orchestrator's running chat; never starts the chat. */
  sendCardToOrchestratorChat: (id: string, cardId: number) =>
    request<AgentSession>('POST', `/orchestrators/${encodeURIComponent(id)}/send-card`, { cardId }),
  checkOrchestrator: (
    id: string,
    focus: 'all' | 'todo' | 'in_progress' | 'review' | 'attention',
    attentionKinds?: string[],
  ) =>
    request<AgentSession>(
      'POST',
      `/orchestrators/${encodeURIComponent(id)}/check`,
      attentionKinds ? { focus, attentionKinds } : { focus },
    ),
  pruneOrchestratorAttention: (id?: string, projectId?: number) =>
    request<{ ok: boolean; state: OrchestratorState }>(
      'POST',
      id
        ? `/orchestrators/${encodeURIComponent(id)}/prune-attention`
        : '/orchestrators/prune-attention',
      projectId ? { projectId } : undefined,
    ),
  resolveOrchestratorAttention: (id?: string, projectId?: number) =>
    request<{
      ok: boolean;
      state: OrchestratorState;
      result: { resolvedCards: number[]; dispatchedRuns: number[] };
    }>(
      'POST',
      id
        ? `/orchestrators/${encodeURIComponent(id)}/resolve-attention`
        : '/orchestrators/resolve-attention',
      projectId ? { projectId } : undefined,
    ),
  dismissOrchestratorAttention: (projectId: number, kinds?: string[]) =>
    request<{ ok: boolean; state: OrchestratorState }>('POST', '/orchestrators/dismiss-attention', {
      projectId,
      kinds,
    }),
  agentLimits: () => request<ProviderLimits[]>('GET', '/agent-limits'),
  pullRequests: (id: number, state: PullRequestListState = 'open') =>
    request<PullRequestsResult>('GET', `/projects/${id}/pull-requests?state=${state}`),
  pullRequestAction: (id: number, number: number, action: PullRequestAction) =>
    request<PullRequestActionResult>(
      'POST',
      `/projects/${id}/pull-requests/${number}/actions`,
      action,
    ),
  issues: (id: number, state: IssueListState = 'open') =>
    request<IssuesResult>('GET', `/projects/${id}/issues?state=${state}`),
  issueDetail: (id: number, number: number) =>
    request<IssueDetail>('GET', `/projects/${id}/issues/${number}`),
  issueAction: (id: number, number: number, action: IssueAction) =>
    request<IssueActionResult>('POST', `/projects/${id}/issues/${number}/actions`, action),
  /** Chooses the gh account for a project's pull requests (null: automatic, the repo owner). */
  setPullRequestAccount: (id: number, account: string | null) =>
    request<{ override: string | null }>('PUT', `/projects/${id}/pull-requests/account`, {
      account,
    }),
  /** The commit author agents use in this project (both null: whatever git is configured with). */
  getGitIdentity: (id: number) =>
    request<{ name: string | null; email: string | null }>('GET', `/projects/${id}/git-identity`),
  setGitIdentity: (id: number, name: string | null, email: string | null) =>
    request<{ name: string | null; email: string | null }>('PUT', `/projects/${id}/git-identity`, {
      name,
      email,
    }),
  listProjects: () => request<ProjectSummary[]>('GET', '/projects'),
  getProject: (id: number) => request<ProjectDetail>('GET', `/projects/${id}`),
  addProject: (path: string, name?: string) =>
    request<ProjectDetail>('POST', '/projects', { path, name }),
  addProjects: (paths: string[]) => request<BulkAddResult>('POST', '/projects/batch', { paths }),
  renameProject: (id: number, name: string) =>
    request<ProjectDetail>('PATCH', `/projects/${id}`, { name }),
  setBoardPreset: (id: number, boardPreset: BoardPreset) =>
    request<ProjectDetail>('PATCH', `/projects/${id}`, { boardPreset }),
  removeProject: (id: number) => request<void>('DELETE', `/projects/${id}`),
  scanProject: (id: number) => request<ProjectDetail>('POST', `/projects/${id}/scan`),
  /** Opens the project folder in Explorer / Finder / the desktop file manager. */
  openProjectFolder: (id: number) => request<void>('POST', `/projects/${id}/open-folder`, {}),

  /** Every card across projects (the global board). */
  cardAgentAudit: (id: number) =>
    request<
      { owner_kind: string; owner_id: number; action: string; detail: string; created_at: string }[]
    >('GET', `/cards/${id}/agent-audit`),
  listAllCards: () => request<CardWithProject[]>('GET', '/cards'),
  listCardsInFlight: () => request<CardWithProject[]>('GET', '/cards/in-flight'),
  listCards: (projectId: number) => request<Card[]>('GET', `/projects/${projectId}/cards`),
  cardLinking: (projectId: number) =>
    request<{ writeBack: boolean; authorized: boolean }>(
      'GET',
      `/projects/${projectId}/card-linking`,
    ),
  setCardLinking: (projectId: number, writeBack: boolean) =>
    request<{ writeBack: boolean }>('PUT', `/projects/${projectId}/card-linking`, { writeBack }),
  addCard: (
    projectId: number,
    input: { title: string; description?: string; status: CardStatus; issueUrl?: string | null },
  ) =>
    // projectId 0 makes an "All projects" card that belongs to no project (PM-138).
    request<Card>('POST', projectId > 0 ? `/projects/${projectId}/cards` : '/cards', input),
  updateCard: (
    id: number,
    patch: Partial<
      Pick<Card, 'title' | 'description' | 'status' | 'position' | 'issueUrl' | 'projectId'>
    >,
  ) => request<Card>('PATCH', `/cards/${id}`, patch),
  deleteCard: (id: number) => request<void>('DELETE', `/cards/${id}`),
  /** Create the card's GitHub issue in its project's repo and link it back. */
  createCardIssue: (id: number) => request<Card>('POST', `/cards/${id}/github-issue`, {}),

  /** Opt-in LAN access (Settings); only answers on this computer. */
  lanStatus: () => request<LanStatus>('GET', '/lan'),
  setLan: (enabled: boolean) => request<LanStatus>('PUT', '/lan', { enabled }),
  lanNewCode: () => request<LanStatus>('POST', '/lan/new-code', {}),
  /** Signs one LAN device out, or every device without an id. */
  lanSignOut: (deviceId?: string) =>
    request<LanStatus>('DELETE', deviceId ? `/lan/devices/${deviceId}` : '/lan/devices'),
  /** Opt-in remote access through a Cloudflare Tunnel (Settings); only answers on this computer. */
  remoteStatus: () => request<RemoteStatus>('GET', '/remote'),
  remoteConfigure: (config: RemoteConfig) => request<RemoteStatus>('PUT', '/remote/config', config),
  remoteBeginTotp: () => request<RemoteStatus>('POST', '/remote/totp', {}),
  remoteConfirmTotp: (code: string) =>
    request<RemoteStatus>('POST', '/remote/totp/confirm', { code }),
  setRemote: (enabled: boolean) => request<RemoteStatus>('PUT', '/remote', { enabled }),
  remoteSignOut: (sessionId?: string) =>
    request<RemoteStatus>(
      'DELETE',
      sessionId ? `/remote/sessions/${sessionId}` : '/remote/sessions',
    ),
  /** Global agent permissions and per-CLI overrides (Settings). */
  getCpuBudget: () => request<CpuBudget>('GET', '/agents/cpu-budget'),
  setCpuBudget: (threads: number) => request<CpuBudget>('PUT', '/agents/cpu-budget', { threads }),
  getSensors: () => request<MachineSensors>('GET', '/agents/sensors'),
  getPermissions: () => request<AgentPermissions>('GET', '/agents/permissions'),
  savePermissions: (value: AgentPermissions) =>
    request<AgentPermissions>('PUT', '/agents/permissions', value),
  /** The colour theme, stored server-side so it survives restarts and port changes. */
  getTheme: () =>
    request<{ theme: 'system' | 'light' | 'dark' | null }>('GET', '/preferences/theme'),
  saveTheme: (theme: 'system' | 'light' | 'dark') =>
    request<{ theme: string }>('PUT', '/preferences/theme', { theme }),
  /** Files tab (PM-252): one folder of the project, and a file's preview. */
  /** The folder previewer (PM-286): entries with sizes and times, one level or everything below. */
  folderInfo: (
    id: number,
    path: string,
    recursive: boolean,
    offset?: number,
    types?: string[],
    refresh = false,
    dotDirs = false,
  ) =>
    request<FolderInfo>(
      'GET',
      `/projects/${id}/folder-info?path=${encodeURIComponent(path)}${recursive ? '&recursive=1' : ''}${offset === undefined ? '' : `&offset=${offset}`}${types && types.length ? `&types=${encodeURIComponent(types.join(','))}` : ''}${refresh ? '&refresh=1' : ''}${dotDirs ? '&dotDirs=1' : ''}`,
    ),
  projectFolder: (id: number, path: string) =>
    request<FolderListing>('GET', `/projects/${id}/tree?path=${encodeURIComponent(path)}`),
  projectFile: (id: number, path: string) =>
    request<FilePreview>('GET', `/projects/${id}/file?path=${encodeURIComponent(path)}`),
  /** Files context menu (PM-259): rename in place (returns the new path); open or reveal on the host. */
  renameProjectFile: (id: number, path: string, name: string) =>
    request<{ path: string }>('POST', `/projects/${id}/files/rename`, { path, name }),
  openProjectFile: (id: number, path: string, mode: 'open' | 'reveal' | 'run') =>
    request<void>('POST', `/projects/${id}/files/open`, { path, mode }),
  /** Pinned files and folders (PM-284): this project's own, then the all-projects ones. */
  sops: () => request<SopReport>('GET', '/sops'),
  waiveSop: (projectId: number, sopId: string, reason: string) =>
    request<void>('PUT', `/projects/${projectId}/sops/${sopId}/waiver`, { reason }),
  unwaiveSop: (projectId: number, sopId: string) =>
    request<void>('DELETE', `/projects/${projectId}/sops/${sopId}/waiver`),
  sopCard: (projectId: number, sopId: string) =>
    request<Card>('POST', `/projects/${projectId}/sops/${sopId}/card`, {}),
  sopCardDraft: (projectId: number, sopId: string) =>
    request<{ title: string; description: string }>(
      'GET',
      `/projects/${projectId}/sops/${sopId}/draft`,
    ),
  sopsFile: () =>
    request<{ yaml: string; custom: boolean; path: string | null }>('GET', '/sops/file'),
  saveSopsFile: (yaml: string) => request<void>('PUT', '/sops/file', { yaml }),
  resetSopsFile: () => request<void>('DELETE', '/sops/file'),
  sopAuditors: (projectId: number | null) =>
    request<{ sessions: SopAuditor[] }>(
      'GET',
      projectId === null ? '/sops/sessions' : `/sops/sessions?projectId=${projectId}`,
    ),
  filePins: (id: number) => request<{ pins: FilePin[] }>('GET', `/projects/${id}/file-pins`),
  pinFile: (id: number, path: string, scope: 'project' | 'all') =>
    request<{ id: number }>('POST', `/projects/${id}/file-pins`, { path, scope }),
  unpinFile: (pinId: number) => request<void>('DELETE', `/file-pins/${pinId}`),
  moveFilePin: (pinId: number, direction: 'up' | 'down') =>
    request<void>('POST', `/file-pins/${pinId}/move`, { direction }),
  /** A file's bytes (images, a previewed page's styles), as a URL for the page to load. */
  projectRawUrl: (id: number, path: string) =>
    `/api/projects/${id}/raw?path=${encodeURIComponent(path)}`,
  /** Any file as a download (an attachment, any size; PM-652). */
  projectDownloadUrl: (id: number, path: string) =>
    `/api/projects/${id}/download?path=${encodeURIComponent(path)}`,
  /** A small JPEG frame of a video, made once on the server (PM-647); 404 without ffmpeg. */
  projectVideoThumbUrl: (id: number, path: string) =>
    `/api/projects/${id}/video-thumb?path=${encodeURIComponent(path)}`,
  /** Keyboard shortcuts changed from their defaults (PM-244). */
  /** Preview (PM-253): apps listening on this computer, and the saved quick launches. */
  localApps: (fresh = false) =>
    request<{ apps: LocalApp[] }>('GET', fresh ? '/local-apps?fresh=1' : '/local-apps'),
  /** Stops the program listening on a listed port, and what it started (PM-270). */
  stopLocalApp: (port: number, pid: number) =>
    request<{ ok: true }>('POST', `/local-apps/${port}/stop`, { pid }),
  previewLaunches: () => request<{ launches: PreviewLaunch[] }>('GET', '/preview-launches'),
  /** Streamed preview (PM-693): a headless browser on this computer, shown off it. */
  previewStreamAvailable: () => request<{ available: boolean }>('GET', '/preview-stream'),
  /** Native remote preview (PM-1110): the app's own origin on the tunnel host, or null. */
  previewOrigin: (port: number) =>
    request<{ origin: string | null }>('POST', '/preview-origin', { port }),
  openPreviewStream: (body: {
    port: number;
    path: string;
    width: number;
    height: number;
    scale: number;
    dark: boolean;
  }) => request<{ id: string; state: PreviewStreamState }>('POST', '/preview-stream', body),
  previewStreamInput: (id: string, events: unknown[], seq?: number) =>
    request<{ editable: boolean | null }>('POST', `/preview-stream/${id}/input`, { events, seq }),
  /** The newest frame shown, so the pushed feed (PM-727) may send more. */
  previewStreamAck: (id: string, version: number, held = 0) =>
    request<void>('POST', `/preview-stream/${id}/ack`, { version, held }),
  previewStreamNavigate: (
    id: string,
    body: { action: 'back' | 'forward' | 'reload' } | { action: 'go'; path: string },
  ) => request<void>('POST', `/preview-stream/${id}/navigate`, body),
  resizePreviewStream: (
    id: string,
    body: { width: number; height: number; scale: number; dark: boolean },
  ) => request<void>('POST', `/preview-stream/${id}/resize`, body),
  closePreviewStream: (id: string) => request<void>('POST', `/preview-stream/${id}/close`, {}),
  savePreviewLaunches: (launches: PreviewLaunch[]) =>
    request<{ launches: PreviewLaunch[] }>('PUT', '/preview-launches', { launches }),
  getShortcuts: () => request<{ overrides: ShortcutOverrides }>('GET', '/preferences/shortcuts'),
  saveShortcuts: (overrides: ShortcutOverrides) =>
    request<{ overrides: ShortcutOverrides }>('PUT', '/preferences/shortcuts', { overrides }),
  getProjectOrder: () => request<{ order: number[] }>('GET', '/preferences/project-order'),
  saveProjectOrder: (order: number[]) =>
    request<{ order: number[] }>('PUT', '/preferences/project-order', { order }),
  browse: (path?: string) =>
    request<DirectoryListing>(
      'GET',
      `/fs/browse${path ? `?path=${encodeURIComponent(path)}` : ''}`,
    ),

  // ---- Card images ----------------------------------------------------------------------------
  listAttachments: (cardId: number) =>
    request<CardAttachment[]>('GET', `/cards/${cardId}/attachments`),
  /** `data` is base64 (the API only accepts JSON writes). */
  addAttachment: (
    cardId: number,
    image: { name: string; type: string; data: string },
    signal?: AbortSignal,
  ) =>
    request<CardAttachment>('POST', `/cards/${cardId}/attachments`, image, {
      timeoutMs: UPLOAD_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    }),
  deleteAttachment: (cardId: number, file: string) =>
    request<void>('DELETE', `/cards/${cardId}/attachments/${encodeURIComponent(file)}`),

  // ---- Agent CLI sessions and runs ------------------------------------------------------------
  listProviders: () => request<AgentProviderStatus[]>('GET', '/agents/providers'),
  listAllSessions: () => request<AgentSession[]>('GET', '/agent-sessions'),
  /** Token usage per session id (null where the CLI doesn't expose it). */
  sessionUsage: (ids: number[]) =>
    request<Record<number, AgentTokenUsage | null>>(
      'GET',
      `/agent-sessions/usage?ids=${ids.join(',')}`,
    ),
  getWorkspace: () => request<WorkspaceLayout>('GET', '/workspace'),
  saveWorkspace: (layout: WorkspaceLayout) => request<WorkspaceLayout>('PUT', '/workspace', layout),
  listSessions: (projectId: number) =>
    request<AgentSession[]>('GET', `/projects/${projectId}/agent-sessions`),
  createSession: (
    projectId: number,
    input: {
      providerId?: string;
      command?: string[];
      name?: string;
      cwd?: string;
      supervise?: boolean;
      env?: Record<string, string>;
      terminal?: AgentTerminal;
      cardId?: number;
      prompt?: string;
    },
  ) => request<AgentSession>('POST', `/projects/${projectId}/agent-sessions`, input),
  patchSession: (id: number, patch: { name?: string; supervise?: boolean }) =>
    request<AgentSession>('PATCH', `/agent-sessions/${id}`, patch),
  /** Make a card the session's current task; `send` pastes the task into an AI CLI session. */
  attachCardToSession: (id: number, cardId: number | null, send = false, prompt?: string) =>
    request<{ session: AgentSession; queued: boolean; sent: boolean }>(
      'POST',
      `/agent-sessions/${id}/card`,
      { cardId, send, prompt },
    ),
  /** Takes one card out of a session's queue (PM-1088); its next open card becomes the focus. */
  removeSessionCard: (id: number, cardId: number) =>
    request<AgentSession>('DELETE', `/agent-sessions/${id}/cards/${cardId}`),
  /** Saves an image for a session (PM-54); returns its absolute path to paste into the CLI. */
  uploadSessionImage: (
    id: number,
    image: { name: string; type: string; data: string },
    signal?: AbortSignal,
    onProgress?: (percent: number) => void,
  ) =>
    uploadJson<{ path: string }>(`/agent-sessions/${id}/images`, image, {
      ...(signal ? { signal } : {}),
      ...(onProgress ? { onProgress } : {}),
    }),
  /** Chat view (mobile): the CLI's transcript from `after` (a previous `next`), or its tail. */
  sessionTranscript: (id: number, after?: number) =>
    request<SessionTranscript>(
      'GET',
      `/agent-sessions/${id}/transcript${after === undefined ? '' : `?after=${after}`}`,
    ),
  /** Orchestrator messages still waiting for this session, with why (PM-1547). */
  sessionQueuedMessages: (id: number) =>
    request<{ id: number; orchestrator: string; text: string; reason: string }[]>(
      'GET',
      `/orchestrators/session-queue/${id}`,
    ),
  sessionScreen: (id: number) => request<{ text: string }>('GET', `/agent-sessions/${id}/screen`),
  /** A Claude subagent's own steps, for the tool call that started it; null when none kept. */
  sessionSubagent: (id: number, toolId: string) =>
    request<{ items: ChatItem[] | null }>(
      'GET',
      `/agent-sessions/${id}/subagent?tool=${encodeURIComponent(toolId)}`,
    ),
  /** Chat view suggestions (PM-117): the CLI's slash commands, and files matching an @-mention. */
  sessionCommands: (id: number) => request<SlashCommand[]>('GET', `/agent-sessions/${id}/commands`),
  sessionFiles: (id: number, q: string) =>
    request<string[]>('GET', `/agent-sessions/${id}/files?q=${encodeURIComponent(q)}`),
  sendSessionInput: (id: number, data: string) =>
    request<{ queued: boolean; session: AgentSession }>('POST', `/agent-sessions/${id}/input`, {
      data,
    }),
  sessionOutput: (id: number, after: number) =>
    request<AgentOutput>('GET', `/agent-sessions/${id}/output?after=${after}`),
  resizeSession: (id: number, cols: number, rows: number) =>
    request<{ ok: boolean }>('POST', `/agent-sessions/${id}/resize`, { cols, rows }),
  /** URL for the live server-sent-events output stream of a session. */
  sessionStreamUrl: (id: number, after: number) =>
    `/api/agent-sessions/${id}/stream?after=${after}`,
  startSession: (id: number) => request<AgentSession>('POST', `/agent-sessions/${id}/start`),
  stopSession: (id: number) => request<AgentSession>('POST', `/agent-sessions/${id}/stop`),
  restartSession: (id: number) => request<AgentSession>('POST', `/agent-sessions/${id}/restart`),
  setAutoContinue: (id: number, enabled: boolean) =>
    request<AgentSession>('POST', `/agent-sessions/${id}/auto-continue`, { enabled }),
  /** "Try again" after a usage limit (PM-58): sends the continuation once, now. */
  continueSessionNow: (id: number) =>
    request<AgentSession>('POST', `/agent-sessions/${id}/continue-now`),
  /** Switch a Codex session's account (PM-164) and optionally continue immediately. */
  switchSessionCodexAccount: (id: number, profileId: string | null, continuePrompt?: boolean) =>
    request<AgentSession>('POST', `/agent-sessions/${id}/codex-account`, {
      profileId,
      continuePrompt,
    }),
  deleteSession: (id: number) => request<void>('DELETE', `/agent-sessions/${id}`),

  /** Newest runs across every project. */
  listAllRuns: () => request<AgentRun[]>('GET', '/agent-runs'),
  renameRun: (id: number, name: string) =>
    request<AgentRun>('PATCH', `/agent-runs/${id}`, { name }),
  listRuns: (projectId: number, cardId?: number) =>
    request<AgentRun[]>(
      'GET',
      `/projects/${projectId}/agent-runs${cardId !== undefined ? `?cardId=${cardId}` : ''}`,
    ),
  runSummaries: (projectId: number) =>
    request<CardRunSummary[]>('GET', `/projects/${projectId}/agent-runs/summary`),
  dispatchCard: (
    projectId: number,
    cardId: number,
    input: {
      providerId?: string;
      command?: string[];
      prompt?: string;
      timeoutMin?: number;
      maxAttempts?: number;
      autonomy?: AgentAutonomy;
    },
  ) => request<AgentRun>('POST', `/projects/${projectId}/cards/${cardId}/dispatch`, input),
  runOutput: (id: number, after: number) =>
    request<AgentOutput>('GET', `/agent-runs/${id}/output?after=${after}`),
  stopRun: (id: number) => request<AgentRun>('POST', `/agent-runs/${id}/stop`),
  retryRun: (id: number) => request<AgentRun>('POST', `/agent-runs/${id}/retry`),
  resolveUnknownRun: (id: number, nonce: string) =>
    request<AgentRun>('POST', `/agent-runs/${id}/resolve-unknown`, {
      nonce,
      confirmation: 'worker-stopped',
    }),
  validateRun: (id: number, decision: 'accepted' | 'rejected', moveTo?: 'review' | 'done') =>
    request<AgentRun>('POST', `/agent-runs/${id}/validate`, { decision, moveTo }),
  deleteRun: (id: number) => request<void>('DELETE', `/agent-runs/${id}`),

  // ---- Agent CLI installs (Settings) ------------------------------------------------------------
  listProvidersRefresh: () => request<AgentProviderStatus[]>('GET', '/agents/providers?refresh=1'),
  installProvider: (providerId: string) =>
    request<AgentInstall>('POST', `/agents/providers/${providerId}/install`),
  listInstalls: () => request<AgentInstall[]>('GET', '/agent-installs'),
  installOutput: (id: number, after: number) =>
    request<AgentOutput>('GET', `/agent-installs/${id}/output?after=${after}`),
  deleteInstall: (id: number) => request<void>('DELETE', `/agent-installs/${id}`),

  // ---- Codex accounts (PM-164) ------------------------------------------------------------------
  getAntigravityAccounts: () =>
    request<AntigravityAccountsState>('GET', '/agents/antigravity-accounts'),
  getGrokAccounts: () => request<NativeAccountsState>('GET', '/agents/grok-accounts?refresh=stale'),
  /** How many logins are saved per CLI, read without asking any account service for usage. */
  savedAccountCounts: async (): Promise<Partial<Record<string, number>>> => {
    const read = (path: string) =>
      request<{ accounts?: unknown[] }>('GET', path).then(
        (state) => state.accounts?.length,
        () => undefined,
      );
    const [claude, codex, grok, antigravity] = await Promise.all([
      read('/agents/claude-accounts'),
      read('/agents/codex-accounts'),
      read('/agents/grok-accounts'),
      read('/agents/antigravity-accounts'),
    ]);
    return { claude, codex, grok, antigravity };
  },
  refreshGrokAccounts: () => request<NativeAccountsState>('POST', '/agents/grok-accounts/usage'),
  refreshGrokAccount: (id: string) =>
    request<NativeAccountsState>('POST', `/agents/grok-accounts/${encodeURIComponent(id)}/usage`),
  saveGrokAccount: () => request<NativeAccountsState>('POST', '/agents/grok-accounts', {}),
  importGrokAccount: (authJson: string) =>
    request<NativeAccountsState>('POST', '/agents/grok-accounts', { authJson }),
  switchGrokAccount: (accountId: string) =>
    request<NativeAccountsState>('PUT', '/agents/grok-accounts/active', { accountId }),
  renameGrokAccount: (id: string, name: string) =>
    request<NativeAccountsState>('PATCH', `/agents/grok-accounts/${encodeURIComponent(id)}`, {
      name,
    }),
  setGrokAutoSwitch: (autoSwitch: boolean) =>
    request<NativeAccountsState>('PUT', '/agents/grok-accounts/auto-switch', { autoSwitch }),
  setGrokAccountAutoSwitchEligible: (id: string, eligible: boolean) =>
    request<NativeAccountsState>(
      'PUT',
      `/agents/grok-accounts/${encodeURIComponent(id)}/auto-switch`,
      { eligible },
    ),
  removeGrokAccount: (id: string) =>
    request<NativeAccountsState>('DELETE', `/agents/grok-accounts/${encodeURIComponent(id)}`),
  saveAntigravityAccount: () =>
    request<AntigravityAccountsState>('POST', '/agents/antigravity-accounts', {}),
  addAntigravityAccount: () =>
    request<AntigravityAccountsState>('POST', '/agents/antigravity-accounts/add', {}),
  importAntigravityAccount: (authJson: string) =>
    request<AntigravityAccountsState>('POST', '/agents/antigravity-accounts', { authJson }),
  refreshAntigravityAccounts: () =>
    request<AntigravityAccountsState>('POST', '/agents/antigravity-accounts/usage'),
  refreshAntigravityAccount: (id: string) =>
    request<AntigravityAccountsState>(
      'POST',
      `/agents/antigravity-accounts/${encodeURIComponent(id)}/usage`,
    ),
  renameAntigravityAccount: (id: string, name: string) =>
    request<AntigravityAccountsState>(
      'PATCH',
      `/agents/antigravity-accounts/${encodeURIComponent(id)}`,
      { name },
    ),
  removeAntigravityAccount: (id: string) =>
    request<AntigravityAccountsState>(
      'DELETE',
      `/agents/antigravity-accounts/${encodeURIComponent(id)}`,
    ),
  switchAntigravityAccount: (accountId: string) =>
    request<AntigravityAccountsState>('PUT', '/agents/antigravity-accounts/active', { accountId }),
  refreshCodexAccountsUsage: () =>
    request<CodexAccountsState>('POST', '/agents/codex-accounts/usage'),
  refreshCodexAccountUsage: (id: string) =>
    request<CodexAccountsState>('POST', `/agents/codex-accounts/${encodeURIComponent(id)}/usage`),
  getCodexAccounts: () => request<CodexAccountsState>('GET', '/agents/codex-accounts'),
  /** The accounts panel: also starts a background re-read of missing or old usage (PM-173). */
  getCodexAccountsRefreshing: () =>
    request<CodexAccountsState>('GET', '/agents/codex-accounts?refresh=stale'),
  importCodexAccount: (name: string, authJson: string) =>
    request<CodexAccountsState>('POST', '/agents/codex-accounts', { name, authJson }),
  saveCurrentCodexAccount: (name?: string) =>
    request<CodexAccountsState>('POST', '/agents/codex-accounts', {
      saveCurrent: true,
      ...(name ? { name } : {}),
    }),
  setActiveCodexAccount: (activeProfileId: string | null) =>
    request<CodexAccountsState>('PUT', '/agents/codex-accounts/active', { activeProfileId }),
  setCodexAccountAutoSwitchEligible: (accountId: string, eligible: boolean) =>
    request<CodexAccountsState>(
      'PUT',
      `/agents/codex-accounts/${encodeURIComponent(accountId)}/auto-switch`,
      { eligible },
    ),
  setCodexAccountOrder: (ids: string[]) =>
    request<CodexAccountsState>('PUT', '/agents/codex-accounts/order', { ids }),
  setCodexAutoSwitch: (autoSwitch: boolean) =>
    request<CodexAccountsState>('PUT', '/agents/codex-accounts/auto-switch', { autoSwitch }),
  renameCodexAccount: (accountId: string, name: string) =>
    request<CodexAccountsState>(
      'PATCH',
      `/agents/codex-accounts/${encodeURIComponent(accountId)}`,
      {
        name,
      },
    ),
  removeCodexAccount: (accountId: string) =>
    request<CodexAccountsState>(
      'DELETE',
      `/agents/codex-accounts/${encodeURIComponent(accountId)}`,
    ),
  getClaudeAccounts: () => request<CodexAccountsState>('GET', '/agents/claude-accounts'),
  /** The accounts panel: also queries usage in the background, at most every 5 minutes. */
  getClaudeAccountsRefreshing: () =>
    request<CodexAccountsState>('GET', '/agents/claude-accounts?refresh=stale'),
  refreshClaudeAccountsUsage: () =>
    request<CodexAccountsState>('POST', '/agents/claude-accounts/usage'),
  importClaudeAccount: (name: string, authJson: string) =>
    request<CodexAccountsState>('POST', '/agents/claude-accounts', { name, authJson }),
  saveCurrentClaudeAccount: (name?: string) =>
    request<CodexAccountsState>('POST', '/agents/claude-accounts', {
      saveCurrent: true,
      ...(name ? { name } : {}),
    }),
  setActiveClaudeAccount: (activeProfileId: string | null) =>
    request<CodexAccountsState>('PUT', '/agents/claude-accounts/active', { activeProfileId }),
  setClaudeAutoSwitch: (autoSwitch: boolean) =>
    request<CodexAccountsState>('PUT', '/agents/claude-accounts/auto-switch', { autoSwitch }),
  renameClaudeAccount: (accountId: string, name: string) =>
    request<CodexAccountsState>(
      'PATCH',
      `/agents/claude-accounts/${encodeURIComponent(accountId)}`,
      { name },
    ),
  removeClaudeAccount: (accountId: string) =>
    request<CodexAccountsState>(
      'DELETE',
      `/agents/claude-accounts/${encodeURIComponent(accountId)}`,
    ),
};
