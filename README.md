# TALKLESS XMD — Session / Pair Website

A real pairing website for the **Prem-xmd** bot (`github.com/talkless-tech/Prem-xmd`).
It does real WhatsApp pairing with Baileys — it does **not** invent a fake
`TALKLESS~` code. A fake code has no WhatsApp credentials behind it and the
bot will fail to connect.

It uses the same Baileys as Prem-xmd itself: `@whiskeysockets/baileys`
`^7.2.0` (Prem-xmd `package.json`, `talkless-xmd@4.0.0`), so the session
credentials it creates are in the format Prem-xmd expects.

## How it works

1. User enters their WhatsApp number → `POST /api/pair {phone}`
2. The server creates a Baileys socket in a temp auth dir and calls
   `requestPairingCode(phone)`. The user enters the 8-char code in
   WhatsApp → Linked Devices → Link a device → Link with phone number.
3. On `connection.open`, the pairing socket's `creds.json` is gzipped +
   base64'd and stored under a random 8-char handle as
   `TALKLESS~<handle>`, valid 24h. The code is also sent to the user's own
   WhatsApp (best effort). The pairing socket is then logged out and its
   temp auth files deleted.
4. The bot fetches the real credentials from this server:
   `GET {JUNE_SESSION_SERVER_URL}/session/TALKLESS~<handle>` returns
   `text/plain` `TALKLESS~<base64(gzip(creds.json))>` — exactly what
   Prem-xmd's `utils/juneDb/sessionServer.js` (`fetchAndRestoreSnapshot`)
   expects. It slices after the first `~`, base64-decodes, gunzips,
   JSON-parses `creds.json` and restores it into SQLite.

Sessions are kept in memory + `sessions.json` on disk, so a restart keeps
unexpired sessions. Expired sessions and pairing attempts are pruned.

## Endpoints

| Method | Path | Description |
|---|---|---|
| `GET` | `/` | Pair website |
| `GET` | `/health` | `{status:"ok", sessions, activePairings}` |
| `POST` | `/api/pair` | `{phone}` (digits-only international, 10–15 digits) → `{id, expiresAt}` (4 min) |
| `GET` | `/api/pair/:id/status` | `{code, codeExpiresAt, status: pending\|ready\|failed\|expired, sessionExpiresAt, sessionId}` |
| `GET` | `/session/:handle` | `text/plain TALKLESS~<base64(gzip(creds.json))>` or 404 |

## Run locally

```bash
npm install
npm start
# open http://localhost:3000
```

Optional env (see `.env.example`):

```bash
PORT=3000
SESSION_TTL_HOURS=24   # how long a TALKLESS~ code stays fetchable
PAIR_TTL_MINUTES=4     # how long a pairing code stays valid
```

## Deploy

Any Node host works (VPS, Render, Railway, Fly.io, InstaBox, Docker…).
It needs a public HTTPS URL — WhatsApp pairing itself works over plain
HTTP locally, but the bot and users should reach it over HTTPS in production.

### Docker

```bash
docker build -t talkless-pair-site .
docker run -d -p 3000:3000 -v talkless-data:/app -e PORT=3000 talkless-pair-site
```

Note: `sessions.json` lives in the working dir. Mount a volume (as above)
if you want sessions to survive container recreation. No secrets are baked
into the image.

## ⚠ The important catch — `JUNE_SESSION_SERVER_URL`

A code from **this** server only works if the bot is told to use **this**
server. By default Prem-xmd fetches the session from Talkless's own server
(`https://burning-lorena-eminentbo-ede53cc1.koyeb.app`), where a code
created here is unknown.

In the bot's environment — in Varnox Host, the bot deploy env / `.env` — set:

```
JUNE_SESSION_SERVER_URL=https://YOUR-PAIR-SITE-URL
SESSION_ID=TALKLESS~XXXXXXXX
```

`YOUR-PAIR-SITE-URL` is this site's public URL, no trailing slash.

## Test the /session endpoint

Without a real pairing you can only check the not-found path:

```bash
curl -i http://localhost:3000/health
curl -i http://localhost:3000/session/TALKLESS~BADCODE12
# -> 404  Session not found or expired
```

After a real pairing, the session ID shown on the site is the handle:

```bash
curl https://YOUR-PAIR-SITE-URL/session/TALKLESS~XXXXXXXX
# -> TALKLESS~H4sIAAAAAAAAA...   (base64 gzip of creds.json)
```

Verify the payload decodes (do this only with your own session — it is
your WhatsApp login):

```bash
curl -s https://YOUR-PAIR-SITE-URL/session/TALKLESS~XXXXXXXX \
  | cut -d'~' -f2 | base64 -d | gunzip | head -c 200
# -> {"noiseKey":...,"signedIdentityKey":...,"me":{...}}
```

## Security notes

- A `TALKLESS~` code is a live WhatsApp login for 24h. Keep it private.
  The site warns the user about this, and sessions expire after 24h.
- No phone numbers or session data are committed to the repo
  (`.gitignore` covers `node_modules/`, `sessions.json`, `.auth/`, `.env`).
- The pairing socket is logged out and its temp auth dir deleted as soon
  as the session is captured, so the pair server holds only the gzipped
  creds blob, not a live WhatsApp connection.
