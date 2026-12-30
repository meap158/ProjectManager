import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { NativeAccount, NativeAccountsState } from '../../../shared/nativeAccounts';
import { api } from '../api';
import { serialPoll } from '../lib/serialPoll';
import { useViewPreference } from '../useViewPreference';
import { AccountActionIcon } from './CodexAccountsPanel';
import { InfoIcon, ProviderIcon } from './icons';
import { UsageLimits } from './UsageLimits';
import { useReorder } from '../lib/reorderMotion';
import { ConfirmDelete } from './ConfirmDelete';

function AccountToolbarAction({
  kind,
  label,
  disabled,
  onClick,
  primary = false,
}: {
  kind: 'refresh' | 'save' | 'import';
  label: string;
  disabled: boolean;
  onClick: () => void;
  primary?: boolean;
}) {
  return (
    <button
      type="button"
      className={`btn btn-sm${primary ? ' btn-primary' : ''}`}
      disabled={disabled}
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      <AccountActionIcon action={kind} />
      <span className="account-action-label">{label}</span>
    </button>
  );
}

export function AntigravityAccountsPanel() {
  return <NativeAccountsPanel providerId="antigravity" />;
}
export function NativeAccountsPanel({ providerId }: { providerId: 'antigravity' | 'grok' }) {
  const isGrok = providerId === 'grok';
  const title = isGrok ? 'Grok' : 'Antigravity';
  const methods = useMemo(
    () =>
      isGrok
        ? {
            get: api.getGrokAccounts,
            refresh: api.refreshGrokAccounts,
            refreshOne: api.refreshGrokAccount,
            save: api.saveGrokAccount,
            import: api.importGrokAccount,
            switch: api.switchGrokAccount,
            rename: api.renameGrokAccount,
            remove: api.removeGrokAccount,
          }
        : {
            get: api.getAntigravityAccounts,
            refresh: api.refreshAntigravityAccounts,
            refreshOne: api.refreshAntigravityAccount,
            save: api.saveAntigravityAccount,
            import: api.importAntigravityAccount,
            switch: api.switchAntigravityAccount,
            rename: api.renameAntigravityAccount,
            remove: api.removeAntigravityAccount,
          },
    [isGrok],
  );
  const [now] = useState(() => Date.now());
  const [state, setState] = useState<NativeAccountsState | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [dismissedRefresh, dismissRefresh] = useViewPreference<string>(
    'pm.accounts.grok.dismissedLoginRefresh',
    '',
    (value): value is string => typeof value === 'string',
  );
  const loginRefresh = isGrok ? state?.loginRefresh : undefined;
  const acting = useRef(false),
    fileRef = useRef<HTMLInputElement>(null),
    switchHelpRef = useRef<HTMLDialogElement>(null);
  const actionRevision = useRef(0);
  const [renaming, setRenaming] = useState<string | null>(null),
    [draft, setDraft] = useState('');
  const [reordering, setReordering] = useState(false);
  const [order, setOrder] = useViewPreference<string[]>(
    `pm.accounts.order.${providerId}`,
    [],
    (v): v is string[] => Array.isArray(v) && v.every((id) => typeof id === 'string'),
  );
  const isRefreshing = Boolean(state?.refreshing);
  useEffect(() => {
    let mounted = true;
    let revision = 0;
    const load = async () => {
      if (acting.current) return;
      const started = ++revision;
      const actionAtStart = actionRevision.current;
      try {
        const next = await methods.get();
        if (
          mounted &&
          !acting.current &&
          started === revision &&
          actionAtStart === actionRevision.current
        )
          setState(next);
      } catch {
        if (mounted && actionAtStart === actionRevision.current)
          setError(`Unable to read ${title} accounts.`);
      }
    };
    const stop = serialPoll(load, isGrok ? 5000 : 60000, { pauseWhenHidden: true });
    return () => {
      mounted = false;
      stop();
    };
  }, [isGrok, methods, title]);
  // Follow a background Antigravity token/usage refresh promptly instead of waiting 60 s.
  useEffect(() => {
    if (isGrok || !isRefreshing) return;
    let mounted = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const follow = async () => {
      if (!mounted || acting.current || document.visibilityState === 'hidden') return;
      const actionAtStart = actionRevision.current;
      try {
        const next = await methods.get();
        if (mounted && !acting.current && actionAtStart === actionRevision.current) setState(next);
        if (mounted && next.refreshing) timer = setTimeout(() => void follow(), 3000);
      } catch {
        // The main poll handles errors.
      }
    };
    timer = setTimeout(() => void follow(), 3000);
    return () => {
      mounted = false;
      clearTimeout(timer);
    };
  }, [isGrok, isRefreshing, methods]);
  const act = useCallback(async (fn: () => Promise<NativeAccountsState>) => {
    if (acting.current) return;
    acting.current = true;
    actionRevision.current++;
    setBusy(true);
    setError('');
    try {
      setState(await fn());
      setRenaming(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      acting.current = false;
      setBusy(false);
    }
  }, []);
  const rows = [...(state?.accounts ?? [])].sort(
    (a, b) =>
      (order.indexOf(a.id) < 0 ? order.length : order.indexOf(a.id)) -
      (order.indexOf(b.id) < 0 ? order.length : order.indexOf(b.id)),
  );
  // Reorder motion (PM-529): displaced rows slide, the dragged row lifts, the dropped one settles.
  const listRef = useRef<HTMLUListElement>(null);
  const drag = useReorder(listRef, rows.map((a) => a.id).join(','));
  function move(id: string, target: number) {
    const ids = rows.map((a) => a.id),
      from = ids.indexOf(id);
    if (from < 0 || target < 0 || target >= ids.length) return;
    ids.splice(from, 1);
    ids.splice(target, 0, id);
    setOrder(ids);
    const moved = rows.find((a) => a.id === id);
    if (moved) drag.announce(moved.name, target + 1, ids.length);
  }
  function usage(a: NativeAccount | null | undefined) {
    const windows = [
      { label: '5-hour', windowMinutes: 300, usedPercent: a?.usage.fiveHour },
      { label: 'Weekly', windowMinutes: 10080, usedPercent: a?.usage.weekly },
    ].filter(
      (w): w is { label: string; windowMinutes: number; usedPercent: number } =>
        typeof w.usedPercent === 'number',
    );
    return (
      <span className="codex-account-usage">
        <span className="codex-account-usage-status faint">
          {busy
            ? 'Updating...'
            : a?.usageStatus === 'expired' && a.renewable
              ? isGrok
                ? 'Access token expired; refreshing usage renews it via Grok unless the refresh token was revoked.'
                : state?.refreshing
                  ? 'Renewing access token via agy...'
                  : 'Access token expired; refreshing usage renews it via agy unless the refresh token was revoked.'
              : a?.usageStatus === 'expired'
                ? `Login expired: sign in with ${isGrok ? 'grok' : 'agy'}, then save the login again`
                : a?.usageStatus === 'unavailable'
                  ? 'Usage unavailable; try refreshing later'
                  : a?.usageStatus === 'stale'
                    ? 'Usage may be out of date; refreshing'
                    : a?.usageNote
                      ? a.usageNote
                      : a?.usage.updatedAt
                        ? `Usage checked ${new Date(a.usage.updatedAt).toLocaleString()}`
                        : 'Usage not refreshed'}
        </span>
        {(a?.limits || windows.length > 0) && (
          <UsageLimits
            now={now}
            limits={
              a?.limits ?? {
                providerId,
                source: `${title} account service`,
                asOf: a?.usage.updatedAt ?? '',
                windows: windows.map((w) => ({ ...w, resetsAt: null })),
              }
            }
          />
        )}
      </span>
    );
  }
  function row(a: NativeAccount | null, isDefault = false) {
    const id = isDefault ? 'default' : a!.id;
    // Per-account choice, as in the Codex switcher (PM-531): only Grok rotates, only saved logins.
    const autoSwitchBox = isGrok && !isDefault && state?.autoSwitch === true;
    return (
      <li key={id} data-account-id={id} className={`codex-account-row${drag.rowState(id)}`}>
        {reordering && !isDefault && (
          <button
            type="button"
            className="btn btn-sm account-drag-handle"
            aria-label={`Reorder ${a!.name}`}
            title="Drag to reorder; Up/Down keys also move this account"
            onKeyDown={(e) => {
              if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                e.preventDefault();
                move(id, rows.findIndex((x) => x.id === id) + (e.key === 'ArrowUp' ? -1 : 1));
                drag.drop(id);
              }
            }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.preventDefault();
              e.currentTarget.focus();
              e.currentTarget.setPointerCapture(e.pointerId);
              drag.lift(id, e.clientY, e.currentTarget.closest('li'));
            }}
            onPointerMove={(e) => {
              if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
              // Position from the layout, not the row under the pointer (PM-532): no jitter.
              const to = drag.track(e.clientY);
              if (to >= 0 && to !== rows.findIndex((x) => x.id === id)) move(id, to);
            }}
            onPointerUp={(e) => {
              if (e.currentTarget.hasPointerCapture(e.pointerId))
                e.currentTarget.releasePointerCapture(e.pointerId);
              drag.drop(id);
            }}
            onPointerCancel={() => drag.drop(null)}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
              <circle cx="5" cy="4" r="1" />
              <circle cx="11" cy="4" r="1" />
              <circle cx="5" cy="8" r="1" />
              <circle cx="11" cy="8" r="1" />
              <circle cx="5" cy="12" r="1" />
              <circle cx="11" cy="12" r="1" />
            </svg>
          </button>
        )}
        <span
          className={`status-dot${a?.active ? ' green' : ''}`}
          role="img"
          aria-label={a?.active ? 'Active account' : 'Saved account'}
        />
        <span className="codex-account-info">
          <span className="codex-account-heading">
            {/* One identity cell, as in the Codex switcher: the email follows the name inline
                instead of sitting in the next grid column. */}
            <span
              className="codex-account-identity"
              style={autoSwitchBox ? undefined : { gridColumn: '1 / -1' }}
            >
              <b>{isDefault ? `Default ${title} account` : a!.name}</b>
              {isDefault && (
                <span className="faint" style={{ fontSize: 12.5 }}>
                  {' '}
                  · {a ? a.email || 'email unavailable' : 'not signed in'}
                </span>
              )}
              {!isDefault && a?.email && a.email !== a.name && (
                <span className="faint" style={{ fontSize: 12.5 }}>
                  {' '}
                  · {a.email}
                </span>
              )}
              {a?.plan && (
                <>
                  {' '}
                  <span className="badge">{a.plan}</span>
                </>
              )}
            </span>
            {autoSwitchBox && (
              <label className="codex-account-auto-switch">
                <input
                  type="checkbox"
                  checked={a!.autoSwitchEligible !== false}
                  disabled={busy}
                  aria-label={`Include ${a!.name} in automatic switching`}
                  onChange={(event) =>
                    void act(() => api.setGrokAccountAutoSwitchEligible(id, event.target.checked))
                  }
                />
                Auto-switch
              </label>
            )}
          </span>
          {usage(a)}
        </span>
        <span className="actions codex-account-actions">
          {a?.active && <span className="badge badge-done">active</span>}
          {/* An icon, as in the Claude and Codex switchers; the label is its name and tooltip. */}
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            aria-label={`Refresh usage for ${isDefault ? 'default account' : a!.name}`}
            title={`Refresh usage for ${isDefault ? 'default account' : a!.name}`}
            onClick={() => void act(() => methods.refreshOne(id))}
          >
            <AccountActionIcon action="refresh" />
          </button>
          {!isDefault && (
            <>
              {!a!.active && (
                <button
                  className="btn btn-sm"
                  disabled={busy}
                  aria-label={`Switch to account ${a!.name}`}
                  // Switches on click, as in the Claude and Codex switchers (PM-527); the panel's
                  // heading already says running sessions keep their login.
                  onClick={() => void act(() => methods.switch(id))}
                >
                  <AccountActionIcon action="switch" />
                  <span className="account-action-label">Switch to account</span>
                </button>
              )}
              <button
                className="btn btn-sm"
                disabled={busy}
                aria-label={`Add nickname for ${a!.name}`}
                onClick={() => {
                  setRenaming(id);
                  setDraft(a!.name);
                }}
              >
                <AccountActionIcon action="rename" />
                <span className="account-action-label">Add nickname</span>
              </button>
              <ConfirmDelete
                small
                label={`Remove ${a!.name}`}
                text="Remove"
                heading={`Remove ${a!.name}?`}
                message="Removes only the saved profile. The current CLI login and running sessions remain available."
                onConfirm={() => act(() => methods.remove(id)).then(() => undefined)}
                disabled={busy}
              />
            </>
          )}
        </span>
        {renaming === id && (
          <form
            className="actions"
            onSubmit={(e) => {
              e.preventDefault();
              void act(() => methods.rename(id, draft));
            }}
          >
            <input
              className="input"
              aria-label={`Rename ${a!.name}`}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              maxLength={160}
            />
            <button className="btn btn-primary btn-sm" disabled={busy || !draft.trim()}>
              Save
            </button>
            <button type="button" className="btn btn-sm" onClick={() => setRenaming(null)}>
              Cancel
            </button>
          </form>
        )}
      </li>
    );
  }
  return (
    <div className="codex-accounts-panel" role="region" aria-label={`${title} accounts`}>
      <div
        className="panel-header"
        style={{ marginBottom: 6, paddingBottom: 0, borderBottom: 'none' }}
      >
        <span className="actions">
          <ProviderIcon id={providerId} size={14} />
          <strong style={{ fontSize: 13 }}>{title} accounts</strong>
        </span>
        <span className="meta">
          active:{' '}
          {state?.defaultAccount?.email ||
            state?.accounts.find((a) => a.active)?.email ||
            (state?.defaultAccount || state?.accounts.some((a) => a.active)
              ? 'signed in (email unavailable)'
              : 'not signed in')}
        </span>
      </div>
      {error && (
        <p className="error-banner" role="alert">
          {error}
        </p>
      )}
      {!state && !error && <div className="skeleton" style={{ height: 100 }} />}
      {state && !state.available && (
        <p>Native {title} account management is unavailable on this platform.</p>
      )}
      {state?.available && (
        <>
          {state.authNote && (
            <p className="faint" role="status">
              {state.authNote}
            </p>
          )}
          {loginRefresh && loginRefresh.id !== dismissedRefresh && (
            <div className="codex-accounts-toolbar">
              <span role="status">Saved Grok login refreshed for {loginRefresh.accountName}.</span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => dismissRefresh(loginRefresh.id)}
              >
                Dismiss
              </button>
            </div>
          )}
          <p className="faint">
            Switching changes the login for new {title} launches. Existing sessions keep their login
            until restarted.
          </p>
          {isGrok && (
            // The info button sits beside its label, as in the Codex panel (no actions on this row).
            <div
              className="codex-accounts-toolbar"
              style={{ justifyContent: 'flex-start', flexWrap: 'nowrap' }}
            >
              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                  fontSize: 13,
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={state.autoSwitch === true}
                  disabled={busy}
                  onChange={() => void act(() => api.setGrokAutoSwitch(state.autoSwitch !== true))}
                />
                <span>Automatically switch accounts when credits run out</span>
              </label>
              <button
                type="button"
                className="icon-btn info-btn"
                title="Switches only when Grok's billing service confirms the current login is out of credits. Click for details."
                aria-label="How Grok auto-switch works"
                aria-haspopup="dialog"
                onClick={() => switchHelpRef.current?.showModal()}
              >
                <InfoIcon size={14} />
              </button>
              <dialog
                ref={switchHelpRef}
                className="confirm-dialog sessions-info-dialog"
                aria-label="How Grok auto-switch works"
                onClick={(event) => {
                  if (event.target === event.currentTarget) event.currentTarget.close();
                }}
              >
                <div className="dialog-body">
                  <h2>How Grok auto-switch works</h2>
                  <ul style={{ paddingLeft: 18, margin: '0 0 8px' }}>
                    <li>
                      It switches only when a billing reading from the last minute shows the current
                      login at 99% or more of its credits. The CLI&apos;s &quot;You hit your weekly
                      limit&quot; message only makes it check sooner.
                    </li>
                    <li>
                      It picks the saved login with the least credit used, then the one saved first.
                      Unexpired logins with unknown usage are tried last. Expired logins are skipped
                      because their saved refresh token may no longer work.
                    </li>
                    <li>
                      A login it leaves is skipped until its credits reset, or for a day when the
                      reset time is unknown. If no login qualifies, it stays and waits.
                    </li>
                    <li>
                      Idle sessions and sessions showing the limit restart on the new login with
                      their conversation resumed; the blocked ones get Continue. A session that is
                      working keeps its old login until you restart it.
                    </li>
                  </ul>
                </div>
                <div className="dialog-footer">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => switchHelpRef.current?.close()}
                  >
                    Close
                  </button>
                </div>
              </dialog>
            </div>
          )}
          <div className="codex-accounts-toolbar">
            <span className="faint">Saved logins are encrypted locally.</span>
            <span className="actions codex-accounts-toolbar-actions">
              <AccountToolbarAction
                kind="refresh"
                label="Refresh usage"
                disabled={busy}
                onClick={() => void act(methods.refresh)}
              />
              <AccountToolbarAction
                kind="save"
                label="Save current CLI login"
                disabled={busy}
                onClick={() => void act(methods.save)}
              />
              {!isGrok && (
                <ConfirmDelete
                  small
                  label="Add another account"
                  text="Add another account"
                  heading="Add another Antigravity account?"
                  message="Saves the current login, then clears agy's local sign-in so you can sign in as a different account. Nothing is revoked: you can switch back to the saved login at any time. Run agy and sign in; the new login is saved automatically."
                  onConfirm={() => act(api.addAntigravityAccount).then(() => undefined)}
                  disabled={busy}
                />
              )}
              <AccountToolbarAction
                kind="import"
                label="Import credential file"
                primary
                disabled={busy}
                onClick={() => fileRef.current?.click()}
              />
            </span>
          </div>
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            aria-label={`${title} credential file`}
            hidden
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file) return;
              if (file.size > 65536) {
                setError('Credential file is too large.');
                return;
              }
              await act(async () => methods.import(await file.text()));
            }}
          />
          {rows.length > 1 && (
            <button
              type="button"
              className="btn btn-sm"
              aria-pressed={reordering}
              onClick={() => setReordering(!reordering)}
            >
              {reordering ? 'Done reordering' : 'Reorder accounts'}
            </button>
          )}
          {reordering && <p className="faint">Drag a handle, or focus it and use Up/Down.</p>}
          <span className="sr-only" role="status" aria-live="polite">
            {drag.announcement}
          </span>
          <ul ref={listRef} className="list codex-accounts-list">
            {row(state.defaultAccount ?? null, true)}
            {rows.map((a) => row(a))}
          </ul>
          {!rows.length && (
            <p className="faint">
              No saved accounts. Save the current CLI login or import a credential file.
            </p>
          )}
        </>
      )}
    </div>
  );
}
