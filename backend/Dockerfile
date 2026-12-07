FROM python:3.12-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg curl fonts-dejavu-core ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app.py engine.py ./

# yt-dlp for --url downloads (TikTok/YouTube links)
RUN pip install --no-cache-dir yt-dlp

ENV PORT=5000
EXPOSE 5000
CMD ["python", "app.py"]
