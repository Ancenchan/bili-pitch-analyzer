"""人声分离：基于 htdemucs ONNX 模型，纯 CPU 推理，无需 PyTorch/TensorFlow。

模型首次使用时按需下载并缓存，进程内复用 InferenceSession。
分离出的 vocals stem 可直接送入 pYIN 做音高检测。
"""

from __future__ import annotations

import os
import threading
import urllib.request
from pathlib import Path

import numpy as np

MODEL_FILENAME = "htdemucs_fp16weights.onnx"
MODEL_URL = (
    "https://huggingface.co/adowu/htdemucs-onnx/resolve/main/"
    "htdemucs_fp16weights.onnx"
)
# 校验用：fp16 权重版约 158 MB，小于 100 MB 视为下载不完整
MIN_MODEL_BYTES = 100 * 1024 * 1024

SAMPLE_RATE = 44100
SEGMENT_S = 7.8
N_SAMPLES = int(SEGMENT_S * SAMPLE_RATE)  # 343,980
N_CHANNELS = 2
SOURCES = ("drums", "bass", "other", "vocals")
VOCALS_INDEX = SOURCES.index("vocals")


class SeparationError(Exception):
    """人声分离阶段对外可展示的错误。"""


def _cache_dir() -> Path:
    custom = os.environ.get("PITCH_MODEL_DIR")
    if custom:
        return Path(custom).expanduser()
    return Path.home() / ".cache" / "bili-pitch-analyzer" / "models"


def _model_url() -> str:
    return os.environ.get("PITCH_MODEL_URL") or MODEL_URL


def _make_window(n: int, overlap: int) -> np.ndarray:
    w = np.ones(n, dtype=np.float32)
    fade = np.linspace(0, 1, overlap, dtype=np.float32)
    w[:overlap] = fade
    w[-overlap:] = fade[::-1]
    return w


_download_lock = threading.Lock()


def ensure_model(on_progress=None) -> Path:
    """确保模型已缓存到本地，返回模型路径。"""
    cache = _cache_dir()
    try:
        cache.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise SeparationError(f"无法创建模型缓存目录：{exc}") from exc

    model_path = cache / MODEL_FILENAME
    if model_path.is_file() and model_path.stat().st_size >= MIN_MODEL_BYTES:
        return model_path

    with _download_lock:
        # 双重检查，避免并发重复下载
        if model_path.is_file() and model_path.stat().st_size >= MIN_MODEL_BYTES:
            return model_path

        tmp = model_path.with_suffix(".onnx.downloading")
        url = _model_url()
        try:
            req = urllib.request.Request(
                url, headers={"User-Agent": "Mozilla/5.0 (bili-pitch-analyzer)"}
            )
            with urllib.request.urlopen(req, timeout=120) as resp, open(tmp, "wb") as f:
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
                raise SeparationError("模型文件下载不完整，请稍后重试。")
            tmp.replace(model_path)
        except SeparationError:
            tmp.unlink(missing_ok=True)
            raise
        except Exception as exc:
            tmp.unlink(missing_ok=True)
            raise SeparationError(f"人声分离模型下载失败：{exc}") from exc
    return model_path


_session = None
_session_lock = threading.Lock()


def _get_session(model_path: Path):
    """进程内复用 InferenceSession，避免每次分离都重新加载 158 MB 模型。"""
    global _session
    with _session_lock:
        if _session is None:
            try:
                import onnxruntime as ort
            except ImportError as exc:
                raise SeparationError("缺少 onnxruntime 依赖，请先安装。") from exc
            opts = ort.SessionOptions()
            opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
            # 限制线程数，避免在共享 CPU 上占满资源
            opts.intra_op_num_threads = min(4, os.cpu_count() or 2)
            try:
                _session = ort.InferenceSession(
                    str(model_path), sess_options=opts,
                    providers=["CPUExecutionProvider"],
                )
            except Exception as exc:
                raise SeparationError(f"加载人声分离模型失败：{exc}") from exc
        return _session


def has_cached_model() -> bool:
    path = _cache_dir() / MODEL_FILENAME
    return path.is_file() and path.stat().st_size >= MIN_MODEL_BYTES


def release_session() -> None:
    """释放已缓存的人声分离 InferenceSession，回收约 150 MB 内存。

    人声分离与 RMVPE 音高模型都较大，串行使用时分离完立即释放，
    避免两个模型同时驻留导致内存溢出。
    """
    global _session
    with _session_lock:
        _session = None


def separate_vocals(
    wav_path: str,
    out_path: str,
    on_progress=None,
    on_model_progress=None,
) -> None:
    """从 44.1 kHz 立体声 wav 中分离人声，写入 out_path。

    on_progress(ratio) 报告分块推理进度；
    on_model_progress(ratio) 报告首次模型下载进度。
    """
    try:
        import soundfile as sf
    except ImportError as exc:
        raise SeparationError("缺少 soundfile 依赖，请先安装。") from exc

    try:
        audio, sr = sf.read(wav_path, dtype="float32", always_2d=True)
    except Exception as exc:
        raise SeparationError(f"读取音频失败：{exc}") from exc

    if sr != SAMPLE_RATE:
        raise SeparationError(f"人声分离需要 {SAMPLE_RATE} Hz 音频，实际为 {sr} Hz。")

    mix = audio.T  # (channels, samples)
    if mix.shape[0] == 1:
        mix = np.repeat(mix, 2, axis=0)
    elif mix.shape[0] > 2:
        mix = mix[:2]

    model_path = ensure_model(on_progress=on_model_progress)
    sess = _get_session(model_path)

    total = mix.shape[1]
    overlap = N_SAMPLES // 4
    stride = N_SAMPLES - overlap
    n_chunks = max(1, (total + stride - 1) // stride)
    window = _make_window(N_SAMPLES, overlap)

    # 只累加 vocals stem，节省内存
    out = np.zeros((N_CHANNELS, total), dtype=np.float32)
    weight = np.zeros(total, dtype=np.float32)

    try:
        for i in range(n_chunks):
            start = i * stride
            end = min(start + N_SAMPLES, total)
            chunk = mix[:, start:end]
            if chunk.shape[1] < N_SAMPLES:
                chunk = np.pad(
                    chunk, ((0, 0), (0, N_SAMPLES - chunk.shape[1])), mode="constant"
                )
            x = chunk[np.newaxis, ...].astype(np.float32, copy=False)
            stems = sess.run(["stems"], {"mix": x})[0][0]  # (4, 2, N)
            vocals = stems[VOCALS_INDEX]
            clen = end - start
            w = window[:clen]
            out[:, start:end] += vocals[:, :clen] * w
            weight[start:end] += w
            if on_progress:
                on_progress((i + 1) / n_chunks)
    except SeparationError:
        raise
    except Exception as exc:
        raise SeparationError(f"人声分离推理失败：{exc}") from exc

    out /= np.maximum(weight, 1e-8)
    try:
        sf.write(out_path, out.T, sr, subtype="PCM_16")
    except Exception as exc:
        raise SeparationError(f"写入人声音频失败：{exc}") from exc
