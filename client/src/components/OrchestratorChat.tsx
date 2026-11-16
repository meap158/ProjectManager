import { useEffect, useRef, useState } from 'react';
import { PROVIDER_LABELS, ProviderIcon } from './icons';
import { Dropdown } from './Dropdown';
import { OrchestratorTerminal } from './OrchestratorTerminal';
import { api } from '../api';
import type { AgentSession } from '../../../shared/types';
import { DRAFT_REFUSAL, ownerDrafting } from '../../../shared/drafting';
import { Link } from 'react-router';
import { serialPoll } from '../lib/serialPoll';
import type { OrchestratorChatWork, OrchestratorConfig } from '../../../shared/orchestrator';
import './orchestrator-chat.css';

const CHAT_OPEN_KEY = 'pm.orchestrator.chatOpen';

function readChatOpen(instanceId: string): boolean {
  try {
    const raw = localStorage.getItem(CHAT_OPEN_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return Boolean(parsed && typeof parsed === 'object' && parsed[instanceId]);
  } catch {
    return false;
  }
}

function writeChatOpen(instanceId: string, isOpen: boolean): void {
  try {
    const raw = localStorage.getItem(CHAT_OPEN_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
    const next = parsed && typeof parsed === 'object' ? { ...parsed } : {};
    if (isOpen) next[instanceId] = true;
    else delete next[instanceId];
    localStorage.setItem(CHAT_OPEN_KEY, JSON.stringify(next));
  } catch {
    // Persisting expanded chat state is a convenience only.
  }
}

type Focus = 'all' | 'todo' | 'in_progress' | 'review' | 'attention';
const CHECKS: { focus: Focus; label: string; title: string }[] = [
  {
    focus: 'all',
    label: 'Everything pending',
    title: 'Check progress, review evidence and work through To do, then report back',
  },
  { focus: 'todo', label: 'To do', title: 'Work through the To do tasks directly in this chat' },
  {
    focus: 'in_progress',
    label: 'In progress',
    title: 'Check progress on In progress tasks and update their status',
  },
  { focus: 'review', label: 'Review', title: 'Check Review tasks: what is ready to accept' },
  {
    focus: 'attention',
    label: 'All alerts',
    title: 'Address All projects alerts, including uncommitted and unpushed work',
  },
];

/** One-click passes over a single kind of All projects alert. */
const QUICK_ATTENTION: { key: string; label: string; kinds: string[]; title: string }[] = [
  {
    key: 'quick-uncommitted',
    label: 'Uncommitted',
    kinds: ['Uncommitted'],
    title: 'Review and commit the uncommitted changes flagged in All projects',
  },
  {
    key: 'quick-unpushed',
    label: 'Unpushed',
    kinds: ['Unpushed'],
    title:
      'Check the unpushed commits flagged in All projects (it will not push without your say-so)',
  },
  {
    key: 'quick-stale',
    label: 'Stale',
    kinds: ['Stale'],
    title: 'Look into projects with no recent commits',
  },
  {
    key: 'quick-broken',
    label: 'Missing or failed',
    kinds: ['Folder missing', 'Scan failed'],
    title: 'Look into projects whose folder is missing or whose scan failed',
  },
];

function chatState(session: AgentSession | null): string {
  if (!session) return 'Not started yet';
  if (session.status !== 'running') return 'Stopped · reopening continues the conversation';
  if (session.tailState === 'input') return 'Asking you something';
  if (session.tailState === 'running') return 'Working';
  return 'Waiting for you';
}

/**
 * An orchestrator's own chat CLI (PM-89): open it to talk to the orchestrator, or ask it for a one-time
 * check on pending work. It knows the orchestrator's projects and acts through scoped board tools.
 */
export function OrchestratorChat({
  instance,
  session,
  disabled,
  onChanged,
}: {
  instance: OrchestratorConfig;
  /** The orchestrator's newest chat session, if any. */
  session: AgentSession | null;
  disabled: boolean;
  onChanged: () => void;
}) {
  const [opened, setOpened] = useState<AgentSession | null>(null);
  const [openedFrom, setOpenedFrom] = useState<AgentSession | null>(null);
  const [openByInstance, setOpenByInstance] = useState<Record<string, boolean>>({});
  const terminalOpen = openByInstance[instance.id] ?? readChatOpen(instance.id);
  const setTerminalOpen = (next: boolean) => {
    setOpenByInstance((prev) => ({ ...prev, [instance.id]: next }));
    writeChatOpen(instance.id, next);
  };
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState('');
  const refusalSession = useRef<AgentSession | null>(null);
  const [sent, setSent] = useState<{ sessionId: number; label: string } | null>(null);
  const busy = disabled || working !== null;
  const run = async (key: string, action: () => Promise<void>) => {
    setWorking(key);
    setError('');
    setSent(null);
    try {
      await action();
    } catch (e) {
      refusalSession.current = activeSession;
      setError((e as Error).message);
    } finally {
      setWorking(null);
    }
  };
  const open = (providerId?: string) =>
    run('open', async () => {
      const opened = providerId
        ? await api.openOrchestratorChat(instance.id, providerId)
        : await api.openOrchestratorChat(instance.id);
      setOpenedFrom(session);
      setOpened(opened);
      setTerminalOpen(true);
      onChanged();
    });
  const check = (focus: Focus, label: string, key: string = focus, kinds?: string[]) =>
    run(key, async () => {
      const chat = kinds
        ? await api.checkOrchestrator(instance.id, focus, kinds)
        : await api.checkOrchestrator(instance.id, focus);
      setSent({ sessionId: chat.id, label });
      setOpenedFrom(session);
      setOpened(chat);
      onChanged();
    });
  const activeSession =
    opened && session?.id === opened.id && session !== openedFrom ? session : (opened ?? session);
  useEffect(() => {
    if (error !== DRAFT_REFUSAL || !activeSession) return;
    if (activeSession !== refusalSession.current && !ownerDrafting(activeSession)) {
      setError('');
      return;
    }
    const timer = setInterval(() => {
      if (activeSession.lastKeyAt && !ownerDrafting(activeSession)) setError('');
    }, 500);
    return () => clearInterval(timer);
  }, [error, activeSession]);
  const [currentWork, setCurrentWork] = useState<OrchestratorChatWork | null>(null);
  const progressSessionId = activeSession?.id;
  const progressSessionStatus = activeSession?.status;
  useEffect(() => {
    let active = true;
    if (!terminalOpen || !progressSessionId || progressSessionStatus !== 'running') return;
    const stop = serialPoll(
      async () => {
        const work = await api.getOrchestratorChatWork(instance.id);
        if (active) setCurrentWork(work);
      },
      3000,
      { pauseWhenHidden: true },
    );
    return () => {
      active = false;
      stop();
    };
  }, [instance.id, terminalOpen, progressSessionId, progressSessionStatus]);
  const visibleWork =
    currentWork?.sessionId === activeSession?.id && activeSession?.status === 'running'
      ? currentWork
      : null;
  return (
    <div className="orchestrator-chat" aria-label={`${instance.name} chat`}>
      <div className="orchestrator-chat-head">
        <div>
          <span className="orchestrator-subheading">Ask this orchestrator</span>
          <p className="faint">
            Chat with it in its own terminal: it knows these projects, works on tasks directly,
            checks progress and updates cards.
          </p>
        </div>
        <div className="orchestrator-chat-open">
          <Dropdown
            label="Orchestrator chat agent"
            disabled={busy}
            value={
              activeSession?.providerId ??
              instance.providers?.find((p) =>
                ['claude', 'codex', 'opencode', 'antigravity'].includes(p),
              ) ??
              ''
            }
            onChange={(provider) => void open(provider)}
            options={(instance.providers ?? [])
              .filter((p) => ['claude', 'codex', 'opencode', 'antigravity'].includes(p))
              .map((provider) => ({
                value: provider,
                icon: <ProviderIcon id={provider} size={14} />,
                disabled:
                  activeSession?.status === 'running' && provider !== activeSession.providerId,
                hint:
                  activeSession?.status === 'running' && provider !== activeSession.providerId
                    ? 'Stop current chat first'
                    : undefined,
                label: PROVIDER_LABELS[provider as keyof typeof PROVIDER_LABELS] ?? provider,
                sub: 'Open chat with this agent',
              }))}
          />
          <span
            className={`orchestrator-chat-state${activeSession?.status === 'running' ? ' is-live' : ''}`}
          >
            {chatState(activeSession)}
          </span>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={busy}
            onClick={() => (terminalOpen ? setTerminalOpen(false) : void open())}
          >
            {working === 'open'
              ? 'Opening…'
              : terminalOpen
                ? 'Hide chat'
                : session
                  ? 'Open chat'
                  : 'Start chat'}
          </button>
        </div>
      </div>
      <div className="orchestrator-chat-checks" role="group" aria-label="Board tasks">
        <span className="faint">Board tasks:</span>
        {CHECKS.filter((c) => c.focus !== 'attention').map((c) => (
          <button
            key={c.focus}
            type="button"
            className="btn btn-sm"
            disabled={
              busy || activeSession?.tailState === 'running' || activeSession?.tailState === 'input'
            }
            title={c.title}
            onClick={() => void check(c.focus, c.label)}
          >
            {working === c.focus ? 'Sending…' : c.label}
          </button>
        ))}
      </div>
      <div className="orchestrator-chat-checks" role="group" aria-label="Project alerts">
        <span className="faint">Project alerts (git and folders):</span>
        {CHECKS.filter((c) => c.focus === 'attention').map((c) => (
          <button
            key={c.focus}
            type="button"
            className="btn btn-sm"
            disabled={
              busy || activeSession?.tailState === 'running' || activeSession?.tailState === 'input'
            }
            title={c.title}
            onClick={() => void check(c.focus, c.label)}
          >
            {working === c.focus ? 'Sending…' : c.label}
          </button>
        ))}
        {QUICK_ATTENTION.map((q) => (
          <button
            key={q.key}
            type="button"
            className="btn btn-sm"
            disabled={
              busy || activeSession?.tailState === 'running' || activeSession?.tailState === 'input'
            }
            title={q.title}
            onClick={() => void check('attention', `${q.label} alerts`, q.key, q.kinds)}
          >
            {working === q.key ? 'Sending…' : q.label}
          </button>
        ))}
      </div>
      {sent && (
        <p role="status" className="orchestrator-chat-sent">
          Asked it to check{' '}
          {sent.label === 'Everything pending' ? 'everything pending' : sent.label}.{' '}
          <button type="button" className="btn btn-sm" onClick={() => setTerminalOpen(true)}>
            Watch it work
          </button>
        </p>
      )}
      {terminalOpen && visibleWork && (
        <div className="orchestrator-chat-task" role="status" aria-label="Chat task">
          <span className="faint">
            {activeSession?.tailState === 'running' ? 'Working on' : 'Last reported task'}:
          </span>{' '}
          <Link
            to={
              visibleWork.cardId
                ? '/projects/' + visibleWork.projectId + '?card=' + visibleWork.cardId
                : '/projects/' + visibleWork.projectId
            }
          >
            {visibleWork.projectName}
            {visibleWork.cardKey ? ' · ' + visibleWork.cardKey : ''} · {visibleWork.title}
          </Link>
        </div>
      )}
      {terminalOpen && activeSession && (
        <OrchestratorTerminal
          session={activeSession}
          onChanged={onChanged}
          onSessionChanged={(next) => {
            setOpenedFrom(session);
            setOpened(next);
          }}
        />
      )}
      {error && (
        <p className="error-banner" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
