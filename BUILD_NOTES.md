# TALKLESS Pair Site — Build Notes

Built 2026-12-16 for blacklorddev. Project: `~/workspace/talkless-pair-site/`

## What was built

Real Baileys pairing site (Node.js + Express + `@whiskeysockets/baileys`), **not**
a fake code generator. Baileys is `^7.2.0` (installed 7.2.3), matching
Prem-xmd (`@whiskeysockets/baileys ^7.2.0`, `talkless-xmd@4.0.0`) — updated
2026-12-16 at the user's word, after the first build used 6.7.x. Re-tested
after the upgrade: server starts, `/health` 200, bad phones rejected,
session round-trip decodes exactly like Prem-xmd expects.

- `server.js` — Express server
  - `GET /health`
  - `POST /api/pair {phone}` — digits-only international number (10–15 digits),
    creates a Baileys socket in a temp dir per pairing id, `requestPairingCode`,
    returns `{id, expiresAt}` (4 min). One reconnect attempt on a transient drop.
  - `GET /api/pair/:id/status` — `{code, codeExpiresAt, status: pending|ready|failed|expired, sessionExpiresAt, sessionId}`
  - On `connection.open`: reads `creds.json` (fallback: live creds object),
    gzip + base64, stores under a random 8-char handle as `TALKLESS~<handle>`
    (24h), tries to DM the code to the user's own WhatsApp (best effort),
    then logs the pairing socket out and deletes its temp auth dir.
  - `GET /session/:handle` — case-insensitive lookup, returns `text/plain`
    `TALKLESS~<base64(gzip(creds.json))>` or 404. This is the endpoint
    Prem-xmd (`utils/juneDb/sessionServer.js`, `fetchAndRestoreSnapshot`) calls.
  - Sessions in memory + `sessions.json` on disk (restart-safe); expired
    sessions/pairings pruned every 30s. `PORT` (default 3000),
    `SESSION_TTL_HOURS` (default 24), `PAIR_TTL_MINUTES` (default 4).
- `public/index.html` — single-page pair site, dark navy `#071030`, gold
  `#ffd58c` / cyan `#38d0ff`, mobile-friendly. Country selector (Kenya +254
  default), phone input, 8-char pairing code with 4-minute countdown, WhatsApp
  link steps, success box with copyable `TALKLESS~` session ID + 24h countdown,
  keep-it-private warning, and the `JUNE_SESSION_SERVER_URL` catch explained.
- `package.json` (express, @whiskeysockets/baileys, pino), `package-lock.json`,
  `.env.example`, `Dockerfile`, `.gitignore` (node_modules, sessions.json,
  .auth, .env), `README.md` (run/deploy/test instructions + the
  `JUNE_SESSION_SERVER_URL` note).

## Verified checks (2026-12-16, server left stopped)

- `npm install` — OK, 151 packages.
- Server starts clean, no errors: `TALKLESS pair site listening on port 3000`.
- `GET /health` → 200 `{"status":"ok",...,"sessions":0,"activePairings":0}`
- `GET /` → 200, 12,267 bytes (pair page).
- `POST /api/pair {"phone":"abc"}` → 400, no crash. Same for `"123"` (too short).
- `GET /session/TALKLESS~BADCODE12` → 404 `Session not found or expired`.
- `GET /api/pair/nope/status` → 404.
- Round-trip test: seeded a test session in `sessions.json`, restarted —
  server loaded it (`Sessions loaded: 1`), `GET /session/TALKLESS~TESTABCD`
  (mixed case) returned the payload, and decoding it exactly like Prem-xmd
  does (`cut -d'~' -f2 | base64 -d | gunzip`) gave back the creds JSON.
  Test session deleted afterwards; `sessions.json` and `.auth/` removed.
- `node --check server.js` — OK. No server left running.

Not tested (deliberately): a real WhatsApp pairing — there is no test number.
The first real pairing should be done by the user with his own number after deploy.

## Fix 2026-12-16 13:35 EAT — pairing failed on Render
- User's Render site showed "Could not reach WhatsApp to create a pairing
  code" for +254184768478. Root cause found in code: `requestPairingCode`
  was called immediately after `makeWASocket`, racing the socket — in
  Baileys 7 it sends a query over the live socket, so it fails with
  "Connection Closed" if the socket isn't ready yet. Fix: wait for the
  `qr` event in `connection.update` (the signal an unregistered device is
  ready), then request the code; fail fast (30s timeout) with the real
  WhatsApp error instead of the generic message, and log the full
  disconnect error server-side (`describeWaError`).
- Also widened the country select (132px -> 172px) — it was truncating
  "Kenya +254" to "Kenya +2" on mobile.
- Note: pairing cannot be tested from this VM — its egress proxy breaks
  the Baileys WebSocket TLS handshake (EPROTO, wrong version number),
  so local tests always fail with 408. Render has direct internet, so
  the real test is on Render after redeploy.

## What is still needed to go live

1. **Deploy host + public URL** — any Node host or Docker (`docker build -t talkless-pair-site .`, see README). Needs a public HTTPS URL.
2. **In the bot, set `JUNE_SESSION_SERVER_URL` to that public URL** (no trailing
   slash) — in Varnox Host, the bot deploy env / `.env`. Without this, Prem-xmd
   looks on Talkless's Koyeb server and a code from this site is unknown there.
3. **Deploy the bot with `SESSION_ID=TALKLESS~<the 8-char code from this site>`**
   and test that it connects. The code is only valid for 24h from pairing.
