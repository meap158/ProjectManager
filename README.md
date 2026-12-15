<div align="center">

<img src="client/public/favicon.svg" width="88" alt="ProjectManager logo">

# ProjectManager

Preview requests can target running orchestrator chats whose scope includes the current project;
they appear above its regular sessions in the send picker.

**A local-first workspace for running Claude Code, Codex, Grok, Antigravity and OpenCode across all your projects, with a self-updating Kanban board.**<br>
Persistent AI coding agent sessions. Every project. Any screen, including your phone.
Your projects and session data stay on your computer.

[![Node 22.13+](https://img.shields.io/badge/node-22.13%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![React](https://img.shields.io/badge/React-19-149ECA?logo=react&logoColor=white)](https://react.dev)
[![Local-first](https://img.shields.io/badge/data-stays%20on%20your%20machine-8A63D2)](#your-data-stays-yours)
[![Windows · macOS · Linux](https://img.shields.io/badge/runs%20on-Windows%20·%20macOS%20·%20Linux-555)](#quick-start)

[Quick start](#quick-start) ·
[Features](#what-you-get) ·
[Board](#the-board-keeps-itself-up-to-date) ·
[AI agents](#ai-agents-in-real-terminals) ·
[Phone](#use-it-from-your-phone) ·
[Roadmap](#roadmap) ·
[FAQ](#faq)

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/hero-dark.jpg">
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/hero-light.jpg">
  <img src="docs/screenshots/hero-dark.jpg" alt="The ProjectManager dashboard with every project's totals, plus the Board on a phone">
</picture>

<sub>Screenshots use demo projects. The hero image follows your GitHub theme.</sub>

</div>

**ProjectManager** is an open-source, self-hosted AI coding agent manager and project dashboard.
Add your project folders, start agent CLI sessions in real terminals, link them to board cards, and
watch commits and pull requests move the cards for you. No account, no cloud, no tracking.

## An opinionated tool

ProjectManager is one developer's way of running a lot of coding agents at once, built for daily
use and shared as is. It makes a few choices on purpose:

- **Your CLIs, unchanged.** Claude Code, Codex and the rest run in real terminals with their own
  logins, commands and resume. The terminal is the CLI's own screen, and its config files are
  never edited.
- **Git moves the board.** Put a card key like `PM-12` in a commit or branch and the card moves.
  Agents are told to do the same, so the board shows what actually landed.
- **One person, one computer.** One SQLite file, no accounts, and the server listens only on
  your machine. Your phone pairs over the LAN, or reaches it through your own Cloudflare Tunnel.
- **Usage limits are part of the job.** Saved logins, live 5-hour and weekly meters, automatic
  account switching at a limit and a Continue that picks blocked sessions back up.
- **Agents get narrow tools.** A session can read and update only the card it was given, and
  every change is recorded on that card.

It is not a team tracker, a hosted agent runner or an editor. Keep your IDE; this sits beside it.

---

## What you get

<table>
<tr>
<td width="50%" valign="top">

### Sessions that survive restarts

After a failed resume, Restart retries the same saved conversation. This also allows recovery
from a temporary CLI startup failure, such as a locked executable during an update. It never
uses a new conversation to hide the failure.

Close the browser without stopping your agents. A separate session host keeps CLI processes
running across quick server restarts, and active sessions relaunch with their saved conversation
when the CLI supports resume. Terminal history stays with the session.

</td>
<td width="50%" valign="top">

### Multiple agents, multiple projects

Run **Claude Code, Codex, Grok, Antigravity and OpenCode** side by side. Name sessions, filter
the list, or watch up to four terminal panes. See which sessions are working, idle or waiting
for you, and switch saved Codex and Claude accounts under **Settings > Agent CLIs**.
Grok can refresh a matching saved login after you sign in again in the CLI. The account panel
shows a notice you can dismiss.
**Settings > Agent permissions** applies your global level or per-provider override when a
session starts or relaunches, including when it resumes after an account switch.
On Codex versions that support it, resuming uses a dedicated app server so the session reads
the current login. Managed Codex launches use the saved profile installed in `auth.json`.
Run `codex login` and choose the intended workspace, then use **Save current CLI login**
before signing into another account. Saving transfers the OAuth login to ProjectManager and
signs the regular CLI out locally. Use **Switch to account** to select the saved profile.
After switching to the renewed profile, use **Start** to resume a stopped session.
Saved-profile switches carry existing trust for that exact folder when Codex has no decision
in the destination profile.
ProjectManager skips saved credentials that Codex has already rejected during startup.

</td>
</tr>
<tr>
<td width="50%" valign="top">

### Projects and tasks in context

Link sessions to board cards and hand work to an agent. Commits and pull requests move cards
through **Backlog → To do → In progress → Review → Done**. Code stats, languages, disk usage,
commit heatmaps and local/remote Git branches sit beside the work (branch reads never fetch or
change checkout). The **GitHub** tab has pull requests (checks, reviews and mergeability; merge,
update or close as the repo owner's `gh` account) and issues (read, comment, close, reopen, or
turn one into a board card so an agent can resolve it). The **Files** tab browses the project like
VS Code's explorer and previews Markdown, HTML (up to 25 MB), images, video, audio and code
(previews can't run scripts). Right-click a file for open, reveal in the file manager, copy path and
rename (on the computer running ProjectManager only).

</td>
<td width="50%" valign="top">

### Works on your phone too

Compact session rows, collapsible filters, touch scrolling, fullscreen terminals, image uploads
and a mobile chat view. Turn on LAN access and scan a QR code to pair your phone once.

</td>
</tr>
</table>

<details>
<summary><b>See the project page</b> &nbsp;·&nbsp; stats, heatmap and languages</summary>
<br>

![A project page: lines of code, size, commit heatmap, commits per month and languages](docs/screenshots/overview.jpg)

</details>

<details open>
<summary><b>See the board</b> &nbsp;·&nbsp; every card across your projects</summary>
<br>

![The global Board with five coloured columns and cards tagged by project](docs/screenshots/board.jpg)

</details>

<details>
<summary><b>See the agents</b> &nbsp;·&nbsp; three AI agents working side by side</summary>
<br>

![The Agents workspace with three terminal panes: Claude Code, Codex and Grok, each working on a card](docs/screenshots/agents.jpg)

</details>

<details>
<summary><b>See it on a phone</b> &nbsp;·&nbsp; dashboard, board and agents</summary>
<br>

![Three phones showing the dashboard, the board and an agent terminal](docs/screenshots/phones.jpg)

</details>

### Recently added

- **Preview:** a built-in browser lists the apps running on your `localhost` ports. Pick an
  element on the page, mark up a screenshot of it and send both to a CLI session with the project,
  website address and element details. The annotation toolbar can be moved by its grip or with
  arrow keys. Over LAN or
  remote access, a headless browser on the host streams frames and input when Chrome or Edge is
  installed, falling back to the read-only path proxy.
  Stable remote links can use sharp motion even at higher round-trip times; lost frame acknowledgements
  retry automatically. See [remote Preview performance](docs/REMOTE-PREVIEW-PERFORMANCE.md).
- **Inbox:** a bell in the top bar lists every session that is asking you something, failed, hit
  a usage limit or finished its reply. Answer from the list. **Notify me** turns on desktop
  notifications for decisions, questions, failed restarts, orchestrator questions and finished or
  blocked orchestrator goals while the app is in the background.
- **Account switching:** saved Codex and Claude logins and optional Antigravity and Grok accounts,
  with live usage and reset times. Codex, Claude Code (when enabled) and Grok switch to a saved
  login with quota left when one runs out (see [the account audit](docs/ACCOUNT-SWITCHER-AUDIT.md)
  and [Native Grok accounts](docs/GROK-ACCOUNTS.md)).
- **Files:** a VS Code-style explorer with Markdown, HTML (up to 25 MB, sandboxed), image, video,
  audio and code previews. Pins support adding, removing and reordering from signed-in LAN and
  remote devices, just as on the host computer, and change app metadata only. Every file in a
  folder opens in the lightbox: pictures fitted to the window with actual-size zoom and pan, video
  and audio with native controls and `ffmpeg` thumbnail posters (up to 5,000 cached frames),
  Markdown and HTML rendered, and code as source, with arrows, a bounded filmstrip, Info, Copy
  path, Download (any size) and Open (the full file view). Very large folders load in batches with
  a Load more button.
  Right-click the main picture for native browser actions such as Copy image while keeping the lightbox open.
- **SOPs:** **Settings > SOPs** checks every project's agent instructions against a shared
  standard (handover notes, roadmap, safe process cleanup, writing style) and turns a gap into a
  card ([docs/SOPS.md](docs/SOPS.md)).
- **Orchestrators:** a chat that follows up on tasks and moves cards across all your projects.
  Drafts stay in the message box until Send, and automatic messages wait while you are typing in a
  CLI. Optional [card linking](docs/CARD-LINKING.md) adds a per-project warn-only commit hook and
  short GitHub comments on Review/Done moves. Both require opt-in; comments also require Git on
  its own and the repository owner's login. Configure comments in the project's Pull requests tab.
  Session starts use the project CLI limit (eight saved sessions, including stopped sessions),
  rather than the per-project run-worker allocation. Existing idle sessions can receive messages
  and cards without another slot. The total and per-provider worker limits cap run workers only (PM-571).
  Enable **Auto-continue enrolled sessions while quota permits** in its settings to supervise
  unfinished card work. Scoped tools inspect progress, enroll workers and explicitly wake stopped
  sessions. Fresh quota, empty prompts and persisted delivery checks guard each continuation.
  See [session supervision](docs/ORCHESTRATOR-SESSION-SUPERVISION.md) for research and controls.
- **Remote access (opt-in):** reach your workspace through your own Cloudflare Tunnel with
  Cloudflare Access, an email allowlist and an authenticator code.
- **Batch CLI choices and keyboard shortcuts:** answer the same menu in many sessions at once,
  and act on the selected session without the mouse.

---

## Quick start

You need **[Node.js 22.13 or newer](https://nodejs.org)** and **git**.

```bash
git clone https://github.com/meap158/ProjectManager.git
cd ProjectManager
npm install
npm run launch
```

Your browser opens on **http://localhost:5180**. Click **＋ Add**, pick a project folder, then
open **Agents → + New** to start a CLI session.

> [!TIP]
> On Windows you can double-click **`launch.bat`**. On macOS or Linux run **`./launch.sh`**.
> If port 5180 is busy, the launcher picks the next free one and tells you which.

<details>
<summary><b>Optional extras</b></summary>
<br>

| Install this                                                     | And you get                                                   |
| ---------------------------------------------------------------- | ------------------------------------------------------------- |
| An AI coding CLI: `claude`, `codex`, `grok`, `agy` or `opencode` | Persistent terminal sessions and agents that work on cards    |
| [GitHub CLI](https://cli.github.com) (`gh auth login`)           | Pull requests to review and merge, and cards that follow them |
| [scc](https://github.com/boyter/scc)                             | Faster, more precise line counts                              |
| `ffmpeg`                                                         | Video thumbnails in Files (grid and player poster)            |

Missing an agent CLI? **Settings** can install it for you, using each vendor's official method.

</details>

<details>
<summary><b>Settings you can change</b> (<code>.env</code>)</summary>
<br>

Copy `.env.example` to `.env` and change what you need:

| Variable      | Default     | What it does                                              |
| ------------- | ----------- | --------------------------------------------------------- |
| `PORT`        | `5180`      | The port to try first (the next free one is used if busy) |
| `HOST`        | `127.0.0.1` | Where the server listens. Keep it local                   |
| `DATA_DIR`    | `./data`    | Where your data (one SQLite file) is kept                 |
| `BROWSER`     | (unset)     | Set to `none` to stop the browser from opening            |
| `SCC`         | (unset)     | Set to `off` to ignore an installed `scc`                 |
| `FFMPEG_PATH` | `ffmpeg`    | Path to `ffmpeg` for video thumbnails in Files            |

</details>

The launcher restarts the server after an unexpected exit (at most five times in five minutes).
Ctrl+C still stops it. Its window is titled `ProjectManager`, and the URL it prints shows the port it
chose. If something outside ends the launcher (PowerShell's `Stop-Process`, which leaves exit
code -1), `launch.bat` and `launch.ps1` start it again, up to 10 times. Crash output goes to `data/server-output.log` and `data/server-crashes.log`.

---

## The board keeps itself up to date

Every card has a key like **`PM-12`**. Just use it in your normal git work:

```mermaid
stateDiagram-v2
    direction LR
    [*] --> ToDo: you add a card
    ToDo --> InProgress: a commit or branch mentions PM-12
    InProgress --> Review: "Fixes PM-12" on a branch,<br/>or a pull request is opened
    Review --> Done: merged into main,<br/>or the pull request is merged
    InProgress --> Done: "Fixes PM-12" on main
    Done --> [*]
    ToDo: To do
    InProgress: In progress
```

| You do this                                                         | The card moves to |
| ------------------------------------------------------------------- | ----------------- |
| Commit on any branch with `PM-12` in the message                    | **In progress**   |
| Create a branch named after it, like `pm-12-login`                  | **In progress**   |
| Commit `Fixes PM-12` on a branch that isn't merged yet              | **Review**        |
| Open a pull request that mentions `PM-12`                           | **Review**        |
| Commit `Fixes PM-12` on your main branch, or merge the pull request | **Done**          |

`closes`, `resolves` and `completes` work like `fixes`.

<details>
<summary><b>The fine print</b></summary>
<br>

- Commits are picked up within about 15 seconds, on every local branch and worktree.
- Pull requests are checked every 2 minutes for projects with a GitHub remote (needs `gh auth login`).
- Cards only ever move forward. Each commit or pull request counts once, so if you drag a card
  back, it stays where you put it.
- Commits made before a card existed never move it.

</details>

<details>
<summary><b>Linking cards to GitHub issues</b></summary>
<br>

In a card editor, set **GitHub issue** to its full `https://github.com/owner/repo/issues/123`
URL. The link is saved separately from the PM key; issue #123 is never assumed to be PM-123.

- A commit referencing the issue moves the card to **In progress**.
- A closing commit on a feature branch moves it to **Review**; on the default branch, to **Done**.
- An open pull request moves linked work to **Review**. A merged PR completes it only when GitHub
  reports the issue as a closing reference. Closed, unmerged PRs never complete cards.
- Short `#123` references resolve only against the project's origin repository; full URLs and
  `owner/repo#123` are explicit.

Use `Closes https://github.com/owner/repo/issues/123` in a PR body to close the issue on merge
([GitHub docs](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue)).
This reads commit and PR evidence into the local board; dragging a local card does not write
GitHub Project status.

</details>

---

## AI agents in real terminals

The **Agents** workspace brings your existing coding CLIs together. Every row and pane shows the
session's project and its cards, so you can switch tasks without losing context. A session can
own several cards at once (PM-1088): the one it works on now plus a queue, and when the current
card reaches Review or Done the next one in the queue takes over.

| Agent       | Exact resume after a restart | Name syncs with `/rename` |
| ----------- | :--------------------------: | :-----------------------: |
| Claude Code |              ✅              |            ✅             |
| Codex       |              ✅              |            ✅             |
| Grok        |              ✅              |            ✅             |
| OpenCode    |              ✅              |            n/a            |
| Antigravity |              ✅              |            n/a            |

- **Hand over a card.** Choose an agent and it starts in a terminal with the task typed in. The
  card moves to **In progress**. Send more cards to the same session and they queue up; the
  task text is only typed once per card.
- **One-shot runs.** Let the agent run on its own; when it finishes you see what changed and
  choose **Accept** or **Reject**.
- **Pick how much it may do:** Read-only, Edit files, or Full access, globally or per agent.
- **Watch them side by side.** 1 to 4 terminals at once. <kbd>Alt</kbd>+<kbd>1</kbd>…<kbd>4</kbd>
  jumps between panes, <kbd>Alt</kbd>+<kbd>Enter</kbd> maximizes one, and you can drag panes to swap them.
  Each pane keeps everyday controls beside Close when space permits, with recovery and account
  switching under Session actions.
- **Stay organized.** Filter by project, agent, activity or task name, and rename sessions.
  Rename Codex sessions in ProjectManager to set their names here and in the terminal.
- **Plan usage at a glance.** See your 5-hour and weekly limits and when they reset (Claude Code
  and Codex). Near a limit, Settings shows what the next automatic switch will be and why it is
  waiting; a working session is never interrupted by a switch.
- **Batch CLI choices.** Apply detected attention-menu choices across sessions.

Closing ProjectManager (or a crash) ends every session's process after about 5 minutes without a
server, so no agent keeps running unseen. A restart or a short outage inside that time keeps them
running and they reattach. Resuming a conversation does not preserve an in-flight command.

<details>
<summary><b>Board tools for agents</b> (MCP)</summary>
<br>

Claude Code, Codex and OpenCode sessions started from ProjectManager get a small built-in tool
set so the agent can read its card and keep it up to date: `get_card`, `update_status`,
`add_note`, `read_image` and `create_card`. An agent can only touch the card it was given. Every
change is recorded in the card's history.

Agents are told to commit in small steps and mention their card (`Refs PM-12` while working,
`Fixes PM-12` when done), so the board follows their work. Your CLI config files are never
edited: the tools are passed to each process when it starts.

</details>

<details>
<summary><b>Keyboard shortcuts</b></summary>
<br>

In the Agents list (and a project's **Agents** tab), select a session and act on it from the
keyboard, even while its terminal has focus: <kbd>Ctrl</kbd>+<kbd>↓</kbd>/<kbd>↑</kbd> moves the
selection, and <kbd>Alt</kbd>+<kbd>Shift</kbd> with <kbd>P</kbd> shows it in a pane, <kbd>C</kbd>
continues it, <kbd>R</kbd> restarts it, <kbd>S</kbd> stops or starts it and <kbd>D</kbd> deletes it
(after asking). Change any of them under **Settings > Keyboard shortcuts**.
The Continue shortcut also targets the visible orchestrator chat, in CLI or Chat view.
Fresh empty CLI input regions clear stale draft flags across the supported agents; actual drafts remain protected.
The orchestrator removes old refusal banners when a fresh session update clears the draft or its hold expires.
In a project's **Agents** tab, <kbd>Alt</kbd>+<kbd>1</kbd> focuses the CLI and
<kbd>Alt</kbd>+<kbd>Enter</kbd> toggles fullscreen.

</details>

---

## Use it from your phone

1. Open **Settings → LAN access** and turn it on.
2. Scan the QR code shown on the host. It opens the address and fills in the pairing code.
3. Tap **Sign in**. Use the same address and browser on future visits to stay signed in.

You can also type the **4-character code** manually. Prefer the computer's `.local` address when
your phone resolves it: it survives changes to the host's network IP. Mobile chat is available
for Claude Code, Codex, OpenCode, Grok and verified Antigravity conversations; CLI view shows the
original screen.
Long live thought and background activity lines stay within mobile chat panes.
The Files gallery groups its summary and filters to leave more room for thumbnails.
Recursive Files listings continue the cached scan as more pages load and visit recently
modified sibling folders first. Overview totals can be partial on very large projects.
When scc is available, the Overview scanner uses it for line counts and reads file metadata
separately for sizes and folder totals.
The built-in code scanner caches line counts in ProjectManager's data directory and checks
file metadata before reusing them on a later scan.
On mobile Chat, a pending message stays marked as waiting until the CLI transcript confirms it.
Mobile project session headers keep Chat/CLI and essential actions visible with long titles and usage notices.
Goal headers show opened dates, live elapsed time and closed dates with total duration. Older closure
times are marked as estimates; later edits preserve newly recorded closure times.
Tool labels stay horizontal, with long names and summaries truncated independently.
The chat composer has a send button, image attachments and CLI keys. It reports queued or
unconfirmed delivery without offering a blind resend when the transcript is slow.

<details>
<summary><b>How it stays safe</b></summary>
<br>

- LAN access is **off by default**. It is a separate, guarded listener on the app's port; the
  normal app still only listens on your own computer.
- A code works **once**, expires after **10 minutes**, and is thrown away after 5 wrong tries.
- Each browser gets its own HttpOnly device cookie and appears in Settings, where you can sign it
  out. Clearing cookies, private browsing or switching browser or address means pairing again.
- Only this computer's own network addresses are accepted, and a phone can't change LAN settings.
- On Windows, allow Node.js on **Private** networks when asked.

Add it to your home screen (Safari: Share → Add to Home Screen) to open it like an app. Phones
get a small production build of the app, made in the background the first time one connects.

</details>

For access away from home, the opt-in Cloudflare Tunnel mode puts Cloudflare Access (MFA), an
email allowlist and an authenticator code in front of it: see
[docs/REMOTE-ACCESS.md](docs/REMOTE-ACCESS.md).

---

## Your data stays yours

- Everything is stored in **one SQLite file** on your computer (`./data`). No account, no cloud,
  no tracking.
- ProjectManager **never changes files in your projects**. Only agents you start yourself do that.
  Removing a project from the list only stops tracking it.
- The server only listens on `127.0.0.1` and refuses requests from other websites.

---

## Roadmap

**Next**

- [ ] More agent options, such as OpenCode with other models and Cline (PM-212)
- [ ] Ideas from terminal agent managers: agent state, hooks (PM-211)

**Recently shipped**

- [x] Built-in browser with an element picker that sends a marked-up screenshot to a session, plus streamed Preview off the host (PM-253, PM-311, PM-693)
- [x] Inbox for sessions that need you (PM-261)
- [x] Files tab with folder lightbox, media/HTML previews and a context menu (PM-252, PM-259, PM-404, PM-407, PM-652)
- [x] SOP audits across projects (PM-316)
- [x] Account switching with live usage for Codex, Claude, Antigravity and Grok
- [x] Orchestrator chat across all projects
- [x] Remote access through Cloudflare Tunnel
- [x] Pull requests tab with merge, update and branch actions
- [x] Mobile chat view and phone-friendly Agents workspace

The fuller plan, with scope, phases and risks, is in [ROADMAP.md](ROADMAP.md).

Have an idea? [Open an issue](https://github.com/meap158/ProjectManager/issues).

---

## FAQ

<details>
<summary><b>Does it upload my code anywhere?</b></summary>
<br>
No. It reads your folders locally. The only outside connections are the ones you choose: the AI
agent CLIs you run (they talk to their own providers) and the GitHub CLI for pull requests.
</details>

<details>
<summary><b>Do I need an AI agent to use it?</b></summary>
<br>
No. Stats, the activity heatmaps, the dashboard and the self-updating board all work without one.
</details>

<details>
<summary><b>Can I use Claude Code and Codex together?</b></summary>
<br>
Yes. Each session runs its own CLI in its project's folder, using your installed CLIs and their
existing authentication. Mix agents and keep several conversations per project.
</details>

<details>
<summary><b>Will many agents at once overload my computer?</b></summary>
<br>
Settings → CPU budget caps how many CPU threads all agents may use together (three quarters by
default) and runs them at below-normal priority. Card runs also share a machine-wide limit of up
to a quarter of your CPU threads (at most 4); the rest queue and start on their own.
The CPU budget panel also shows whole-machine memory and free space on the data drive.
On Windows it shows the temporary files drive separately when it differs.
</details>

<details>
<summary><b>What happens if I close the browser or restart my computer?</b></summary>
<br>
Closing the browser leaves sessions running. Closing ProjectManager or rebooting ends them, then
active sessions relaunch when ProjectManager starts again, resuming the saved conversation where
the CLI supports it. Terminal history is retained locally.
</details>

<details>
<summary><b>Which languages does it count?</b></summary>
<br>
Dozens, from TypeScript, Python, Go and Rust to Kotlin, C#, shaders and config files. Generated
folders like <code>node_modules</code> and build output are left out of code stats but still show
up in size on disk.
</details>

<details>
<summary><b>Can it run on a server for my team?</b></summary>
<br>
It's built for one person on one computer. It can read your folders and run agents, so don't put
it on the internet directly. Use LAN access for your own devices, or the opt-in Cloudflare Tunnel
mode described above.
</details>

---

## For developers

| Command          | What it does                                                   |
| ---------------- | -------------------------------------------------------------- |
| `npm run launch` | Start with hot reload (same as `npm run dev`)                  |
| `npm run check`  | Typecheck, lint, format check and all the tests                |
| `npm run build`  | Build for production into `dist/` (sets production `NODE_ENV`) |
| `npm start`      | Run the production build                                       |

Built with **Node.js** (built-in `node:sqlite`, so no database to set up), **Hono**, **React 19**,
**Vite**, **xterm.js** and **node-pty** (optional, for terminals).

Contributors and AI agents: start with [AGENTS.md](AGENTS.md) (how we work),
[DESIGN.md](DESIGN.md) (how it looks) and [AGENT_HANDOVER.md](AGENT_HANDOVER.md) (where things
stand, local only).

---

## Credits

- Animated components by **[Rare UI](https://rareui.com)** (MIT + Commons Clause; attribution
  required).
- Agent marks: Claude Code and OpenCode from [Simple Icons](https://simpleicons.org) (CC0); Codex
  (the OpenAI mark), Grok and Antigravity from
  [LobeHub Icons](https://github.com/lobehub/lobe-icons) (MIT, Copyright (c) 2023 LobeHub). They
  only identify each tool; the trademarks belong to their owners.

<div align="center">
<br>
<sub>Made for people running several coding agents across several projects. ⭐ Star it if it helps you keep your work together.</sub>
</div>

<!-- Topics: ai-coding-agents, claude-code, codex, kanban, project-management, local-first, terminal, mcp, developer-tools -->
