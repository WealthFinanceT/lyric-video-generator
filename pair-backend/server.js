#!/usr/bin/env node
/**
 * Alphabolt Pair - pairing backend for alphalogs.site/pair
 *
 * What this is, in plain words:
 *   A visitor enters their WhatsApp number on the page. This service starts
 *   a throwaway WhatsApp connection (a Baileys socket) just for them,
 *   asks WhatsApp for a pairing code, and shows it on the page. When the
 *   visitor types that code into WhatsApp, the connection links, and this
 *   service packs the login (creds + keys) into one session string
 *   ("ALPHABOLT~...") that the visitor pastes into their own bot deploy.
 *
 * What this is NOT:
 *   - It is not Alphabolt's own bot. Alphabolt's bot pairs on its own
 *     dashboard on his own machine. This service only pairs numbers for
 *     people deploying their own copy of the open-source bot.
 *   - It never keeps a session. The login lives in a temp folder that is
 *     deleted the moment the session string is downloaded once, or after
 *     10 minutes, whichever comes first.
 *   - It never logs phone numbers, pairing codes or session strings.
 *
 * Endpoints:
 *   GET  /health                      -> {"ok": true}
 *   POST /api/pair/request { phone }  -> { id, code, token, expiresInSec }
 *   GET  /api/pair/status/:id        -> { status, code?, qr?, expiresInSec }
 *   GET  /api/pair/session/:id?token=... -> { sessionId } (once only, then gone)
 *
 * Env:
 *   PORT            (default 3000; Railway sets it)
 *   CORS_ORIGINS    comma list, default "https://alphalogs.site,http://localhost:3000"
 *   MAX_SESSIONS    max simultaneous pairing attempts (default 5)
 *   SESSION_TTL_MIN pairing window in minutes (default 10)
 *   RATE_PER_HOUR   pairing requests per IP per hour (default 5)
 */

import express from "express";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
} from "baileys";
import { HttpsProxyAgent } from "https-proxy-agent";
import QRCode from "qrcode";
import P from "pino";
import {
  buildSessionId,
  decodeSessionId,
  validateSessionBundle,
  isValidSessionIdString,
} from "./lib/sessionBundle.js";

const logger = P({ level: process.env.LOG_LEVEL || "info" });
const log = (msg, extra = {}) => logger.info({ ...extra }, msg);

const PORT = Number(process.env.PORT || 3000);
const MAX_SESSIONS = Number(process.env.MAX_SESSIONS || 5);
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MIN || 10) * 60 * 1000;
const RATE_PER_HOUR = Number(process.env.RATE_PER_HOUR || 5);
const CORS_ORIGINS = (process.env.CORS_ORIGINS ||
  "https://lyric-video-generator-frontend.vercel.app,https://alphabolt-whatsapp-bot.vercel.app,https://alphalogs.site,http://localhost:3000")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// WhatsApp has rejected stale builds before (405). Never go below this.
const FALLBACK_WA_VERSION = [2, 3000, 1056491763];

// Plain-English messages for Baileys close codes. Every message says what
// happened and what the deployer should do next. The page shows this text,
// never a bare code. Unknown codes fall back to the generic drop message.
const CLOSE_CODE_MESSAGES = {
  401: "WhatsApp refused this pairing. Request a fresh code and try again.",
  403: "WhatsApp blocked this pairing attempt. Wait a few minutes, then request a fresh code.",
  405: "WhatsApp rejected this connection because the app version is out of date. Try again, the server fetches the current version each time.",
  408: "WhatsApp took too long to respond. Check your connection, then request a fresh code.",
  411: "WhatsApp closed the connection because the request was incomplete. Request a fresh code and try again.",
  428: "The connection to WhatsApp dropped before linking. Try again, the server fetches the current version each time.",
  440: "Your WhatsApp session expired before linking. Request a fresh code and try again.",
  500: "WhatsApp had a server error. Wait a moment, then request a fresh code.",
  503: "WhatsApp is temporarily unavailable. Wait a few minutes, then request a fresh code.",
  515: "WhatsApp needs a moment to restart the connection. Wait a few seconds, then request a fresh code.",
};

function closeCodeMessage(statusCode) {
  return (
    CLOSE_CODE_MESSAGES[Number(statusCode)] ||
    "Connection to WhatsApp dropped. Request a fresh code."
  );
}

/** Pull a Baileys/Boom status code out of an error, if it carries one. */
function errorStatusCode(err) {
  return (
    err?.output?.statusCode ??
    err?.statusCode ??
    err?.data?.statusCode ??
    null
  );
}

// WhatsApp drops the socket with status 428 about a second after connect
// when the web client version is stale (seen 2026-12-07: code issued, then
// "closed before linking (status 428)" one second later). The version the
// Baileys release bundles trails the live one, and the fetch helpers never
// throw on failure, they quietly return the stale bundled number. So fetch
// the live version WhatsApp Web itself serves on every connect, take the
// newest of every candidate, and log which one was chosen so a future
// drop is diagnosable instead of silent.
async function resolveWaVersion() {
  const withTimeout = (p, ms) =>
    Promise.race([
      p.catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve(null), ms)),
    ]);
  const candidates = [
    { version: FALLBACK_WA_VERSION, source: "hardcoded fallback" },
  ];
  const live = await withTimeout(fetchLatestWaWebVersion(), 20000);
  if (live?.version) {
    candidates.push({ version: live.version, source: "web.whatsapp.com live" });
  }
  const repo = await withTimeout(fetchLatestBaileysVersion(), 10000);
  if (repo?.version) {
    candidates.push({ version: repo.version, source: "baileys repo" });
  }
  candidates.sort((a, b) => b.version[2] - a.version[2]);
  const best = candidates[0];
  log(`using WhatsApp Web version ${best.version.join(".")} (${best.source})`);
  return best.version;
}

// ── In-memory state. Nothing here is persisted to disk except the temp
//    auth folder for a live pairing attempt, which is deleted on finish. ──
const sessions = new Map(); // id -> session record
const rateLimits = new Map(); // ip -> [timestamps]

const app = express();
// Render terminates TLS at its own proxy, so without this req.ip is the
// proxy address and the per-IP rate limit below is shared by all visitors.
app.set("trust proxy", 1);
app.use(express.json({ limit: "10kb" }));

// CORS: only the pair page (and localhost for testing) may call this API.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && CORS_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.get("/health", (_req, res) => res.json({ ok: true }));

// ── Helpers ────────────────────────────────────────────────────────────────

const newId = () => randomBytes(12).toString("hex");
const newToken = () => randomBytes(24).toString("hex");

function rateLimited(ip) {
  const now = Date.now();
  const hits = (rateLimits.get(ip) || []).filter((t) => now - t < 60 * 60 * 1000);
  if (hits.length >= RATE_PER_HOUR) return true;
  hits.push(now);
  rateLimits.set(ip, hits);
  return false;
}

function activeCount() {
  let n = 0;
  for (const s of sessions.values()) if (s.status === "waiting") n++;
  return n;
}

async function destroySession(s, reason) {
  if (s.destroyed) return;
  s.destroyed = true;
  try {
    s.sock?.ev?.removeAllListeners();
  } catch {}
  try {
    if (s.sock?.end) await s.sock.end();
    else s.sock?.ws?.close();
  } catch {}
  if (s.authDir) {
    await fs.rm(s.authDir, { recursive: true, force: true }).catch(() => {});
  }
  sessions.delete(s.id);
  log(`session ${s.id} destroyed (${reason})`);
}

async function startPairingSocket(s) {
  const { state, saveCreds } = await useMultiFileAuthState(s.authDir);

  const version = await resolveWaVersion();

  // Route through the egress proxy when one is configured (VM / sandbox).
  // On Railway there is no proxy env, so this is skipped and it connects direct.
  const proxyUrl = process.env.https_proxy || process.env.HTTPS_PROXY;
  const proxyAgent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;

  const sock = makeWASocket({
    version,
    ...(proxyAgent ? { agent: proxyAgent, fetchAgent: proxyAgent } : {}),
    logger: P({ level: "silent" }),
    auth: state,
    printQRInTerminal: false,
    browser: ["Alphabolt Pair", "Chrome", "1.0"],
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 90000,
  });
  s.sock = sock;

  // Baileys rule: only ask for a pairing code AFTER the first QR update.
  // Asking mid-handshake gets a code issued and then WhatsApp closes the
  // half-established session with 401 (seen 2026-12-07: code issued, 401
  // four seconds later). Resolves on the first QR, or on close so a dead
  // socket never hangs the request.
  let firstQrDone = false;
  let resolveFirstQr;
  s.firstQr = new Promise((resolve) => { resolveFirstQr = resolve; });
  s._resolveFirstQr = () => {
    if (firstQrDone) return;
    firstQrDone = true;
    resolveFirstQr();
  };

  sock.ev.on("creds.update", () => saveCreds().catch(() => {}));

  sock.ev.on("connection.update", async (update) => {
    try {
      if (update.qr && s.status === "waiting") {
        s.qrDataUrl = await QRCode.toDataURL(update.qr).catch(() => null);
        s._resolveFirstQr?.();
      }
      if (update.connection === "open") {
        // Linked. Pack the session, then close the socket - the visitor's
        // own bot will use this session from now on. Validate the built
        // bundle before it is ever handed out: a bad bundle is reported
        // as a plain error, never handed out and never logged.
        const built = await buildSessionId(s.authDir);
        let bundleOk = false;
        try {
          bundleOk = validateSessionBundle(decodeSessionId(built)).ok;
        } catch {
          bundleOk = false;
        }
        if (!bundleOk) {
          s.status = "error";
          s.error =
            "Linking worked, but the session could not be saved. Request a fresh code and pair again.";
          log(`session ${s.id} linked but session bundle failed validation`);
          setTimeout(() => destroySession(s, "invalid session bundle"), 60 * 1000);
          try {
            if (sock.end) await sock.end();
            else sock.ws?.close();
          } catch {}
          return;
        }
        s.sessionId = built;
        s.status = "linked";
        // Fresh 10 minutes from the link, not from the request: linking
        // at minute 9 used to leave about 1 minute to copy the session.
        s.expiresAt = Date.now() + SESSION_TTL_MS;
        s.code = null;
        s.qrDataUrl = null;
        log(`session ${s.id} linked`);
        try {
          if (sock.end) await sock.end();
          else sock.ws?.close();
        } catch {}
      }
      if (update.connection === "close") {
        s._resolveFirstQr?.();
        const statusCode = update.lastDisconnect?.error?.output?.statusCode;
        if (s.status === "waiting") {
          // Keep the record for a minute so the page can show the reason,
          // then wipe it.
          s.status = "error";
          s.error = closeCodeMessage(statusCode);
          log(`session ${s.id} closed before linking (status ${statusCode})`);
          setTimeout(() => destroySession(s, "closed before linking"), 60 * 1000);
        }
      }
    } catch (err) {
      log(`session ${s.id} update error: ${err.message}`);
    }
  });
}

// ── Routes ─────────────────────────────────────────────────────────────────

app.post("/api/pair/request", async (req, res) => {
  const ip = req.ip || req.socket?.remoteAddress || "unknown";
  if (rateLimited(ip)) {
    return res
      .status(429)
      .json({ error: "Too many pairing requests. Try again in an hour." });
  }
  if (activeCount() >= MAX_SESSIONS) {
    return res
      .status(429)
      .json({ error: "Pairing is busy right now. Try again in a few minutes." });
  }

  const clean = String(req.body?.phone || "").replace(/\D/g, "");
  if (clean.length < 7 || clean.length > 15) {
    return res.status(400).json({
      error: "Enter a valid WhatsApp number with country code, digits only.",
    });
  }

  const s = {
    id: newId(),
    token: newToken(),
    status: "waiting",
    code: null,
    qrDataUrl: null,
    sessionId: null,
    downloaded: false,
    error: null,
    sock: null,
    authDir: null,
    createdAt: Date.now(),
    expiresAt: Date.now() + SESSION_TTL_MS,
    destroyed: false,
  };

  try {
    s.authDir = await fs.mkdtemp(path.join(os.tmpdir(), "alphabolt-pair-"));
    await startPairingSocket(s);
    // Wait for the handshake to finish (first QR) before asking WhatsApp
    // for a code. Asking earlier gets a code issued and then a 401 close.
    // 20s cap so a stuck socket never hangs the request; the retry loop
    // below still covers a refused first attempt.
    await Promise.race([
      s.firstQr,
      new Promise((r) => setTimeout(r, 20000)),
    ]);
    // The socket is brand new and unregistered, so this asks WhatsApp for
    // an 8-character code for this number.
    let code = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        code = await s.sock.requestPairingCode(clean);
        break;
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    if (!code) throw lastErr || new Error("could not request pairing code");
    s.code = code;
    sessions.set(s.id, s);
    log(`session ${s.id} code issued`);
    return res.json({
      id: s.id,
      code,
      token: s.token,
      expiresInSec: Math.round(SESSION_TTL_MS / 1000),
    });
  } catch (err) {
    await destroySession(s, "request failed");
    log(`pair request failed: ${err?.message || err}`);
    const code = errorStatusCode(err);
    return res.status(500).json({
      error:
        code && CLOSE_CODE_MESSAGES[Number(code)]
          ? closeCodeMessage(code)
          : "Could not reach WhatsApp to make a code. Try again in a moment.",
    });
  }
});

app.get("/api/pair/status/:id", (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: "Unknown or expired pairing." });
  const out = {
    status: s.status,
    expiresInSec: Math.max(0, Math.round((s.expiresAt - Date.now()) / 1000)),
  };
  if (s.status === "waiting") {
    out.code = s.code;
    if (s.qrDataUrl) out.qr = s.qrDataUrl;
  }
  if (s.status === "error") out.error = s.error;
  return res.json(out);
});

app.get("/api/pair/session/:id", async (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: "Unknown or expired pairing." });
  if (req.query.token !== s.token) {
    return res.status(403).json({ error: "Wrong token." });
  }
  if (s.status !== "linked" || !s.sessionId) {
    return res.status(409).json({ error: "Not linked yet." });
  }
  if (!isValidSessionIdString(s.sessionId)) {
    // Validate again right before handing it out. Never return or log
    // the session value itself; just report a plain error and wipe it.
    log(`session ${s.id} failed validation before download`);
    await destroySession(s, "invalid session bundle");
    return res.status(500).json({
      error: "Session could not be verified. Pair again for a fresh session ID.",
    });
  }
  if (s.downloaded) {
    return res.status(410).json({ error: "Session already downloaded once." });
  }
  // One-time download. Hand it over, then wipe everything server-side.
  const sessionId = s.sessionId;
  s.downloaded = true;
  await destroySession(s, "session downloaded");
  return res.json({ sessionId });
});

// ── Expiry sweep: nothing lingers past its window. ──────────────────────────
setInterval(() => {
  const now = Date.now();
  for (const s of [...sessions.values()]) {
    if (now > s.expiresAt) destroySession(s, "expired").catch(() => {});
  }
  // Trim rate-limit memory.
  for (const [ip, hits] of rateLimits) {
    const fresh = hits.filter((t) => now - t < 60 * 60 * 1000);
    if (fresh.length) rateLimits.set(ip, fresh);
    else rateLimits.delete(ip);
  }
}, 60 * 1000);

app.listen(PORT, "0.0.0.0", () => {
  log(`Alphabolt Pair backend listening on :${PORT}`);
});
