"""RMVPE 音高检测：基于 RVC 项目的 RMVPE ONNX 模型，纯 CPU 推理。

相比 pYIN（自相关），RMVPE 是针对歌声训练的深度学习音高模型，
对气声、换音瞬间的八度泛音误锁明显更稳健。模型自带 mel 前端，
输入 16 kHz 单声道音频，输出 360 维 salience，再解码成基频。

内存隔离（关键）：RMVPE 模型在独立子进程里加载与推理，跑完即退出，
主 Flask 进程永不加载 186MB 模型，避免与 librosa / gunicorn 叠加后
超过 Render 免费层 512MB 内存而 OOM。父子进程通过临时 npz 交换数据，
子进程写一个 JSON 状态文件回报下载/推理进度。

子进程内使用 ORT_DISABLE_ALL（图优化会把 fp16 权重折叠成 fp32，
内存从 ~250MB 暴涨到 ~950MB）与 10 秒分块，实测峰值约 390MB。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import tempfile
import time
import urllib.request
from pathlib import Path

import numpy as np

MODEL_FILENAME = "rmvpe.onnx"
MODEL_URL = (
    "https://huggingface.co/Scicom-intl/rmvpe-onnx/resolve/main/"
    "rmvpe.onnx"
)
# 模型约 177 MB；小于 150 MB 视为下载不完整
MIN_MODEL_BYTES = 150 * 1024 * 1024

SAMPLE_RATE = 16000
HOP_LENGTH = 160                      # 10 ms 一帧
CENTS = 1997.3794084376191 + 20.0 * np.arange(360)
# PTDB-TUG 开发集上标定的最优清浊阈值（Scicom-intl ONNX 导出）
DEFAULT_THRESHOLD = 0.35
FMIN_HZ = 65.0                        # C2
FMAX_HZ = 1100.0                      # 略高于 C6，覆盖绝大多数演唱音域
CHUNK_FRAMES = 1000                   # 10 秒一块，控制推理峰值内存（实测 ~390MB）
CONTEXT_FRAMES = 100                  # 块两侧各 1 秒上下文

# 帧号 -> cents 映射，decode 时两侧各补 4 个 bin
_CENTS_PADDED = np.pad(CENTS, (4, 4))
_BIN_OFFSETS = np.arange(-4, 5)


class RMVPEError(Exception):
    """RMVPE 阶段的可展示错误。"""


def _cache_dir() -> Path:
    custom = os.environ.get("PITCH_MODEL_DIR")
    if custom:
        return Path(custom).expanduser()
    return Path.home() / ".cache" / "bili-pitch-analyzer" / "models"


def _model_url() -> str:
    return os.environ.get("PITCH_RMVPE_URL") or MODEL_URL


_download_lock = threading.Lock()


def ensure_model(on_progress=None) -> Path:
    """确保模型已缓存到本地，返回路径。"""
    cache = _cache_dir()
    try:
        cache.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise RMVPEError(f"无法创建模型缓存目录：{exc}") from exc

    model_path = cache / MODEL_FILENAME
    if model_path.is_file() and model_path.stat().st_size >= MIN_MODEL_BYTES:
        return model_path

    with _download_lock:
        if model_path.is_file() and model_path.stat().st_size >= MIN_MODEL_BYTES:
            return model_path

        tmp = model_path.with_suffix(".onnx.downloading")
        try:
            req = urllib.request.Request(
                _model_url(), headers={"User-Agent": "Mozilla/5.0 (bili-pitch-analyzer)"}
            )
            with urllib.request.urlopen(req, timeout=180) as resp, open(tmp, "wb") as f:
                total = int(resp.headers.get("Content-Length") or 0)
                read = 0
                while True:
                    chunk = resp.read(1024 * 1024)
                    if not chunk:
                        break
                    f.write(chunk)
                    read += len(chunk)
                    if on_progress and total:
                        on_progress(min(read / total, 1.0))
            if tmp.stat().st_size < MIN_MODEL_BYTES:
                raise RMVPEError("音高模型下载不完整，请稍后重试。")
            tmp.replace(model_path)
        except RMVPEError:
            tmp.unlink(missing_ok=True)
            raise
        except Exception as exc:
            tmp.unlink(missing_ok=True)
            raise RMVPEError(f"音高模型下载失败：{exc}") from exc
    return model_path


def has_cached_model() -> bool:
    path = _cache_dir() / MODEL_FILENAME
    return path.is_file() and path.stat().st_size >= MIN_MODEL_BYTES


def _write_status(status_path: str, payload: dict) -> None:
    """原子写状态文件，供父进程轮询进度。"""
    tmp = status_path + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f)
        os.replace(tmp, status_path)
    except OSError:
        pass


def _decode(salience: np.ndarray, threshold: float) -> np.ndarray:
    """360 维 salience -> 每帧基频（Hz），清浊处为 0。"""
    center = salience.argmax(axis=1)
    padded = np.pad(salience, ((0, 0), (4, 4)))
    idx = center[:, None] + _BIN_OFFSETS[None, :] + 4
    weights = np.maximum(np.take_along_axis(padded, idx, axis=1), 0.0)
    cents = _CENTS_PADDED[idx]
    decoded = (weights * cents).sum(axis=1) / np.maximum(weights.sum(axis=1), 1e-12)
    f0 = 10.0 * 2.0 ** (decoded / 1200.0)
    f0[salience.max(axis=1) <= threshold] = 0.0
    return f0


def _resample(y: np.ndarray, sr: int) -> np.ndarray:
    """重采样到 16 kHz。优先 scipy（省内存），否则 numpy 线性插值。"""
    y = np.asarray(y, dtype=np.float32)
    if sr == SAMPLE_RATE:
        return np.ascontiguousarray(y)
    try:
        from scipy.signal import resample_poly
        return np.ascontiguousarray(resample_poly(y, SAMPLE_RATE, sr).astype(np.float32))
    except ImportError:
        n = int(len(y) * SAMPLE_RATE / sr)
        idx = np.arange(n) * (sr / SAMPLE_RATE)
        return np.interp(idx, np.arange(len(y)), y).astype(np.float32)


def _worker(in_path: str, out_path: str, status_path: str, threshold: float) -> None:
    """子进程入口：加载模型、分块推理、写回结果。不 import librosa。"""
    import gc
    import onnxruntime as ort

    try:
        data = np.load(in_path)
        y = data["y"]
        model_path = ensure_model(
            on_progress=lambda r: _write_status(
                status_path, {"phase": "model", "ratio": r}
            )
        )
        _write_status(status_path, {"phase": "load", "ratio": 0.0})
        opts = ort.SessionOptions()
        # 切勿用 ENABLE_ALL/BASIC：图优化把 fp16 权重折叠成 fp32，
        # 内存从 ~250MB 暴涨到 ~950MB，Render 免费层（512MB）必 OOM。
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_DISABLE_ALL
        opts.intra_op_num_threads = 1
        opts.inter_op_num_threads = 1
        sess = ort.InferenceSession(
            str(model_path), sess_options=opts, providers=["CPUExecutionProvider"]
        )

        total_frames = (len(y) + HOP_LENGTH - 1) // HOP_LENGTH
        if total_frames < 1:
            raise RMVPEError("音频过短，无法检测音高。")

        salience = np.zeros((total_frames, 360), dtype=np.float32)
        for first in range(0, total_frames, CHUNK_FRAMES):
            last = min(total_frames, first + CHUNK_FRAMES)
            ctx_first = max(0, first - CONTEXT_FRAMES)
            ctx_last = min(total_frames, last + CONTEXT_FRAMES)
            segment = y[ctx_first * HOP_LENGTH: ctx_last * HOP_LENGTH]
            if len(segment) < 1024:
                segment = np.pad(segment, (0, 1024 - len(segment)))
            seg = np.ascontiguousarray(segment[None, :], dtype=np.float32)
            out = sess.run(None, {"audio": seg})[0][0]
            left = first - ctx_first
            take = min(last - first, max(0, out.shape[0] - left))
            if take:
                salience[first:first + take] = out[left:left + take]
            del seg, out
            gc.collect()
            _write_status(
                status_path, {"phase": "infer", "ratio": min(last / total_frames, 1.0)}
            )

        f0 = _decode(salience, threshold)
        confidence = salience.max(axis=1)
        voiced = (
            (f0 >= FMIN_HZ) & (f0 <= FMAX_HZ) & (confidence > threshold)
        )
        f0_out = np.where(voiced, f0, np.nan).astype(np.float64)
        times = np.arange(total_frames) * (HOP_LENGTH / SAMPLE_RATE)
        np.savez(out_path, f0=f0_out, voiced=voiced, times=times,
                 confidence=confidence)
        _write_status(status_path, {"phase": "done", "ratio": 1.0})
    except Exception as exc:  # noqa: BLE001 - 任何异常回报给父进程
        _write_status(status_path, {"phase": "error", "error": str(exc)})
        raise


def track(y: np.ndarray, sr: int, threshold: float = DEFAULT_THRESHOLD,
          on_progress=None, on_model_progress=None):
    """检测音高，返回 (f0_hz, voiced_flag, times, confidence)。

    f0 在清浊帧为 NaN。在独立子进程里执行推理，主进程不加载模型，
    避免大模型常驻导致 OOM。
    """
    y16 = _resample(y, sr)
    with tempfile.TemporaryDirectory(prefix="rmvpe_") as tmpdir:
        in_path = os.path.join(tmpdir, "in.npz")
        out_path = os.path.join(tmpdir, "out.npz")
        status_path = os.path.join(tmpdir, "status.json")
        np.savez(in_path, y=y16)

        cmd = [sys.executable, os.path.abspath(__file__), "--worker",
               in_path, out_path, status_path, str(threshold)]
        env = dict(os.environ)
        env["PYTHONUNBUFFERED"] = "1"
        # stderr 重定向到文件而非 PIPE：避免子进程输出过多填满管道导致死锁。
        err_path = os.path.join(tmpdir, "err.log")
        err_file = open(err_path, "wb")
        try:
            proc = subprocess.Popen(
                cmd, stdout=subprocess.DEVNULL, stderr=err_file, env=env
            )
        finally:
            err_file.close()

        last_phase = None
        last_ratio = -1.0
        while proc.poll() is None:
            try:
                with open(status_path, "r", encoding="utf-8") as f:
                    st = json.load(f)
                phase = st.get("phase")
                ratio = float(st.get("ratio", 0.0))
                if phase == "model" and on_model_progress:
                    on_model_progress(ratio)
                elif phase == "infer" and on_progress:
                    on_progress(ratio)
                last_phase, last_ratio = phase, ratio
            except (OSError, ValueError, TypeError):
                pass
            time.sleep(0.15)

        stderr = ""
        try:
            with open(err_path, "r", encoding="utf-8", errors="replace") as f:
                stderr = f.read()
        except OSError:
            pass
        if proc.returncode != 0:
            # 优先读状态文件里更友好的错误
            detail = ""
            try:
                with open(status_path, "r", encoding="utf-8") as f:
                    detail = json.load(f).get("error", "")
            except (OSError, ValueError):
                pass
            raise RMVPEError(detail or f"RMVPE 子进程失败：{stderr[-300:]}")

        if not os.path.isfile(out_path):
            raise RMVPEError("RMVPE 未产出结果文件。")
        data = np.load(out_path)
        return (data["f0"], data["voiced"], data["times"], data["confidence"])


if __name__ == "__main__":
    # 子进程模式：rmvpe_pitch.py --worker <in.npz> <out.npz> <status.json> <threshold>
    if len(sys.argv) >= 6 and sys.argv[1] == "--worker":
        _worker(sys.argv[2], sys.argv[3], sys.argv[4], float(sys.argv[5]))
