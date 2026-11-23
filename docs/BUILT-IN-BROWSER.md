# Built-in browser (PM-253): design

Goal: from any screen, including a phone on the LAN or the remote listener, open the apps an agent
is running on this computer's `localhost` ports, next to the sessions.

Status: built (PM-253). `server/localPorts.ts` detects listening apps (netstat on Windows, lsof
elsewhere), attributes them to a project by command line, and reads each app's page title and
icon. A server started with a relative path (`node --import tsx console/server/main.ts`) names no
folder, so a web app whose command matches no project is matched by its page title instead
(PM-729, `projectForTitle`): a part of the title ("Library · FrameMotion") must equal exactly one
project's name or folder name, ignoring case, spaces and accents. Windows has no cheap way to read
another process's working folder, so the title is the fallback. The cue that splits front ends (**Apps**) from back ends (**Services**) is `web`: "/" answered
2xx with an HTML content type and a body that is a page (an empty HTML reply from a back end is not
one). The icon is separate: a small inline `data:image/...` icon is used as declared (parsed
quote-aware), otherwise the declared path, then `/favicon.ico`, `/favicon.svg`, `/favicon.png`, each
fetched and kept only if it really is an image (a single-page dev server answers every path with its
HTML). The **Preview** page (top bar; on phones the
Agents tools menu) lists them beside a small browser. It is a global page on purpose: a dev server
is not owned by one project. There are four ways to show an app. A remote session tries the first
two in this order: native on an alternate port, then the stream.

0. **Native on an alternate port (the remote listener; PM-1110, `server/previewOrigin.ts`).** The
   app runs in the viewer's own browser from the **root** of its own origin,
   `https://<public host>:<alt port>/`, where the alt port is one of 8443, 2053, 2083, 2087 or 2096
   (ports Cloudflare already proxies for the tunnel hostname, so nothing is configured and no DNS
   changes). Rendering, scrolling and typing are local, so it feels like opening the app directly,
   with working root-absolute URLs, ES modules, forms, cookies and the live-reload WebSocket, for
   any language or framework (a byte-level HTTP and WebSocket proxy; nothing is rewritten and
   nothing in the project changes). The client asks `POST /api/preview-origin {port}`; an answer of
   `{ origin: null }` (LAN, all five slots in use, remote off) falls back to the stream. Security:
   every request and every upgrade passes the remote gate first (Host, Access token, email
   allowlist, authenticator-code session); an unleased alt port answers 404 and is never the app's
   own API; each port is its own origin; a write on a preview must name that preview's origin;
   the gate's and Cloudflare's cookies never reach the app; each app's HttpOnly cookies are stored
   as `pm<port>.<name>` so apps never see or overwrite one another's sessions (readable cookies keep
   their name, because double-submit CSRF schemes read them by it); a port that changes owner sends
   `Clear-Site-Data: "cache", "storage"` once, so a previous app's storage and service workers do
   not leak into the next; the main origin refuses `Sec-Fetch-Site: same-site` requests; and the
   client loads `/__pm/probe.gif` from the origin first (4 s limit), so a network that blocks the
   port gets the stream instead of a blank frame; targets are 127.0.0.1 only on
   1024+ ports that are not this app's. Limits: five previews at a time (leases lapse after 30
   idle minutes), and an app that hard-codes `localhost:<port>` for its own API calls still needs
   the stream.
   **LAN devices** get the same mode (`server/lanPreview.ts`) at `http://<LAN address>:<port>`,
   with the port from 44180-44199. One listener per app opens when the device asks and closes after
   30 idle minutes; the app keeps its port (saved in the LAN settings) so its storage stays its own.
   Each request needs the signed-in device's cookie (401 as plain text otherwise; cookies ignore
   ports, so the browser sends it, and it is stripped before the app sees it), this computer's own
   Host with the listener's port, and the preview's own Origin on a write. On plain HTTP the proxy
   drops `Secure`, turns `SameSite=None` into `Lax` and renames readable `__Host-`/`__Secure-`
   cookies, or app sign-ins would silently fail. Plain HTTP is not a secure context, so an app that
   needs service workers, `crypto.subtle`, the clipboard API or the camera is better in the stream. The **Stream** button beside Reload switches one app to the stream and back.

1. **Its own origin (this computer).** Opened on `localhost`, `127.0.0.1` or `[::1]`, the frame
   loads `http://p<port>.localhost:<our port>` (`server/previewHost.ts`, routed first in
   `server/index.ts`). The app behaves as it does on its own port: root-absolute URLs (`/src/main.tsx`,
   `/_next/...`) resolve to it, cookies and storage are its own, every method works, and its
   live-reload **WebSocket is proxied** (Vite HMR and the like; checked against a real Vite dev server).
   It is a different origin from this app, so the page cannot reach this app's API or storage, and
   this app's cookies never reach it. The frame is sandboxed with `allow-same-origin`, which only
   means its own `p<port>.localhost` origin.
2. **Read-only path mode (phones on the LAN, the remote listener, any other address).** There is no
   wildcard host name there, so the app is shown under `/api/preview/<port>/` (`server/preview.ts`):
   GET and HEAD only, a sandbox with no origin of its own, HTML URLs rewritten. Pages that build
   root-absolute URLs in JavaScript (Vite, Next) miss the proxy, and there is no WebSocket, so no
   live reload. It cannot be fixed without a host name per app. Simple and static pages work.
   In practice it showed most apps blank: Chrome sends no cookies at all on requests from an
   opaque-origin frame, so the LAN and remote gates (and Cloudflare Access) refuse every script,
   style and image. It is now only the fallback for a computer without Chrome or Edge.
3. **Streamed (phones on the LAN, the remote listener; PM-693).** A headless Chrome or Edge on this
   computer (a browser of its own, launched by `server/previewCapture.ts` with the stream switches)
   opens the app at `http://127.0.0.1:<port>`, where it works exactly as it does locally, and the
   viewer sees its screen (`server/previewStream.ts`, `client/src/components/PreviewStream.tsx`):
   - Frames come from `Page.startScreencast` and are pushed on one event stream
     (`GET /api/preview-stream/<id>/feed`, server-sent events, PM-727), so the gates' session checks
     apply and no WebSocket crosses the tunnel. Each event carries the page state (address, title,
     back and forward) and the picture when it changed, with its image type. Only the newest frame
     is sent, at most 60 a second, and only as many as the window allows that the viewer has not
     acknowledged (`POST .../ack`, sent once a frame is decoded and on screen, one at a time, with
     how long it was held back). The window starts at 4 and adapts to delay (PM-730): it grows
     while frames arrive about as fast as the quickest of the last 10 s, and shrinks once they take
     60 ms longer, between 2 and 30. With no acknowledgement for 2 s one more goes out. So a slow
     link drops frames instead of falling behind, and a fast one far away is not held to 4 frames a
     round trip. A comment every 15 s keeps the connection open through Cloudflare.
   - Picture quality (PM-730). Without help, Chrome sends 1x frames whatever scale a tab asks for,
     so a high-density screen showed them blurred. The stream browser is launched with
     `--force-device-scale-factor=2`, every tab renders at 2x, and the screencast's size scales
     frames to the viewer's screen (up to 2x). Motion frames come at the viewer's full scale over a
     stable link, including a distant one (PM-736): nearby links below 120 ms can probe at once,
     otherwise three delivery samples are required. The average must be within 60 ms of the quickest
     recent delivery to probe full scale, and falls back to 1x above 130 ms of extra delay. Switches
     remain at least 3 s apart, with a minute's wait after a failed probe. Unproven or congested
     links use WebP for smaller payloads. Stable links use JPEG motion at every viewport size:
     WebP encoding measured only 27 fps at 1280x800 and 7 at 2560x1600. Once the picture has
     been still for 300 ms the screencast restarts in its exact mode (PNG over a fast link, WebP 90
     otherwise, at full scale); Chrome sends the current picture when a screencast starts, and that
     frame is the still. Slow changes (a blinking caret, a clock) stay exact; fast ones, clicks,
     keys and wheel turns go back to motion frames. A page that keeps moving on its own waits
     longer for its next still (doubling up to 5 s). Over a slow link a full-size still costs
     a good part of a second, so the picture must be still for 1 s first, and slow changes in the
     exact mode go at most every 2 s (the newest waiting): with the still after 300 ms and every
     caret blink sent exact, a key took about 850 ms to show through 150 ms each way at 500 KB/s,
     and with these limits about 530 ms. Screencast restarts run one at a time (Chrome refuses a
     second start while one is active). A frame identical to the one before is never
     sent. The panel decodes each frame off screen before swapping it in, and while one decodes
     only the newest waiting frame is kept, so a slow phone drops frames rather than queueing them.
     `Page.captureScreenshot` is not used for stills: with the screencast scaled down, every
     screenshot made Chrome send a few slightly different frames, so the still always looked out
     of date.
     If no first event arrives within 5 s (something on the way holds the stream back), the panel
     falls back to long-poll, one frame per request
     (`GET .../frame?after=<version>`, at most 20 s, state in a header).
     A failed acknowledgement retries after 200 ms, doubling to at most 1 s, without counting it
     as delivered or waiting for another frame. Returning to a tab or retrying its connection gives
     the pushed feed another chance. See [performance investigation](REMOTE-PREVIEW-PERFORMANCE.md).
     Measured through a proxy that adds 150 ms each way: long-poll gave 3 frames a second, the
     first feed 11 (PM-727) and the adaptive window 23 (PM-730), with the delay flat at about 155 ms
     over 12 s of scrolling; capped to 1 MB/s it stayed flat at about 250 ms. Directly on this
     computer a scroll runs at 25 to 47 frames a second (it was 15 to 20 behind the old 24 cap).
   - Mouse, touch, wheel and keys go back as JSON batches (`POST .../input`, at most 64 events) and
     are replayed with `Input.dispatch*`. Batches go out without waiting for the previous one (up
     to 3 on their way over HTTP/1.1, where a browser keeps 6 connections to a host and the feed and
     acknowledgements need theirs; 8 over HTTP/2 or 3), numbered; the server runs them in that
     order, and one whose predecessor never arrives runs after 1 s. Chrome takes about 25 ms to
     answer each pointer move or wheel turn, so while one is on its way the next ones merge (wheel
     deltas add up, the newest position wins); one by one, they had queued and the page kept
     scrolling after the hand stopped. Clicks and keys wait for merged motion, so the order holds.
     Smooth scrolling is off in the stream browser (`--disable-smooth-scrolling`): merged turns are
     larger jumps, and Chrome animated each for up to 2 s. The panel shows the page's own cursor
     (a hand over links, a text cursor over fields and text): after pointer moves the server reads
     it at the pointer, at most every 100 ms and always for the last position, and sends it with the
     page state; only plain CSS keywords pass, so an image cursor shows the arrow. A tap clicks, a finger drag scrolls, and when a tap lands in a
     text field a Keyboard button appears (phones open their keyboard only from a focus inside the
     tap itself, and the answer comes after it). Double and triple clicks are counted in the panel,
     since a pointer event carries no click count. A preview in a background browser tab stops
     polling. Back, forward, reload and the address field
     act on that browser (`.../navigate`); the viewport follows the panel's size and the app's theme
     (`.../resize`).
   - The top-level page may only be the app itself (loopback on that port); any other main-frame
     load is refused, so it is not a general web browser. Frames inside the page load as they would
     locally, except loopback documents on ports below 1024, this app's own ports and the capture
     browser's DevTools port. Downloads are denied, file pickers never open, dialogs are answered at
     once (alerts accepted, confirms and prompts declined), and links that would open a window open
     in place.
   - At most 4 streams at once (each is a tab in that browser); a new one past that replaces the one
     used least recently, and one nobody polls for 45 s is closed. A hidden preview tab stops
     polling and reopens where it was when shown again. The browser stays open while any stream
     holds it.
   - Unlike the path mode, this is interactive: a signed-in LAN device or remote session can click
     and type in any local app on a 1024+ port, including its own writes. PM-693 asks for exactly
     that, for both listeners.

The browser has real tabs (`previewTabs.ts` holds the state transitions, `PreviewTabStrip.tsx` the strip
and context menu): new, close, close others or to the right, duplicate, pin, reorder, reload, per-tab
back and forward, and reopen closed tab. Each open page keeps its own frame, so switching tabs keeps
the page as it was. Several tabs on one app are fine in own-origin mode (they share its cookies and
storage, like real tabs on one site).

The proxied path address must never be opened as a top-level tab (it would run as this origin).

**Actions on a listed app (PM-270).** Right click (or Shift+F10 / the Menu key) on an app: Open,
Open in new tab, Copy address (`http://localhost:<port>/`), Go to project (when attributed), and
Stop process. Each row also has a Stop button (on hover or focus; always on touch). Stopping asks
for confirmation with the pid, executable and command line, then `POST /api/local-apps/:port/stop
{ pid }` ends that process and its children (`taskkill /pid <pid> /T /F` on Windows, SIGTERM
elsewhere; argument arrays only). The server first runs a fresh detection and stops the pid only if
it is still the one listening on that port. So a stale list can't hit a process that reused the pid,
and this app's own ports and system services, which never reach the list, can't be stopped. It
also refuses this server's own pid and its launcher's. It answers on this computer only: the LAN
and remote listeners get 403.

## The security problem comes first

The app's server can read any folder and run agent CLIs. A page served from the **same origin** as
the app could call `/api/*` with the user's session, so a hostile or compromised dev page would be
able to start agents. Therefore:

- Never serve a previewed page from the app's own origin with scripts allowed to act as that
  origin.
- Own-origin mode (`p<port>.localhost`) is routed only by the loopback listener. The LAN and remote
  listeners call the handler directly, so they never see these host names. The port comes from the
  host name and is checked like the path mode (1024+, never this app's own, LAN or remote ports);
  targets are always 127.0.0.1; a redirect that leaves the app is refused. A redirect that only
  renames this machine (localhost, 127.0.0.1 or ::1) and keeps the same path is followed inside
  the proxy, with the Host the app asked for, so the frame receives the page (PM-1070). A WebSocket
  upgrade must come from the preview's own origin (or a non-browser client), so another website cannot ride the
  proxy to a local dev server's socket, and it is handled before this app's own Vite HMR so that
  never claims a previewed app's socket.
- Never weaken the Host allowlist, the LAN gate or the remote four-check gate (see CLAUDE.md).
  The preview only exists _behind_ those gates; it adds no new listener and binds nothing wider.

## Original design (kept for the reasoning; the status above is current)

1. **A "Preview" tab on the project page** (and a pane type in Agents later) holding an address
   bar (port or `localhost:port/path`), back, forward, reload, open-in-new-tab, and a list of
   ports the project's sessions are listening on (detected, not guessed).
2. **A same-server reverse proxy** at `/preview/<port>/...` that forwards to `127.0.0.1:<port>`
   only. It is what makes `localhost` apps reachable from a phone or through the tunnel, because
   the browser never needs to reach the computer's loopback itself.
   - Target is **always** `127.0.0.1`/`::1` and a port from the request; no other host, no
     redirect following to other hosts (redirects are rewritten back under `/preview/<port>/`).
   - Port rules: 1024-65535, never the app's own port, the LAN listener port or the remote
     listener port. Optionally require that the port is owned by a process started from a
     ProjectManager session (stricter default; a setting can allow any loopback port).
   - Method and body pass through, request size capped, `Host`/`Origin`/`Cookie` headers rewritten
     so the app's own cookies are never sent to the previewed page.
   - WebSocket upgrades are proxied (Vite/Next HMR), under the same port rules.
3. **Isolation for the page**: render it in an `<iframe sandbox="allow-scripts allow-forms
allow-popups">` **without** `allow-same-origin`, so it gets an opaque origin: it cannot read
   the app's cookies or call `/api` with them. Responses from `/preview` also carry
   `Content-Security-Policy: frame-ancestors 'self'` and `X-Content-Type-Options: nosniff`.
   - Trade-off: apps that need `localStorage` or cookies under their own origin may misbehave in
     the sandbox. Offer a clearly labelled **"Allow storage"** toggle per port that adds
     `allow-same-origin` only when the proxy serves that port from a **separate origin** (see
     below); never combine `allow-same-origin` with the app's own origin.
4. **Separate-origin option (phase 2)**: on the local machine, `http://p<port>.localhost:<app
port>/` is a different origin from `localhost`. Add those names to the Host allowlist only for
   the loopback listener. Not available through LAN or remote (single Host), where phase 1 applies.
5. **Audit**: log each preview port opened (`[preview]` prefix), and show the active target in the
   address bar so it is obvious what is being displayed.

## Element picker (PM-311)

The same script also hands over **Ctrl+Up and Ctrl+Down** (no other modifiers, not while picking):
a key press inside a framed page never reaches ProjectManager, so the script swallows those two
keys and posts `{ pmPicker, type: 'key', key }` to the parent. The app (`onFrameKey` in
`client/src/shortcuts.ts`) accepts it only from an iframe it shows and only for those two keys,
and runs the action bound to that combo. Pages without an Agents list switch the sidebar project
(`useShortcutFallback`); the previewed app loses Ctrl+Arrow (for example a word jump in its text
fields) while it is framed here.

The Preview toolbar's **Select element** button lets you point at something in the page, draw on
it, and send both to a CLI session. Both proxies add one script to HTML pages for this
(`server/previewPicker.ts`): inline in the path mode (whose responses carry no page CSP), and as
`/__pm-picker.js` from the page's own origin in the own-origin mode (allowed by a CSP's `'self'`; a
page with a strict policy, `script-src 'nonce-…' 'strict-dynamic'` as Next.js apps send, would
block it, since `'strict-dynamic'` ignores `'self'`: the proxy gives the tag the page's own nonce,
or adds a nonce of its own to `script-src` when the page has none; `pickerCsp`). When a page still
cannot answer (not HTML, or blocked another way), Add to chat opens the dialog anyway with the
marks and the address and size the Preview knows, over a fresh capture. The own-origin proxy asks the app for page loads
uncompressed so it can add the tag after `<head>` as the page streams.

The script does nothing until the framing ProjectManager window posts `start`. Then hovering
outlines an element with its tag, size and (on a React development build) component; ↑ and ↓ move
to the parent and back, Enter picks, as the keyboard alternative. A click or tap reports: the page
address and title,
a CSS selector, trimmed `outerHTML` and text, the accessible role and name, its box and the
viewport, a few computed styles, and, on a React development build, the nearest component, its
plain props and the components around it. The picked element stays outlined, following the page
as it scrolls. `pause` stops hovering (while drawing), `clear` drops the pick, `stop` ends both, and
`state` asks for the page's address, size and scroll. Esc ends it. It runs only in the top-level
previewed page, never in nested frames, never sends requests and changes nothing in the page
beyond its own outlines.

**Marking up the live page** (`PreviewMarkup`), as in the Claude app: while on, a toolbar floats at
the foot of the Preview with Select, Draw, Box and Text, four colours, Undo, the picked element
(with a button to clear it) and **Add to chat**. Select hands the pointer to the page's picker;
the drawing tools put a transparent layer over the page, which covers it exactly, so marks are in
the page's CSS pixels. Add to chat asks the page where it is now and opens the dialog with the
element, if any, and the marks; marks alone, without an element, are fine too.
Both this toolbar and the screenshot annotation toolbar move by dragging the leading grip. Focus
the grip and use arrow keys to move it or Home to restore its default position; it stays within
the current preview stage.

The app accepts the message only from the shown tab's frame while picking, keeps known fields of
bounded size (`parsePicked`, `parsePage`), and the dialog shows "What should change?", the context (editable,
with the app's own address rather than the proxy's), and a session to send to (scoped orchestrator
chats first, then the app's project and the most recently messaged). The context includes the
project name and ID, website origin, page address/title/viewport and picked-element details. When
Screenshot is checked, the edited PNG is uploaded to that session and its returned path is sent
before the prompt. Sending types it into that session after whatever is in its input and presses
Enter; it never clears the input.

**Screenshot and annotation.** The app cannot capture a framed page of another origin, so the
server retakes it (`server/previewCapture.ts`, `POST /api/preview-capture`): a headless Chrome, or
Edge, opens the same address at the same viewport size, scroll and colour scheme and returns a
PNG. Smooth scrolling, transitions and animations are switched off in that copy, so the scroll lands
at once and scroll-reveal effects show their end state, and the picked element is measured again
there (`x-pm-element`), so its box lands where it really is.

**As you saw it.** When Add to chat is pressed, before the dialog opens, the picker takes a
snapshot of the page as it is: a copy of its DOM with the current form values, canvases (as
images), scroll positions, open `<details>` and script-added styles written in, and scripts, this
picker's outlines and nested frames left out (the live page is untouched). The capture serves
that snapshot as the page itself, on the app's own origin (its first document request is answered
with it, so the app never builds the page afresh), with JavaScript off for the whole capture, so
nothing re-renders it and no handler in it runs; it waits for the fonts (a second at most),
restores the recorded scrolls and shoots it, about 1.5 s in all; the dialog says "As you saw it".
The capture browser is started when the markup toolbar opens, so the first screenshot does not wait
for it, and each server process uses its own browser profile folder, so a browser left over from a
restart cannot block the next one. Snapshots are capped at 8 MB. When there is none (too large, or a page the
picker cannot read), it falls back to a fresh load, without the viewer's cookies or open menus, and
says "Retaken by ProjectManager". Only a loopback dev server by port and path (the proxy's rules, never this app's
ports); every document load that leaves the app is refused (CDP Fetch), so it cannot be pointed at
another site. One browser, started when markup begins or on first use, with its profile in the data folder, one capture
at a time with a timeout, closed after three idle minutes and when the server exits; no new
dependency (CDP over Node's WebSocket). Without Chrome or Edge the message goes without a picture.

The dialog keeps the screenshot's place at the page's shape from the moment it opens, so it never
changes size when the picture arrives. It shows the screenshot with the picked element boxed and the
live page's marks scaled in, and the same tools to add more (`AnnotatedShot` on the shared
`Markup` layer, drawn in the image's own pixels). Sending uploads the marked-up PNG like a chat
image and pastes its path before the message.

**Expand** (as in the Claude app's browser): the button at the right end of the tab strip, or
Ctrl+Shift+\ (`preview.expand`, reassignable in Settings > Keyboard shortcuts), makes the browser
fill the whole window, over the top bar, the sidebar and the apps list; the same button or key
restores the layout. Esc is left to the previewed page. A key pressed while the page itself has
focus goes to the page (its frame is another origin), so click the toolbar first.

## Theme

The viewer's surface, border and loading mark follow the selected theme. The previewed page is the
app's own: it can only go dark if it reads `prefers-color-scheme` (which follows the browser or
operating system, not ProjectManager's theme switch) or has its own switch. Forcing a theme onto an
arbitrary page would mean rewriting its CSS, which the proxy deliberately does not do.

## Out of scope for the first cut

- Devtools, extensions, tabs inside the preview, downloads, file uploads.
- Previewing non-loopback sites (this is not a general web proxy; any external URL opens in a new
  browser tab).
- Native remote DOM rendering on a separately isolated origin. The current remote mode streams
  an isolated host browser; it cannot eliminate the network round trip of an interaction.

## Test plan

- Proxy refuses non-loopback targets, the app's own ports, ports below 1024, and rewrites
  redirects; Host/Origin checks still apply to `/preview`.
- A page under `/preview` cannot read `document.cookie` of the app or `fetch('/api/...')`
  successfully (sandbox without `allow-same-origin`).
- WebSocket upgrade works for a Vite dev server; closes with the iframe.
- LAN and remote clients can use `/preview`; LAN settings stay refused for LAN clients.

## Build order

1. Land the project Files tab (PM-252), since both change `ProjectPage.tsx` and `server/app.ts`.
2. Proxy + port rules + tests (server only).
3. Preview tab UI with the sandboxed iframe, address bar and detected ports.
4. Docs: README, DESIGN.md, CLAUDE.md architecture map and security paragraph.
