# Account switcher audit

All four switchers use the existing account drawer actions and usage meter/countdown components. Shared server policy in `server/agents/accountPolicy.ts` defines the 60-second freshness limit, rejects future timestamps and validates quota windows. Provider-specific storage and authentication remain separate because their credential formats differ.

| Provider    | Account switching                                                       | Usage source                                  | Automatic rotation                                    |
| ----------- | ----------------------------------------------------------------------- | --------------------------------------------- | ----------------------------------------------------- |
| Codex       | Default auth file, captures refreshed credentials before replacement    | Identity-bound account service                | Supported, opt-in setting and per-profile eligibility |
| Claude Code | Native credentials file and saved profiles                              | Token-bound status-line reports from sessions | Supported, opt-in (see below)                         |
| Grok        | Native OIDC auth document and encrypted saved profiles                  | Credential-bound Grok billing response        | Supported, opt-in (see below)                         |
| Antigravity | Windows Credential Manager plus native mirror; encrypted saved profiles | Credential-bound Google quota response        | Not implemented                                       |

Codex automatic switching requires fresh identity-verified exhaustion and non-ended work. Every affected session must have no working turn or queued input; executing Codex runs defer rotation so grace turns can finish. A limit-failed run waits, rechecks usage and respects stop/delete, manual selection and disabling automatic switching. Only limit-blocked sessions receive Continue. Ended sessions remain ended. Rank eligible accounts by remaining 5-hour quota, then weekly quota, then saved top-to-bottom order (whole percentages). Every reported window must have fresh positive quota. Missing windows use verified limiting remaining quota, never an invented allowance. Unknown, malformed, stale, future, failed and reset-due readings cannot authorize switching. With no eligible account, stay put. The info button beside the setting explains this policy.

Usage ownership is checked independently of the selected row. Codex binds its readings to account identity and discards in-flight results after credential selection changes. Claude uses token-specific report directories and refuses to attribute an unrelated live credential to a remembered selected profile. Claude rotates both tokens when it refreshes them, so a selected profile also stays selected while the live login is the same account: the email in Claude's own profile (`.claude.json`), trusted only when Claude fetched it after ProjectManager last swapped logins, and the plan in the credentials (PM-372). Any other live credential is treated as a default login rather than overwriting a saved profile. The default login and a saved copy of it are one account: both show the newest usage reported by either, switching between them keeps the live login and refreshes the other copy (never restoring tokens Claude has retired), and rotation never switches between them. A default slot holding no token (signed out) shows as not signed in and rotation skips it. Sessions started with an empty token are not attributed to any account. Claude Code re-reads its credentials file while it runs, so the status line credits each report to the login in use at that moment, and the server claims that login's folder by the account's email, never by the default slot, whose login changes (PM-395). Refresh usage, opening the panel (at most every 5 minutes) and the rotation tick also ask Anthropic directly for every login whose access token is still valid, through the endpoint behind Claude Code's own /usage. It is undocumented (the owner's choice), so a failure leaves the status line readings in place; a login whose token has expired keeps its last reading, because renewing the token would retire the saved refresh token. Grok and Antigravity bind in-memory readings to the exact credential document, discard old cached usage on changes, and start unknown after a server restart. Antigravity refreshes stale readings while its drawer is queried, like Grok. Failed queries show unknown quota. Provider reset timestamps drive the live countdown; elapsed timestamps never fabricate 0% usage or replenished quota.

Selecting the already-active Antigravity profile is a no-op and preserves refreshed live credentials. Removing a saved profile does not log out the live account. Codex may additionally refuse removal while session/run references still require its stored history.

Validation uses temporary homes, in-memory databases, injected provider responses and CLI fixtures. It covers account selection, token recapture, usage ownership, stale/error/reset states, rankings, opt-outs, ended-session guards, external Claude logins and switch recovery. Live credential shapes and default-email loading have been checked read-only; automated tests do not switch the user's real accounts or restart their active CLI sessions. Real provider switching and physical mobile layout remain acceptance checks, not claimed as tested.

Exhaustion (2026-10-27): the meter must still read zero left. When a session or run also prints the CLI's own usage-limit message, a fresh verified reading with 5% or less left is enough, and usage is re-read after 15 seconds instead of 60. An unknown, stale or errored reading authorizes nothing, and a candidate needs at least 1% left.

Claude Code rotation (2026-10-27) is opt-in under Settings > Agent CLIs. It uses each login's status-line reading (for a saved login, a lower bound, since nothing spends it while unselected) and the CLI's own limit message. It switches the login, restarts idle sessions with their conversation resumed, and sends Continue to the ones that were blocked. A busy session is left alone, a login left is skipped for five hours, and a restarted session's old limit message is ignored until it has taken a turn. See `server/agents/claudeRotation.ts`.

Grok rotation (PM-412, 2026-11-02) is opt-in in the Grok accounts panel. Only a fresh, credential-bound billing reading of the login in use at 99% or more authorizes a switch; the CLI's own "You hit your weekly limit" dialog only makes it read billing sooner. It picks the least used readable saved login (unknown ones last), restarts idle and blocked sessions with their conversation resumed, sends Continue to the blocked ones, and skips a left login until its own credit reset. See `docs/GROK-ACCOUNTS.md` and `server/agents/grokRotation.ts`.

## What the next switch will be (forecast)

Settings shows, under the account in use, what automatic switching will do next once that account
is at or below 10% left (`switchForecast` in `server/agents/accountPolicy.ts`, returned as
`forecast` with the accounts state). It uses the switcher's own ranking: an eligible account with
quota left now, best 5-hour then weekly then list order, named as the next switch. When no
account has quota it names the one whose quota comes back first (the later of its spent windows'
resets, so a spent weekly counts), and when that is the account in use, sessions simply continue
there. It reads the latest readings without the one-minute freshness rule, so it is labelled a
forecast; the switch itself still requires fresh, verified readings.

Settings also shows the supervisor's live waiting reason and a countdown to its next 10-second
check while a switch forecast is visible. This is a check countdown, since working sessions,
queued input, approvals, active runs or unverified quota can defer the switch. The panel
follows this state every five seconds and ticks the countdown each second. Failed automatic
session switches appear here and in the server log, and the next supervisor tick retries after
rechecking quota and the same safety guards.

The starting-process guard only covers starting Codex sessions. A run remains in the starting
set until it exits, so treating that whole set as busy prevented a limit-blocked run from
switching. Active Codex runs still defer rotation; runs already waiting for quota do not.

Draft text or a missing readable empty prompt does not block account rotation (owner decision,
2026-10-29). Working turns, queued input and approval prompts still defer it. Waiting messages
identify the session by its name and number. The allowance-reset Continue path retains its
empty-prompt check; account rotation still sends Continue only to limit-blocked sessions.

## Allowance continuation and its toggle (PM-374)

The Codex Auto-continue checkbox updates immediately and uses the saved session returned by
the API. A pending save adds no visible header element, so the terminal keeps its width.
Stale polls cannot undo the pending choice. Save failures restore the previous value; once
the server confirms the choice, later cancellation is shown normally. Double-clicking this
control does not maximize the terminal pane.

Codex rechecks an armed limit even when the usage reading arrives after the last terminal
output. Both the visible usage-limit message and an exhausted paused-goal footer can arm the
wait. After the reset plus 30 seconds, delivery still requires the same session generation
and conversation, an idle empty prompt, no queued input and a recent supervisor check. The
one-shot claim is saved before delivery. Manual input and stop/restart cancel it.

Claude keeps its native allowance continuation. ProjectManager does not add another reset
submission. Its optional account rotation resumes conversations and sends Continue only to
sessions blocked at a limit, leaving ordinary idle sessions without an extra prompt. Tests
cover this provider boundary and rotation delivery; no real quota wait or live CLI input was
used for verification.

## Claude live default login (PM-375)

The Default Claude account row describes the live `.credentials.json`, matching Codex's
default-row meaning. Selecting a saved profile already installs its credentials there, so
both the live row and its matching saved profile show active with the same identity and
usage. A missing original backup does not make the live account appear signed out.

The original login remains preserved separately in account state as `originalAccount`.
When it holds signed-in credentials, the drawer shows Original Claude login with Restore
original login. That action uses the existing restore path. Rotation considers the original
login's availability and quota separately from the live default alias, avoiding a switch back
to the current account through its duplicate row. Tests use temporary credential files;
live verification only read non-secret account state and did not switch logins.

## Codex saved workspaces (PM-1402)

Codex 0.172.0 revokes the credential already in its home before an interactive login.
Save each native CLI login before signing into another account. Saving transfers its OAuth
credential to a managed home and removes the local capture file without invoking Codex logout.
Switches launch in the selected profile home and carry the pinned conversation. Import
renews a uniquely matching workspace and email and clears its cached usage. A personal
workspace and a Team workspace can share an email address.

Codex quota checks use the existing access token and workspace ID against the ChatGPT
usage endpoint. They never start Codex or redeem a refresh token. Codex itself renews
credentials when it runs. A quota check can report an expired token for an inactive
profile until that profile runs again.

An explicit Start or Restart retries the pinned conversation after a failed resume. When
Codex prints a rejected refresh-token error, supervision stops and reports account recovery
steps. Supported CLI versions resume with a dedicated app server even under CLI-default
permissions, so an existing daemon cannot reuse the previous login.
Launching with a saved profile also explicitly selects file-backed authentication for sessions
and runs, so a local keyring preference cannot override the installed login.
If a managed session reports a rejected refresh token, ProjectManager records its fingerprint.
Manual switches and automatic rotation skip that saved credential. Saving a fresh login clears
the restriction for the profile by replacing the rejected credential.
