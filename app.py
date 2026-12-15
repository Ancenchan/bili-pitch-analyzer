"""B 站歌曲音高分析 - Flask 服务。"""

from __future__ import annotations

import os
import re
import shutil
import tempfile
import threading
import time
import uuid

from flask import Flask, jsonify, request, send_file, send_from_directory

from analyzer import AnalysisError, analyze, validate_url, MODES

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
app = Flask(
    __name__,
    static_folder=os.path.join(BASE_DIR, "static"),
    static_url_path="/static",
)

STEPS = ["解析视频", "下载音频", "检测音高", "生成结果"]
STEPS_VOCALS = ["解析视频", "下载音频", "人声分离", "检测音高", "生成结果"]
JOB_TTL = 3600  # 结果保留 1 小时
JOBS: dict[str, dict] = {}
JOBS_LOCK = threading.Lock()

# 播放音频缓存：与结果同生命周期，过期后随 job 一起清理
AUDIO_CACHE_DIR = os.path.join(tempfile.gettempdir(), "pitch_audio_cache")
os.makedirs(AUDIO_CACHE_DIR, exist_ok=True)
JOB_ID_RE = re.compile(r"^[0-9a-f]{12}$")


def _audio_path(job_id: str) -> str:
    return os.path.join(AUDIO_CACHE_DIR, f"{job_id}.mp3")


def _update(job_id: str, **fields) -> None:
    with JOBS_LOCK:
        if job_id in JOBS:
            JOBS[job_id].update(fields, updatedAt=time.time())


def _prune() -> None:
    now = time.time()
    with JOBS_LOCK:
        stale = [k for k, v in JOBS.items()
                 if v["status"] in ("done", "error") and now - v["updatedAt"] > JOB_TTL]
        for key in stale:
            JOBS.pop(key, None)
    # 锁外删除音频文件，避免阻塞
    for key in stale:
        try:
            os.remove(_audio_path(key))
        except OSError:
            pass


def _run_job(job_id: str, url: str, cookies: str, mode: str) -> None:
    steps = STEPS_VOCALS if mode == "vocals" else STEPS
    vocals = mode == "vocals"

    def on_download(ratio: float) -> None:
        upper = 32 if vocals else 42
        _update(job_id, step=1, stepName=steps[1],
                progress=round(4 + ratio * (upper - 4), 1),
                message=f"正在下载音频… {int(ratio * 100)}%")

    def on_model(ratio: float) -> None:
        _update(job_id, step=2, stepName=steps[2],
                progress=round(34 + ratio * 5, 1),
                message=f"首次使用，正在下载人声分离模型… {int(ratio * 100)}%")

    def on_separate(ratio: float) -> None:
        _update(job_id, step=2, stepName=steps[2],
                progress=round(39 + ratio * 26, 1),
                message=f"正在分离人声与伴奏… {int(ratio * 100)}%")

    def on_pitch(ratio: float) -> None:
        pitch_step = 3 if vocals else 2
        start, span = (66, 29) if vocals else (50, 45)
        _update(job_id, step=pitch_step, stepName=steps[pitch_step],
                progress=round(start + ratio * span, 1),
                message="正在逐帧检测音高…")

    def on_pitch_model(ratio: float) -> None:
        pitch_step = 3 if vocals else 2
        _update(job_id, step=pitch_step, stepName=steps[pitch_step],
                progress=round(50 + ratio * 12, 1),
                message=f"首次使用，正在下载音高模型… {int(ratio * 100)}%")

    try:
        _update(job_id, step=0, stepName=steps[0], progress=2, message="正在解析视频信息…")
        result = analyze(url, cookies, mode=mode, on_download=on_download,
                         on_pitch=on_pitch, on_separate=on_separate, on_model=on_model,
                         on_pitch_model=on_pitch_model,
                         playback_path=_audio_path(job_id))
        result["jobId"] = job_id
        if os.path.isfile(_audio_path(job_id)):
            result["audioUrl"] = f"/api/audio/{job_id}"
        done_step = 4 if vocals else 3
        _update(job_id, status="done", step=done_step, stepName=steps[done_step],
                progress=100, message="分析完成", result=result)
    except AnalysisError as exc:
        _update(job_id, status="error", error=str(exc), message=str(exc), progress=100)
    except Exception as exc:  # noqa: BLE001 - 兜底，避免线程静默退出
        app.logger.exception("分析任务失败")
        _update(job_id, status="error", error=f"分析失败：{exc}", message="分析失败", progress=100)


@app.before_request
def handle_preflight():
    """GitHub Pages 等跨域页面会先发 OPTIONS 预检。"""
    if request.method == "OPTIONS":
        return ("", 204)


@app.after_request
def add_cors_headers(response):
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Headers"] = "Content-Type, Range"
    response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    response.headers["Access-Control-Max-Age"] = "86400"
    return response


@app.get("/")
def index():
    response = send_from_directory(BASE_DIR, "index.html")
    response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/api/health")
def health():
    # 暴露音高引擎版本，便于确认线上是否部署了最新代码。
    try:
        import rmvpe_pitch
        engine_model = rmvpe_pitch.MODEL_FILENAME
        model_cached = rmvpe_pitch.has_cached_model()
    except Exception:
        engine_model, model_cached = "unknown", False
    return jsonify({
        "status": "ok",
        "engineModel": engine_model,
        "modelCached": model_cached,
        "revision": "fcpe-20261215",
    })


@app.post("/api/analyze")
def create_job():
    payload = request.get_json(silent=True) or {}
    try:
        url = validate_url(payload.get("url", ""))
    except AnalysisError as exc:
        return jsonify({"error": str(exc)}), 400

    cookies = payload.get("cookies") or ""
    if not isinstance(cookies, str):
        cookies = ""
    mode = payload.get("mode") or "melody"
    if mode not in MODES:
        mode = "melody"

    _prune()
    job_id = uuid.uuid4().hex[:12]
    with JOBS_LOCK:
        JOBS[job_id] = {
            "status": "running",
            "step": 0,
            "stepName": STEPS[0],
            "progress": 1,
            "message": "任务已创建…",
            "createdAt": time.time(),
            "updatedAt": time.time(),
        }
    threading.Thread(target=_run_job, args=(job_id, url, cookies, mode), daemon=True).start()
    return jsonify({"jobId": job_id})


@app.get("/api/job/<job_id>")
def get_job(job_id: str):
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        job = dict(job) if job else None
    if job is None:
        return jsonify({"error": "任务不存在或已过期。"}), 404
    job.pop("createdAt", None)
    job.pop("updatedAt", None)
    return jsonify(job)


@app.get("/api/notes")
def get_notes_csv():
    """导出音符表 CSV。用查询参数而非 .csv 后缀，避开静态路由/代理拦截。"""
    job_id = request.args.get("job", "")
    """导出分析结果中的音符表为 CSV。"""
    if not JOB_ID_RE.fullmatch(job_id):
        return jsonify({"error": "无效的任务 ID。"}), 400
    with JOBS_LOCK:
        job = JOBS.get(job_id)
    if not job or job.get("status") != "done" or not job.get("result"):
        return jsonify({"error": "结果不存在或已过期。"}), 404

    try:
        from note_extractor import to_csv
        notes = (job["result"].get("notes") or [])
        csv_text = to_csv(notes)
        title = (job["result"].get("video") or {}).get("title") or job_id
        # filename* 必须用纯 ASCII 百分号编码，中文标题直接放进 header
        # 会让部分 WSGI/代理层返回 502。
        from urllib.parse import quote
        safe = re.sub(r'[\\/:*?"<>|\r\n]+', "_", title).strip()[:40] or job_id
        encoded = quote(safe, safe="") or job_id
        from flask import Response
        return Response(
            csv_text,
            mimetype="text/csv; charset=utf-8",
            headers={"Content-Disposition":
                     f"attachment; filename*=UTF-8''{encoded}_notes.csv"},
        )
    except Exception as exc:  # noqa: BLE001 - 暴露错误，避免 worker 崩溃成 502
        app.logger.exception("CSV 导出失败")
        return jsonify({"error": f"CSV 导出失败：{exc}"}), 500


@app.get("/api/audio/<job_id>")
def get_audio(job_id: str):
    """流式返回分析结果对应的原曲 mp3，支持 Range 以便拖动进度。"""
    if not JOB_ID_RE.fullmatch(job_id):
        return jsonify({"error": "无效的任务 ID。"}), 400
    path = _audio_path(job_id)
    if not os.path.isfile(path):
        return jsonify({"error": "音频不存在或已过期。"}), 404
    return send_file(
        path,
        mimetype="audio/mpeg",
        conditional=True,  # 处理 If-Range / Range，支持拖动播放
        max_age=0,
    )


if __name__ == "__main__":
    print("音高分析服务已启动： http://127.0.0.1:8000")
    app.run(host="0.0.0.0", port=8000, threaded=True)
