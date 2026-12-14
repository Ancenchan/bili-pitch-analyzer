"""RMVPE 音高检测：基于 RVC 项目的 RMVPE ONNX 模型，纯 CPU 推理。

相比 pYIN（自相关），RMVPE 是针对歌声训练的深度学习音高模型，
对气声、换音瞬间的八度泛音误锁明显更稳健。模型自带 mel 前端，
输入 16 kHz 单声道音频，输出 360 维 salience，再解码成基频。

模型首次使用时按需下载并缓存，进程内复用 InferenceSession；
提供 release_session() 以便与同样吃内存的人声分离模型串行使用。
不可用时调用方应回退到 pYIN，不影响主流程。
"""

from __future__ import annotations

import os
import threading
import urllib.request
from pathlib import Path

import numpy as np

MODEL_FILENAME = "rmvpe.onnx"
MODEL_URL = (
    "https://huggingface.co/Scicom-intl/rmvpe-onnx/resolve/main/"
    "rmvpe.onnx"
)
# 模型约 186 MB；小于 150 MB 视为下载不完整
MIN_MODEL_BYTES = 150 * 1024 * 1024

SAMPLE_RATE = 16000
HOP_LENGTH = 160                      # 10 ms 一帧
CENTS = 1997.3794084376191 + 20.0 * np.arange(360)
# PTDB-TUG 开发集上标定的最优清浊阈值（Scicom-intl ONNX 导出）
DEFAULT_THRESHOLD = 0.35
FMIN_HZ = 65.0                        # C2
FMAX_HZ = 1100.0                      # 略高于 C6，覆盖绝大多数演唱音域
CHUNK_SECONDS = 30                    # 单次推理块长，防止长音频一次性占满内存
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


_session = None
_session_lock = threading.Lock()


def _get_session(model_path: Path):
    """进程内复用 InferenceSession。"""
    global _session
    with _session_lock:
        if _session is None:
            try:
                import onnxruntime as ort
            except ImportError as exc:
                raise RMVPEError("缺少 onnxruntime 依赖。") from exc
            opts = ort.SessionOptions()
            opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
            opts.intra_op_num_threads = min(2, os.cpu_count() or 2)
            try:
                _session = ort.InferenceSession(
                    str(model_path), sess_options=opts,
                    providers=["CPUExecutionProvider"],
                )
            except Exception as exc:
                raise RMVPEError(f"加载音高模型失败：{exc}") from exc
        return _session


def release_session() -> None:
    """释放已缓存的 InferenceSession，回收约 180 MB 内存。

    与人声分离模型串行使用时，分离完立即检测、检测完立即释放，
    避免两个大模型同时在内存中导致 Render 免费层 OOM。
    """
    global _session
    with _session_lock:
        _session = None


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


def track(y: np.ndarray, sr: int, threshold: float = DEFAULT_THRESHOLD,
          on_progress=None, on_model_progress=None):
    """检测音高，返回 (f0_hz, voiced_flag, times, confidence)。

    y 可为任意采样率，内部统一重采样到 16 kHz；times 为 10 ms 间隔。
    f0 在清浊帧为 NaN，方便直接对接现有汇总逻辑。
    """
    try:
        import librosa
    except ImportError as exc:
        raise RMVPEError("缺少 librosa 依赖。") from exc

    y16 = librosa.resample(
        np.asarray(y, dtype=np.float32), orig_sr=sr, target_sr=SAMPLE_RATE
    ) if sr != SAMPLE_RATE else np.asarray(y, dtype=np.float32)

    model_path = ensure_model(on_progress=on_model_progress)
    sess = _get_session(model_path)

    total_frames = (len(y16) + HOP_LENGTH - 1) // HOP_LENGTH
    if total_frames < 1:
        raise RMVPEError("音频过短，无法检测音高。")

    salience = np.zeros((total_frames, 360), dtype=np.float32)
    chunk_frames = CHUNK_SECONDS * (SAMPLE_RATE // HOP_LENGTH)
    for first in range(0, total_frames, chunk_frames):
        last = min(total_frames, first + chunk_frames)
        ctx_first = max(0, first - CONTEXT_FRAMES)
        ctx_last = min(total_frames, last + CONTEXT_FRAMES)
        segment = y16[ctx_first * HOP_LENGTH: ctx_last * HOP_LENGTH]
        if len(segment) < 1024:
            segment = np.pad(segment, (0, 1024 - len(segment)))
        seg = np.ascontiguousarray(segment[None, :], dtype=np.float32)
        out = sess.run(None, {"audio": seg})[0][0]
        left = first - ctx_first
        take = last - first
        if out.shape[0] < left + take:
            # 尾部上下文不足时按实际长度取，缺失部分留零
            take = max(0, out.shape[0] - left)
        if take:
            salience[first:first + take] = out[left:left + take]
        if on_progress:
            on_progress(min(last / total_frames, 1.0))

    f0 = _decode(salience, threshold)
    confidence = salience.max(axis=1)
    voiced = (
        (f0 >= FMIN_HZ) & (f0 <= FMAX_HZ) & (confidence > threshold)
    )
    f0_out = np.where(voiced, f0, np.nan).astype(np.float64)
    times = np.arange(total_frames) * (HOP_LENGTH / SAMPLE_RATE)
    return f0_out, voiced, times, confidence
