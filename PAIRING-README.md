# Alphabolt Pair — your own WhatsApp pairing page on alphalogs.site

Your own version of Kango Pair, but yours: a page on **alphalogs.site/pair**
where anyone deploying their own copy of the Alphabolt WhatsApp bot can
link their number and get their session ID. Nothing goes through
pair.officialkango.online or any other third party.

## In plain words

1. A visitor opens **alphalogs.site/pair** and types their WhatsApp number.
2. The pairing backend (a small service on Railway) starts a throwaway
   WhatsApp connection just for them and asks WhatsApp for a pairing code.
3. The visitor types the code into WhatsApp (Settings → Linked Devices →
   Link a Device → Link with phone number instead). A QR code is offered
   as an alternative.
4. Once linked, the backend packs the login into one session string
   (`ALPHABOLT~...`) and shows it **once**. The visitor copies it, pastes
   it as `SESSION_ID` in their own bot deployment, and the bot connects
   as their number.
5. The server then deletes everything: the temp login folder, the session
   string, the whole pairing record. After 10 minutes it deletes it
   anyway, linked or not.

## What this is not

- **Not Alphabolt's own pairing.** Alphabolt's bot pairs on its own
  dashboard on his own machine, and its session lives in his own MongoDB.
  This page is for *other people* deploying their own copy of the public
  bot. His number never goes through this service.
- **Not a stored session.** There is no database of sessions here. A
  pairing lives only in memory and one temp folder, and both are wiped
  on download or expiry.
- **Not Queen-Riam's flow.** No `RIAM~` / `Queen~` values, no MEGA links,
  no author server. The session string format is Alphabolt's own
  (`ALPHABOLT~...`), and the bot side that reads it is a small patch in
  `bot-integration/` (see below).

## Files

```
alphabolt-pair-site/
├── README.md                      ← this file
├── frontend/
│   └── pair.html                  ← the page. Drop into lyric-video-web/frontend/
│                                    → served as https://alphalogs.site/pair.html
├── pair-backend/
│   ├── server.js                  ← Express + Baileys pairing service
│   ├── lib/sessionBundle.js       ← packs a temp auth folder into ALPHABOLT~…
│   ├── package.json               ← deps: baileys 7.0.0-rc14 (same as the bot),
│   │                                express, qrcode, https-proxy-agent, pino
│   ├── package-lock.json
│   ├── Dockerfile                 ← node:20-slim, Railway builds it
│   └── .env.example               ← PORT, CORS_ORIGINS, MAX_SESSIONS,
│                                    SESSION_TTL_MIN, RATE_PER_HOUR
└── bot-integration/
    ├── session-id-import.patch    ← lets the bot boot from SESSION_ID env
    └── SESSION_ID-IMPORT.md       ← how to apply it + deployer instructions
```

## How it shares alphalogs.site with the lyric video app

The lyric video app already plans to live at the root of alphalogs.site
(`frontend/index.html` → Vercel, root directory `frontend`). The pairing
page is one more static file in that same folder:

- `https://alphalogs.site/` → lyric video generator (unchanged)
- `https://alphalogs.site/pair.html` → pairing page (new)

No clash: different files, different paths, same Vercel project. The two
backends are separate Railway services (Python lyric backend + Node pair
backend) and can live in the same Railway project.

Optional, one line: add a "Pair your WhatsApp" link on the lyric page
pointing at `/pair.html`. Not done here — that file belongs to the lyric
app, so it is Alphabolt's call when the repo is assembled.

## Architecture

```
Visitor's browser ──► alphalogs.site/pair.html (Vercel, static)
        │  POST /api/pair/request { phone }
        ▼
Pair backend (Railway, Node 20)
        │  starts an ephemeral Baileys socket (temp auth folder)
        │  sock.requestPairingCode(phone) ──► WhatsApp
        │  visitor types code in WhatsApp ──► socket links
        │  packs creds+keys → ALPHABOLT~… (one-time download)
        ▼
Visitor pastes SESSION_ID into their own bot deploy (Railway/Heroku/VPS)
        │  bot patch decodes it into MongoDB AuthState on first boot
        ▼
Their bot runs as their number. Session lives in their own database.
```

Why the backend cannot live on Vercel: a pairing code needs a live
Baileys socket holding a WhatsApp connection open for minutes. Vercel
serves static pages and short functions; it cannot hold that socket.
Railway (a long-running container) can — same as the lyric backend.

## Deploy (needs Alphabolt's taps — nothing is deployed yet)

Assumes the `lyric-video-generator` repo exists (step 1 of the lyric app).
If it does not exist yet, create it first, then do both apps together.

1. **Put the files in the repo.** Copy `frontend/pair.html` into the
   repo's `frontend/` folder (next to the lyric `index.html`), and copy
   `pair-backend/` into the repo root. Push.
2. **Railway:** New Project (or add a service to the lyric project) →
   Deploy from GitHub repo → root directory `pair-backend`. No env vars
   are required (defaults work); optionally set `CORS_ORIGINS` to
   `https://alphalogs.site`. Copy the public URL Railway gives.
3. **In `frontend/pair.html`**, set `PAIR_BACKEND` to that Railway URL.
4. **Vercel (Olumi Hobby):** the lyric project already attaches
   `alphalogs.site`; redeploy it (or it redeploys on push) and
   `https://alphalogs.site/pair.html` goes live with the rest.
5. **Bot patch (separate, after Phase 1 of the Queen-Riam merge lands):**
   apply `bot-integration/session-id-import.patch` to the bot repo so
   deployers' bots accept `SESSION_ID`. See `SESSION_ID-IMPORT.md`.
   Without it, the page still makes codes, but a deployer would have no
   `SESSION_ID` to paste — they would pair on their own dashboard instead.

## Cost

- Vercel (Olumi Hobby, free): the page is one static file in the existing
  project. No extra cost.
- Railway: free trial credit first, then about **$5/month** for the pair
  service (same ballpark as the lyric backend). It idles most of the time;
  a pairing attempt only uses CPU for a few minutes.
- No other accounts, keys or paid services needed.

## Security, plainly

- The session string is shown **once** and the server deletes its copy
  immediately after. If the visitor loses it, they pair again.
- Phone numbers, pairing codes and session strings are **never logged**.
  Logs carry only a random session id and status changes.
- The API only answers the pair page: CORS allows `alphalogs.site`
  (and localhost for testing). Any other site calling it gets no data.
- Rate limits: 5 pairing requests per IP per hour, max 5 simultaneous
  pairings, 10-minute expiry on every attempt.
- The temp login folder lives under the OS temp dir and is wiped on
  download, error, or expiry — whichever comes first.
- The bot-side patch **never overwrites an existing session**: if a bot
  already has creds in MongoDB, `SESSION_ID` is ignored.
- What is still true and must be told to visitors on the page (it is):
  anyone holding a session ID can act as that WhatsApp number, so never
  share it — the page says so twice.

## Tested locally (2026-12-07)

- `node --check` on `server.js` and `lib/sessionBundle.js`: pass.
- Session bundle round-trip with a fabricated auth folder (creds + 3 key
  files, one non-JSON file ignored): `ALPHABOLT~…` builds, decodes back
  to the same creds and keys. Missing creds throws as designed.
- Server booted locally: `/health` → `{"ok": true}`; bad/missing/short
  phone → 400 with a plain message; unknown status/session ids → 404;
  unlisted CORS origin gets no `Access-Control-Allow-Origin` header.
- `pair.html` served locally → HTTP 200; inline script passes
  `node --check`; placeholder `PAIR_BACKEND` present; no reference to
  any third-party pairing site.
- Bot patch: `git apply --check` clean against the real `core/auth.js`,
  applies cleanly, and the patched file bundles with `bun build`.

## NOT verified (needs a real run, said plainly)

- **End-to-end pairing code from WhatsApp.** That needs a real phone
  number typing a real code. It was deliberately not tested: no test
  number was available, and Alphabolt's own live number must never go
  through a test service. First live check should be a spare number or a
  deployer's own number, watching the Railway logs.
- **Docker build.** Docker is not available in this VM. The Dockerfile
  mirrors the lyric backend's shape and Railway builds it; if it fails
  there, the fix is in the Railway build log.
- **The Vercel/Railway deploys themselves.** They need Alphabolt's taps
  (see Deploy above). Nothing was created, attached or deployed.
