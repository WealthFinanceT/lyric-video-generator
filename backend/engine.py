#!/usr/bin/env python3
"""Lyric Video Generator (Alphabolt).

Turns a song into a watermarked vertical lyric video in the dark
Google-lyrics-page style: gold pill highlight moves line by line in
time with the singing, slow zoom + slight tilt, @alphabolt_ watermark.

Usage:
  python3 lyric_video.py --audio song.mp3 --title "Song Title" --artist "Artist"
  python3 lyric_video.py --url "https://vt.tiktok.com/..." --title "Song" --artist "Artist"
  python3 lyric_video.py --audio song.mp3 --title "Song" --artist "Artist" --out out.mp4

Options:
  --audio FILE       Audio or video file to use as the song.
  --url URL          Download audio from a link (TikTok/YouTube/...) via yt-dlp.
  --title TEXT       Song title shown in the header (required).
  --artist TEXT      Artist name shown under the title (required).
  --out FILE         Output mp4 path (default: <title>-lyric-video-alphabolt.mp4).
  --watermark TEXT   Watermark text (default: @alphabolt_).
  --start SECONDS    Trim: start the clip at this second (default 0).
  --duration SECONDS Trim: clip length in seconds (default: full song, max 90).
  --lines FILE       Optional JSON of manual lines [{"start": 0.0, "text": "..."}]
                     to skip transcription and use exact lyrics/timings.
  --keep-frames      Keep the rendered frame folder after muxing.

Transcription uses Groq whisper-large-v3 with word timestamps. The key is
read from the GROQ_API_KEY environment variable, or from the WhatsApp bot
.env at ~/workspace/whatsapp-bot-multidevice/.env. The key is never printed.

Words are always rendered as single text layers (never letter-by-letter).
"""

import argparse
import json
import math
import os
import subprocess
import sys
import tempfile

from PIL import Image, ImageDraw, ImageFont, ImageFilter

W, H = 1080, 1920
FPS = 30

FB = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
FR = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
F_TITLE = ImageFont.truetype(FB, 72)
F_SUB = ImageFont.truetype(FR, 34)
F_TAB = ImageFont.truetype(FR, 27)
F_TAB_B = ImageFont.truetype(FB, 27)
F_LYR = ImageFont.truetype(FR, 36)
F_LYR_B = ImageFont.truetype(FB, 36)
F_WM = ImageFont.truetype(FB, 40)
F_WM_S = ImageFont.truetype(FR, 28)

LYR_X = 72
LYR_Y0 = 470
LINE_H = 62
GAP_H = 40
MAX_LINE_CHARS = 44
MAX_LINE_WORDS = 8
LINE_GAP_S = 0.7
STANZA_GAP_S = 2.2


def run(cmd, **kw):
    print("+", " ".join(str(c) for c in cmd[:6]), "...", flush=True)
    return subprocess.run(cmd, check=True, **kw)


def get_groq_key():
    key = os.environ.get("GROQ_API_KEY", "").strip()
    if key:
        return key
    env_path = os.path.expanduser("~/workspace/whatsapp-bot-multidevice/.env")
    if os.path.exists(env_path):
        for line in open(env_path):
            if line.startswith("GROQ_API_KEY="):
                return line.strip().split("=", 1)[1].strip().strip('"').strip("'")
    return ""


def download_audio(url, workdir):
    out = os.path.join(workdir, "source.%(ext)s")
    yt = os.path.expanduser("~/workspace/ytvenv/bin/yt-dlp")
    if not os.path.exists(yt):
        yt = "yt-dlp"
    run([yt, "-f", "bestaudio/best", "-o", out, url])
    for f in sorted(os.listdir(workdir)):
        if f.startswith("source."):
            return os.path.join(workdir, f)
    raise SystemExit("download produced no file")


def prepare_audio(src, workdir, start, duration):
    """Return (mux_audio, transcribe_wav, duration_seconds)."""
    mux = os.path.join(workdir, "mux.m4a")
    wav = os.path.join(workdir, "transcribe.wav")
    trim = []
    if start:
        trim += ["-ss", str(start)]
    if duration:
        trim += ["-t", str(duration)]
    run(["ffmpeg", "-y", *trim, "-i", src, "-vn", "-c:a", "aac", "-b:a", "160k", mux],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    # Transcription wav comes straight from the source, NOT via the AAC
    # mux: Groq whisper returned only the first word for AAC-derived wav
    # (proven 2026-12-07), while the direct conversion transcribes fully.
    run(["ffmpeg", "-y", *trim, "-i", src, "-vn", "-ac", "1", "-ar", "16000", wav],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    probe = subprocess.run(
        ["ffprobe", "-v", "quiet", "-show_entries", "format=duration",
         "-of", "csv=p=0", mux],
        capture_output=True, text=True, check=True)
    return mux, wav, float(probe.stdout.strip())


def transcribe(wav_path, workdir):
    key = get_groq_key()
    if not key:
        raise SystemExit("No GROQ_API_KEY found (env or bot .env). Cannot transcribe.")
    # curl, not urllib: Groq's edge returns 403 to Python urllib through
    # this machine's egress proxy, while curl goes through cleanly.
    out_json = os.path.join(workdir, "transcript.json")
    proc = subprocess.run(
        ["curl", "-s", "-o", out_json, "-w", "%{http_code}",
         "https://api.groq.com/openai/v1/audio/transcriptions",
         "-H", f"Authorization: Bearer {key}",
         "-F", "model=whisper-large-v3",
         "-F", "response_format=verbose_json",
         "-F", "timestamp_granularities[]=word",
         "-F", f"file=@{wav_path}"],
        capture_output=True, text=True, timeout=300)
    if proc.stdout.strip() != "200":
        raise SystemExit(f"Groq transcription failed: HTTP {proc.stdout.strip()}")
    with open(out_json) as fh:
        data = json.load(fh)
    return data.get("words", [])


def group_words(words):
    """Group word timestamps into lyric lines: [(start, text), ...] with
    (None, "") stanza gaps. Line breaks on pauses, length, or word count."""
    lines = []
    cur, cur_start, prev_end = [], None, None
    def flush():
        nonlocal cur, cur_start
        if cur:
            lines.append((round(cur_start, 2), " ".join(cur)))
        cur, cur_start = [], None
    for w in words:
        text = w["word"].strip()
        if not text:
            continue
        start, end = float(w["start"]), float(w["end"])
        if prev_end is not None and cur:
            gap = start - prev_end
            too_long = len(" ".join(cur)) + 1 + len(text) > MAX_LINE_CHARS
            too_many = len(cur) >= MAX_LINE_WORDS
            if gap > LINE_GAP_S or too_long or too_many:
                flush()
                if gap > STANZA_GAP_S:
                    lines.append((None, ""))
        if cur_start is None:
            cur_start = start
        cur.append(text)
        prev_end = end
    flush()
    return lines


def make_bg():
    img = Image.new("RGB", (W, H), (10, 6, 16))
    d = ImageDraw.Draw(img, "RGBA")
    for y in range(H):
        k = y / H
        r = int(18 + (4 - 18) * k)
        g = int(10 + (3 - 10) * k)
        b = int(28 + (8 - 28) * k)
        d.line([(0, y), (W, y)], fill=(r, g, b))
    glow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse([-350, -350, 550, 550], fill=(90, 50, 150, 60))
    glow = glow.filter(ImageFilter.GaussianBlur(140))
    return Image.alpha_composite(img.convert("RGBA"), glow).convert("RGB")


BG = make_bg()


def render(lines, title, artist, watermark, dur, frames_dir):
    os.makedirs(frames_dir, exist_ok=True)

    def line_y(i):
        y = LYR_Y0
        for j in range(i):
            y += GAP_H if lines[j][1] == "" else LINE_H
        return y

    def line_index_at(t):
        idx = -1
        for i, (s, _) in enumerate(lines):
            if s is not None and t >= s:
                idx = i
        return idx

    # Scroll: keep the current line around 55% of the screen once the
    # lyrics run past the visible area.
    def scroll_offset(t):
        cur = line_index_at(t)
        if cur < 0:
            return 0
        target = line_y(cur) - int(H * 0.55)
        return max(0, target)

    def draw_frame(t):
        img = BG.copy()
        d = ImageDraw.Draw(img, "RGBA")

        d.text((LYR_X, 150), title.upper(), font=F_TITLE, fill=(255, 255, 255))
        d.text((LYR_X, 238), f"Song By {artist}", font=F_SUB, fill=(170, 165, 185))

        tabs = [("Overview", False), ("Lyrics", True), ("Listen", False), ("Other recording", False)]
        x = LYR_X
        for label, active in tabs:
            f = F_TAB_B if active else F_TAB
            tw = d.textlength(label, font=f)
            pad = 16
            if active:
                d.rounded_rectangle([x, 310, x + tw + pad * 2, 362], 26, fill=(52, 48, 66))
                d.text((x + pad, 320), label, font=f, fill=(255, 255, 255))
            else:
                d.rounded_rectangle([x, 310, x + tw + pad * 2, 362], 26, outline=(90, 85, 110), width=2)
                d.text((x + pad, 320), label, font=f, fill=(185, 180, 200))
            x += tw + pad * 2 + 14

        off = scroll_offset(t)
        cur = line_index_at(t)

        pill_y = None
        pill_w = 0
        if cur >= 0 and lines[cur][1]:
            s = lines[cur][0]
            target_y = line_y(cur) - off
            prev = cur - 1
            while prev >= 0 and not lines[prev][1]:
                prev -= 1
            if prev >= 0 and t - s < 0.35:
                k = (t - s) / 0.35
                k = 1 - (1 - k) ** 3
                pill_y = (line_y(prev) - off) + (target_y - (line_y(prev) - off)) * k
            else:
                pill_y = target_y
            pill_w = d.textlength(lines[cur][1], font=F_LYR_B) + 28

        if pill_y is not None and 380 < pill_y < H - 260:
            d.rounded_rectangle([LYR_X - 14, pill_y - 6, LYR_X - 14 + pill_w, pill_y + 48], 14,
                                fill=(194, 168, 120))

        for i, (s, text) in enumerate(lines):
            if not text:
                continue
            y = line_y(i) - off
            if y < 380 or y > H - 260:
                continue
            if i == cur:
                d.text((LYR_X, y), text, font=F_LYR_B, fill=(26, 18, 6))
            else:
                col = (232, 230, 240) if (s is not None and t >= s - 4) else (200, 196, 214)
                d.text((LYR_X, y), text, font=F_LYR, fill=col)

        tw = d.textlength(watermark, font=F_WM)
        d.text(((W - tw) / 2 + 2, H - 218), watermark, font=F_WM, fill=(0, 0, 0))
        d.text(((W - tw) / 2, H - 220), watermark, font=F_WM, fill=(255, 255, 255))
        tws = d.textlength(watermark, font=F_WM_S)
        d.text((W - tws - 36, 42), watermark, font=F_WM_S, fill=(160, 155, 175))

        zoom = 1.0 + 0.07 * (t / dur)
        nw, nh = int(W * zoom), int(H * zoom)
        img = img.resize((nw, nh), Image.LANCZOS)
        img = img.rotate(1.2, resample=Image.BICUBIC, expand=False, fillcolor=(8, 5, 13))
        x0 = (nw - W) // 2
        y0 = (nh - H) // 2
        img = img.crop((x0, y0, x0 + W, y0 + H))

        if t < 0.5:
            img = Image.blend(Image.new("RGB", (W, H), (5, 3, 8)), img, t / 0.5)
        if t > dur - 0.8:
            img = Image.blend(Image.new("RGB", (W, H), (5, 3, 8)), img, max(0.0, (dur - t) / 0.8))
        return img

    n = int(dur * FPS)
    for f in range(n):
        draw_frame(f / FPS).save(os.path.join(frames_dir, f"f{f:05d}.jpg"), quality=90)
        if f % 300 == 0:
            print(f"frame {f}/{n}", flush=True)
    print("frames done", n, flush=True)
    return n


def main():
    ap = argparse.ArgumentParser(description="Lyric Video Generator (Alphabolt)")
    ap.add_argument("--audio")
    ap.add_argument("--url")
    ap.add_argument("--title", required=True)
    ap.add_argument("--artist", required=True)
    ap.add_argument("--out")
    ap.add_argument("--watermark", default="@alphabolt_")
    ap.add_argument("--start", type=float, default=0)
    ap.add_argument("--duration", type=float, default=0)
    ap.add_argument("--lines")
    ap.add_argument("--keep-frames", action="store_true")
    args = ap.parse_args()

    if not args.audio and not args.url:
        ap.error("give --audio FILE or --url LINK")

    slug = "".join(c if c.isalnum() else "-" for c in args.title.lower()).strip("-")
    out = args.out or os.path.expanduser(f"~/workspace/your_files/{slug}-lyric-video-alphabolt.mp4")
    os.makedirs(os.path.dirname(out), exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="lyricvideo-", dir="/tmp") as workdir:
        src = download_audio(args.url, workdir) if args.url else args.audio
        duration = args.duration if args.duration else 90
        mux, wav, dur = prepare_audio(src, workdir, args.start, duration)
        print(f"audio ready: {dur:.1f}s", flush=True)

        if args.lines:
            raw = json.load(open(args.lines))
            lines = [(item.get("start"), item.get("text", "")) for item in raw]
        else:
            words = transcribe(wav, workdir)
            lines = group_words(words)
        if not lines:
            raise SystemExit("no lyric lines produced")
        print(f"{len([l for l in lines if l[1]])} lyric lines", flush=True)
        with open(os.path.join(workdir, "lines.json"), "w") as fh:
            json.dump([{"start": s, "text": t} for s, t in lines], fh, indent=1)

        frames_dir = os.path.join(workdir, "frames")
        render(lines, args.title, args.artist, args.watermark, dur, frames_dir)

        run(["ffmpeg", "-y", "-framerate", str(FPS), "-i",
             os.path.join(frames_dir, "f%05d.jpg"), "-i", mux,
             "-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", str(FPS),
             "-c:a", "aac", "-shortest", out],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        if args.keep_frames:
            keep = os.path.join(os.path.dirname(out), f"{slug}-frames")
            subprocess.run(["cp", "-r", frames_dir, keep], check=False)
            subprocess.run(["cp", os.path.join(workdir, "lines.json"), keep], check=False)

    print(f"DONE: {out} ({os.path.getsize(out) / 1e6:.1f} MB)")


if __name__ == "__main__":
    main()
