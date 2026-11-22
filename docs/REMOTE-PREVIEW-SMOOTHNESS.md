# Remote Preview smoothness: why the stream lags and what replaces it

Owner report 2026-11-21 (PM-1105): the streamed Preview tab is very laggy over remote.
This note investigates the current pipeline with measurements, then evaluates the alternatives
for making local apps usable remotely while feeling as smooth as running them locally.

Constraints (non-negotiable): no native modules (Windows users must not need build tools),
Node stdlib only, the LAN/remote gates stay as they are, and ProjectManager stays offline-first
(no third-party realtime service in the loop).

## How the stream works today (PM-693, PM-727, PM-730)

A headless Chrome on this computer opens the app on its own loopback port. Frames come from
`Page.startScreencast` (full-page JPEG/WebP/PNG stills, base64 inside SSE JSON), pushed on one
event stream; the viewer decodes off-screen, swaps, and acks. The server never has more than an
adaptive window of unacknowledged frames in flight (FEED_WINDOW starts at 4, adapts 2-30). Input
goes up as numbered JSON posts (up to 8 in flight, merged). HEAD requests stay cheap: every
stream endpoint runs the normal auth gates.

## Measured on this computer (2026-11-21, Stepframe Studio :5173, 390x700)

- A loaded page's frames are about **16 KB WebP** at phone size. Bandwidth is not the problem
  for ordinary app screens at this size.
- A local input POST answers in about **10 ms**. The gates are cheap; the wire is not.
- Static pages cost nothing (identical frames are dropped); only motion costs frames.
- Under an emulated remote link (150 ms added latency each way, 2 Mbps), steady state after
  the app loads: input posts answer in about **185 ms** (the latency floor plus ~35 ms of
  server and Chrome work), and the next new picture after acting arrives in about **380 ms**
  (roughly one round trip plus capture, encode, delivery and decode). First inputs while the
  app is still loading are far slower (seconds): that is app load, not the pipeline.
  Bench harness: `.temp/pm1105-stream-bench.mjs` (scroll fps) and `.temp/pm1105-stopact.mjs`
  (stop-act latency).

## Why it lags: the picture cannot update faster than the round trip

Every interaction pays, in series: input POST up the tunnel (≈ RTT/2 plus TLS and gate
checks) → headless Chrome renders → CDP captures a frame → Chrome encodes it → SSE event
(base64 + JSON, +33% bytes and a parse on each end) → client decodes → swap → ack POST back
(another ≈ RTT/2). The ack-gated window then paces the _next_ picture on those acks, so over
a 150-300 ms tunnel RTT the picture refreshes a few times a second during interaction no matter
how much bandwidth is free. Scrolling, typing echo and clicks all feel a beat late.

Consequences for the alternatives below:

- Anything that keeps pixels on this computer and interaction on the phone inherits the RTT
  floor. It can be made _leaner_ (fewer bytes, less CPU) but never _local-smooth_.
- Only moving rendering and interaction onto the viewer's device removes the floor: scrolling,
  hover states and typing echo run at the phone's own 60 fps, and only data crosses the tunnel.

## Alternative 1 (recommended): subdomain-per-port interactive proxy

Give each app port its own origin under the tunnel hostname, e.g. `p3001.<tunnel-host>`, and
proxy HTTP (any method, bodies) plus WebSockets there, gated by the same signed-in remote
session that guards everything else. The phone's browser then runs the real app: local
rendering, local scrolling, real URLs (no HTML rewriting), HMR/live-reload over its own
WebSocket. What still crosses the tunnel is app traffic, at tunnel RTT — the same as using any
remote website.

Why a subdomain and not the existing path mode (`/api/preview/<port>/`): an interactive app
needs its own origin. Under the app's own origin a framed page could ride the user's session
cookies (Cloudflare Access JWT, TOTP session) into ProjectManager's API; path mode is
read-only and sandboxed exactly to avoid that. A `p<port>.<host>` origin keeps the page
completely separate from the app origin, mirroring the local-only `p<port>.localhost` mode
(`server/previewHost.ts`) that already exists for this computer.

What it takes:

- One-time owner setup: a wildcard DNS record plus a tunnel ingress rule for `*.host`
  (Cloudflare terminates TLS, so certificates are automatic). The app keeps serving one port.
- Host-pattern routing on this computer: `p<port>.<public host>` goes to the preview proxy
  instead of the remote gate; everything else keeps today's exact-host behavior. Reuse the
  preview port rules (loopback targets only, never this app's own ports, no redirects off the
  app).
- Auth: require the signed-in remote session before proxying any bytes (page, subresource,
  WebSocket upgrade). Reuse the LAN/remote gate checks, not a new mechanism.
- Cookies: the browser jars them per subdomain, so apps that log in on `localhost` stay logged
  out remotely (same limitation as today's stream? no — the stream keeps localhost cookies in
  _its_ browser, so logged-in apps work there). Keep the stream as the fallback for those apps.
- No URL rewriting, no HTML injection: relative URLs just work, which also fixes the class of
  apps whose scripts build URLs at runtime (broken in path mode today).
- Scope guard: the preview browser rules transfer unchanged (loopback 1024+ only, deny
  downloads and file pickers, answer dialogs, no new windows).

## Alternative 2 (incremental, keeps full fidelity): H.264 where ffmpeg exists

Pipe screencast stills through `ffmpeg` (already an optional dependency for video thumbnails)
into H.264 and send binary frames, falling back to today's stills where `ffmpeg` is absent.
Expect 3-10x fewer bytes on moving pictures, hardware decode on phones, fewer congestion
collapses on slow links. The interaction floor does not move (still RTT-gated pixels), so this
is a complement to Alternative 1, not a substitute.

## Considered and not recommended

- **Binary WebSocket transport for today's stills.** Removes the base64 (+33%) and JSON parse
  cost per frame. Real but modest; and it reopens the "no WebSocket across the tunnel" decision
  (PM-727), which exists so every byte is checked by the gates. Only worth it bundled with
  Alternative 2, reusing its socket.
- **MediaRecorder / tabCapture extension in the stream browser.** Needs a locally installed
  extension driving `chrome.tabCapture`, plus a WebSocket or MSE pipeline. Similar latency floor
  to screencast (capture + encode + network + buffer), more moving parts, and desktop capture
  grabs the wrong scope. Rejected in favour of Alternative 2, which needs no browser changes.
- **WebRTC.** Would need a native module or an external SFU/WHIP service: both excluded by the
  constraints above.
- **Tile deltas (send only changed rectangles).** Needs pixel decode on the server to diff, and
  there is no WebP/JPEG decoder in the stdlib. Excluded for the same reason.
- **Tuning the ack window / fps caps.** Already adaptive (PM-730/736); tuning cannot beat the
  RTT floor, only approach it less wastefully.

## Suggested rollout (not started)

1. Host-pattern routing + session-gated proxy for `p<port>.<host>` (HTTP + WebSocket), reusing
   the preview port rules; path mode stays exactly as it is.
2. Owner docs: the one-time wildcard DNS + ingress rule, and which apps still want the stream
   (cookie logins).
3. Client: prefer the subdomain URL remotely when the wildcard is configured, else the stream.
4. Later, independently: H.264-over-ffmpeg for the stream where available.

Evidence and prior work: `server/previewStream.ts` (feed, ack window, stills), `client/src/.../PreviewStream.tsx`
(decode-swap-ack, input queue), `server/preview.ts` (read-only path mode and why), `server/remote.ts`
and `docs/REMOTE-ACCESS.md` (tunnel + gates), `server/previewHost.ts` (own-origin routing to mirror).
