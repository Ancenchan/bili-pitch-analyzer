const form = document.querySelector("#form");
// 本地运行时走同源 Flask 接口；GitHub Pages 上指向 Render 后端
const API_BASE = ["localhost", "127.0.0.1"].includes(location.hostname)
  ? ""
  : "https://bili-pitch-analyzer.onrender.com";
const urlInput = document.querySelector("#url");
const submitBtn = document.querySelector("#submit");
const statusBox = document.querySelector("#status");
const cookiesInput = document.querySelector("#cookies");
const modeGroup = document.querySelector("#modeGroup");

const progressPanel = document.querySelector("#progressPanel");
const stepsBox = document.querySelector("#steps");
const progressFill = document.querySelector("#progressFill");
const progressMessage = document.querySelector("#progressMessage");
const progressPercent = document.querySelector("#progressPercent");

const resultBox = document.querySelector("#result");
const STEPS = ["解析视频", "下载音频", "检测音高", "生成结果"];
const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

let pollTimer = null;
let lastResult = null;
let chartGeom = null;        // 图表坐标映射：{pad, W, H, n, duration, x0, x1}
let chartHits = [];          // 色块命中区：[{left,right,top,bottom,midi,note,time,isPeak}]
let peakSegments = [];       // 最高音时间区间 [{start,end}]
let peakMidi = null;
let audioEl = null;
let playheadEl = null;
let mode = "melody";

/* ---------- 分析模式 ---------- */
modeGroup.addEventListener("click", (event) => {
  const btn = event.target.closest(".seg-btn");
  if (!btn) return;
  mode = btn.dataset.mode;
  modeGroup.querySelectorAll(".seg-btn").forEach((item) => {
    item.classList.toggle("active", item === btn);
  });
});

/* ---------- Cookie 本地记忆 ---------- */
(function initCookies() {
  try {
    cookiesInput.value = localStorage.getItem("bili_cookies") || "";
  } catch (e) { /* ignore */ }
  cookiesInput.addEventListener("input", () => {
    try { localStorage.setItem("bili_cookies", cookiesInput.value); } catch (e) { /* ignore */ }
  });
})();

/* ---------- 工具 ---------- */
function midiNote(midi) {
  const name = NOTE_NAMES[((midi % 12) + 12) % 12];
  return `${name}${Math.floor(midi / 12) - 1}`;
}

function fmtTime(seconds) {
  const s = Math.max(0, Math.round(seconds));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

function showError(message) {
  statusBox.textContent = message;
  statusBox.classList.add("show", "error");
}

function clearError() {
  statusBox.textContent = "";
  statusBox.classList.remove("show", "error");
}

function setBusy(busy) {
  submitBtn.disabled = busy;
  submitBtn.textContent = busy ? "分析中…" : "开始分析";
}

function renderSteps(current) {
  stepsBox.innerHTML = "";
  STEPS.forEach((label, i) => {
    const el = document.createElement("div");
    el.className = "step" + (i < current ? " done" : i === current ? " active" : "");
    const dot = document.createElement("span");
    dot.className = "dot";
    el.appendChild(dot);
    el.appendChild(document.createTextNode(label));
    stepsBox.appendChild(el);
  });
}

/* ---------- 提交与轮询 ---------- */
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const url = urlInput.value.trim();
  if (!url) return;

  clearError();
  clearTimeout(pollTimer);
  resultBox.hidden = true;
  progressPanel.hidden = false;
  renderSteps(0);
  progressFill.style.width = "2%";
  progressMessage.textContent = "正在创建任务…";
  progressPercent.textContent = "2%";
  setBusy(true);

  try {
    const res = await fetch(`${API_BASE}/api/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, cookies: cookiesInput.value.trim(), mode }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "提交失败，请稍后重试。");
    poll(data.jobId);
  } catch (err) {
    progressPanel.hidden = true;
    showError(err.message || "网络异常，请确认本地服务已启动。");
    setBusy(false);
  }
});

async function poll(jobId) {
  try {
    const res = await fetch(`${API_BASE}/api/job/${jobId}`);
    const job = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(job.error || "查询任务失败。");

    progressPanel.hidden = false;
    renderSteps(job.step || 0);
    const pct = Math.max(0, Math.min(100, job.progress || 0));
    progressFill.style.width = `${pct}%`;
    progressPercent.textContent = `${Math.round(pct)}%`;
    progressMessage.textContent = job.message || "处理中…";

    if (job.status === "done") {
      progressPanel.hidden = true;
      setBusy(false);
      renderResult(job.result);
      return;
    }
    if (job.status === "error") {
      progressPanel.hidden = true;
      setBusy(false);
      showError(job.error || "分析失败，请稍后重试。");
      return;
    }
    pollTimer = setTimeout(() => poll(jobId), 800);
  } catch (err) {
    progressPanel.hidden = true;
    setBusy(false);
    showError(err.message || "网络异常，请稍后重试。");
  }
}

/* ---------- 渲染结果 ---------- */
function renderResult(result) {
  if (!result) return;
  lastResult = result;

  const video = result.video || {};
  const summary = result.summary || {};

  const thumb = document.querySelector("#thumb");
  if (video.thumbnail) {
    thumb.src = video.thumbnail;
    thumb.alt = video.title || "";
  } else {
    thumb.removeAttribute("src");
  }
  document.querySelector("#title").textContent = video.title || "未命名视频";

  const metaParts = [];
  if (video.uploader) metaParts.push(video.uploader);
  if (video.duration) metaParts.push(`时长 ${fmtTime(video.duration)}`);
  const modeLabels = { full: "全频段", vocals: "AI 分离人声", melody: "人声优先" };
  metaParts.push(modeLabels[result.mode] || "人声优先");
  if (summary.voicedRatio != null) metaParts.push(`有效检测 ${summary.voicedRatio}%`);
  document.querySelector("#songMeta").textContent = metaParts.join(" · ");

  const low = summary.rangeLow || {};
  const high = summary.rangeHigh || {};
  document.querySelector("#statRange").textContent = `${low.note || "–"} – ${high.note || "–"}`;
  document.querySelector("#statRangeSub").textContent =
    `${low.hz || "–"} – ${high.hz || "–"} Hz`;

  const highest = summary.highest || {};
  const lowest = summary.lowest || {};
  document.querySelector("#statHigh").textContent = highest.note || "–";
  document.querySelector("#statHighSub").textContent = `${highest.hz || "–"} Hz`;
  document.querySelector("#statLow").textContent = lowest.note || "–";
  document.querySelector("#statLowSub").textContent = `${lowest.hz || "–"} Hz`;
  document.querySelector("#statMean").textContent = summary.mean?.note || "–";
  document.querySelector("#statMeanSub").textContent = `${summary.meanHz || "–"} Hz`;

  document.querySelector("#chartMeta").textContent =
    `有效检测 ${summary.voicedRatio ?? "–"}% · 共 ${fmtTime(video.duration || 0)}`;
  document.querySelector("#topPitchClass").textContent = summary.topPitchClass || "–";

  renderNoteBars(result.topNotes || []);
  renderPitchClasses(result.pitchClasses || [], summary.topPitchClass);

  // 播放相关状态
  peakSegments = summary.highestSegments || [];
  peakMidi = summary.highestMidi != null ? summary.highestMidi : null;

  audioEl = document.querySelector("#audio");
  const player = document.querySelector("#player");
  const jumpBtn = document.querySelector("#jumpPeak");
  playheadEl = document.querySelector("#playhead");

  if (result.audioUrl) {
    audioEl.src = `${API_BASE}${result.audioUrl}`;
    audioEl.load();
    player.hidden = false;
    jumpBtn.disabled = peakSegments.length === 0;
  } else {
    audioEl.removeAttribute("src");
    player.hidden = true;
  }

  // 音符表需要用到 audioEl 做点击跳转，放在播放器初始化之后
  renderNotesTable(result.notes || [], result.jobId);

  resultBox.hidden = false;
  requestAnimationFrame(drawPitchChart);
}

/* 跳到最高音所在区间，提前 1.5 秒开始播放，方便听到对应歌词 */
function jumpToPeak() {
  if (!audioEl || !peakSegments.length) return;
  const start = Math.max(0, peakSegments[0].start - 1.5);
  try {
    audioEl.currentTime = start;
    audioEl.play().catch(() => {});
  } catch (e) { /* ignore */ }
}

/* 更新播放进度竖线位置 */
function updatePlayhead() {
  if (!audioEl || !playheadEl || !chartGeom) return;
  const t = audioEl.currentTime;
  const { pad, W, duration, x0, x1 } = chartGeom;
  if (!duration || t < 0) { playheadEl.hidden = true; return; }
  const px = x0 + (t / duration) * (x1 - x0);
  if (px < pad.l || px > W - pad.r) { playheadEl.hidden = true; return; }
  playheadEl.hidden = false;
  playheadEl.style.left = `${px}px`;
}

/* 前端本地生成音符 CSV 并下载（不依赖后端端点，避免代理 502） */
function downloadNotesCsv(notes) {
  const header = ["序号", "音名", "频率Hz", "音分偏差", "开始秒", "结束秒", "时长秒"];
  const esc = (v) => {
    const s = String(v ?? "");
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const rows = notes.map((n, i) => [
    i + 1, n.note, n.hz, n.cents, n.start, n.end, n.duration_s,
  ]);
  const csv = "\ufeff" + [header, ...rows].map((r) => r.map(esc).join(",")).join("\r\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  const title = ((lastResult && lastResult.video && lastResult.video.title) || "notes")
    .replace(/[\\/:*?"<>|\r\n]+/g, "_").slice(0, 40);
  a.download = `${title || "notes"}_notes.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* 渲染识别出的音符表格，点击行跳转播放 */
function renderNotesTable(notes, jobId) {
  const card = document.querySelector("#notesCard");
  const tbody = document.querySelector("#notesBody");
  const dlBtn = document.querySelector("#downloadNotes");
  tbody.innerHTML = "";
  if (!notes.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  document.querySelector("#notesMeta").textContent = `共 ${notes.length} 个音符`;
  dlBtn.disabled = false;
  dlBtn.onclick = () => downloadNotesCsv(notes);

  notes.forEach((n, i) => {
    const tr = document.createElement("tr");
    tr.className = "note-row";
    if (audioEl) tr.classList.add("clickable");
    const cents = n.cents > 0 ? `+${n.cents}` : `${n.cents}`;
    const cells = [
      String(i + 1),
      n.note || "–",
      n.hz != null ? `${n.hz}` : "–",
      `${cents}¢`,
      fmtTime(n.start || 0),
      fmtTime(n.end || 0),
      `${n.duration_s != null ? n.duration_s : "–"}s`,
    ];
    cells.forEach((text, ci) => {
      const td = document.createElement("td");
      td.textContent = text;
      if (ci === 1) td.classList.add("note-name-cell");
      tr.appendChild(td);
    });
    if (audioEl) {
      tr.title = "点击跳转播放";
      tr.addEventListener("click", () => {
        try {
          audioEl.currentTime = Math.max(0, (n.start || 0) - 0.3);
          audioEl.play().catch(() => {});
        } catch (e) { /* ignore */ }
      });
    }
    tbody.appendChild(tr);
  });
}

function renderNoteBars(notes) {
  const box = document.querySelector("#noteBars");
  box.innerHTML = "";
  if (!notes.length) {
    box.innerHTML = '<p class="hint">暂无数据</p>';
    return;
  }
  const maxRatio = Math.max(...notes.map((n) => n.ratio), 0.1);
  notes.forEach((item) => {
    const row = document.createElement("div");
    row.className = "bar-row";

    const name = document.createElement("span");
    name.className = "bar-note";
    name.textContent = item.note;

    const track = document.createElement("div");
    track.className = "bar-track";
    const fill = document.createElement("div");
    fill.className = "bar-fill";
    fill.style.width = `${Math.max(2, (item.ratio / maxRatio) * 100)}%`;
    track.appendChild(fill);

    const pct = document.createElement("span");
    pct.className = "bar-pct";
    pct.textContent = `${item.ratio}%`;

    row.append(name, track, pct);
    box.appendChild(row);
  });
}

function renderPitchClasses(classes, topName) {
  const box = document.querySelector("#pcChart");
  box.innerHTML = "";
  if (!classes.length) return;
  const maxRatio = Math.max(...classes.map((c) => c.ratio), 0.1);
  classes.forEach((item) => {
    const col = document.createElement("div");
    col.className = "pc-col" + (item.note === topName ? " top" : "");
    const bar = document.createElement("div");
    bar.className = "pc-bar";
    bar.style.height = `${Math.max(3, (item.ratio / maxRatio) * 100)}%`;
    bar.title = `${item.note}: ${item.ratio}%`;
    const label = document.createElement("span");
    label.textContent = item.note;
    col.append(bar, label);
    box.appendChild(col);
  });
}

/* ---------- 音高曲线 ---------- */

/**
 * 按时间分片统计主导音高，再把相邻同音高的片合并成块。
 * 每块代表一小段时间内的稳定音高，避免逐帧抖动把图变成零散噪点。
 */
function buildPitchBlocks(values, binCount = 90) {
  const n = values.length;
  const blocks = [];
  const size = n / binCount;
  for (let b = 0; b < binCount; b += 1) {
    const start = Math.floor(b * size);
    const end = Math.min(n, Math.floor((b + 1) * size)) - 1;
    if (end < start) continue;

    const counts = new Map();
    let voiced = 0;
    let sum = 0;
    for (let i = start; i <= end; i += 1) {
      const value = values[i];
      if (value == null) continue;
      const note = Math.round(value);
      counts.set(note, (counts.get(note) || 0) + 1);
      voiced += 1;
      sum += value;
    }
    if (!voiced) continue;

    const mean = sum / voiced;
    let midi = null;
    let best = -1;
    for (const [candidate, count] of counts) {
      if (count > best
        || (count === best && Math.abs(candidate - mean) < Math.abs(midi - mean))) {
        best = count;
        midi = candidate;
      }
    }

    const prev = blocks[blocks.length - 1];
    if (prev && prev.midi === midi && prev.end >= start - size) {
      prev.end = end;
    } else {
      blocks.push({ start, end, midi });
    }
  }
  return blocks;
}

function drawPitchChart() {
  const canvas = document.querySelector("#pitchChart");
  if (!lastResult || !lastResult.timeline) return;
  const values = lastResult.timeline.values || [];
  const n = values.length;
  if (!n) return;

  const rect = canvas.getBoundingClientRect();
  if (!rect.width) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);

  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, rect.width, rect.height);

  const W = rect.width;
  const H = rect.height;
  const pad = { l: 40, r: 12, t: 14, b: 26 };
  const duration = lastResult.video?.duration || n;

  const present = values.filter((v) => v != null);
  if (!present.length) return;
  let minMidi = Math.min(...present);
  let maxMidi = Math.max(...present);

  // 最高音以统计卡片的口径为准，与右上角"最高音"保持一致
  const summary = lastResult.summary || {};
  peakMidi = summary.highestMidi != null
    ? summary.highestMidi
    : Math.round(maxMidi);
  // 保证最高音一定在纵轴范围内
  maxMidi = Math.max(maxMidi, peakMidi);

  let lo = Math.floor(minMidi / 12) * 12;
  let hi = Math.ceil(maxMidi / 12) * 12;
  if (hi - lo < 24) {
    const mid = (lo + hi) / 2;
    lo = Math.floor((mid - 12) / 12) * 12;
    hi = lo + 48;
  }
  // 最高音那一行上方留一行空间给标注
  if (peakMidi >= hi) hi += 12;

  const y = (m) => pad.t + ((hi - m) / (hi - lo)) * (H - pad.t - pad.b);
  const x = (i) => pad.l + ((i + 0.5) / n) * (W - pad.l - pad.r);
  const xTime = (sec) => pad.l + (sec / Math.max(duration, 0.001)) * (W - pad.l - pad.r);

  // 缓存几何信息供交互（hover / 点击跳转 / 播放线）使用
  chartGeom = { pad, W, H, n, duration, x0: pad.l, x1: W - pad.r };
  chartHits = [];

  // 八度横向参考线（每个 C）
  ctx.font = '10px "Noto Sans SC", system-ui, sans-serif';
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  for (let m = lo; m <= hi; m += 12) {
    const yy = y(m);
    ctx.strokeStyle = "rgba(255, 211, 221, 0.6)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.l, yy);
    ctx.lineTo(W - pad.r, yy);
    ctx.stroke();
    ctx.fillStyle = "#c4aab3";
    ctx.fillText(midiNote(m), pad.l - 6, yy);
  }

  // 时间刻度
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  const ticks = 5;
  for (let i = 0; i <= ticks; i += 1) {
    const xx = pad.l + (i / ticks) * (W - pad.l - pad.r);
    ctx.strokeStyle = "rgba(255, 211, 221, 0.35)";
    ctx.beginPath();
    ctx.moveTo(xx, pad.t);
    ctx.lineTo(xx, H - pad.b);
    ctx.stroke();
    ctx.fillStyle = "#c4aab3";
    ctx.fillText(fmtTime((duration * i) / ticks), xx, H - pad.b + 7);
  }

  // 音高块：每个方块代表一段持续音高
  const blocks = buildPitchBlocks(values);
  const step = (W - pad.l - pad.r) / n;
  const semitoneHeight = (H - pad.t - pad.b) / (hi - lo);
  const blockHeight = Math.max(4, Math.min(semitoneHeight * 0.8, 14));

  const blockLeft = (b) => Math.max(pad.l, x(b.start) - step / 2);
  const blockRight = (b) => Math.min(W - pad.r, x(b.end) + step / 2);

  // ★ 最高音整行高亮带：让最高音一眼可见，不再只是一个点
  if (blocks.length) {
    const peakY = y(peakMidi);
    const bandH = Math.max(18, semitoneHeight * 2.2);
    ctx.fillStyle = "rgba(224, 72, 95, 0.10)";
    ctx.fillRect(pad.l, peakY - bandH / 2, W - pad.l - pad.r, bandH);
  }

  // 普通音高块
  for (const block of blocks) {
    if (block.midi === peakMidi) continue; // 最高音块单独画，确保盖在上层
    const left = blockLeft(block), right = blockRight(block);
    const cy = y(block.midi);
    drawRoundRect(ctx, left, cy - blockHeight / 2,
      Math.max(2, right - left - 1), blockHeight,
      "rgba(255, 143, 163, 0.5)", "rgba(255, 143, 163, 0.9)");
    chartHits.push({
      left, right, top: cy - blockHeight / 2, bottom: cy + blockHeight / 2,
      midi: block.midi, note: midiNote(block.midi),
      time: (block.start / n) * duration, isPeak: false,
    });
  }

  // 最长持续音名标注（非最高音）
  ctx.font = '8px "Noto Sans SC", system-ui, sans-serif';
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const block of blocks) {
    if (block.midi === peakMidi) continue;
    const width = blockRight(block) - blockLeft(block);
    if (width < 22) continue;
    const cx = (blockLeft(block) + blockRight(block)) / 2;
    const cy = y(block.midi);
    strokeAndFillText(ctx, midiNote(block.midi), cx, cy, "#8f3048", "rgba(255,255,255,0.85)", 3);
  }

  // ★ 最高音块：醒目的深红大色块（与统计卡片同口径）
  const peakBlocks = blocks.filter((b) => b.midi === peakMidi);
  for (const block of peakBlocks) {
    const left = blockLeft(block), right = blockRight(block);
    const cy = y(peakMidi);
    drawRoundRect(ctx, left, cy - blockHeight / 2,
      Math.max(6, right - left - 1), blockHeight,
      "rgba(224, 72, 95, 0.9)", "#b32d47");
    chartHits.push({
      left, right, top: cy - blockHeight / 2, bottom: cy + blockHeight / 2,
      midi: peakMidi, note: midiNote(peakMidi),
      time: (block.start / n) * duration, isPeak: true,
    });
  }

  // ★ 用后端提供的时间区间补画最高音标记：即使中位数曲线把最高音抹平，
  //   这里也能在它真实出现的时间段画出醒目的大色块。
  peakSegments = summary.highestSegments || [];
  for (const seg of peakSegments) {
    const left = Math.max(pad.l, xTime(seg.start));
    const right = Math.min(W - pad.r, xTime(seg.end));
    const w = Math.max(7, right - left);
    const cy = y(peakMidi);
    drawRoundRect(ctx, left, cy - blockHeight / 2, w, blockHeight,
      "rgba(224, 72, 95, 0.95)", "#a3273f");
    chartHits.push({
      left, right: left + w, top: cy - blockHeight / 2, bottom: cy + blockHeight / 2,
      midi: peakMidi, note: midiNote(peakMidi),
      time: seg.start, isPeak: true,
    });
  }

  // 最高音虚线参考线 + 整行标注
  const peakY = y(peakMidi);
  ctx.save();
  ctx.setLineDash([5, 4]);
  ctx.strokeStyle = "rgba(217, 66, 95, 0.7)";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(pad.l, peakY);
  ctx.lineTo(W - pad.r, peakY);
  ctx.stroke();
  ctx.restore();

  const peakLabel = summary.highest?.note
    ? `最高音 ${summary.highest.note}`
    : `最高音 ${midiNote(peakMidi)}`;
  ctx.font = 'bold 11px "Noto Sans SC", system-ui, sans-serif';
  ctx.textAlign = "right";
  ctx.textBaseline = "bottom";
  strokeAndFillText(ctx, peakLabel, W - pad.r - 2, peakY - blockHeight / 2 - 4,
    "#b32d47", "rgba(255,255,255,0.95)", 3.5);

  // 最高音块上方标注音名
  ctx.font = 'bold 9px "Noto Sans SC", system-ui, sans-serif';
  ctx.textAlign = "center";
  const label = midiNote(peakMidi);
  for (const block of peakBlocks) {
    const cx = (blockLeft(block) + blockRight(block)) / 2;
    const ly = Math.max(pad.t + 8, peakY - blockHeight / 2 - 5);
    strokeAndFillText(ctx, label, cx, ly, "#b32d47", "rgba(255,255,255,0.95)", 3);
  }

  updatePlayhead();
}

/* 画圆角矩形音高块 */
function drawRoundRect(ctx, left, top, width, height, fill, stroke) {
  ctx.beginPath();
  const radius = Math.min(3, height / 2, width / 2);
  if (ctx.roundRect) ctx.roundRect(left, top, width, height, radius);
  else ctx.rect(left, top, width, height);
  ctx.fillStyle = fill;
  ctx.fill();
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1;
    ctx.stroke();
  }
}

/* 带白边的文字，保证在色块上清晰 */
function strokeAndFillText(ctx, text, x, y, color, strokeColor, lineWidth) {
  ctx.lineWidth = lineWidth || 3;
  ctx.strokeStyle = strokeColor || "rgba(255,255,255,0.9)";
  ctx.strokeText(text, x, y);
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
}

let resizeTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(drawPitchChart, 150);
});


/* ---------- 图表交互：hover 提示 / 点击跳转 / 播放联动 ---------- */
const chartCanvas = document.querySelector("#pitchChart");
const chartTip = document.querySelector("#chartTip");
const chartWrap = document.querySelector("#chartWrap");

function hitTest(mx, my) {
  // 优先命中最高音块（后加入），y 方向给 6px 容差
  for (let i = chartHits.length - 1; i >= 0; i -= 1) {
    const h = chartHits[i];
    if (mx >= h.left - 1 && mx <= h.right + 1 &&
        my >= h.top - 6 && my <= h.bottom + 6) return h;
  }
  return null;
}

chartCanvas.addEventListener("mousemove", (event) => {
  if (!chartGeom || !chartHits.length) return;
  const rect = chartCanvas.getBoundingClientRect();
  const mx = event.clientX - rect.left;
  const my = event.clientY - rect.top;
  const hit = hitTest(mx, my);
  if (!hit) { chartTip.hidden = true; return; }

  const endT = hit.time + Math.max(0.5, (hit.right - hit.left) /
    Math.max(1, chartGeom.x1 - chartGeom.x0) * chartGeom.duration);
  const timeText = `${fmtTime(hit.time)} – ${fmtTime(endT)}`;
  const peakTag = hit.isPeak ? ' <span class="tip-peak">★ 最高音</span>' : "";
  chartTip.innerHTML = `<b>${hit.note}</b> · ${timeText}${peakTag}<br>点击跳转播放`;
  chartTip.hidden = false;
  // 定位在鼠标上方，限制在容器内
  const tipX = Math.max(60, Math.min(rect.width - 60, mx));
  chartTip.style.left = `${tipX}px`;
  chartTip.style.top = `${Math.max(30, my - 8)}px`;
});

chartCanvas.addEventListener("mouseleave", () => { chartTip.hidden = true; });

chartCanvas.addEventListener("click", (event) => {
  if (!audioEl || !chartGeom || !audioEl.src) return;
  const rect = chartCanvas.getBoundingClientRect();
  const mx = event.clientX - rect.left;
  const my = event.clientY - rect.top;
  const hit = hitTest(mx, my);
  let t;
  if (hit) {
    t = hit.time;
  } else {
    const { x0, x1, duration, pad, W } = chartGeom;
    if (mx < pad.l || mx > W - pad.r) return;
    t = ((mx - x0) / (x1 - x0)) * duration;
  }
  try {
    audioEl.currentTime = Math.max(0, t);
    audioEl.play().catch(() => {});
  } catch (e) { /* ignore */ }
});

document.querySelector("#jumpPeak").addEventListener("click", jumpToPeak);

const audioNode = document.querySelector("#audio");
if (audioNode) {
  audioNode.addEventListener("timeupdate", updatePlayhead);
  audioNode.addEventListener("seeked", updatePlayhead);
  audioNode.addEventListener("play", updatePlayhead);
  audioNode.addEventListener("pause", updatePlayhead);
}
