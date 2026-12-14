"""B 站音频音高分析：下载音频并用 pYIN 逐帧检测音高。"""

from __future__ import annotations

import os
import shutil
import subprocess
from urllib.parse import urlparse

import librosa
import numpy as np
import yt_dlp
from scipy.signal import butter, sosfilt

# ---- 分析参数 -------------------------------------------------------------
SAMPLE_RATE = 22050          # 22.05 kHz 足够覆盖人声与常见乐器
HOP_LENGTH = 512             # 帧移约 23 ms
FRAME_LENGTH = 2048          # 窗长约 93 ms
FMIN = float(librosa.note_to_hz("C2"))       # 全频段下限 65.4 Hz
FMIN_MELODY = float(librosa.note_to_hz("A2"))  # 人声/旋律模式下限 110 Hz
FMAX = float(librosa.note_to_hz("C7"))       # 2093 Hz
MELODY_HIGHPASS = 180        # 人声模式的高通截止频率，削弱贝斯与底鼓
CHUNK_SECONDS = 60           # 分块处理，兼顾内存与进度反馈
CHUNK_PAD_SECONDS = 2        # 块间重叠，避免边界误判
MAX_DURATION = 20 * 60       # 最长处理 20 分钟
TIMELINE_POINTS = 900        # 返回给前端的音高曲线点数

MODE_MELODY = "melody"
MODE_FULL = "full"
MODE_VOCALS = "vocals"  # AI 人声分离后只检测人声
MODES = (MODE_MELODY, MODE_FULL, MODE_VOCALS)

# 音高引擎：RMVPE（深度学习，默认）与 pYIN（自相关，回退）
ENGINE_RMVPE = "rmvpe"
ENGINE_PYIN = "pyin"

NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)


class AnalysisError(Exception):
    """对外可展示的分析错误。"""


def validate_url(raw_url: str) -> str:
    if not isinstance(raw_url, str) or len(raw_url) > 2048:
        raise AnalysisError("链接无效或过长。")
    url = raw_url.strip()
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower()
    allowed = host == "bilibili.com" or host.endswith(".bilibili.com") or host == "b23.tv"
    if parsed.scheme not in ("http", "https") or not allowed:
        raise AnalysisError("仅支持 bilibili.com 或 b23.tv 链接。")
    if parsed.username or parsed.password:
        raise AnalysisError("链接格式不合法。")
    return url


def to_netscape_cookies(raw: str) -> str:
    """把粘贴的 Cookie（SESSDATA 或整段 Cookie）转成 Netscape cookies.txt。"""
    text = (raw or "").strip()
    if not text:
        return ""
    if "\t" in text or text.startswith("#"):
        if not text.lstrip().startswith("#"):
            text = "# Netscape HTTP Cookie File\n" + text
        return text
    if "=" not in text:
        text = "SESSDATA=" + text
    lines = ["# Netscape HTTP Cookie File"]
    for part in text.split(";"):
        part = part.strip()
        if "=" not in part:
            continue
        name, value = (s.strip() for s in part.split("=", 1))
        if name:
            lines.append(f".bilibili.com\tTRUE\t/\tFALSE\t0\t{name}\t{value}")
    return "\n".join(lines) + "\n"


def _ffmpeg_path() -> str:
    path = shutil.which("ffmpeg")
    if not path:
        raise AnalysisError("未找到 FFmpeg，请先安装 FFmpeg 并加入 PATH。")
    return path


def download_audio(url: str, workdir: str, cookies_text: str = "", on_progress=None):
    """下载视频的最佳音频流，返回 (视频信息, 本地文件路径)。"""
    cookie_path = None
    if cookies_text.strip():
        cookie_path = os.path.join(workdir, "cookies.txt")
        with open(cookie_path, "w", encoding="utf-8") as f:
            f.write(to_netscape_cookies(cookies_text))

    def hook(d):
        if on_progress and d.get("status") == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            got = d.get("downloaded_bytes") or 0
            if total:
                on_progress(min(got / total, 1.0))

    opts = {
        "format": "bestaudio/best",
        "noplaylist": True,
        "outtmpl": os.path.join(workdir, "source.%(ext)s"),
        "quiet": True,
        "no_warnings": True,
        "restrictfilenames": True,
        "socket_timeout": 30,
        "retries": 5,
        "extractor_retries": 3,
        "fragment_retries": 5,
        "concurrent_fragment_downloads": 4,
        "http_chunk_size": 4 * 1024 * 1024,
        "max_filesize": 200 * 1024 * 1024,
        "ffmpeg_location": _ffmpeg_path(),
        "progress_hooks": [hook],
        "http_headers": {"User-Agent": USER_AGENT, "Referer": "https://www.bilibili.com/"},
    }
    if cookie_path:
        opts["cookiefile"] = cookie_path

    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=True)
    except yt_dlp.utils.DownloadError as exc:
        raise AnalysisError(f"音频下载失败：{exc}") from exc

    if info.get("_type") == "playlist":
        info = (info.get("entries") or [None])[0] or info
    duration = info.get("duration") or 0
    if duration and duration > MAX_DURATION:
        raise AnalysisError("视频超过 20 分钟，为避免长时间等待暂不支持分析。")

    src = None
    for item in info.get("requested_downloads") or []:
        candidate = item.get("filepath")
        if candidate and os.path.isfile(candidate):
            src = candidate
            break
    if not src:
        for name in os.listdir(workdir):
            if name.startswith("source.") and not name.endswith((".part", ".ytdl")):
                src = os.path.join(workdir, name)
                break
    if not src or not os.path.isfile(src):
        raise AnalysisError("未能获取音频文件，可能是视频需要登录或已失效。")
    return info, src


def to_wav(src: str, dst: str, *, sr: int = SAMPLE_RATE, channels: int = 1) -> None:
    """转成 wav 供后续处理。

    默认 22.05 kHz 单声道供 librosa/pYIN 读取；
    人声分离模式用 44.1 kHz 立体声（模型要求）。
    """
    result = subprocess.run(
        [_ffmpeg_path(), "-y", "-v", "error", "-i", src, "-vn", "-ac", str(channels),
         "-ar", str(sr), dst],
        capture_output=True, text=True,
    )
    if result.returncode != 0 or not os.path.isfile(dst):
        raise AnalysisError(f"音频转换失败：{result.stderr.strip()[:200] or 'FFmpeg 返回错误'}")


def to_playback_mp3(src: str, dst: str) -> None:
    """把下载的原音频转成适合网页播放的 128k 单声道 mp3。

    用原曲（含伴奏）而非分离后的人声，方便用户对照歌词定位最高音。
    单声道 + 128k 可显著减小体积，便于流式传输。
    """
    result = subprocess.run(
        [_ffmpeg_path(), "-y", "-v", "error", "-i", src, "-vn",
         "-ac", "1", "-codec:a", "libmp3lame", "-b:a", "128k", dst],
        capture_output=True, text=True,
    )
    if result.returncode != 0 or not os.path.isfile(dst):
        # 转码失败不应阻断音高分析，交由调用方忽略
        raise AnalysisError(f"播放音频转码失败：{result.stderr.strip()[:200] or 'FFmpeg 返回错误'}")


def prepare_signal(y: np.ndarray, sr: int, mode: str) -> np.ndarray:
    """人声/旋律模式先做高通滤波，削弱贝斯与底鼓对基频的干扰。"""
    if mode != MODE_MELODY:
        return y
    sos = butter(6, MELODY_HIGHPASS / (sr / 2), btype="highpass", output="sos")
    return sosfilt(sos, y).astype(np.float32)


def detect_pitch(y: np.ndarray, sr: int, fmin: float = FMIN, on_progress=None):
    """分块运行 pYIN，返回 (f0, voiced_flag, times)。"""
    total = len(y)
    chunk = CHUNK_SECONDS * sr
    pad = CHUNK_PAD_SECONDS * sr
    starts = list(range(0, total, chunk))
    f0_parts, flag_parts, time_parts = [], [], []
    for i, start in enumerate(starts):
        a = max(0, start - pad)
        b = min(total, start + chunk + pad)
        f0, voiced, _ = librosa.pyin(
            y[a:b], fmin=fmin, fmax=FMAX, sr=sr,
            frame_length=FRAME_LENGTH, hop_length=HOP_LENGTH,
        )
        times = librosa.times_like(f0, sr=sr, hop_length=HOP_LENGTH) + a / sr
        keep = (times >= start / sr) & (times < min(total, start + chunk) / sr)
        f0_parts.append(f0[keep])
        flag_parts.append(voiced[keep])
        time_parts.append(times[keep])
        if on_progress:
            on_progress((i + 1) / len(starts))
    return (
        np.concatenate(f0_parts),
        np.concatenate(flag_parts),
        np.concatenate(time_parts),
    )


def detect_pitch_rmvpe(y: np.ndarray, sr: int, on_progress=None, on_model=None):
    """用 RMVPE 深度学习模型检测音高，返回 (f0, voiced, times)。

    失败时抛出 RMVPEError，由调用方决定是否回退到 pYIN。
    """
    from rmvpe_pitch import RMVPEError, track
    try:
        f0, voiced, times, _confidence = track(
            y, sr, on_progress=on_progress, on_model_progress=on_model,
        )
        return f0, voiced, times
    except RMVPEError:
        raise
    except Exception as exc:  # noqa: BLE001 - 推理异常也应能回退
        raise RMVPEError(f"RMVPE 推理失败：{exc}") from exc


def note_name(midi: int) -> str:
    return f"{NOTE_NAMES[int(midi) % 12]}{int(midi) // 12 - 1}"


def _note_payload(midi: int) -> dict:
    return {
        "note": note_name(midi),
        "midi": int(midi),
        "hz": round(float(librosa.midi_to_hz(midi)), 1),
    }


def _longest_run(mask: np.ndarray) -> int:
    """返回布尔序列中最长连续 True 的长度（单位：帧）。"""
    if mask.size == 0 or not mask.any():
        return 0
    # 在 False 处切段，取最长一段
    padded = np.concatenate(([False], mask, [False]))
    changes = np.diff(padded.astype(int))
    starts = np.where(changes == 1)[0]
    ends = np.where(changes == -1)[0]
    return int((ends - starts).max()) if starts.size else 0


def _unfold_octave_ghosts(midi_round: np.ndarray, max_run: int) -> np.ndarray:
    """把"短暂跳到高八度又立刻掉回"的泛音鬼影整段折叠回低八度。

    pYIN 在换音/气口瞬间偶发把基频锁到高八度泛音（如 C#5→E6→D#5）。
    这类鬼影的特征是：一个**很短的连续高音段**，其紧邻的前后是低约一个
    八度的真实音。按连续段处理（而非逐帧），整段一起折叠。
    """
    out = midi_round.copy()
    n = len(out)
    if n < 3:
        return out

    # 切成若干"音高相近（±1 半音）"的连续段
    segments = []  # (start, end, representative_midi)
    s = 0
    for i in range(1, n + 1):
        if i == n or abs(int(out[i]) - int(out[s])) > 2:
            segments.append((s, i - 1, int(np.median(out[s:i]))))
            s = i

    for k, (a, b, mid) in enumerate(segments):
        length = b - a + 1
        if length > max_run:
            continue  # 持续够久 → 视为真实音，不折叠
        # 找前后相邻段（跳过极短的过渡段）
        prev_mid = segments[k - 1][2] if k > 0 else None
        next_mid = segments[k + 1][2] if k + 1 < len(segments) else None
        # 若任一侧邻域比本段低约一个八度，判为泛音鬼影
        ghost = False
        for neighbor in (prev_mid, next_mid):
            if neighbor is None:
                continue
            if 9 <= mid - neighbor <= 14:  # 本段高出一个八度左右
                ghost = True
                break
        if ghost:
            out[a:b + 1] = mid - 12
    return out


def summarize(times, f0, voiced, rms, duration, sr, use_rms_gate=True) -> dict:
    """把逐帧结果汇总成前端需要的统计信息。

    use_rms_gate=False 时（RMVPE 自带清浊判断）跳过 RMS 门限，
    避免气声/弱唱被误当作静音剔除。
    """
    # 帧间隔由 times 推断，兼容 RMVPE(10ms) 与 pYIN(23ms) 两种帧率
    if len(times) >= 2:
        frame_dt = float(np.median(np.diff(times)))
    else:
        frame_dt = HOP_LENGTH / sr
    rms_idx = np.clip(np.round(times / frame_dt).astype(int), 0, len(rms) - 1)
    rms_at = rms[rms_idx]
    if use_rms_gate:
        gate = float(np.percentile(rms_at, 99)) - 40.0  # 忽略比峰值低 40 dB 以上的静音
        valid = voiced & np.isfinite(f0) & (rms_at > gate)
    else:
        # RMVPE 已用 salience 置信度 + 频率范围做过清浊判断
        valid = voiced & np.isfinite(f0)
    if int(valid.sum()) < 10:
        raise AnalysisError("没能从音频中检测到稳定音高，可能是纯环境音或噪声。")

    midi_all = librosa.hz_to_midi(f0[valid])
    # 先折叠"短暂高八度泛音鬼影"，避免把尾音收尾处的假高音当成最高音。
    # 真实的高音会持续 0.3 秒以上； shorter 的高八度跳变多为泛音误锁。
    ghost_max_run = max(6, int(round(0.30 / frame_dt)))
    midi_clean = _unfold_octave_ghosts(np.round(midi_all).astype(int),
                                       max_run=ghost_max_run)
    midi_round = midi_clean
    counts = np.bincount(midi_round)
    frames = int(len(midi_round))

    # 音域取 P5–P95，避免个别离群帧把范围拉得过大
    p_low, p_high = np.percentile(midi_all, [5, 95])
    range_low, range_high = int(round(p_low)), int(round(p_high))
    if range_high <= range_low:
        range_high = range_low + 1

    # 极值判定：用"最长连续持续帧数"而非"总出现帧数"。
    # 真实演唱的音会连续持续多帧；泛音/窜扰只能凑出零散的少数帧。
    # 门限约 0.10 秒（对 22.05kHz/512 hop ≈ 4~5 帧）。
    min_run = max(3, int(round(0.10 / frame_dt)))
    present = np.nonzero(counts)[0]
    sustained = np.array([m for m in present
                          if _longest_run(midi_round == m) >= min_run])
    if sustained.size == 0:
        # 极端短音频：退化为出现帧数门控
        sustained = present[counts[present] >= 2]
    if sustained.size == 0:
        sustained = present
    lowest, highest = int(sustained.min()), int(sustained.max())

    # 最高音出现的时间区间：前端据此高亮，避免最高音被中位数曲线抹平后
    # 在块状图上只剩一个点甚至完全看不到。
    valid_times = times[valid]
    highest_hit = midi_round == highest
    highest_times = np.sort(valid_times[highest_hit])
    highest_segments = []
    if highest_times.size:
        gap = frame_dt * 4  # 允许 4 帧以内的间隙视为同一段
        seg_start = seg_end = float(highest_times[0])
        for t in highest_times[1:]:
            t = float(t)
            if t - seg_end <= gap:
                seg_end = t
            else:
                highest_segments.append({"start": round(seg_start, 2),
                                         "end": round(seg_end, 2)})
                seg_start = seg_end = t
        highest_segments.append({"start": round(seg_start, 2),
                                 "end": round(seg_end, 2)})
    highest_seconds = round(float(highest_hit.sum() * frame_dt), 1)

    mean_midi = float(np.mean(midi_clean))
    mean_note = int(round(mean_midi))

    # 音高（半音）出现次数 Top
    order = np.argsort(counts[present])[::-1][:14]
    top_notes = [
        {
            "note": note_name(int(present[i])),
            "midi": int(present[i]),
            "seconds": round(float(counts[present[i]] * frame_dt), 1),
            "ratio": round(float(counts[present[i]] / frames * 100), 1),
        }
        for i in order
    ]

    # 12 音级分布
    pc_counts = np.bincount(midi_round % 12, minlength=12).astype(float)
    pc_ratio = pc_counts / pc_counts.sum() * 100
    pitch_classes = [
        {"note": NOTE_NAMES[i], "ratio": round(float(pc_ratio[i]), 1)}
        for i in range(12)
    ]

    # 音高曲线：按时间分桶取中位数，空桶为 null
    # 桶数不超过原始帧数，短音频也能画成连续的线
    n = int(min(TIMELINE_POINTS, max(120, duration / frame_dt)))
    safe_duration = max(duration, 0.001)
    buckets = np.clip((times[valid] / safe_duration * n).astype(int), 0, n - 1)
    sort_idx = np.argsort(buckets)
    sorted_buckets = buckets[sort_idx]
    sorted_midi = midi_clean[sort_idx]
    bounds = np.searchsorted(sorted_buckets, np.arange(n + 1))
    timeline = []
    for i in range(n):
        seg = sorted_midi[bounds[i]:bounds[i + 1]]
        timeline.append(round(float(np.median(seg)), 2) if seg.size else None)

    voiced_ratio = float(valid.sum() / len(f0) * 100)

    # 音符提取：把连续音高曲线切成稳定的音符（音名/起止/时长/偏差）
    try:
        from note_extractor import extract as _extract_notes
        notes = _extract_notes(valid_times, midi_clean, rms_at)
    except Exception:  # noqa: BLE001 - 音符提取失败不影响核心统计
        notes = []

    return {
        "summary": {
            "rangeLow": _note_payload(range_low),
            "rangeHigh": _note_payload(range_high),
            "lowest": _note_payload(lowest),
            "highest": _note_payload(highest),
            "highestMidi": int(highest),
            "highestSegments": highest_segments,
            "highestSeconds": highest_seconds,
            "mean": _note_payload(mean_note),
            "meanHz": round(float(librosa.midi_to_hz(mean_midi)), 1),
            "meanMidi": round(mean_midi, 2),
            "voicedRatio": round(voiced_ratio, 1),
            "analyzedSeconds": round(float(valid.sum() * frame_dt), 1),
            "topPitchClass": NOTE_NAMES[int(np.argmax(pc_counts))],
        },
        "topNotes": top_notes,
        "pitchClasses": pitch_classes,
        "timeline": {"count": n, "values": timeline},
        "notes": notes,
    }


def analyze(url: str, cookies_text: str, mode: str = MODE_MELODY,
            on_download=None, on_pitch=None, on_separate=None,
            on_model=None, on_pitch_model=None,
            playback_path: str | None = None) -> dict:
    """完整流程：下载 → 转码 →（可选人声分离）→ 高通 → 音高检测 → 汇总。

    on_model 报告人声分离模型下载进度；on_pitch_model 报告 RMVPE 音高模型
    下载进度（未提供时回退到 on_model）。playback_path 若提供，会把原曲
    转码成 mp3 存到该路径供前端播放。
    """
    import tempfile

    if mode not in MODES:
        mode = MODE_MELODY

    workdir = tempfile.mkdtemp(prefix="pitch_")
    try:
        info, src = download_audio(url, workdir, cookies_text, on_progress=on_download)

        # 生成用于网页播放的音频（原曲，方便对照歌词）
        if playback_path:
            try:
                to_playback_mp3(src, playback_path)
            except AnalysisError:
                pass  # 播放音频可选，失败不影响分析

        wav = os.path.join(workdir, "audio.wav")

        if mode == MODE_VOCALS:
            # 人声分离模型要求 44.1 kHz 立体声
            from vocal_separator import SeparationError, separate_vocals

            sep_input = os.path.join(workdir, "sep_input.wav")
            to_wav(src, sep_input, sr=44100, channels=2)
            try:
                separate_vocals(
                    sep_input, wav,
                    on_progress=on_separate, on_model_progress=on_model,
                )
            except SeparationError as exc:
                raise AnalysisError(str(exc)) from exc
            os.remove(sep_input)
            # 分离出的人声是 44.1 kHz 立体声，检测前降回 22.05 kHz 单声道
            vocal_mono = os.path.join(workdir, "vocal_mono.wav")
            to_wav(wav, vocal_mono, sr=SAMPLE_RATE, channels=1)
            os.replace(vocal_mono, wav)
        else:
            to_wav(src, wav)

        y, sr = librosa.load(wav, sr=SAMPLE_RATE, mono=True)
        if y.size == 0:
            raise AnalysisError("音频为空，无法分析。")
        duration = float(len(y) / sr)

        # 人声分离模型与 RMVPE 模型都较大，串行使用：分离完立即释放，
        # 避免两个模型同时驻留导致 Render 免费层（512 MB）OOM。
        if mode == MODE_VOCALS:
            try:
                import vocal_separator
                vocal_separator.release_session()
            except Exception:
                pass

        fmin = FMIN_MELODY if mode in (MODE_MELODY, MODE_VOCALS) else FMIN
        engine = ENGINE_RMVPE
        use_rms_gate = False
        try:
            if os.environ.get("PITCH_DISABLE_RMVPE", "").lower() in ("1", "true", "yes"):
                raise AnalysisError("RMVPE 已通过环境变量禁用")
            # RMVPE 用 16 kHz 内部重采样，输入保留原始信号（模型对伴奏更稳健）。
            f0, voiced, times = detect_pitch_rmvpe(
                y, sr, on_progress=on_pitch,
                on_model=on_pitch_model if on_pitch_model else on_model,
            )
        except Exception as exc:  # noqa: BLE001 - 任何 RMVPE 异常都降级到 pYIN
            import logging
            logging.getLogger(__name__).warning("RMVPE 不可用，回退到 pYIN：%s", exc)
            engine = ENGINE_PYIN
            use_rms_gate = True
            y_det = prepare_signal(y, sr, mode)
            f0, voiced, times = detect_pitch(y_det, sr, fmin=fmin, on_progress=on_pitch)
        finally:
            # 检测完成后释放 RMVPE 会话，回收内存
            try:
                import rmvpe_pitch
                rmvpe_pitch.release_session()
            except Exception:
                pass

        rms = librosa.feature.rms(
            y=y, frame_length=FRAME_LENGTH, hop_length=HOP_LENGTH, center=True
        )[0]

        result = summarize(
            times, f0, voiced, rms, duration, sr, use_rms_gate=use_rms_gate
        )
        result["mode"] = mode
        result["engine"] = engine
        result["video"] = {
            "title": info.get("title") or "未命名视频",
            "uploader": info.get("uploader") or info.get("channel") or "",
            "duration": round(duration, 1),
            "thumbnail": info.get("thumbnail") or "",
            "webpageUrl": info.get("webpage_url") or url,
        }
        return result
    finally:
        shutil.rmtree(workdir, ignore_errors=True)
