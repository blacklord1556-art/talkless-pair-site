/**
 * TALKLESS XMD — real session / pairing website.
 *
 * Flow (real Baileys pairing, no fake codes):
 *  1. POST /api/pair {phone} -> creates a Baileys socket in a temp auth dir,
 *     calls requestPairingCode(phone), returns {id, expiresAt} (4 min).
 *  2. User enters the 8-char code in WhatsApp > Linked Devices > Link a device
 *     > Link with phone number.
 *  3. On connection.open the pairing socket's creds.json is gzipped + base64'd
 *     and stored under a random 8-char handle as TALKLESS~<handle>.
 *     The TALKLESS~ code is also sent to the user's own WhatsApp (best effort).
 *  4. GET /session/TALKLESS~<handle> returns text/plain
 *     `TALKLESS~<base64(gzip(creds.json))>` — exactly what Prem-xmd
 *     (utils/juneDb/sessionServer.js, fetchAndRestoreSnapshot) fetches from
 *     {JUNE_SESSION_SERVER_URL}/session/{code}.
 *
 * IMPORTANT CATCH: a code from THIS server only works if the bot is told to
 * use this server — set JUNE_SESSION_SERVER_URL to this site's public URL
 * in the bot's env (e.g. Varnox Host deploy env / .env). Otherwise Prem-xmd
 * looks on Talkless's Koyeb server and the code is unknown there.
 */
'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');

const PORT = parseInt(process.env.PORT || '3000', 10);
const SESSION_TTL_HOURS = parseFloat(process.env.SESSION_TTL_HOURS || '24');
const PAIR_TTL_MINUTES = parseFloat(process.env.PAIR_TTL_MINUTES || '4');
const SESSION_TTL_MS = SESSION_TTL_HOURS * 60 * 60 * 1000;
const PAIR_TTL_MS = PAIR_TTL_MINUTES * 60 * 1000;

const ROOT = __dirname;
const SESSIONS_FILE = path.join(ROOT, 'sessions.json');
const AUTH_ROOT = path.join(ROOT, '.auth');

// ---------------------------------------------------------------- sessions ---
// sessions: Map<lowercase "talkless~xxxxxxxx", { payload, createdAt, expiresAt }>
// payload is the full `TALKLESS~<base64(gzip(creds.json))>` string the bot
// decodes. Persisted to sessions.json so a restart keeps unexpired sessions.
const sessions = new Map();

function saveSessions() {
  try {
    const obj = {};
    for (const [k, v] of sessions) obj[k] = v;
    const tmp = SESSIONS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
    fs.renameSync(tmp, SESSIONS_FILE);
  } catch (e) {
    console.error('[sessions] save failed:', e.message);
  }
}

function loadSessions() {
  try {
    if (!fs.existsSync(SESSIONS_FILE)) return;
    const obj = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    const now = Date.now();
    for (const [k, v] of Object.entries(obj)) {
      if (v && v.payload && v.expiresAt && v.expiresAt > now) sessions.set(k.toLowerCase(), v);
    }
    if (sessions.size !== Object.keys(obj).length) saveSessions();
  } catch (e) {
    console.error('[sessions] load failed (starting empty):', e.message);
  }
}

function randomCode(len) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I confusion
  let out = '';
  const bytes = crypto.randomBytes(len);
  for (let i = 0; i < len; i++) out += chars[bytes[i] % chars.length];
  return out;
}

function newSessionHandle() {
  let handle;
  do {
    handle = `TALKLESS~${randomCode(8)}`;
  } while (sessions.has(handle.toLowerCase()));
  return handle;
}

// ---------------------------------------------------------------- pairings --
// pairings: Map<id, { id, phone, code, codeExpiresAt, status,
//   sessionId, sessionExpiresAt, error, sock, authDir, reconnects, done }>
const pairings = new Map();

function cleanupPairing(p) {
  try { if (p.sock) p.sock.end(undefined); } catch (_) {}
  p.sock = null;
  if (p.authDir) {
    setTimeout(() => {
      try { fs.rmSync(p.authDir, { recursive: true, force: true }); } catch (_) {}
    }, 500);
  }
}

async function finishPairing(p) {
  if (p.done) return;
  p.done = true;
  const sock = p.sock;
  try {
    // Read creds.json (fallback: live creds object — same JSON content).
    let credsObj = null;
    const credsPath = path.join(p.authDir, 'creds.json');
    try {
      if (fs.existsSync(credsPath)) credsObj = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
    } catch (_) {}
    if (!credsObj && sock && sock.authState && sock.authState.creds) {
      credsObj = sock.authState.creds;
    }
    if (!credsObj || !credsObj.me) throw new Error('creds not available after connect');

    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(credsObj), 'utf8'));
    const payload = `TALKLESS~${gz.toString('base64')}`;
    const sessionId = newSessionHandle();
    const now = Date.now();
    const expiresAt = now + SESSION_TTL_MS;
    sessions.set(sessionId.toLowerCase(), { payload, createdAt: now, expiresAt });
    saveSessions();

    p.status = 'ready';
    p.sessionId = sessionId;
    p.sessionExpiresAt = new Date(expiresAt).toISOString();

    // Best-effort: send the session ID to the user's own WhatsApp.
    // Never fail the pairing if this send fails.
    try {
      const jid = `${p.phone}@s.whatsapp.net`;
      const text =
        `Your TALKLESS session ID:\n\n${sessionId}\n\n` +
        `Valid for ${SESSION_TTL_HOURS} hours. Keep it private — anyone with it can run a bot as your WhatsApp.`;
      await Promise.race([
        sock.sendMessage(jid, { text }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('send timeout')), 15000)),
      ]);
      console.log(`[pair ${p.id}] session sent to ${p.phone}`);
    } catch (e) {
      console.log(`[pair ${p.id}] could not DM session to user (best-effort): ${e.message}`);
    }
    console.log(`[pair ${p.id}] ready: ${sessionId}`);
  } catch (e) {
    console.error(`[pair ${p.id}] finish failed:`, e.message);
    p.status = 'failed';
    p.error = 'Could not read session credentials after connecting. Please try again.';
  } finally {
    // Close/logout the pairing socket and wipe its temp auth files.
    // The creds are already captured in `sessions`, so this is safe.
    try { if (sock) await sock.logout(); } catch (_) { try { if (sock) sock.end(undefined); } catch (_) {} }
    cleanupPairing(p);
  }
}

function describeWaError(e) {
  // Surface the real WhatsApp / Baileys reason instead of a generic message,
  // so the frontend (and Render logs) show what actually went wrong.
  const msg = String(e?.message || e || 'unknown error');
  const status = e?.output?.statusCode || e?.statusCode || null;
  const data = e?.data ? JSON.stringify(e.data).slice(0, 300) : '';
  if (/rate/i.test(msg) || /overlimit/i.test(msg) || status === 429) {
    return 'WhatsApp rate-limited this number — too many pairing attempts. Wait a few minutes and try again.';
  }
  if (/bad-request|bad request|not.?found|404/i.test(msg) || status === 404) {
    return 'WhatsApp refused this number — check it is a real WhatsApp number, in full international format (e.g. 254712345678).';
  }
  if (/connection closed|econn|eproto|timeout|timed out|408/i.test(msg) || status === 408) {
    return `WhatsApp closed the connection while creating the code (${status || msg}). Check the Render logs for the full error, then try again.`;
  }
  return `WhatsApp error: ${msg}${status ? ` (code ${status})` : ''}${data ? ` ${data}` : ''}`;
}

async function createPairSocket(p) {
  const { state, saveCreds } = await useMultiFileAuthState(p.authDir);
  if (state.creds.registered) {
    throw new Error('auth state already registered — cannot pair from it');
  }
  let version = undefined;
  try {
    const v = await fetchLatestBaileysVersion();
    version = v.version;
  } catch (_) { /* offline / version fetch failure is non-fatal */ }

  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    logger: pino({ level: 'silent' }),
    browser: ['Talkless Pair', 'Chrome', '1.0.0'],
    syncFullHistory: false,
  });
  p.sock = sock;

  sock.ev.on('creds.update', saveCreds);

  // Baileys 7: requestPairingCode sends a query over the live socket, so it
  // must only be called once the socket is ready (the `qr` event fires for
  // an unregistered device). Calling it immediately after makeWASocket races
  // the connection and fails with "Connection Closed" — the exact error seen
  // on Render. Wait for `qr`, then request the code.
  const codePromise = new Promise((resolve, reject) => {
    let requested = false;
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('WhatsApp did not respond in time (no QR / socket ready in 30s). Try again.'));
      }
    }, 30000);
    timer.unref?.();

    sock.ev.on('connection.update', async (update) => {
      const { connection, qr, lastDisconnect } = update;
      if (qr && !requested && !settled) {
        requested = true;
        try {
          const raw = await sock.requestPairingCode(p.phone);
          const code = String(raw || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
          if (code.length !== 8) throw new Error(`unexpected pairing code from WhatsApp: ${raw}`);
          p.code = code;
          p.codeExpiresAt = Date.now() + PAIR_TTL_MS;
          settled = true;
          clearTimeout(timer);
          resolve(code);
        } catch (e) {
          console.error(`[pair ${p.id}] requestPairingCode failed:`, e?.message, 'status:', e?.output?.statusCode, 'data:', e?.data);
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(e);
          }
        }
      }
      if (connection === 'open') {
        // Small delay so creds.json is flushed to disk before we read it.
        setTimeout(() => finishPairing(p), 600);
      } else if (connection === 'close') {
        if (p.done || p.status === 'ready') return;
        const err = lastDisconnect?.error;
        const statusCode = err?.output?.statusCode;
        console.error(`[pair ${p.id}] socket closed:`, err?.message, 'status:', statusCode, 'data:', err?.data);
        if (!settled && !requested) {
          settled = true;
          clearTimeout(timer);
          reject(err || new Error('WhatsApp closed the connection before the pairing code could be created.'));
          return;
        }
        if (statusCode === DisconnectReason.loggedOut || statusCode === 401 || statusCode === 403) {
          p.status = 'failed';
          p.error = 'WhatsApp logged this pairing out. Please start again.';
          cleanupPairing(p);
        }
        // Otherwise leave status pending until the 4-minute expiry prunes it;
        // the frontend polls and will show expired if the code never links.
      }
    });
  });

  await codePromise;
  return sock;
}

// Prune expired pairings + sessions every 30s.
setInterval(() => {
  const now = Date.now();
  for (const [id, p] of pairings) {
    if (p.status === 'pending' && now >= p.codeExpiresAt) {
      p.status = 'expired';
      cleanupPairing(p);
    }
    // Drop finished pairings from memory after 10 minutes.
    if ((p.status === 'ready' || p.status === 'failed' || p.status === 'expired') &&
        p.codeExpiresAt && now - p.codeExpiresAt > 10 * 60 * 1000) {
      pairings.delete(id);
    }
  }
  let changed = false;
  for (const [k, v] of sessions) {
    if (v.expiresAt <= now) { sessions.delete(k); changed = true; }
  }
  if (changed) saveSessions();
}, 30 * 1000);

// ------------------------------------------------------------------ server --
loadSessions();

const app = express();
app.use(express.json({ limit: '64kb' }));
app.use(express.static(path.join(ROOT, 'public')));

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    time: new Date().toISOString(),
    sessions: sessions.size,
    activePairings: [...pairings.values()].filter((p) => p.status === 'pending').length,
  });
});

app.post('/api/pair', async (req, res) => {
  const rawPhone = req.body && req.body.phone != null ? String(req.body.phone) : '';
  const phone = rawPhone.replace(/[\s\-()]/g, '').replace(/^\+/, '');
  if (!/^\d{10,15}$/.test(phone)) {
    return res.status(400).json({
      error: 'Invalid phone number. Enter your full international number, digits only — e.g. 254712345678 (10-15 digits).',
    });
  }

  const id = crypto.randomUUID();
  const authDir = path.join(AUTH_ROOT, id);
  fs.mkdirSync(authDir, { recursive: true });
  const p = {
    id, phone, code: null,
    codeExpiresAt: Date.now() + PAIR_TTL_MS,
    status: 'pending', sessionId: null, sessionExpiresAt: null,
    error: null, sock: null, authDir, reconnects: 0, done: false,
  };
  pairings.set(id, p);

  try {
    await createPairSocket(p);
  } catch (e) {
    console.error(`[pair ${id}] failed to start:`, e.message, 'status:', e?.output?.statusCode, 'data:', e?.data);
    p.status = 'failed';
    p.error = describeWaError(e);
    cleanupPairing(p);
    return res.status(500).json({ error: p.error });
  }

  return res.json({ id, expiresAt: new Date(p.codeExpiresAt).toISOString() });
});

app.get('/api/pair/:id/status', (req, res) => {
  const p = pairings.get(req.params.id);
  if (!p) return res.status(404).json({ error: 'Pairing not found or expired.' });
  return res.json({
    id: p.id,
    code: p.code,
    codeExpiresAt: new Date(p.codeExpiresAt).toISOString(),
    status: p.status,
    sessionExpiresAt: p.sessionExpiresAt,
    sessionId: p.sessionId,
    error: p.error,
  });
});

// The endpoint Prem-xmd calls: GET {JUNE_SESSION_SERVER_URL}/session/{code}
app.get('/session/:handle', (req, res) => {
  const handle = decodeURIComponent(req.params.handle || '').trim().toLowerCase();
  const entry = sessions.get(handle);
  if (!entry || entry.expiresAt <= Date.now()) {
    if (entry) { sessions.delete(handle); saveSessions(); }
    res.status(404).type('text/plain');
    return res.send('Session not found or expired');
  }
  res.type('text/plain');
  return res.send(entry.payload);
});

app.use((req, res) => res.status(404).type('text/plain').send('Not found'));

app.listen(PORT, () => {
  console.log(`TALKLESS pair site listening on port ${PORT}`);
  console.log(`Sessions loaded: ${sessions.size} (TTL ${SESSION_TTL_HOURS}h, pair TTL ${PAIR_TTL_MINUTES} min)`);
});
