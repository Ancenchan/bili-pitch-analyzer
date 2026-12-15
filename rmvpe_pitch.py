"""深度学习音高检测引擎：FCPE ONNX，纯 CPU 推理。

FCPE（Fast Context-based Pitch Estimation）是 RMVPE 团队的新一代轻量级
歌声基频模型，精度同为 SOTA 级，但模型仅 ~48 MB（RMVPE 186 MB）。
模型自带 mel 前端：输入 16 kHz 单声道音频，输出 360 维 salience，
再解码成逐帧基频。对气声、换音瞬间的八度泛音误锁明显优于 pYIN。

内存约束（Render 免费层 512 MB）：
- 不做图优化（ORT_DISABLE_ALL）：ENABLE_ALL/BASIC 会把 fp16 权重折叠成
  fp32，内存暴涨。DISABLE_ALL 下 session 仅 ~59 MB。
- 分块推理（10 秒一块 + 1 秒上下文）：整段推理的长序列注意力激活会
  冲到 740 MB；分块后峰值约 330 MB（含 librosa/numpy 主进程）。
- 块间 salience 用样本偏移精确对齐，实测与一次性推理差异 <0.001。
- decode 采用官方 local_average_cents（np.clip 边界），避免 np.pad 方式
  在边界 bin 处产生 f0 跳变。

模型首次使用时按需下载并缓存。不可用时调用方应回退到 pYIN。
"""

from __future__ import annotations

import os
import threading
import urllib.request
from pathlib import Path

import numpy as np

MODEL_FILENAME = "fcpe.onnx"
MODEL_URL = (
    "https://huggingface.co/Scicom-intl/fcpe-onnx/resolve/main/"
    "fcpe.onnx"
)
# FCPE 约 47.8 MB；小于 40 MB 视为下载不完整
MIN_MODEL_BYTES = 40 * 1024 * 1024

SAMPLE_RATE = 16000
HOP_LENGTH = 160                      # 10 ms 一帧
# FCPE: 360 bins 均匀分布在 32.7–1975.5 Hz（cents re 10 Hz）
CENTS = np.linspace(
    1200 * np.log2(32.7 / 10.0), 1200 * np.log2(1975.5 / 10.0), 360
)
DEFAULT_THRESHOLD = 0.33              # PTDB-TUG 开发集标定的清浊阈值
FMIN_HZ = 65.0                        # C2
FMAX_HZ = 1100.0                      # 略高于 C6，覆盖绝大多数演唱音域
CHUNK_FRAMES = 1000                   # 10 秒一块，控制推理峰值内存
CONTEXT_FRAMES = 100                  # 块两侧各 1 秒上下文


class RMVPEError(Exception):
    """音高引擎阶段的可展示错误（保留类名以兼容调用方）。"""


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
    """进程内复用 InferenceSession（模型小，常驻无压力）。"""
    global _session
    with _session_lock:
        if _session is None:
            try:
                import onnxruntime as ort
            except ImportError as exc:
                raise RMVPEError("缺少 onnxruntime 依赖。") from exc
            opts = ort.SessionOptions()
            # 关键：禁用图优化，避免 fp16 权重被折叠成 fp32 而 OOM。
            opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_DISABLE_ALL
            opts.intra_op_num_threads = 1
            opts.inter_op_num_threads = 1
            try:
                _session = ort.InferenceSession(
                    str(model_path), sess_options=opts,
                    providers=["CPUExecutionProvider"],
                )
            except Exception as exc:
                raise RMVPEError(f"加载音高模型失败：{exc}") from exc
        return _session


def release_session() -> None:
    """释放会话，回收内存（兼容旧调用方）。"""
    global _session
    with _session_lock:
        _session = None


def _local_average_cents(salience: np.ndarray, width: int = 4) -> np.ndarray:
    """官方 decode：salience [T,360] -> 每帧 cents。

    峰值附近 ±width 个 bin 做 salience 加权平均；越界 bin 用 clip 处理
    （而非 pad 零），避免边界处 f0 跳变。
    """
    # 用 float32 计算：float64 会给 20778×360 的 salience 复制出 60MB 副本。
    sal = salience.astype(np.float32, copy=False)
    k = sal.shape[1]
    cents32 = CENTS.astype(np.float32)
    idx = np.clip(
        sal.argmax(axis=1)[:, None] + np.arange(-width, width + 1)[None, :],
        0, k - 1,
    )
    weights = np.maximum(np.take_along_axis(sal, idx, axis=1), 0.0)
    return (weights * cents32[idx]).sum(axis=1) / np.maximum(weights.sum(axis=1), 1e-12)


def _resample(y: np.ndarray, sr: int) -> np.ndarray:
    """重采样到 16 kHz，优先 soxr，其次 scipy，最后 numpy 插值。"""
    y = np.asarray(y, dtype=np.float32)
    if sr == SAMPLE_RATE:
        return np.ascontiguousarray(y)
    try:
        import soxr
        return np.ascontiguousarray(soxr.resample(y, sr, SAMPLE_RATE))
    except ImportError:
        pass
    try:
        from scipy.signal import resample_poly
        return np.ascontiguousarray(resample_poly(y, SAMPLE_RATE, sr).astype(np.float32))
    except ImportError:
        n = int(len(y) * SAMPLE_RATE / sr)
        idx = np.arange(n) * (sr / SAMPLE_RATE)
        return np.interp(idx, np.arange(len(y)), y).astype(np.float32)


def track(y: np.ndarray, sr: int, threshold: float = DEFAULT_THRESHOLD,
          on_progress=None, on_model_progress=None):
    """检测音高，返回 (f0_hz, voiced_flag, times, confidence)。

    f0 在清浊帧为 NaN，times 为 10 ms 间隔。
    """
    import gc

    y16 = _resample(y, sr)
    model_path = ensure_model(on_progress=on_model_progress)
    sess = _get_session(model_path)

    total_frames = (len(y16) + HOP_LENGTH - 1) // HOP_LENGTH
    if total_frames < 1:
        raise RMVPEError("音频过短，无法检测音高。")

    # 分块推理：每块输出 salience，用样本偏移精确对齐到全局帧。
    salience = np.zeros((total_frames, 360), dtype=np.float32)
    chunk_samples = CHUNK_FRAMES * HOP_LENGTH
    context_samples = CONTEXT_FRAMES * HOP_LENGTH
    for first in range(0, len(y16), chunk_samples):
        last = min(len(y16), first + chunk_samples)
        ctx_first = max(0, first - context_samples)
        ctx_last = min(len(y16), last + context_samples)
        segment = np.ascontiguousarray(y16[ctx_first:ctx_last][None, :])
        block = sess.run(None, {"audio": segment})[0][0]
        # block 帧 j 对应样本 ctx_first + j*HOP_LENGTH → 全局帧 ctx_first//HOP + j
        src = (first - ctx_first) // HOP_LENGTH
        dst = first // HOP_LENGTH
        take = min(
            (last - first) // HOP_LENGTH,
            max(0, block.shape[0] - src),
            max(0, total_frames - dst),
        )
        if take > 0:
            salience[dst:dst + take] = block[src:src + take]
        del segment, block
        gc.collect()
        if on_progress:
            on_progress(min(last / len(y16), 1.0))

    f0_hz = 10.0 * 2.0 ** (_local_average_cents(salience) / 1200.0)
    confidence = salience.max(axis=1)
    voiced = (
        (f0_hz >= FMIN_HZ) & (f0_hz <= FMAX_HZ) & (confidence > threshold)
    )
    f0_out = np.where(voiced, f0_hz, np.nan).astype(np.float64)
    times = np.arange(total_frames) * (HOP_LENGTH / SAMPLE_RATE)
    return f0_out, voiced, times, confidence
