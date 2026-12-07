#!/usr/bin/env python3
"""Lyric Video Generator - web backend (Alphabolt).

Runs the lyric_video engine behind a small HTTP API so the page on
alphalogs.site can generate videos. Deployed on Railway (Dockerfile
alongside). Password-gated: APP_PASSWORD env must match the form field.
GROQ_API_KEY env is used by the engine for transcription.

Endpoints:
  GET  /health            -> {"ok": true}
  POST /generate          -> form: password, title, artist, url|file,
                             start?, duration?  => {"job_id": "..."}
  GET  /status/<job_id>   -> {"state": "working|done|error", "message": ...}
  GET  /download/<job_id> -> the finished mp4
"""

import os
import tempfile
import threading
import traceback
import uuid

from flask import Flask, jsonify, request, send_file

import engine

app = Flask(__name__)
APP_PASSWORD = os.environ.get("APP_PASSWORD", "")
JOBS_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "jobs")
os.makedirs(JOBS_DIR, exist_ok=True)

jobs = {}  # job_id -> {"state": str, "message": str, "file": str|None}


@app.after_request
def cors(resp):
    resp.headers["Access-Control-Allow-Origin"] = "*"
    resp.headers["Access-Control-Allow-Headers"] = "Content-Type"
    resp.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    return resp


@app.route("/health")
def health():
    return jsonify({"ok": True})


def run_job(job_id, src_path, is_url, title, artist, start, duration):
    jobs[job_id] = {"state": "working", "message": "Starting", "file": None}
    try:
        with tempfile.TemporaryDirectory(prefix="lyricjob-") as workdir:
            src = engine.download_audio(src_path, workdir) if is_url else src_path
            jobs[job_id]["message"] = "Preparing audio"
            mux, wav, dur = engine.prepare_audio(src, workdir, start, duration or 90)
            jobs[job_id]["message"] = "Transcribing lyrics"
            words = engine.transcribe(wav, workdir)
            lines = engine.group_words(words)
            if not lines:
                raise RuntimeError("No lyrics found in that audio")
            jobs[job_id]["message"] = "Rendering video"
            frames_dir = os.path.join(workdir, "frames")
            engine.render(lines, title, artist, "@alphabolt_", dur, frames_dir)
            out = os.path.join(JOBS_DIR, f"{job_id}.mp4")
            engine.run(
                ["ffmpeg", "-y", "-framerate", str(engine.FPS), "-i",
                 os.path.join(frames_dir, "f%05d.jpg"), "-i", mux,
                 "-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", str(engine.FPS),
                 "-c:a", "aac", "-shortest", out],
                stdout=engine.subprocess.DEVNULL, stderr=engine.subprocess.DEVNULL)
            jobs[job_id] = {"state": "done", "message": "Done", "file": out}
    except Exception as exc:  # noqa: BLE001 - report plainly to the page
        traceback.print_exc()
        jobs[job_id] = {"state": "error", "message": str(exc)[:300], "file": None}


@app.route("/generate", methods=["POST", "OPTIONS"])
def generate():
    if request.method == "OPTIONS":
        return ("", 204)
    if not APP_PASSWORD or request.form.get("password", "") != APP_PASSWORD:
        return jsonify({"error": "Wrong password"}), 403
    title = (request.form.get("title") or "").strip()
    artist = (request.form.get("artist") or "").strip()
    url = (request.form.get("url") or "").strip()
    if not title or not artist:
        return jsonify({"error": "Title and artist are required"}), 400
    try:
        start = float(request.form.get("start") or 0)
        duration = float(request.form.get("duration") or 0)
    except ValueError:
        return jsonify({"error": "Start/duration must be numbers"}), 400

    job_id = uuid.uuid4().hex[:12]
    upload = request.files.get("file")
    if upload and upload.filename:
        src_path = os.path.join(JOBS_DIR, f"{job_id}-src")
        upload.save(src_path)
        is_url = False
    elif url:
        src_path, is_url = url, True
    else:
        return jsonify({"error": "Upload a song file or paste a link"}), 400

    threading.Thread(
        target=run_job, args=(job_id, src_path, is_url, title, artist, start, duration),
        daemon=True).start()
    return jsonify({"job_id": job_id})


@app.route("/status/<job_id>")
def status(job_id):
    job = jobs.get(job_id)
    if not job:
        return jsonify({"error": "Unknown job"}), 404
    return jsonify({"state": job["state"], "message": job["message"]})


@app.route("/download/<job_id>")
def download(job_id):
    job = jobs.get(job_id)
    if not job or job["state"] != "done" or not job["file"]:
        return jsonify({"error": "Not ready"}), 404
    return send_file(job["file"], mimetype="video/mp4",
                     as_attachment=True, download_name="lyric-video-alphabolt.mp4")


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5000"))
    app.run(host="0.0.0.0", port=port)
