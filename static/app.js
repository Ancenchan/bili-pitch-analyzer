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
  metaParts.push(result.mode === "full" ? "全频段" : "人声优先");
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
  let lo = Math.floor(minMidi / 12) * 12;
  let hi = Math.ceil(maxMidi / 12) * 12;
  if (hi - lo < 24) {
    const mid = (lo + hi) / 2;
    lo = Math.floor((mid - 12) / 12) * 12;
    hi = lo + 48;
  }

  const y = (m) => pad.t + ((hi - m) / (hi - lo)) * (H - pad.t - pad.b);
  const x = (i) => pad.l + ((i + 0.5) / n) * (W - pad.l - pad.r);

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
  if (!blocks.length) return;

  const step = (W - pad.l - pad.r) / n;
  const semitoneHeight = (H - pad.t - pad.b) / (hi - lo);
  const blockHeight = Math.max(4, Math.min(semitoneHeight * 0.8, 14));
  const topMidi = blocks.reduce((value, block) => Math.max(value, block.midi), -Infinity);

  const drawBlock = (block, fill, stroke) => {
    const left = Math.max(pad.l, x(block.start) - step / 2);
    const right = Math.min(W - pad.r, x(block.end) + step / 2);
    const width = Math.max(2, right - left - 1);
    const top = y(block.midi) - blockHeight / 2;
    const radius = Math.min(3, blockHeight / 2, width / 2);
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(left, top, width, blockHeight, radius);
    else ctx.rect(left, top, width, blockHeight);
    ctx.fillStyle = fill;
    ctx.fill();
    if (stroke) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  };

  for (const block of blocks) {
    drawBlock(block, "rgba(255, 143, 163, 0.5)", "rgba(255, 143, 163, 0.9)");
  }
  // 最高音用更深的颜色强调
  for (const block of blocks) {
    if (block.midi === topMidi) drawBlock(block, "rgba(224, 72, 95, 0.8)", "#d9425f");
  }

  // 最高音参考线与标注
  const topY = y(topMidi);
  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = "rgba(217, 66, 95, 0.45)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(pad.l, topY);
  ctx.lineTo(W - pad.r, topY);
  ctx.stroke();
  ctx.restore();

  ctx.font = '9px "Noto Sans SC", system-ui, sans-serif';
  ctx.textAlign = "right";
  ctx.textBaseline = "bottom";
  ctx.lineWidth = 3;
  ctx.strokeStyle = "rgba(255, 255, 255, 0.9)";
  const topLabel = `最高 ${midiNote(topMidi)}`;
  ctx.strokeText(topLabel, W - pad.r, topY - 3);
  ctx.fillStyle = "#d9425f";
  ctx.fillText(topLabel, W - pad.r, topY - 3);

  // 最高音块上方再标一次音名，避免视线跳到右侧
  ctx.textAlign = "center";
  for (const block of blocks) {
    if (block.midi !== topMidi) continue;
    const left = Math.max(pad.l, x(block.start) - step / 2);
    const right = Math.min(W - pad.r, x(block.end) + step / 2);
    const labelX = (left + right) / 2;
    const labelY = Math.max(pad.t + 8, topY - blockHeight / 2 - 5);
    ctx.strokeText(midiNote(topMidi), labelX, labelY);
    ctx.fillText(midiNote(topMidi), labelX, labelY);
  }

  // 持续较长的块直接标出音名
  ctx.font = '8px "Noto Sans SC", system-ui, sans-serif';
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineWidth = 3;
  for (const block of blocks) {
    const left = Math.max(pad.l, x(block.start) - step / 2);
    const right = Math.min(W - pad.r, x(block.end) + step / 2);
    if (right - left < 22) continue;
    const label = midiNote(block.midi);
    const centerX = (left + right) / 2;
    const centerY = y(block.midi);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
    ctx.strokeText(label, centerX, centerY);
    ctx.fillStyle = "#8f3048";
    ctx.fillText(label, centerX, centerY);
  }
}

let resizeTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(drawPitchChart, 150);
});
