# AGENTS.md: SOPs for AI coding agents

> **Canonical agent instructions.** This file is the single source of operating rules for every AI coding agent (Codex, Claude Code, Gemini CLI, Cursor and others). `CLAUDE.md` is only a pointer to it.

ProjectManager is a local-first web app for tracking project folders: code stats, commit heatmaps,
a per-project Kanban board, and AI agent runs dispatched from cards. Read this file before changing
anything.

## Before you change anything

0. **Board tools check:** confirm the `projectmanager` tools (`get_card`, `update_status`, `add_note`, `create_card`) are listed in your session. If they are missing or answer "not running", ProjectManager was down or restarting when the session started. Say so in your first reply, ask the owner to start it (`npm run launch`) and reconnect with `/mcp` (the bridge tells the client when the tools are available, so no restart is needed), and do not carry on silently with no card. `scripts/board-mcp.mjs` answers the handshake itself so a down server never fails the connection.
1. Read `AGENT_HANDOVER.md` (current state, open tasks, gotchas), plus `DESIGN.md` for any UI work.
2. If the change touches a researched decision, look at `/Research` and `/References`. They're
   gitignored and local only. `Research/feature-requests.md` is the owner's product brief.
3. Read the code you'll touch and the conventions around it. Extend existing patterns rather than
   adding competing ones.
4. Work out the smallest coherent change. Don't do unrelated refactors or drive-by reformatting.

## Architecture map

| Path                           | What lives there                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------------ |
| `scripts/launch.mjs`           | One-command launcher: prerequisite checks, free-port search, process-tree cleanup. Started through `scripts/run-app.mjs` so its command line never contains "launch.mjs" |
| `server/index.ts`              | HTTP bootstrap. Dev: Vite middleware on the same port. Prod: serves `dist/client`          |
| `server/app.ts`                | Hono API (`/api/*`), validation (zod), security middleware                                 |
| `server/store.ts`              | All project/card SQL. Routes never touch the DB directly                                   |
| `server/db.ts`                 | `node:sqlite` connection + **append-only** migrations (`PRAGMA user_version`)              |
| `server/boardMcp.ts`           | Scoped agent board tools, process config injection and audit records                       |
| `scripts/board-mcp.mjs`        | MCP stdio bridge to the live local server                                                  |
| `server/pullRequests.ts`       | gh-backed pull requests for a project: list, mergeability, and PR actions                  |
| `server/githubWork.ts`         | Read-only issue and PR tools for scoped sessions, runs and orchestrators (PM-1112)         |
| `server/issues.ts`             | GitHub tab Issues view: gh list/detail, comment/close/reopen (PM-1112)                     |
| `server/ghAccount.ts`          | Which gh account a project acts as (repo owner's login, via per-call GH_TOKEN)             |
| `server/gitIdentity.ts`        | Per-project commit author + gh account injected into agent env only (PM-186)               |
| `server/projectFileActions.ts` | Files tab context menu: rename in place, open/reveal on the host (PM-259)                  |
| `scripts/owner-pages.mjs`      | Owner Pages generator: Owner desk and index from `owner-desk.json` (PM-258)                |
- **Owner pages and roadmap audit (PM-289):** the Owner Pages index links `ROADMAP.md`, and the generator fails (build and `--check`) when the project has no `ROADMAP.md`. Whenever you change the project's state (a phase starts or ends, scope changes, a task only the owner can do appears or is completed), update `ROADMAP.md` and `owner-desk.json` in the same unit of work so both match reality, rebuild the pages, and match the project's own design (tokens and DESIGN.md where it has one). Do not leave a draft roadmap unmarked: say "Draft" until the owner has confirmed it.
| `server/sops.ts`               | SOP engine: YAML SOPs (`sops.default.yml`, data/sops.yml), read-only checks (`docs/SOPS.md`) |
| `server/preview.ts`            | Built-in browser proxy: read-only, loopback ports only (`docs/BUILT-IN-BROWSER.md`)        |
| `server/previewStream.ts`      | Streamed preview off this computer: headless Chrome screencast + input (PM-693)            |
| `server/previewOrigin.ts`      | Native remote Preview: one alt Cloudflare port per app, root-served proxy (PM-1110)        |
| `server/lanPreview.ts`         | Native LAN Preview: one gated listener per app on the LAN addresses (PM-1110)              |
| `server/jsonEtag.ts`           | ETag + 304 for JSON GETs, so polls of unchanged lists cost no body (`docs/PERFORMANCE.md`) |
| `scripts/benchmark-app.mjs`    | `npm run bench`: bundle size and API latency, read-only (`docs/PERFORMANCE.md`)            |
| `server/scanner.ts`            | Background scans; cards auto-move from commits, branches and PRs (no agent)                |
| `server/analysis/*`            | Pure-ish analysis: line counter, languages, file listing, disk walk, git, scc              |
| `server/agents/*`              | AI agent providers, run/session supervisor, agent API routes                               |
| `shared/types.ts`              | Types shared by API and client. Change both sides together                                 |
| `client/src/pages/*`           | Route-level views                                                                          |
| `client/src/components/*`      | App components. `components/ui/` holds Rare UI (shadcn registry) copies                    |
| `client/src/styles.css`        | Design tokens + component CSS (see DESIGN.md)                                              |

## Conventions

- **TypeScript strict** everywhere. The server uses NodeNext ESM, so relative imports end in `.js`.
  The client uses the bundler resolution and `@/` points to `client/src`.
- **No new dependencies** without a clear reason; record the reason in the handover. Don't use native
  modules (Windows users must not need build tools). Prefer the Node stdlib.
- **Run external commands with `execFile`/`spawn` and argument arrays.** Never build a shell string
  out of user or repo data.
- **Security model:** the server binds `127.0.0.1`, only accepts allowlisted `Host` headers, and
  requires `Content-Type: application/json` on writes. Keep all three. It can read any folder and run
  agent CLIs, so it must never be exposed to the network, except through the **opt-in LAN listener**
  (`server/lan.ts`): a separate listener (the app's port on this machine's LAN addresses, or app
  port + 100 as a fallback), off by default, devices sign in with a single-use expiring
  code (retired after 5 wrong tries) and then carry their own hashed device token, this machine's
  own LAN addresses only as Host, rate-limited sign-ins, and LAN settings refused from LAN clients. Never weaken that gate or bind the main server wider.
  The one other exception is the opt-in **remote listener** (`server/remote.ts`,
  `docs/REMOTE-ACCESS.md`): loopback only, reached through the owner's own Cloudflare Tunnel, and
  every request needs the exact public Host, a valid Cloudflare Access token (`server/cfAccess.ts`),
  an allowlisted email and an authenticator-code session (`server/totp.ts`). Remote settings and
  secrets are answered on this computer only. The main loopback listener also hands the exact public
  hostname to the same gate (`remote.owns` / `remote.serve` in `index.ts`) and refuses any other
  request carrying Cloudflare headers (`viaCloudflare`), so a tunnel may point at the app's own
  port; keep both, and never route that hostname to the local handler. Never weaken any of the four checks or let that
  listener bind anything but 127.0.0.1.
- **Preview proxies (`server/preview.ts`, `server/previewHost.ts`):** `127.0.0.1` targets only, never this
  app's own ports, no redirects off the app. Path mode (`/api/preview/<port>/`, used over LAN and
  remote) is GET/HEAD only and shown in a sandbox **without** `allow-same-origin`; never open it as a
  top-level page (it would run as this origin). Own-origin mode (`p<port>.localhost`) is routed ONLY
  by the loopback listener in `index.ts`, never by the LAN or remote gates, so keep those calling
  `handle` directly. Never accept a preview WebSocket from another website's origin. Both modes add
  one script to HTML pages, the element picker (`server/previewPicker.ts`, PM-311): inert until the
  framing app sends "start", never in nested frames, reporting only to `window.parent`; the app
  accepts its messages only from the shown frame while picking and treats them as untrusted (parsed,
  capped, shown as text). It must stay read-only: it never sends requests or changes the page.
  Under a strict page policy (`'strict-dynamic'`, as Next.js sets) the own-origin proxy gives the
  picker's tag the page's own nonce, or adds one nonce of its own to `script-src` when the page has
  none (`pickerCsp` in `server/previewPicker.ts`); it never loosens the policy otherwise.
  **Native remote preview (PM-1110, `server/previewOrigin.ts`):** a remote session serves an app from the root of `https://<public host>:<alt port>` (8443, 2053, 2083, 2087, 2096; one lease each, 30 idle minutes), so it runs in the viewer's browser with no rewriting. Keep: the remote gate runs first on every request and every WebSocket upgrade (`remote.upgrade`); an unleased alt port answers 404, never the app's own API; a write must name the preview's own origin; gate and Cloudflare cookies are stripped and each app's HttpOnly cookies are namespaced `pm<port>.` (readable ones keep their name, or double-submit CSRF breaks); the client probes `/__pm/probe.gif` before use and falls back to the stream; a port that changes owner sends `Clear-Site-Data` once; the main origin refuses `Sec-Fetch-Site: same-site`; leases come only from the JSON `POST /api/preview-origin` on the remote listener; targets stay 127.0.0.1, 1024+, never this app's ports. **Native LAN preview (`server/lanPreview.ts`):** a signed-in LAN device gets the same, at `http://<LAN address>:<port>` from 44180-44199, one listener per app opened only while leased and saved per app. Keep: every request needs the device cookie (401 as plain text, never a sign-in page or pairing), a Host that is this computer's own with this listener's port, and an Origin equal to the preview's for any write; the app never sees `pm_lan` (cookies ignore ports); on plain HTTP Secure is dropped, SameSite=None becomes Lax and `__Host-`/`__Secure-` readable names are renamed; the main LAN write-Origin check compares the full origin, port included, because the preview is same-site with it; leases come only from the JSON `POST /api/preview-origin` with the LAN marker; the pool ports are never preview targets. Plain HTTP is not a secure context, so the stream stays the choice for apps that need service workers or `crypto.subtle`.
  **Streamed preview (PM-693, `server/previewStream.ts`):** off this computer the Preview shows a
  headless browser on this computer instead of the path mode. It is interactive by the card's
  scope (LAN and remote viewers click and type in the app), so keep its limits: it opens only
  `127.0.0.1:<port>` with the preview's port rules, refuses any other main-frame load, refuses
  loopback subframe documents below 1024, on this app's ports or on the browser's DevTools port,
  denies downloads and file pickers, answers dialogs itself, caps streams at 4 and input batches at
  64 events, and serves frames and input only under `/api/` so the gates check every request.
  Frames are pushed as server-sent events (PM-727): keep the acknowledgement window, or a slow
  link queues frames and the picture falls further behind the longer it runs. Streams run in a
  browser of their own at a fixed 2x scale (PM-730), never the element picker's capture browser:
  the switch changes how every tab's size is read.
- **Never modify or delete files inside tracked projects** from ProjectManager itself. Only agent runs
  the user explicitly starts may change project files. The one other exception is a pull request
  action the user confirms in the Pull requests tab: it may delete the PR's _local_ branch, and only
  when that branch is not checked out and points exactly at the PR head. Never use gh's own
  `--delete-branch` (it switches the project's checkout). The third exception (PM-259) is the Files
  tab's context menu (`server/projectFileActions.ts`): **rename one entry in its own folder** (a
  single plain name, never overwriting, never `.git`, never through a link out of the project, the
  project root excluded) and **open or reveal** an entry on the host (argument arrays only; files the
  system would run, like .bat or .exe, are never opened). Both answer on this computer only: the LAN
  and remote listeners get 403. The one exception is **Run in terminal** for a Windows .bat/.cmd
  launcher, which also answers the remote listener (the owner's decision: that session is signed in
  through Cloudflare Access and an authenticator code, and can already run commands in its agent
  terminals); never a LAN device, whose requests are stripped of the remote marker. Keep every one
  of those checks. Preview's **Stop process** (PM-270,
  `stopLocalApp` in `server/localPorts.ts`) ends a program listening on a listed loopback port: only
  the pid a fresh detection still sees on that port, never this server or its launcher, this app's
  ports or system services, after the user confirms, and on this computer only (LAN and remote get
  403).
  **Git on its own** (PM-428, the owner's decision on 2026-11-05) is an orchestrator setting, off by
  default and ignored in Watch only. With it on, that orchestrator's chat may push, open and merge
  pull requests and manage branches in its projects without asking, only through its `git` tool
  (`server/orchestrator/gitTool.ts`): argument arrays, the project's own git identity, and refused
  force pushes, pushes to a URL, deleting the main branch, discarding uncommitted work, skipped hooks,
  gh's `--delete-branch` and `--admin`, and repository deletion. Keep those refusals.
- **DB changes** go in a new migration appended to `MIGRATIONS` in `server/db.ts`. Never edit a
  migration that has shipped: real databases have already run the old text (this happened once, and
  `repairSchema()` exists to clean up after it).
- **UI:** follow `DESIGN.md`. Use token variables, not raw hex. Every drag interaction needs a
  keyboard alternative. Use `ConfirmDelete` for destructive actions, never `window.confirm`.
- **Rare UI attribution** (licence requirement): keep the README credit (a visible link to rareui.com).
- **Writing style (PM-314):** write prose, UI text, docs and commit messages like a person writing for
  one reader. No em dashes (use a period, comma, colon or parentheses), no stock openers or closers,
  no overused words, no contrast framing that argues with nobody, no chatbot residue, no emoji in
  headings. The full pattern list is [blader/humanizer](https://github.com/blader/humanizer); it
  edits prose only, never code, data or link targets. `npm run prose:audit` counts the
  pattern-detectable tells in a project's markdown and text, and `npm run prose:audit -- --diff`
  fails on any added line that has one. Run the `--diff` form before every commit. Existing text is
  not a failure; fix it when you touch it.
- **Process cleanup (PM-332):** stop only processes you started (by the PID you got) or ones you
  have verified belong to this project (their full command line points inside this project
  folder, or a PID file this project wrote). Never stop processes by a loose name, command-line or
  port match (`node.exe`, `*launch.mjs*`, `*dev*`, whatever listens on 3000 or 5180): other
  projects on this machine run the same tools and the same script names, and one such cleanup in
  another project ended ProjectManager's launcher. `launch.bat`/`launch.ps1` restart the launcher
  when it is ended from outside, but do not rely on that. It happened again on 2026-12-16: a session
  in another project ran `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object
  { $_.CommandLine -match 'wp-playground|launch.mjs' } | ... taskkill /T /F`, which ended the
  launcher and the server under it every 20 minutes or so, with no line in `server-crashes.log`
  (a forced kill leaves exit code 1, which the restart loop reads as a failed start). The launcher
  is now started as `scripts/run-app.mjs`, so that filter no longer finds it. Never put
  "launch.mjs" back into a start command, and keep `npm run launch` pointing at `run-app.mjs`.
- Errors: API errors are `{ error: string }` with a fitting status code. The UI shows them in
  `.error-banner`. Log unexpected server errors with a `[area]` prefix.

## Launching

- `npm run launch`. This is the one obvious entry point. It also runs from `launch.bat`, `launch.ps1`
  and `./launch.sh`.
- The preferred port comes from `PORT` in the environment or `.env`, falling back to
  `package.json` → `config.port` (5180). If that port is busy, the launcher tries the next ports and
  prints the actual URL. The server prints `[server] EADDRINUSE` on a port race, and the launcher
  relies on that line, so keep it.
- The server listens on both loopbacks (127.0.0.1 and ::1), and a port counts as free only if
  neither answers. Browsers and Node try `localhost` as ::1 first, and Windows lets another app
  (e.g. a Next.js dev server on 0.0.0.0/::) share our port, so `localhost` would reach that app.
  Local helper scripts call `127.0.0.1` directly.
- Don't break the launcher or the automatic port selection. If you change startup, re-verify both.

## Verification (Definition of Done)

1. `npm run check`: typecheck (client + server), ESLint, Prettier check, Vitest (server tests in
   Node; client component tests on jsdom via `// @vitest-environment jsdom` at the top of the file).
2. `npm run launch`: the app starts, the printed URL works, and the UI flow you changed works in the
   browser.
3. If startup changed: occupy the preferred port (e.g. `node -e "require('net').createServer().listen(5180,'127.0.0.1')"`)
   and confirm the launcher falls back to the next port.
4. Update docs whenever behaviour, architecture, setup or design changes: README (and screenshots
   when the UI changes visibly), DESIGN.md, and this file. Important knowledge must live in the
   repo, never only in chat.
5. Update `AGENT_HANDOVER.md` after every meaningful unit of work. Keep it a current-state snapshot,
   not a diary.
6. Review `git status` / `git diff --cached`. No `data/`, `.env`, `dist/`, `Research/`,
   `References/`, logs or temp files.
7. **Commit atomically**, one coherent change per commit, with a descriptive message (what changed
   and why). Reference the board card it serves: `Refs PM-12` while working, `Fixes PM-12` when
   it's complete (the commit watcher moves the card within ~15s). No card for the work yet? Create
   one on the board (or via the `create_card` MCP tool) first. Leave the repo resumable.

## Gotchas

- Files recursive walk (`server/folderSnapshot.ts`): it lists but never enters `.worktrees`, `.claude/worktrees`,
  any folder holding a `.git` file (a linked worktree) and generated folders git ignores (`target`, `dist`,
  `.next`, `.cache`...), and it walks other git-ignored folders (Research, References) last. Batches are 5,000
  entries so the first page is quick. Without this a Rust `target` or TiemNet's checkouts took minutes and
  listed every image once per branch. The checked-out folder is the only source.

- PM-1593: a server killed mid-copy (a restart while a Codex account switch copies a rollout) leaves
  `<rollout>.jsonl.<uuid>.tmp` files, each up to gigabytes, inside saved logins. `pruneOrphanTempCopies`
  (`codexAccounts.ts`) removes those older than an hour, at startup and hourly, only inside saved
  logins' `sessions` folders. It never touches chats or rollout copies; those go only on the owner's OK.
  The loop-block profiler (`server/index.ts`) keeps the newest 20 reports.

- PM-1423: Codex account switches can carry explicit trust for the exact working folder
  into a managed profile. Preserve existing destination decisions and leave the regular CLI home alone.

- PM-1417: Codex uses the same title index for generated and manual names. Sync ProjectManager
  names out to Codex only. Claude and Grok still expose manual names separately.

- PM-1403: CPU budget reads memory and disk capacity through its existing GET poll. Disk usage
  measures the data drive and, on Windows, a separate temporary files drive when applicable.
  Keep failed disk readings independent of CPU and memory.

- PM-1085: when the server or an agent host dies, read the evidence in this order: `data/server-crashes.log`
  (FATAL JS errors, `received SIGINT/SIGHUP...`, and an `exit code=` line with memory), `data/crash-reports/`
  (Node diagnostic reports with native stacks, written for V8 aborts and uncaught exceptions),
  `data/server-output.log` (`[launch] server stopped (...)` says what the exit code means; `[memory]` names the
  biggest processes when the machine is low; `[health]` is a memory line every 10 minutes). Exit
  3221225786 is a console Ctrl+C or close sent to every process on the console. A "heap out of memory" at a
  small heap means the machine ran out of memory, not the app. A server that is alive but silent is a
  freeze: `[watchdog] main thread unresponsive` lines in `server-crashes.log` give its stack
  (`server/freezeWatchdog.ts`), and the agent host ends every session 5 minutes after losing the server
  (`no server attached` in `agent-host.log`; it was 20s until 2026-12-16, when restarts and half-saved
  edits kept ending 35 sessions at once). The server stopping without a trace in
  `server-crashes.log` means it was killed from outside; check `agent-host.log` for when. Code is in
  `server/crashForensics.ts`.

- PM-1110: the scanner's file list (`server/analysis/fileList.ts`, `scc.ts`) skips linked git worktrees
  inside a project and untracked files in dot folders, except `DOT_DIRS_WITH_SOURCE`. Tracked files
  always count. Without it a project with `.worktrees` counted every checkout and hit the 50k cap.

- PM-1108: project code scans use scc for content counts when available. The built-in
  scanner still collects file sizes and fills missing line counts for the largest files.
  Built-in counts are cached under the app's data directory. Bump the cache version
  when changing language detection or counting rules.

- PM-1107: Files continuation reuses a resumable metadata walk. Keep offsets stable within
  a walk and mark totals partial until it finishes. Directory timestamps prioritize traversal
  only. They cannot establish the newest file in a subtree.

- PM-1096: Files gallery filters share rows on wide panes and keep 44px targets in the
  phone filter sheet. Keep result scrolling separate from the filter controls.

- PM-1088: a session owns several cards (`agent_session_cards`), and `agent_sessions.card_id` is
  its focus card, always a member of that set. Every writer must keep the invariant: attach and
  `create_card` add the queue row, focus changes stay inside the queue, and `card_id: null`
  (detach) removes the focused card from it; `DELETE /agent-sessions/:id/cards/:cardId` removes
  one card. Done cards leave the queue lazily from any list read, and a focus card reaching
  Review or Done passes focus to the earliest still-open owned card. Task text is pasted only
  when a card is newly owned, never on re-focus.

- PM-1086: automatically refresh saved Grok credentials only from a matching live login with
  the same issuer, provider principal and team. Email alone does not authorize replacement.
  The renewal notice contains account metadata only.

- PM-1076: Codex terminal input leaves a longer gap between paste and Enter, including
  when reconnecting to a persistent PTY host. Chat treats a matching transcript entry as
  confirmation and does not resend a prompt when the outcome is uncertain.
  PM-1453 extends the gap for larger payloads so ConPTY can drain the paste before Enter.

- PM-1075 / PM-1402: Codex resume takes permission flags on the resume subcommand. When supported,
  Codex resumes with a dedicated app server at every permission level so the shared daemon cannot
  reuse its old thread state or login. Managed launches explicitly read the installed `auth.json`
  so the CLI's credential-store preference cannot select a keyring login. A rejected refresh token stops automatic retries and leaves
  the target pinned. Codex switch and rotation skip the rejected saved refresh credential by
  fingerprint. A fresh sign-in can replace it. Explicit Start and Restart can retry the target.
  Save current CLI login transfers the OAuth file out of the regular Codex home before the next
  login can revoke it. Saved profiles run in separate homes and carry the pinned conversation
  on switches. Import replaces a uniquely matching workspace and email.
  Claude carries a
  session mode only under auto or CLI default. OpenCode merges the selected level's rules
  into its existing configuration.

- PM-1072: Preview's send picker includes running scoped orchestrator chats before project sessions.
  Honor exclusions and omit unknown scope; a paused scheduler does not stop its running chat.

- PM-1073: Preview handoffs name the project and website origin, include page and picked-element
  details, and upload the edited PNG when Screenshot is checked. The annotation toolbar's leading
  grip supports pointer/touch drag; arrow keys move it and Home resets it within the preview stage.

- PM-1065: explicit Restart retries the pinned conversation after transient startup failures.
  Keep the automatic failure guard and exact-conversation check. An updater EBUSY is not proof
  that the saved conversation is missing; never recover by silently starting a fresh one.

- PM-1061: chat live/background flex items need min-width: 0 so nowrap activity rows cannot widen
  the transcript. Keep transcript scrolling vertical and code/table/quick-key scrolling local.
  Phone project CLI headers reserve explicit control columns; usage badges must not move controls
  behind the transcript. Long names shrink, while Chat/CLI, actions, fullscreen and Close stay visible.

- PM-1059: lightbox gestures ignore secondary buttons and capture image gestures on the image.
  Keep the native image context menu uncanceled; pointer cancellation must not dismiss or swipe.

- PM-995: goal closedAt records achieved/dropped transitions and clears on reopening. Later notes
  must preserve it. Legacy closed goals use updatedAt only as a visibly marked estimate. Goal timing
  is elapsed wall time, including paused and blocked periods, and stays compact in the header.

- PM-990: chat tool labels must not wrap into vertical letters. Reserve their intrinsic width up to half
  the row and let the summary flex into the remaining space; keep the full-name tooltip.

- PM-988: all supported agents reconcile stale draft flags from complete provider-specific empty
  input regions using quiet-state, newer-output and redraw guards. Partial screens, bare Codex
  prompts and multiline drafts remain protected. Unknown providers must never imply empty input.
  Draft-refusal banners follow fresh session state and the shared draft hold; unrelated errors stay.

- PM-771: the visible orchestrator terminal shares the configured Continue shortcut. Route it
  through SessionContinue and preserve text-field, dialog, repeat, IME and disabled-fieldset guards.

- PM-736: remote Preview quality follows delivery queue growth, not an absolute RTT cutoff.
  Full-scale probes must back off on congestion. Only successful frame acknowledgements count;
  retries stay bounded and abort with the feed. Reopening a tab retries pushed transport.

- PM-731: draft detection ignores non-editing navigation and reconciles Claude's empty bounded
  input box only after newer output and a redraw grace period. Never infer empty from old output,
  a partial box or a multiline draft. Keep owner draft protection for uncertain input.

- PM-728: lightbox media preparation cards keep explicit padding after the generic media padding
  reset. Preserve opaque loading and explicit streaming choices when editing their layout.

- PM-726: anything the app types into a CLI on its own must also wait while the owner has unsent
  text there (`ownerDrafting` in `server/agents/drafting.ts`, from `lastKeyAt`), or it joins
  their draft and sends it. Owner actions refuse instead. The desktop orchestrator chat has a
  message box (`TerminalComposer.tsx`) so the draft stays out of the CLI. See `docs/ORCHESTRATOR.md`.

- PM-712: project Agents row buttons use the same shortcut bindings as the global selected work
  row. Project pane Alt+1/Alt+Enter capture only their navigation keys; preserve text/dialog/IME guards.

- PM-698: CLI Close shares the right-aligned icon row and its vertical center. Keep buttons visible
  when the pane has room; use Session actions for narrow panes and crowded usage-limit recovery.

- PM-646: Grok may write `{}` after a rejected refresh token. Treat it as signed out without hiding encrypted saved profiles. Malformed live credentials still block switching. Rotation skips expired profiles even with refresh tokens; token presence does not prove renewal will succeed. Never refresh saved tokens to test them.

- PM-594: `scripts/install-card-link-hook.mjs --project <root>` installs the warn-only template
  only on explicit request and refuses existing hooks or `core.hooksPath`. This manual installer
  is allowed to write that one Git hook; tracking and scans never install it. `server/cardLinking.ts`
  drains a persisted opt-in outbox for Review/Done transitions. Keep effective owner identity,
  exact origin repository, active scoped Git autonomy, rate limits and pre-send receipts. Never
  retry uncertain GitHub comment delivery automatically. See `docs/CARD-LINKING.md`.

- The `S:` drive is slow: ESLint takes about 70s and `tsc` about 60s. Run long checks in the background.
- `npx shadcn add` may inject stray dependencies or `next/*` imports. Review its diff.
- `node:sqlite` is "experimental" in Node 22. Its warning is suppressed in the launcher, not removed.
- **A broken `server/` file stops the app from starting (2026-11-07).** The live server runs under
  `tsx watch`, so a save restarts it at once, and a syntax error then kills the launcher. One such
  failure was a regex written as `split(/\r?\n/)` that reached the file with a real CR and LF inside
  the slashes ("Unterminated regular expression" at `chat.ts:2701`). Escapes like `\r` and `\n` can be
  turned into real control characters by shell quoting, heredocs and scripted edits. Rules: write
  code with the Edit or Write tools, not `sed`, `node -e` or shell string replacement. After any
  edit to `server/` or `shared/`, run a quick parse (`node -e "require('esbuild').transformSync(require('fs').readFileSync(FILE,'utf8'),{loader:'ts'})"`)
  before moving on, and `npm run check` before committing. If a scripted edit seems to do nothing,
  read the raw bytes (`od -c`) before retrying, and do not retry the same command. Other sessions
  edit `server/` at the same time, so re-read the file just before and after a fix.

- PM-171: `server/agents/providerTranscripts.ts` adapts pinned OpenCode SQLite and Grok JSONL conversations to shared chat items. Reads are read-only and scoped to both conversation ID and working directory; never infer the latest conversation. OpenCode snapshots capture in-place changes, Grok snapshots coalesce text chunks. `next` is a content revision for these providers, not a byte offset; changed snapshots set `reset`.

## Local notes, human tasks and launcher titles

- `AGENT_HANDOVER.md` is local only and git-ignored. Never stage or commit it; if it is ever tracked, untrack it without deleting the file. Update it after meaningful work so the next agent can resume.
- **Owner Pages** (`npm run owner:pages`, local, git-ignored, in `References/owner-pages/`) are what the owner reads. The **Owner desk** lists work only a person can do: accounts, credentials, approvals, real-device checks and decisions. Its data is `References/owner-pages/owner-desk.json` (statuses, steps, evidence) and the tracked generator is `scripts/owner-pages.mjs`; edit the JSON, then rebuild, and never edit the generated HTML. The generator also writes the tasks into the page as plain HTML (`scripts/owner-pages-static.mjs`), so a viewer that does not run scripts (a preview pane, a sandboxed frame) still shows them; keep that call when you change the generator. PM-946: both pages follow the owner pages standard (fixed page order, a Needs you now strip, groups with Completed folded, fixed field labels, UTF-8). A project sets its look and extra pages in a tracked `owner-pages.config.json` (name, colour tokens, fonts); the generator and static module hold no project names, so copies stay portable. Pages stay under about 200 KB and `--check` fails above that. Do the work yourself first. Add or update a task only when a human really has to act, with exact steps and what you can continue with meanwhile. Mark a task Completed only with evidence or the owner's confirmation (the generator refuses a Completed task without `evidence`). Never put secrets in it. Statuses live in the JSON, so never imply a browser change was saved (the owner's ticks on the page are their own marker, kept in their browser). `References/DEV_TASKS.html` is retired: its six tasks moved to the Owner desk unchanged on 2026-10-25.
- **Deviation from the shared standard:** the desk's data is not tracked. This repository is public, and the desk names the owner's own accounts, devices and infrastructure steps, so only the generator, its schema and its tests are in git. QA scorecard and Feature parity pages are not built: they grade offerings based on existing products, and ProjectManager has none.
- `ROADMAP.md` (tracked, project root) holds the vision, scope boundaries, phases with exit criteria, dependencies and risks. Update it when a phase changes status or the scope changes, and never invent scope the owner has not committed to.
- Launcher windows are titled with the project name only, `ProjectManager` (the owner's choice, 2026-10-27; the URL with the chosen port is printed in the window): `launch.bat`, `launch.ps1` and `launch.sh` set it, and `scripts/launch.mjs` sets it again once the server is up, when stdout is a terminal. Keep the title, the single obvious launch command and the automatic port fallback working when you change startup.

- PM-305: preserve fresh identity-bound exhaustion, 5-hour/weekly/saved-order ranking and the global
  idle/input/run guard for Codex rotation. Recheck stop/delete and selection after asynchronous usage
  reads. Only limit-blocked work receives Continue. See `docs/ACCOUNT-SWITCHER-AUDIT.md`.

- PM-306: Home includes `/` and `/projects/:id`. Keep the persistent Home selection separate from
  last-page startup restoration; the temporary launcher `/` must not overwrite it. See `homeSelection.test.tsx`.

- PM-405: `server/orchestrator/sessionSupervision.ts` owns opt-in scoped session enrollment,
  quota readiness and continuation. Keep the scheduler lease, current-card binding, single owner,
  pre-send persistent fingerprint and empty-prompt guards. Stopped sessions require explicit wake;
  existing Codex rotation/reset and Claude native waits retain ownership. See
  `docs/ORCHESTRATOR-SESSION-SUPERVISION.md` for research and acceptance criteria.

- PM-407: Files renders HTML/HTM up to 25 MB through the existing sanitized, nonce-CSP sandbox.
  Above 2 MB, return `kind: 'html'` and offer source download instead of the code view. Ordinary
  text remains capped at 2 MB; `too-large.maxBytes` supplies the applicable limit. Never serve
  project HTML as executable content on the app origin or relax frame restrictions.

- PM-522: Antigravity transcripts may lack workspace metadata. Fall back only to an exact
  pinned conversation ID in the bounded CLI history tail, and invalidate the cache when history
  changes. Explicit metadata workspace mismatches must never be overridden by history.

- PM-597: never point a `<video>`/`<audio>` element (or a plain fetch) at a response typed
  video/* or audio/* for a preview: download managers like IDM take it over and cancel the
  browser's copy. Read it with `loadOpaqueMedia` (`client/src/lib/opaqueMedia.ts`) and play the
  blob; the direct stream is only for Stream instead, Download, and phones and tablets
  (`downloadManagersPossible`), where no download manager can hook the request.

- PM-604: anything the app types into a CLI on its own (`/rename`, Continue, orchestrator
  messages) must wait for its input box. Codex draws full-screen dialogs (folder trust, agent
  command center, resume directory) that read typed text as keys: one `/rename` opened another
  project's conversation and moved the session there. Those dialogs count as `input` in
  `server/agents/activity.ts`, and `readyForCommand` also checks the drawn screen.

- PM-606: text the app writes about a session (UI, activity lines, tool answers, docs) names
  it with its number through `sessionLabel` (`shared/sessionLabel.ts`): `"Splash" (session 138)`,
  never a bare number. Only an id the caller sent that matches no session may stay a number.
  PM-607: orchestrator tool results give each session a `label` to quote, and the chat briefing
  tells orchestrators to write sessions that way.

- PM-526: `start_session` plans with `workerKind: 'session'` against the project's saved CLI
  limit, counting stopped and owner sessions but excluding orchestrator chats. Per-project run
  allocation does not block session starts, messages or assignment. Explicit wake reuses its slot.
  PM-571: the total (`maxWorkers`) and per-provider limits cap run workers only. `assign_card` to an
  existing idle session is never refused for worker limits, and `start_session` and the planner's
  `workerKind: 'session'` skip them (the global safety cap of 32 still holds).
  PM-668: that cap counts automation only, runs plus sessions any orchestrator owns
  (`orchestratorSessionIds`). The owner's own terminals must never fill it: with 47 open, every
  `start_session` was refused even in projects with free CLI slots.

- PM-579: Files pins are app metadata. Signed-in LAN and remote sessions have the same pin
  create/delete/reorder actions as the host. Keep listener authentication, JSON validation and
  contained path checks; file rename/open/reveal retain their separate access rules.
