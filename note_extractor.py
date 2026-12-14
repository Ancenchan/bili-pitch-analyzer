"""从逐帧音高曲线提取稳定的主旋律音符。

思路借鉴 VocalPitchLab 的 main_notes.extract（滞回 + 最短时长 + 能量谷再分段），
针对本项目逐帧 midi 曲线做了简化适配：

1. 中值滤波平滑，压掉零星的八度野点；
2. 滞回判定换音：连续若干帧越过半音门限才确认新音，避免颤音被切成碎块；
3. 合并被极短间隙隔开的同名音，保留换气造成的真实间断；
4. 最短时长过滤，丢弃一闪而过的泛音；
5. 用 RMS 能量谷给「同音重复」补分界（可选）。
"""

from __future__ import annotations

import csv
import io
from dataclasses import dataclass

import numpy as np
from scipy.ndimage import median_filter

NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]

# 音符切分参数（秒 / 半音）
MEDIAN_FRAMES = 5
CHANGE_HOLD_SECONDS = 0.08       # 换音需持续这么久才确认
MIN_NOTE_SECONDS = 0.12          # 短于此的音符丢弃
SAME_NOTE_GAP_SECONDS = 0.04     # 同名音间隙小于此值则合并
HYSTERESIS_SEMITONES = 0.65      # 换音门限


def note_name(midi: int) -> str:
    return f"{NOTE_NAMES[int(midi) % 12]}{int(midi) // 12 - 1}"


def energy_valleys(times: np.ndarray, rms: np.ndarray,
                   prominence_db: float = 8.0) -> np.ndarray:
    """从 RMS 曲线找能量谷，作为同音再发音（re-articulation）的候选边界。"""
    from scipy.signal import find_peaks
    db = 20 * np.log10(np.maximum(rms, 1e-7))
    db = median_filter(db, size=3, mode="nearest")
    valleys, _ = find_peaks(-db, prominence=prominence_db, distance=8)
    return times[valleys]


def extract(times, midi, rms=None) -> list[dict]:
    """把逐帧 midi（可含 NaN）切成音符列表。

    返回每个音符：note / midi / start / end / duration_s / cents / hz。
    """
    times = np.asarray(times, dtype=float)
    midi = np.asarray(midi, dtype=float)
    if len(times) < 2:
        return []
    hop = float(np.median(np.diff(times)))
    if hop <= 0:
        return []

    finite = np.isfinite(midi)
    edges = np.diff(np.r_[False, finite, False].astype(int))
    hold = max(1, int(np.ceil(CHANGE_HOLD_SECONDS / hop - 1e-7)))
    min_len = max(1, int(np.ceil(MIN_NOTE_SECONDS / hop - 1e-7)))
    min_gap = max(1, int(np.ceil(SAME_NOTE_GAP_SECONDS / hop - 1e-7)))

    regions: list[list] = []
    for a, b in zip(np.where(edges == 1)[0], np.where(edges == -1)[0]):
        if b - a < 1:
            continue
        values = median_filter(midi[a:b], size=MEDIAN_FRAMES, mode="nearest")
        current = int(np.rint(values[0]))
        start = a
        pending = None
        count = 0
        for local, value in enumerate(values):
            i = a + local
            target = int(np.rint(value))
            if target != current and abs(value - current) > HYSTERESIS_SEMITONES:
                if target == pending:
                    count += 1
                else:
                    pending, count = target, 1
                if count >= hold:
                    boundary = i - count + 1
                    if boundary - start >= min_len:
                        regions.append([start, boundary, current])
                    start = boundary
                    current = target
                    pending, count = None, 0
            else:
                pending, count = None, 0
        if b - start >= 1:
            regions.append([start, b, current])

    # 合并被极短间隙隔开的同名音
    merged: list[list] = []
    for a, b, key in regions:
        if merged and key == merged[-1][2] and (a - merged[-1][1]) <= min_gap:
            merged[-1][1] = b
        else:
            merged.append([a, b, key])

    # 用能量谷给较长的同音段补分界（同音重复）
    if rms is not None and len(rms) >= len(times):
        valleys = energy_valleys(times, rms[:len(times)])
        cuts = np.searchsorted(times, valleys)
        split: list[list] = []
        for a, b, key in merged:
            start = a
            for cut in cuts[(cuts >= a + min_len) & (cuts <= b - min_len)]:
                before = midi[max(a, cut - 6):cut]
                after = midi[cut:min(b, cut + 6)]
                if np.isfinite(before).sum() < 3 or np.isfinite(after).sum() < 3:
                    continue
                if abs(float(np.nanmedian(before)) - key) > 0.6:
                    continue
                if abs(float(np.nanmedian(after)) - key) > 0.6:
                    continue
                if cut - start >= min_len:
                    split.append([start, int(cut), key])
                start = int(cut)
            split.append([start, b, key])
        merged = split

    # 生成结果
    result: list[dict] = []
    for a, b, key in merged:
        if b - a < min_len:
            continue
        seg = midi[a:b]
        seg = seg[np.isfinite(seg)]
        if not len(seg):
            continue
        center = float(np.median(seg))
        cents = (center - key) * 100
        start_s = float(times[a])
        end_s = float(times[b - 1] + hop)
        result.append({
            "note": note_name(key),
            "midi": int(key),
            "start": round(start_s, 2),
            "end": round(end_s, 2),
            "duration_s": round(end_s - start_s, 2),
            "cents": round(cents, 1),
            "hz": round(440 * 2 ** ((center - 69) / 12), 1),
        })
    result.sort(key=lambda n: n["start"])
    return result


def to_csv(notes: list[dict]) -> str:
    """导出成 UTF-8 BOM CSV，Excel 直接打开不乱码。"""
    fields = ["index", "note", "hz", "cents", "start_s", "end_s", "duration_s"]
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["序号", "音名", "频率Hz", "音分偏差", "开始秒", "结束秒", "时长秒"])
    for i, n in enumerate(notes, 1):
        writer.writerow([
            i, n["note"], n["hz"], n["cents"],
            n["start"], n["end"], n["duration_s"],
        ])
    return "\ufeff" + buf.getvalue()
