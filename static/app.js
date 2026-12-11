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

  // 音高轨迹
  ctx.strokeStyle = "#ff8fa3";
  ctx.lineWidth = 1.4;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.globalAlpha = 0.9;
  ctx.beginPath();
  let drawing = false;
  for (let i = 0; i < n; i += 1) {
    const v = values[i];
    if (v == null) {
      drawing = false;
      continue;
    }
    const px = x(i);
    const py = y(v);
    if (!drawing) {
      ctx.moveTo(px, py);
      drawing = true;
    } else {
      ctx.lineTo(px, py);
    }
  }
  ctx.stroke();
  ctx.globalAlpha = 1;
}

let resizeTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(drawPitchChart, 150);
});
