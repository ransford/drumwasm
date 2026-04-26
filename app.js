import init, { Analyzer } from './pkg/drumwasm_analyzer.js';

const SPEC_WIDTH = 1200;
// One-sided window after each scheduled click during which detected onsets are
// dropped. Catches the click's own audio if the user is on speakers; set to 0 to
// disable. Headphones make this unnecessary.
const CLICK_SUPPRESS_MS = 0;

const tempoEl = document.getElementById('tempo');
const tempoValueEl = document.getElementById('tempo-value');
const goButton = document.getElementById('go');
const canvas = document.getElementById('spec');
const ctx = canvas.getContext('2d');
const statCountEl = document.getElementById('stat-count');
const statMeanEl = document.getElementById('stat-mean');
const statStdEl = document.getElementById('stat-std');
const hitListEl = document.getElementById('hit-list');

const state = {
  running: false,
  bpm: 120,
  audioCtx: null,
  micStream: null,
  workletNode: null,
  analyzer: null,
  backing: null,
  backingCtx: null,
  columnImage: null,
  outputBins: 256,
  hopSamples: 128,
  secPerCol: 0,
  writeCol: 0,
  newestColTime: 0,
  startTime: 0,
  beatPeriod: 0.5,
  nextBeatIdx: 0,
  scheduledClicks: [],
  recentHits: [],
  scheduleTimer: null,
};

tempoEl.addEventListener('input', () => {
  state.bpm = +tempoEl.value;
  tempoValueEl.textContent = state.bpm;
  if (state.running) {
    state.beatPeriod = 60 / state.bpm;
    state.startTime = state.audioCtx.currentTime + 0.1;
    state.nextBeatIdx = 0;
    state.scheduledClicks = [];
  }
});

goButton.addEventListener('click', () => {
  if (state.running) {
    stop();
  } else {
    start().catch(err => {
      console.error(err);
      alert('Failed to start: ' + (err && err.message ? err.message : err));
      stop();
    });
  }
});

async function start() {
  await init();

  state.audioCtx = new AudioContext();
  await state.audioCtx.resume();

  state.micStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: false,
      autoGainControl: false,
      noiseSuppression: false,
    },
  });

  await state.audioCtx.audioWorklet.addModule('audio-worklet.js');

  state.analyzer = new Analyzer(state.audioCtx.sampleRate);
  state.outputBins = state.analyzer.output_bins;
  state.hopSamples = state.analyzer.hop;
  state.secPerCol = state.hopSamples / state.audioCtx.sampleRate;

  state.backing = document.createElement('canvas');
  state.backing.width = SPEC_WIDTH;
  state.backing.height = state.outputBins;
  state.backingCtx = state.backing.getContext('2d');
  state.backingCtx.fillStyle = '#000';
  state.backingCtx.fillRect(0, 0, SPEC_WIDTH, state.outputBins);
  state.columnImage = new ImageData(1, state.outputBins);
  state.writeCol = 0;

  canvas.width = SPEC_WIDTH;
  canvas.height = state.outputBins;

  const source = state.audioCtx.createMediaStreamSource(state.micStream);
  state.workletNode = new AudioWorkletNode(state.audioCtx, 'frame-forwarder');
  state.workletNode.port.onmessage = onFrame;
  source.connect(state.workletNode);
  // Intentionally not connected to destination — we only analyze the mic.

  state.beatPeriod = 60 / state.bpm;
  state.startTime = state.audioCtx.currentTime + 0.2;
  state.nextBeatIdx = 0;
  state.scheduledClicks = [];
  state.recentHits = [];
  state.newestColTime = state.audioCtx.currentTime;
  updateStatsPanel();

  state.running = true;
  goButton.textContent = 'Stop';
  goButton.classList.add('stop');

  scheduleClicks();
  requestAnimationFrame(renderLoop);
}

function stop() {
  state.running = false;
  if (state.scheduleTimer) {
    clearTimeout(state.scheduleTimer);
    state.scheduleTimer = null;
  }
  if (state.workletNode) {
    state.workletNode.port.onmessage = null;
    state.workletNode.disconnect();
    state.workletNode = null;
  }
  if (state.micStream) {
    for (const track of state.micStream.getTracks()) track.stop();
    state.micStream = null;
  }
  if (state.audioCtx) {
    state.audioCtx.close();
    state.audioCtx = null;
  }
  goButton.textContent = 'Go';
  goButton.classList.remove('stop');
}

function onFrame(event) {
  if (!state.running || !state.analyzer) return;
  const { samples, time } = event.data;
  const result = state.analyzer.process_frame(samples);

  const px = result.pixel_column();
  state.columnImage.data.set(px);
  state.backingCtx.putImageData(state.columnImage, state.writeCol, 0);
  state.writeCol = (state.writeCol + 1) % SPEC_WIDTH;
  state.newestColTime = time + samples.length / state.audioCtx.sampleRate;

  if (result.onset_detected) {
    const hitTime = time - result.onset_samples_ago / state.audioCtx.sampleRate;
    handleHit(hitTime);
  }

  result.free();
}

function handleHit(hitTime) {
  if (hitTime < state.startTime) return;

  if (CLICK_SUPPRESS_MS > 0) {
    const suppressSec = CLICK_SUPPRESS_MS / 1000;
    for (const c of state.scheduledClicks) {
      if (hitTime >= c.time && hitTime <= c.time + suppressSec) return;
    }
  }

  const k = Math.round((hitTime - state.startTime) / state.beatPeriod);
  if (k < 0) return;
  const beatTime = state.startTime + k * state.beatPeriod;
  const offsetMs = (hitTime - beatTime) * 1000;
  state.recentHits.push({ time: hitTime, offsetMs, beatIdx: k });
  if (state.recentHits.length > 32) state.recentHits.shift();
  updateStatsPanel();
}

function scheduleClicks() {
  if (!state.running || !state.audioCtx) return;
  const ctxTime = state.audioCtx.currentTime;
  const horizon = ctxTime + 0.2;

  while (true) {
    const t = state.startTime + state.nextBeatIdx * state.beatPeriod;
    if (t > horizon) break;
    if (t >= ctxTime - 0.005) {
      playClick(t);
      state.scheduledClicks.push({ time: t, beatIdx: state.nextBeatIdx });
    }
    state.nextBeatIdx++;
  }

  // Trim clicks older than ~10s (well past anything visible).
  const cutoff = ctxTime - 10;
  while (state.scheduledClicks.length && state.scheduledClicks[0].time < cutoff) {
    state.scheduledClicks.shift();
  }

  state.scheduleTimer = setTimeout(scheduleClicks, 50);
}

function playClick(t) {
  const ac = state.audioCtx;
  const osc = ac.createOscillator();
  const gain = ac.createGain();
  osc.type = 'square';
  osc.frequency.setValueAtTime(1500, t);
  gain.gain.setValueAtTime(0, t);
  gain.gain.linearRampToValueAtTime(0.25, t + 0.001);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.030);
  osc.connect(gain).connect(ac.destination);
  osc.start(t);
  osc.stop(t + 0.04);
}

function renderLoop() {
  if (!state.running) return;
  const w = SPEC_WIDTH;
  const h = state.outputBins;
  ctx.clearRect(0, 0, w, h);
  // Scroll backing buffer so the newest column lands at x = w-1.
  ctx.drawImage(state.backing, state.writeCol, 0, w - state.writeCol, h, 0, 0, w - state.writeCol, h);
  if (state.writeCol > 0) {
    ctx.drawImage(state.backing, 0, 0, state.writeCol, h, w - state.writeCol, 0, state.writeCol, h);
  }
  drawOverlays();
  requestAnimationFrame(renderLoop);
}

function timeToX(t) {
  return SPEC_WIDTH - 1 - (state.newestColTime - t) / state.secPerCol;
}

function drawOverlays() {
  const h = state.outputBins;

  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(255,255,255,0.4)';
  for (const c of state.scheduledClicks) {
    const x = Math.round(timeToX(c.time)) + 0.5;
    if (x < 0 || x >= SPEC_WIDTH) continue;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
  }

  ctx.font = '11px -apple-system, system-ui, sans-serif';
  ctx.textAlign = 'center';
  for (const hit of state.recentHits) {
    const x = timeToX(hit.time);
    if (x < 0 || x >= SPEC_WIDTH) continue;
    const tight = Math.abs(hit.offsetMs) <= 25;
    const color = tight
      ? 'rgba(101,209,138,0.95)'
      : hit.offsetMs < 0
        ? 'rgba(111,177,255,0.95)'
        : 'rgba(255,139,107,0.95)';
    ctx.fillStyle = color;
    const baseY = h - 10;
    ctx.beginPath();
    ctx.moveTo(x, baseY);
    ctx.lineTo(x - 4, baseY + 6);
    ctx.lineTo(x + 4, baseY + 6);
    ctx.closePath();
    ctx.fill();
    const sign = hit.offsetMs >= 0 ? '+' : '';
    ctx.fillText(`${sign}${hit.offsetMs.toFixed(0)}ms`, x, baseY - 4);
  }
}

function clearChildren(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

function updateStatsPanel() {
  statCountEl.textContent = String(state.recentHits.length);
  if (state.recentHits.length === 0) {
    statMeanEl.textContent = '— ms';
    statStdEl.textContent = '— ms';
    clearChildren(hitListEl);
    return;
  }
  const offs = state.recentHits.map(h => h.offsetMs);
  const mean = offs.reduce((a, b) => a + b, 0) / offs.length;
  const variance = offs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / offs.length;
  const std = Math.sqrt(variance);
  const meanSign = mean >= 0 ? '+' : '';
  statMeanEl.textContent = `${meanSign}${mean.toFixed(1)} ms`;
  statStdEl.textContent = `${std.toFixed(1)} ms`;

  const recent = state.recentHits.slice(-8).reverse();
  clearChildren(hitListEl);
  for (const hit of recent) {
    const li = document.createElement('li');
    const tight = Math.abs(hit.offsetMs) <= 25;
    const cls = tight ? 'tight' : hit.offsetMs < 0 ? 'early' : 'late';
    const sign = hit.offsetMs >= 0 ? '+' : '';
    const beatSpan = document.createElement('span');
    beatSpan.textContent = `beat ${hit.beatIdx}`;
    const offsetSpan = document.createElement('span');
    offsetSpan.className = `offset ${cls}`;
    offsetSpan.textContent = `${sign}${hit.offsetMs.toFixed(0)} ms`;
    li.appendChild(beatSpan);
    li.appendChild(offsetSpan);
    hitListEl.appendChild(li);
  }
}
