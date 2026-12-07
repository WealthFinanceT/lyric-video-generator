# lyric-video-generator — Alphabolt

Two apps for **alphalogs.site**, in one repo. Both are Alphabolt's own:
nothing here goes through any third party's servers.

| App | Page | Backend |
| --- | --- | --- |
| Lyric video generator | `https://alphalogs.site/` (`frontend/index.html`) | `backend/` — Flask API (Railway) |
| Alphabolt Pair (WhatsApp pairing) | `https://alphalogs.site/pair.html` (`frontend/pair.html`) | `pair-backend/` — Node + Baileys service (Railway) |

## Lyric video generator

Upload a song or paste a TikTok/YouTube link, type the title and artist,
get a watermarked vertical lyric video back for download. Password-gated.
Full notes in [LYRIC-README.md](LYRIC-README.md).

## Alphabolt Pair

Alphabolt's own version of a pairing site. Anyone deploying their own copy
of the public Alphabolt WhatsApp bot opens `alphalogs.site/pair.html`,
types their number, gets a pairing code, links in WhatsApp, and receives a
one-time session ID (`ALPHABOLT~…`) to paste as `SESSION_ID` in their own
bot deployment. The server deletes everything after download or 10 minutes.
This is **not** Alphabolt's own pairing — his bot pairs on its own
dashboard and its session lives in his own MongoDB. Full notes in
[PAIRING-README.md](PAIRING-README.md).

## Layout

```
├── frontend/
│   ├── index.html          ← lyric generator page (site root)
│   └── pair.html           ← pairing page (/pair.html)
├── backend/                ← lyric Flask API (Railway root directory: backend)
│   ├── app.py
│   ├── engine.py
│   ├── requirements.txt
│   └── Dockerfile
├── pair-backend/           ← pairing Node service (Railway root directory: pair-backend)
│   ├── server.js
│   ├── lib/sessionBundle.js
│   ├── package.json
│   ├── package-lock.json
│   └── Dockerfile
├── LYRIC-README.md
└── PAIRING-README.md
```

## Deploy (needs Alphabolt's taps — nothing is deployed yet)

1. **Railway — lyric backend:** New Project → Deploy from this GitHub
   repo → root directory `backend`. Set env vars:
   - `APP_PASSWORD` = the password for the lyric page (Alphabolt picks it)
   - `GROQ_API_KEY` = same key as the WhatsApp bot
   Copy the public URL Railway gives, and set `BACKEND` to it in
   `frontend/index.html`.
2. **Railway — pairing backend:** add a second service to the same
   project (or a new project) → same repo → root directory
   `pair-backend`. No env vars required (defaults work); optionally set
   `CORS_ORIGINS` to `https://alphalogs.site`. Copy the public URL and
   set `PAIR_BACKEND` to it in `frontend/pair.html`.
3. **Vercel (Olumi Hobby):** New Project → import this repo → root
   directory `frontend` → add domain `alphalogs.site`.
4. Open alphalogs.site, enter the password, generate a test video.
   Open alphalogs.site/pair.html and check the page loads (a real
   end-to-end pairing test needs a spare number, never Alphabolt's
   live number).

## Why Railway for the backends

A pairing code needs a live WhatsApp socket held open for minutes, and
lyric rendering is CPU-heavy and long-running. Vercel serves pages and
short functions; it cannot hold those. Railway runs long-lived containers
and can. Both backends can share one Railway project.

## Cost

- Vercel (Olumi Hobby, free): the two static pages. No extra cost.
- Railway: free trial credit first, then about $5/month per service
  (lyric backend + pair backend).

## Security, plainly

- No secrets live in this repo. `APP_PASSWORD` and `GROQ_API_KEY` are
  Railway env vars only.
- The pairing service never logs phone numbers, pairing codes or session
  strings, shows the session once, then deletes it.
- The bot-side `SESSION_ID` patch is **not** in this repo — it belongs in
  the bot repo (`WealthFinanceT/alphabolt-whatsapp-bot`) after the
  Queen-Riam Phase 1 merge lands.
