# Remote Preview smoothness: why the stream lags and what replaces it

Owner report 2026-11-21 (PM-1105): the streamed Preview tab is very laggy over remote.
Follow-up 2026-11-22 (PM-1110): the owner wants local apps to load in the viewer's own browser as
if native, not streamed, using best practice, with **no subdomain, no DNS and no configuration**.
This note investigates the current pipeline with measurements, then evaluates the alternatives.

Constraints (non-negotiable): no native modules (Windows users must not need build tools),
Node stdlib only, the LAN/remote gates stay as they are, ProjectManager stays offline-first (no
third-party realtime service in the loop), and a previewed page never runs as this app's origin.

**Owner decision 2026-11-22:** the wildcard-subdomain proxy (the earlier recommendation, wildcard
DNS plus a tunnel ingress rule) is rejected because it needs owner setup. Everything below starts
from "one public origin, nothing to configure".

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

Every interaction pays, in series: input POST up the tunnel (about RTT/2 plus TLS and gate
checks), headless Chrome renders, CDP captures a frame, Chrome encodes it, SSE event (base64 and
JSON, +33% bytes and a parse on each end), client decodes and swaps, ack POST back (another
RTT/2). The ack-gated window then paces the _next_ picture on those acks, so over a 150-300 ms
tunnel RTT the picture refreshes a few times a second during interaction no matter how much
bandwidth is free. Scrolling, typing echo and clicks all feel a beat late.

- Anything that keeps pixels on this computer and interaction on the phone inherits the RTT
  floor. It can be made _leaner_ but never _local-smooth_.
- Only moving rendering and interaction onto the viewer's device removes the floor: scrolling,
  hover states and typing echo run at the phone's own frame rate, and only data crosses the tunnel.

## The deciding question: where does the page's origin come from?

For the page to run in the viewer's browser it needs an origin, and that origin must not be this
app's (a framed page on the app origin could ride the signed-in session into the API). With one
public hostname and no setup there are only a few answers:

| Origin source                              | Verdict                                                                                                                                                                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Opaque origin (sandbox, no same-origin)    | Isolated for free but **already tried and abandoned** (see below).                                                                                                                                                             |
| Same origin (Service Worker, path rewrite) | **Rejected.** Breaks the isolation rule: the page's script could call this app's API with the session cookie.                                                                                                                  |
| Another hostname                           | Needs DNS. Excluded by the owner. Quick tunnels (`trycloudflare.com`) also skip Access, the email allowlist and the authenticator code, so they are out as well.                                                               |
| **Another port on the same hostname**      | Same host, different origin, no DNS. Cloudflare proxies HTTPS on a short list of alternate ports (8443, 2053, 2083, 2087, 2096). Edge confirmed on all five; the full path is awaiting a real-device check. See Alternative A. |

### Why the old path mode is dead, not just limited (PM-693)

`docs/BUILT-IN-BROWSER.md` records it: Chrome sends no cookies on requests from an opaque-origin
frame, so the remote and LAN gates and Cloudflare Access refused every script, style and image
(the session cookie is `__Host-pm_remote; SameSite=Strict`, which is withheld from cross-site
requests anyway). Beyond that, any opaque-origin design also has:

- **Root-absolute module imports.** Vite serves `import "/src/x"` and `/@vite/client`; Next serves
  `/_next/...`. `<base>` and a fetch/XHR shim do not catch static or dynamic `import()` of
  root-absolute paths. Only rewriting JavaScript on the server (fragile) or a root-served
  origin fixes it.
- **No storage.** `localStorage`, `sessionStorage`, IndexedDB, cookies and Service Workers throw or
  are unavailable, and `location.origin` is `"null"`. Many apps touch storage while booting.
- **`Origin: null`** is sent by every sandboxed frame on every site, so it cannot identify us.

So "path prefix plus sandbox" cannot be made native. A real origin served from the root is required.

## Alternative A (BUILT 2026-11-22, awaiting a real-device check): one alternate HTTPS port per preview

**Status.** Implemented in `server/previewOrigin.ts` with hooks in `server/remote.ts`, `server/app.ts`
(`POST /api/preview-origin`) and `ProjectPreview.tsx`; the stream is the automatic fallback. Verified:
unit and gate tests (leases, cookies, proxy, WebSocket upgrade, origin checks, probe) and the edge
answering on all five ports, and a real Vite dev server (this repo's client, 2026-11-22) behind
the proxy with the public Host and Origin: the page, `/@vite/client`, root-absolute module imports and
the HMR WebSocket (101, `vite-hmr`) all worked. **Not yet verified:** a signed-in request on an alternate port through
the real tunnel (it needs the authenticator code, so only the owner can run it; see the Owner desk),
that cloudflared forwards the `Host` header with its port, and a real Vite or Next app over it. If
the port is dropped or blocked on a viewer's network, the client's probe fails and the stream is used.

Serve each preview on its own port of the public hostname, from the root, through the tunnel the
owner already runs: `https://<public-host>:8443/`, then 2053, 2083, 2087, 2096. Each port is its
own origin, so the page cannot read this app's storage or call its API from script, and the
app is served unmodified from `/`: no URL rewriting, ES modules, `/@vite/client`, `/_next/...`
and relative URLs all just work, and HMR can run over a WebSocket on the same origin.

**Any language or stack.** The proxy is a byte-level HTTP and WebSocket reverse proxy that serves the
app from `/` and rewrites nothing, so it does not care whether the server behind the port is Vite,
Next, Django, Rails, PHP, Go, .NET or a static server. The only apps outside it speak something
other than HTTP on that port (raw TCP, a native desktop window), and those were never previewable.

**Measured 2026-11-22 (PM-1110):** `curl -I` from this computer to the owner's tunnel hostname on
ports 443, 8443, 2053, 2083, 2087 and 2096 gave the same answer on all six: HTTP 302 to the
Cloudflare Access login for that hostname. So the edge accepts the alternate ports and Access
guards each one exactly like 443; nothing was configured to get this.

What the live check must prove (the probe and fallback make a failure harmless, not invisible):

1. The request reaches this app through the tunnel on an alternate port once signed in (the 302
   above is the edge, before the tunnel). Test with a signed-in browser session. If it does not
   arrive, drop this alternative and the answer is C or D below.
2. `Host` arrives as `host:8443`, and Cloudflare Access plus the exact-Host check can be extended to
   `host:<leased port>` without loosening anything else.
3. A real Vite app and a real Next dev app render, hot reload and keep a login.

Risks to design for, because the origin is same-site, not cross-site:

- **Cookies ignore ports.** The page's own cookies and this app's session cookie share one jar.
  The proxy must strip `__Host-pm_remote` and the Access cookie on the way to the app, and refuse
  `Set-Cookie` that would shadow either name. Apps with cookie logins still work, but their cookies
  are visible to the app's own origin (not readable by script thanks to `HttpOnly` on ours).
- **Same-site requests carry our `SameSite=Strict` cookie** to this app's API from the preview
  origin. Writes already need `Content-Type: application/json` (a CORS preflight the page cannot
  pass) and the exact-Host rule, but the interactive proxy must add its own check: a
  per-preview unguessable token bound to the signed-in session (needed anyway, since
  `Origin: null` and same-site origins prove nothing).
- **Dev servers check who is asking (unverified, test in the spike).** Vite refuses a `Host` it
  does not know (`allowedHosts`) and Next dev blocks cross-origin requests for its `/_next` dev
  resources (`allowedDevOrigins`). The proxy should send the app `Host: localhost:<port>` and its
  own `Origin`, so the app sees an ordinary local request. HMR WebSockets check `Origin` the same way.
- **Limit of about five concurrent previews** per hostname. Leases free on close or idle.
- **Allowing non-GET methods and a WebSocket/HMR channel changes AGENTS.md rules** ("GET/HEAD only",
  "never accept a preview WebSocket from another website's origin"). These need explicit owner
  decisions, recorded here when made: write methods on previews (the stream already allows
  clicks and typing, so the capability is not new), and accepting an upgrade only from the
  preview's own origin.

LAN gets the same design (BUILT, `server/lanPreview.ts`): this machine's own LAN address on a
dedicated port per preview is a separate origin with no setup at all. The differences from remote:
plain HTTP (no Secure cookies, no `Clear-Site-Data`, not a secure context, so service workers and
`crypto.subtle` are missing there) and cookies that ignore ports, so the device token is stripped
before the app sees a request. Not yet checked on a phone (Owner desk DT-012).

## Alternative B: DOM mirroring (rrweb-style)

The headless browser keeps the app running; the viewer renders a live copy of its DOM from a
snapshot plus mutations, in a sandboxed frame, with assets fetched by the parent app (which has
the session cookies) and passed in. Scrolling, hover and text selection are local; clicks go up
and visible effects come back as small diffs. Works with one origin and no setup.

Cost and fidelity: canvas, WebGL, video, shadow DOM, iframes, `:hover` and CSS animation need
special handling, and no maintained library fits the "no new dependency" rule, so this is a
large build with a long tail of broken apps. Better than the stream only for scrolling and
reading; clicks still pay the round trip. Not recommended unless A fails.

## Alternative C (incremental, any setup): make the stream feel local

Complements A and stays as the fallback for apps A cannot serve. None of it beats the RTT floor
for clicks, but it targets what feels worst:

- **Local scroll.** Capture a page taller than the viewport (overscan), let the viewer scroll
  the bitmap locally at once and reconcile when the real frame lands.
- **H.264 where `ffmpeg` exists** (already optional for video thumbnails): 3-10x fewer bytes on
  moving pictures, hardware decode on phones, falling back to today's stills.
- **Binary frames** instead of base64-in-JSON, only if bundled with the H.264 socket, since it
  reopens the PM-727 "no WebSocket across the tunnel" decision.

## Alternative D: reduce what needs previewing remotely

Not a rendering fix, but cheap: let the viewer open the app's **built** output (`dist`) through
the static path mode, which needs no dev server. Fits only projects with a build.

## Considered and not recommended

- **Same-origin Service Worker or path-rewriting proxy.** Violates the origin rule above.
- **Quick tunnels per app.** No gates, and a random public URL.
- **MediaRecorder / tabCapture extension.** Same latency floor as screencast, more moving parts.
- **WebRTC.** Needs a native module or an external SFU: excluded by the constraints.
- **Tile deltas.** Needs a pixel decoder the stdlib lacks.
- **Tuning the ack window or fps caps.** Already adaptive (PM-730/736); it cannot beat the RTT floor.

## Scoring (honest, by stack)

"Native for every app with zero config" is probably not fully achievable. Expected result, once A
is proven:

| Stack                                | A: alt port                                    | B: DOM mirror | C: tuned stream |
| ------------------------------------ | ---------------------------------------------- | ------------- | --------------- |
| Static site                          | native                                         | works         | laggy           |
| Vite + React (HMR)                   | native                                         | partial       | laggy           |
| Next.js dev                          | native                                         | partial       | laggy           |
| App with cookie login                | native                                         | partial       | works           |
| Canvas, WebGL, video app             | native                                         | broken        | works (laggy)   |
| App hard-coded to `localhost:<port>` | fails (API calls and cookies target localhost) | partial       | works           |
| More than about five open previews   | queue                                          | works         | works           |

The last two rows keep the stream as the stated fallback.

## Rollout (card PM-1110; steps 3 and 4 done, 1 and 2 open)

1. Spike, no product code: run the three checks under Alternative A against the owner's real
   tunnel, and open a Vite and a Next dev app on LAN with a throwaway port-per-preview listener.
   Record the console errors and the measured load time.
2. Owner decisions: write methods and WebSocket upgrades on previews.
3. LAN first: port-per-preview listener, token bound to the signed-in device, proxy stripping our
   cookies, same port rules as today (loopback 1024+, never this app's ports).
4. Remote: lease alternate ports if step 1 passes; Access and exact-Host checks extended per leased
   port only. Client prefers the native origin and falls back to the stream.
5. Independently, later: Alternative C items.

Evidence and prior work: `server/previewStream.ts` (feed, ack window, stills), `client/src/components/PreviewStream.tsx`
(decode-swap-ack, input queue), `server/preview.ts` (read-only path mode and why), `server/remote.ts`
and `docs/REMOTE-ACCESS.md` (tunnel and gates), `server/previewHost.ts` (own-origin routing to mirror),
`docs/BUILT-IN-BROWSER.md` (why the path mode was abandoned).
