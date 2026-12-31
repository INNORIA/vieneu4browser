/*!
 * vieneu4browser — app.js
 * Giao diện: nạp worker, chọn giọng, tổng hợp, phát và tải WAV.
 */
'use strict';

const $ = (id) => document.getElementById(id);
const els = {
  models: $('models'), loadModel: $('loadModel'), progress: $('progress'), loadNote: $('loadNote'),
  loadBadge: $('loadBadge'), barFill: $('barFill'), loadLabel: $('loadLabel'),
  loadBytes: $('loadBytes'), appCard: $('appCard'), statThreads: $('statThreads'),
  text: $('text'), voice: $('voice'), voiceHint: $('voiceHint'),
  speed: $('speed'), speedOut: $('speedOut'), steps: $('steps'), stepsOut: $('stepsOut'),
  cfg: $('cfg'), cfgOut: $('cfgOut'), synth: $('synth'), download: $('download'),
  stop: $('stop'), status: $('status'), player: $('player'), audio: $('audio'),
  playerMeta: $('playerMeta'), chunks: $('chunks'), details: $('details'),
};

const state = {
  active: null,
  loading: false,
  busy: false,
  voices: [],
  lastWav: null,          // ArrayBuffer wav 16-bit
  lastMeta: null,
  audioUrl: null,
  reqId: 0,
  chunks: [],
};

const fmtBytes = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.round(n / 1e3) + ' kB');
const fmtTime = (ms) => (ms < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(1) + ' s');

// ── Worker ─────────────────────────────────────────────────────────────────
let worker = null;
const modelNames = { lite: 'Lite', hq: 'High Quality' };
const selected = () => els.models.querySelector(':checked').value;
const defaultNote = els.loadNote.textContent;

function syncControls() {
  const ready = state.active === selected();
  els.models.disabled = state.busy || state.loading;
  els.synth.disabled = state.busy || !ready;
  els.loadModel.classList.toggle('hidden', ready || state.busy);
  els.loadModel.textContent = state.loading ? 'Huỷ tải' : `Tải ${modelNames[selected()]}`;
  els.progress.classList.toggle('hidden', !state.loading);
  els.loadBadge.classList.toggle('hidden', !state.active && !state.loading);
  els.loadBadge.classList.toggle('ok', !!state.active);
  els.loadBadge.classList.remove('error');
  els.loadBadge.textContent = state.loading ? 'đang tải' : `${modelNames[state.active]} đang dùng`;
  els.loadNote.textContent = state.loading ? `Đang nạp ${modelNames[selected()]}…`
    : !state.active ? defaultNote
    : ready ? `${state.voices.length} giọng đọc · ${state.lexiconWords.toLocaleString('vi-VN')} mục từ điển phiên âm.`
    : `Bấm Tải ${modelNames[selected()]} để chuyển model. Văn bản và các thiết lập sẽ được giữ lại.`;
}

function terminateWorker() {
  worker?.terminate();
  worker = null;
  state.active = null;
  state.loading = false;
  els.statThreads.textContent = '—';
}

els.models.addEventListener('change', syncControls);
els.loadModel.addEventListener('click', () => {
  const cancel = state.loading;
  terminateWorker();
  state.loading = !cancel;
  syncControls();
  if (cancel) return;
  els.barFill.style.width = '0%';
  els.loadBytes.textContent = '';
  els.loadLabel.textContent = 'Khởi động worker…';
  try {
    worker = new Worker('worker.js?v=2');
    worker.onmessage = onMessage;
    worker.onerror = (e) => {
      if (e.target === worker) fail(e.message || 'Worker lỗi');
    };
    worker.postMessage({ type: 'load', variant: selected() });
  } catch (err) {
    fail(err.message);
  }
});

function onMessage(e) {
  if (e.target !== worker) return;
  const msg = e.data || {};
  switch (msg.type) {
    case 'status':
      els.loadLabel.textContent = msg.message;
      break;
    case 'progress': {
      const pct = msg.total ? Math.min(100, (msg.loaded / msg.total) * 100) : 0;
      els.barFill.style.width = Math.max(2, pct).toFixed(1) + '%';
      els.loadLabel.textContent = msg.label;
      els.loadBytes.textContent = msg.total ? `${fmtBytes(msg.loaded)} / ${fmtBytes(msg.total)}` : fmtBytes(msg.loaded);
      break;
    }
    case 'ready':
      onReady(msg);
      break;
    case 'chunk':
      renderStreamingChunk(msg);
      break;
    case 'result':
      onResult(msg);
      break;
    case 'error':
      fail(msg.message, !!msg.id);
      break;
  }
}

function fail(message, synthesis = false) {
  state.busy = false;
  els.download.disabled = !state.lastWav;
  if (synthesis) {
    els.status.textContent = message;
    els.status.classList.add('error');
    syncControls();
    return;
  }
  terminateWorker();
  syncControls();
  els.loadBadge.textContent = 'lỗi';
  els.loadBadge.classList.remove('hidden');
  els.loadBadge.classList.add('error');
  els.loadNote.textContent = message;
  els.loadModel.textContent = 'Thử tải lại';
}

function onReady(msg) {
  state.loading = false;
  state.active = selected();
  state.voices = msg.voices || [];
  state.lexiconWords = msg.lexiconWords || 0;
  els.statThreads.textContent = String(msg.threads || 1);
  els.appCard.classList.remove('hidden');
  fillVoices(els.voice.value || msg.defaultVoice);
  syncControls();
}

function fillVoices(defaultVoice) {
  els.voice.innerHTML = '';
  for (const v of state.voices) {
    const opt = document.createElement('option');
    opt.value = v.name;
    opt.textContent = v.description ? `${v.name} — ${v.description}` : v.name;
    if (v.name === defaultVoice) opt.selected = true;
    els.voice.appendChild(opt);
  }
  updateVoiceHint();
}

function updateVoiceHint() {
  const v = state.voices.find((x) => x.name === els.voice.value);
  const g = v && v.gender === 'male' ? 'nam' : v && v.gender === 'female' ? 'nữ' : '';
  els.voiceHint.textContent = g ? `Giọng ${g}` : '';
}

// ── Điều khiển ─────────────────────────────────────────────────────────────
for (const [el, out] of [[els.speed, els.speedOut], [els.steps, els.stepsOut], [els.cfg, els.cfgOut]]) {
  const sync = () => {
    const v = Number(el.value);
    out.textContent = el === els.speed ? v.toFixed(2) + '×' : el === els.steps ? String(v) : v.toFixed(1);
  };
  el.addEventListener('input', sync);
  sync();
}
els.voice.addEventListener('change', updateVoiceHint);

els.synth.addEventListener('click', () => {
  const text = els.text.value.trim();
  if (!text || state.active !== selected() || state.busy) return;
  state.busy = true;
  state.synthVoice = els.voice.value;
  syncControls();
  state.chunks = [];
  els.chunks.innerHTML = '';
  els.details.open = false;
  els.download.disabled = true;
  els.status.classList.remove('error');
  els.status.textContent = 'Đang tổng hợp…';
  const id = ++state.reqId;
  const t0 = performance.now();
  state.t0 = t0;
  worker.postMessage({
    type: 'synth', id, text,
    opts: {
      voice: els.voice.value,
      speed: Number(els.speed.value),
      steps: Number(els.steps.value),
      cfg: Number(els.cfg.value),
      sway: 0,
      seed: null,
      stream: true,
    },
  });
});

els.download.addEventListener('click', () => {
  if (!state.lastWav) return;
  const blob = new Blob([state.lastWav], { type: 'audio/wav' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `vieneu-${state.lastMeta.model}-${state.lastMeta.voice}.wav`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
});

els.stop.addEventListener('click', stopPlayback);
els.audio.addEventListener('ended', () => { els.stop.disabled = true; });

function renderStreamingChunk(msg) {
  els.status.textContent = `Đang tổng hợp… đoạn ${msg.i + 1}/${msg.n}`;
}

function onResult(msg) {
  state.busy = false;
  syncControls();
  const seconds = msg.samples.length / msg.sampleRate;
  const rtf = seconds > 0 ? (msg.elapsedMs / 1000) / seconds : 0;
  els.status.textContent =
    `${seconds.toFixed(2)} s audio · ${msg.chunks} đoạn · ${fmtTime(msg.elapsedMs)} (RTF ${rtf.toFixed(2)})`;
  els.player.classList.remove('hidden');
  const wav = window.NanoWav.fromFloat32(msg.samples, msg.sampleRate);
  state.lastWav = wav;
  state.lastMeta = { voice: state.synthVoice, model: state.active, seed: msg.seed, seconds };
  els.download.disabled = false;
  if (state.audioUrl) URL.revokeObjectURL(state.audioUrl);
  state.audioUrl = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }));
  els.audio.src = state.audioUrl;
  els.playerMeta.textContent =
    `${modelNames[state.active]} · ${state.synthVoice} · ${seconds.toFixed(2)} s · ${msg.sampleRate / 1000} kHz · seed ${msg.seed}`;
  els.audio.play().catch(() => { /* autoplay bị chặn thì người dùng tự bấm */ });
  els.stop.disabled = false;
  renderChunks(msg);
}

function stopPlayback() {
  els.audio.pause();
  els.audio.currentTime = 0;
  els.stop.disabled = true;
}

function renderChunks(msg) {
  if (!msg.chunkTexts || !msg.chunkTexts.length) return;
  const rows = [];
  msg.chunkTexts.forEach((t, i) => {
    const meta = (msg.chunkMeta && msg.chunkMeta[i]) || {};
    const gap = (msg.chunkGaps && msg.chunkGaps[i]) || '';
    const phones = meta.phones ? `<code>${escapeHtml(meta.phones)}</code>` : '';
    const info = [gap ? `ranh giới: ${gap}` : '', meta.frames ? `${meta.frames} frame` : '', meta.elapsedMs ? fmtTime(meta.elapsedMs) : '']
      .filter(Boolean).join(' · ');
    rows.push(`<article class="chunk">
      <div class="chunk-head"><span class="chunk-n">${i + 1}</span><span class="chunk-meta">${info}</span></div>
      <p class="chunk-text">${escapeHtml(t)}</p>
      ${phones ? `<p class="chunk-phones">${phones}</p>` : ''}
    </article>`);
  });
  els.chunks.innerHTML = rows.join('');
  els.details.open = false;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// WAV 16-bit (mirror của engine/pipeline.js để không phải nạp pipeline ở main thread).
window.NanoWav = {
  fromFloat32(samples, sampleRate) {
    const n = samples.length;
    const buf = new ArrayBuffer(44 + n * 2);
    const v = new DataView(buf);
    const str = (o, s) => { for (let i = 0; i < s.length; ++i) v.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE');
    str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
    v.setUint16(22, 1, true); v.setUint32(24, sampleRate, true);
    v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true);
    v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; ++i) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return buf;
  },
};

// ── Khởi động ──────────────────────────────────────────────────────────────
syncControls();
