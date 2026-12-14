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

  resultBox.hidden = false;
  requestAnimationFrame(drawPitchChart);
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
  const peakMidi = summary.highestMidi != null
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
    drawRoundRect(ctx, blockLeft(block), y(block.midi) - blockHeight / 2,
      Math.max(2, blockRight(block) - blockLeft(block) - 1), blockHeight,
      "rgba(255, 143, 163, 0.5)", "rgba(255, 143, 163, 0.9)");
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
    drawRoundRect(ctx, blockLeft(block), y(peakMidi) - blockHeight / 2,
      Math.max(6, blockRight(block) - blockLeft(block) - 1), blockHeight,
      "rgba(224, 72, 95, 0.9)", "#b32d47");
  }

  // ★ 用后端提供的时间区间补画最高音标记：即使中位数曲线把最高音抹平，
  //   这里也能在它真实出现的时间段画出醒目的大色块。
  const peakSegments = summary.highestSegments || [];
  for (const seg of peakSegments) {
    const left = Math.max(pad.l, xTime(seg.start));
    const right = Math.min(W - pad.r, xTime(seg.end));
    const w = Math.max(7, right - left);
    drawRoundRect(ctx, left, y(peakMidi) - blockHeight / 2, w, blockHeight,
      "rgba(224, 72, 95, 0.95)", "#a3273f");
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
