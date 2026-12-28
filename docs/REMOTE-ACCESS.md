# Remote access through a Cloudflare Tunnel

ProjectManager can read any folder on your computer and run agent CLIs, so reaching it from the
internet needs more than a password. This is an opt-in, second exception to the "never exposed"
rule (the first is the LAN listener). Nothing in the app opens a public port: you run
`cloudflared` yourself, and it forwards to a loopback-only listener inside the app.

## What stands in front of the app

Every request, every time, must pass all four:

1. **Host**: exactly your public hostname (writes also need `https://<hostname>` as their Origin).
2. **Cloudflare Access**: a valid signed token (`Cf-Access-Jwt-Assertion`) for your team and your
   Access application's AUD tag. The app verifies it itself (RS256 only, issuer, audience, expiry),
   so a misconfigured tunnel or application still cannot get in. Your Access policy is where MFA
   lives.
3. **Email allowlist** kept in Settings. A valid token only proves Access let someone through; a
   policy set to "Everyone" must not be enough.
4. **Authenticator code**: a 6-digit one-time code (RFC 6238, Google Authenticator and similar)
   that issues a session cookie (`__Host-` prefix, Secure, HttpOnly, SameSite=Strict, 12 hours,
   sliding). The cookie only works for the email that earned it. Codes work once, even across
   restarts. Five wrong codes lock that email out for 10 minutes, then 20, 40 and so on up to a day (kept over restarts, cleared by a right code); 20 in total locks everyone. Requests that arrive together are counted after their bodies are read, so a burst gets five tries, not as many as it can send.

Settings, enrolment and the authenticator secret are only answered on this computer. Requests
that arrive through the tunnel are refused those routes.

The Files tab's **Run in terminal** (a Windows .bat or .cmd launcher in the project) does work
remotely, since a remote session is already signed in and can run commands in its agent
terminals. The launcher opens in a console window on the computer running ProjectManager; follow
it from the Preview tab or an agent terminal. Renaming, opening in the system app and revealing in
the file manager stay on this computer, and LAN devices can't run launchers.

It will not switch on until team, AUD tag, hostname, at least one email and a confirmed
authenticator code all exist. Changing any detail signs every session out.

## Setup (once, by you)

The (i) beside the Remote access heading in Settings shows where each Cloudflare detail comes
from, with links to the dashboard and Cloudflare's documentation (`RemoteAccessGuide`).

Cloudflare side (needs your Cloudflare account; the app cannot do this for you):

1. Install `cloudflared` and sign in: `cloudflared tunnel login`.
2. Create a tunnel and a DNS route, for example
   `cloudflared tunnel create projectmanager` then
   `cloudflared tunnel route dns projectmanager pm.example.com`.
3. In Zero Trust, add a **self-hosted application** for `pm.example.com`. Policy: **Allow** only
   your email(s), **Require** multi-factor authentication. Keep the session duration short.
   To let one email stay signed in longer, give it its own Allow policy with a longer **session
   duration** (Cloudflare allows up to one month per sign-in) and keep a separate short policy for
   the others. In ProjectManager, list that email under "Stay signed in for a year": its
   authenticator-code session then slides for a year instead of 12 hours, and its cookie is
   SameSite=Lax so opening a saved link from another app (iOS) still finds it. Cloudflare has no
   "never expires", so that email still signs in to Cloudflare once per policy duration.
4. Copy two values from Zero Trust: your **team name** (`<team>.cloudflareaccess.com`) and the
   application's **Application Audience (AUD) tag**.

App side:

1. Settings → **Remote access**: enter team, AUD tag, hostname and the allowed email(s), then Save.
2. **Set up authenticator**: scan the QR (drawn locally) or type the secret, then confirm with a code.
3. **Turn on remote access.** The panel shows the loopback port, for example `127.0.0.1:5380`.
4. Point the tunnel at it: in the tunnel's config, ingress `hostname: pm.example.com`,
   `service: http://127.0.0.1:5180` (the app's own port) or the remote listener's port from the
   panel (for example `5380`). Run `cloudflared tunnel run projectmanager`. Do not set an
   `httpHostHeader` override: the public hostname must reach the app as sent.
5. Open `https://pm.example.com`, pass the Access login, then type the authenticator code.

The port is remembered across restarts (it starts from the app port + 200).

**One port or two.** The main port answers the public hostname only through the same gate (Access
token, email allowlist, authenticator code), so pointing the tunnel there is as strict as the
separate listener, and it never moves. The main port also refuses any request carrying Cloudflare's
headers under another Host (a rewritten Host would otherwise look like this computer), and takes no
WebSocket from the tunnel. In development, Vite never sees the public hostname: the gate swaps it
for `localhost` after the checks, so there is no `allowedHosts` entry to add.

## Not built

- The Cloudflare One Client (WARP) device enrolment is optional and not part of this: Access plus
  the tunnel is what protects the app. Add WARP posture rules in Zero Trust if you want them.
- No automatic tunnel installation, Windows service or DNS changes.
- Not tested against a real tunnel from the build machine: the gate is covered by tests with a
  stand-in key set (`server/remote.test.ts`), and the Cloudflare side needs your setup to verify.
