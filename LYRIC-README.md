# Lyric Video Generator — Web App (Alphabolt)

The lyric video tool on **alphalogs.site**: a page where you upload a song
or paste a TikTok/YouTube link, type the title and artist, and get a
watermarked vertical lyric video back for download.

## Parts

- `frontend/index.html` — the page. Static, deploys on Vercel
  (Olumi Hobby scope, domain alphalogs.site already lives there).
- `backend/` — Flask API wrapping the lyric engine (`engine.py`, same code
  as `~/workspace/lyric-video-tool/lyric_video.py`). Deploys on Railway
  via the Dockerfile. Password-gated.

## Deploy (one time, needs Alphabolt's taps)

1. Create a GitHub repo (e.g. `lyric-video-generator`) and push this folder.
   (The Muse GitHub App cannot create repos; Alphabolt creates it once,
   then Alphabølt pushes.)
2. Railway: New Project → Deploy from GitHub repo → root directory
   `backend`. Set env vars:
   - `APP_PASSWORD` = the password for the page (Alphabolt picks it)
   - `GROQ_API_KEY` = same key as the WhatsApp bot
   Railway builds the Dockerfile. Copy the public URL it gives.
3. In `frontend/index.html`, set `BACKEND` to that Railway URL.
4. Vercel (Olumi Hobby): New Project → import the same repo → root
   directory `frontend` → add domain `alphalogs.site`.
5. Open alphalogs.site, enter the password, generate a test video.

## Notes

- Rendering is CPU-heavy: a 48-second song took ~8 minutes on the VM;
  Railway will be similar. The page polls and shows progress text.
- Groq whisper needs the transcription wav made directly from the source
  file; AAC-derived wav returned only the first word (fixed 2026-12-07).
- Railway free credit first, then ~$5/month. Groq transcription free tier.
