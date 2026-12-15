FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt

COPY app.py analyzer.py vocal_separator.py rmvpe_pitch.py note_extractor.py ./
COPY index.html ./
COPY static ./static

# 预置 FCPE 音高模型(~48MB)，避免运行时下载与重启后缓存丢失。
ENV PITCH_MODEL_DIR=/app/models
RUN mkdir -p /app/models \
    && curl -fsSL "https://huggingface.co/Scicom-intl/fcpe-onnx/resolve/main/fcpe.onnx" \
       -o /app/models/fcpe.onnx \
    && test "$(stat -c%s /app/models/fcpe.onnx)" -gt 40000000

EXPOSE 10000
# 单 worker 单线程：避免并发分析各自持有大数组叠加内存；任务用后台线程串行处理。
CMD ["sh", "-c", "gunicorn --bind 0.0.0.0:${PORT:-10000} --workers 1 --threads 1 --timeout 900 app:app"]
