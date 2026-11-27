import { createYinDetector } from './pitch.js';
import { A4_DEFAULT, INSTRUMENTS, midiToFreq, freqToMidi, centsBetween, noteName, octave } from './instruments.js';

const $ = id => document.getElementById(id);
const els = {
  readout: $('readout'),
  noteName: $('noteName'), freq: $('freq'), cents: $('cents'), bar: $('bar'), wave: $('wave'), spectrum: $('spectrum'),
  range: $('range'), pitch: $('pitch'),
  hint: $('hint'),
  settings: $('settings'), a4: $('a4'), a4Out: $('a4Out'), naming: $('naming'), input: $('input'),
  toast: $('toast'),
};

const FFT_SIZE = 8192;
const GATE_DB = -52;
const IN_TUNE = 5; // cents
const HOLD_MS = 700;

// ------------------------------------------------------------------ state

const load = () => { try { return JSON.parse(localStorage.getItem('tuneitup') || '{}'); } catch { return {}; } };
const saved = load();
const state = {
  a4: Number(saved.a4) || A4_DEFAULT,
  naming: saved.naming || null,
  input: saved.input || '', // audio input deviceId, '' = browser default
};
const save = () => { try { localStorage.setItem('tuneitup', JSON.stringify(state)); } catch { /* private mode */ } };

const useH = () => state.naming === 'H';
const name = midi => noteName(midi, useH());

let audio = null;
let rafId = 0;
let lastTick = 0;
let recent = [];
let lastHit = 0;
let wakeLock = null;

// ------------------------------------------------------------------ settings

// Labels are only exposed once the microphone has been allowed, so the list is rebuilt after it starts.
let fillSeq = 0;
async function fillInputs() {
  const seq = ++fillSeq;
  let devices = [];
  try { devices = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput'); } catch { /* insecure context */ }
  if (seq !== fillSeq) return; // a newer refresh is already running
  // Before the microphone is allowed the browser hides ids and labels; Chrome adds virtual 'default' and 'communications' twins
  const real = devices.filter(d => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
  els.input.replaceChildren(new Option('Default', ''),
    ...real.map((d, i) => new Option(d.label || `Microphone ${i + 1}`, d.deviceId)));
  els.input.value = [...els.input.options].some(o => o.value === state.input) ? state.input : '';
}
els.input.addEventListener('change', () => {
  state.input = els.input.value;
  save();
  if (audio) { stop(); start(); }
});
navigator.mediaDevices?.addEventListener?.('devicechange', fillInputs);
fillInputs();
const syncSettings = () => {
  els.a4.value = state.a4;
  els.a4Out.textContent = state.a4;
  els.a4.style.setProperty('--pct', ((state.a4 - 415) / 51) * 100 + '%');
  els.naming.value = useH() ? 'H' : 'B';
};
$('settingsBtn').addEventListener('click', () => { syncSettings(); fillInputs(); els.settings.showModal(); });
els.a4.addEventListener('input', () => { state.a4 = Number(els.a4.value); syncSettings(); save(); drawRange(); });
els.naming.addEventListener('change', () => { state.naming = els.naming.value; save(); });

// ------------------------------------------------------------------ audio in

function updateDetector() {
  if (!audio) return;
  audio.detect = createYinDetector({
    sampleRate: audio.ctx.sampleRate,
    bufferSize: FFT_SIZE,
    minFreq: midiToFreq(28, state.a4),
    maxFreq: midiToFreq(100, state.a4),
  });
}

function openStream() {
  return navigator.mediaDevices.getUserMedia({
    // processing meant for calls distorts pitch
    audio: {
      echoCancellation: false, noiseSuppression: false, autoGainControl: false,
      ...(state.input && { deviceId: { exact: state.input } }),
    },
  }).catch(err => {
    // the saved device was unplugged: fall back to the default one
    if (state.input && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
      state.input = ''; save();
      return openStream();
    }
    throw err;
  });
}

let starting = false;
async function start() {
  if (!navigator.mediaDevices?.getUserMedia) { setHint(null, 'Microphone access needs https or localhost.', true); return; }
  if (starting) return;
  starting = true;
  try {
    const stream = await openStream();
    const ctx = getCtx();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = FFT_SIZE;
    const source = ctx.createMediaStreamSource(stream);
    source.connect(analyser);
    audio = { ctx, stream, source, analyser, buf: new Float32Array(FFT_SIZE), detect: null };
    updateDetector();
    recent = [];
    setHint('hint.listening');
    fillInputs();
    rafId = requestAnimationFrame(tick);
    keepAwake();
  } catch (err) {
    stop();
    setHint(null, err.name === 'NotAllowedError'
      ? 'Microphone access was blocked. Allow it in the browser’s site settings, then tap here to retry.'
      : `Could not open the microphone: ${err.message || err.name}`, true);
  } finally {
    starting = false;
  }
}

function stop() {
  cancelAnimationFrame(rafId);
  if (audio) {
    audio.stream.getTracks().forEach(tr => tr.stop());
    audio.source.disconnect();
    audio = null;
  }
  drawWave(null);
  drawSpectrum(null);
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  showIdle();
  setHint('hint.idle');
}

// Listening starts by itself; a context created before any gesture stays suspended until the first one.
const wake = () => { if (audio) audio.ctx.resume(); else start(); };
['pointerdown', 'keydown'].forEach(ev => document.addEventListener(ev, wake));
document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); else start(); });
start();

async function keepAwake() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* not allowed */ }
}
document.addEventListener('visibilitychange', () => { if (audio && document.visibilityState === 'visible') keepAwake(); });

// ------------------------------------------------------------------ detection loop

function tick(now) {
  rafId = requestAnimationFrame(tick);
  if (now - lastTick < 40) return; // ~25 detections a second is plenty
  lastTick = now;

  const { analyser, buf, detect } = audio;
  analyser.getFloatTimeDomainData(buf);
  let sumSq = 0;
  for (let i = 0; i < buf.length; i++) sumSq += buf[i] * buf[i];
  const db = 20 * Math.log10(Math.sqrt(sumSq / buf.length) || 1e-10);
  drawWave(buf);
  drawSpectrum();

  let freq = null;
  if (db >= GATE_DB) {
    const r = detect(buf);
    if (r && r.clarity > 0.85) freq = r.frequency;
  }

  // median of the last five: kills one-frame octave jumps
  recent.push(freq);
  if (recent.length > 5) recent.shift();
  const ok = recent.filter(v => v != null);
  if (ok.length >= 3) {
    const sorted = [...ok].sort((a, b) => a - b);
    lastHit = now;
    show(sorted[sorted.length >> 1]);
  } else if (now - lastHit > HOLD_MS) {
    showIdle();
    setHint('hint.listening');
  }
}

function show(freq) {
  const midi = Math.round(freqToMidi(freq, state.a4));
  const cents = centsBetween(freq, midiToFreq(midi, state.a4));
  const inTune = Math.abs(cents) <= IN_TUNE;
  waveHue = Math.round(120 * (1 - Math.min(Math.abs(cents), 50) / 50));
  els.readout.classList.remove('idle');
  els.readout.classList.toggle('ok', inTune);
  // green when in tune, through yellow and orange to red at half a semitone off
  els.readout.style.setProperty('--note-hue', Math.round(120 * (1 - Math.min(Math.abs(cents), 50) / 50)));
  els.noteName.textContent = name(midi);
  const c = Math.round(cents);
  els.freq.textContent = freq.toFixed(1) + ' Hz';
  els.cents.textContent = `${c > 0 ? '+' : ''}${c} ¢`;
  els.pitch.textContent = name(midi) + octave(midi);
  drawBar(cents, inTune);
  drawRange(freq);
  setHint(inTune ? 'hint.ok' : cents < 0 ? 'hint.low' : 'hint.high');
  els.bar.setAttribute('aria-valuenow', String(Math.max(-50, Math.min(50, c))));
}

function showIdle() {
  waveHue = null;
  els.readout.classList.add('idle');
  els.readout.classList.remove('ok');
  els.noteName.textContent = '';
  els.freq.textContent = '0.0 Hz';
  els.cents.textContent = '0 ¢';
  els.pitch.textContent = '--';
  drawBar(null, false);
  drawRange(null);
}

// ------------------------------------------------------------------ display

// Incoming audio as a scope trace, started at a rising zero crossing so it holds still.
const WAVE_SAMPLES = 1024;
let waveHue = null;
// Match the canvas bitmap to its CSS size and return the cleared 2d context.
function prepare(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const c = canvas.getContext('2d');
  c.clearRect(0, 0, w, h);
  return { c, w, h, dpr };
}

const traceColor = (a = 0.9) => (waveHue == null ? `rgba(255, 255, 255, ${a * 0.4})` : `hsla(${waveHue}, 100%, 62%, ${a})`);

function drawWave(buf) {
  const { c: waveCtx, w, h, dpr } = prepare(els.wave);
  if (!buf) return;
  let start = 0;
  for (let i = 1; i < buf.length - WAVE_SAMPLES; i++) if (buf[i - 1] < 0 && buf[i] >= 0) { start = i; break; }
  let peak = 0.05; // floor, so room noise isn't blown up to full height
  for (let i = 0; i < WAVE_SAMPLES; i++) peak = Math.max(peak, Math.abs(buf[start + i]));
  waveCtx.lineWidth = 2 * dpr;
  waveCtx.lineJoin = 'round';
  waveCtx.strokeStyle = traceColor();
  waveCtx.beginPath();
  for (let i = 0; i < WAVE_SAMPLES; i++) {
    const x = (i / (WAVE_SAMPLES - 1)) * w;
    const y = h / 2 - (buf[start + i] / peak) * h * 0.4;
    i ? waveCtx.lineTo(x, y) : waveCtx.moveTo(x, y);
  }
  waveCtx.stroke();
}

// Cents scale, drawn like the absolute one: a centred tick column (one per cent, longer every 10, labelled
// on the left), a bold zero mark that turns green in tune, and the reading as a glowing line. Sharp at the top.
const BAR_PAD = 36;
const OK_COLOR = 'hsl(84, 100%, 59%)'; // --ok
let barState = { cents: null, inTune: false };
function drawBar(cents = barState.cents, inTune = barState.inTune) {
  barState = { cents, inTune };
  const { c, w, h, dpr } = prepare(els.bar);
  const top = BAR_PAD * dpr, span = h - 2 * top;
  if (span <= 0) return;
  const px = v => Math.round(v * dpr);
  const axis = Math.round(w / 2);
  const y = ct => Math.round(top + ((50 - ct) / 100) * span);
  const tick = (half, yy, thick = dpr) => c.fillRect(axis - px(half), yy - (thick > dpr ? dpr : 0), px(2 * half), thick);
  c.font = `${px(8)}px ${getComputedStyle(document.body).fontFamily}`;
  c.textBaseline = 'middle';
  c.textAlign = 'right';

  for (let ct = -50; ct <= 50; ct++) {
    const yy = y(ct), major = ct % 10 === 0;
    if (ct === 0) continue;
    c.fillStyle = major ? 'rgba(255, 255, 255, 0.35)' : 'rgba(255, 255, 255, 0.12)';
    tick(major ? 5 : 3, yy);
    if (major) {
      c.fillStyle = 'rgba(255, 255, 255, 0.3)';
      c.fillText((ct > 0 ? '+' : '') + ct, axis - px(16), yy);
      c.fillRect(axis - px(13), yy, px(4), dpr);
    }
  }

  // zero, with the in-tune window either side of it
  if (inTune) { c.fillStyle = c.shadowColor = OK_COLOR; c.shadowBlur = px(8); }
  else c.fillStyle = 'rgba(255, 255, 255, 0.5)';
  tick(7, y(0), px(2));
  c.shadowBlur = 0;
  c.fillStyle = inTune ? 'hsla(84, 100%, 59%, 0.5)' : 'rgba(255, 255, 255, 0.15)';
  c.fillRect(axis + px(10), y(IN_TUNE), px(2), y(-IN_TUNE) - y(IN_TUNE));
  c.textAlign = 'left';
  c.fillStyle = inTune ? OK_COLOR : 'rgba(255, 255, 255, 0.5)';
  c.fillText('0', axis + px(16), y(0));

  if (cents == null) return;
  const yy = y(Math.max(-50, Math.min(50, cents)));
  c.fillStyle = c.shadowColor = traceColor(1);
  c.shadowBlur = px(10);
  c.fillRect(px(4), yy - dpr, w - px(8), px(2));
  c.shadowBlur = 0;
}
window.addEventListener('resize', () => drawBar());
document.fonts?.ready.then(() => drawBar());

const HINTS = {
  'hint.idle': 'Allow the microphone and play a note',
  'hint.listening': 'Listening… play a note',
  'hint.low': 'Flat',
  'hint.high': 'Sharp',
  'hint.ok': 'In tune',
};
function setHint(key, text, error = false) {
  els.hint.textContent = text ?? HINTS[key];
  els.hint.classList.toggle('error', error);
}

// Spectrum on a log frequency axis (50 Hz - 5 kHz), one bar per pixel column pair.
// the floor sits above mic and room rumble, which otherwise keeps the low end lit
const SPEC_LO = 50, SPEC_HI = 5000, SPEC_DB_LO = -80, SPEC_DB_HI = -30;
let specBins = null;
// Hz gridlines with labels along the top; the ends are labelled inside the edges.
const SPEC_GRID = [50, 100, 200, 500, 1000, 2000, 5000];
function drawSpectrumGrid(c, w, h, dpr) {
  c.font = `${Math.round(8 * dpr)}px ${getComputedStyle(document.body).fontFamily}`;
  c.textBaseline = 'top';
  for (const f of SPEC_GRID) {
    const x = Math.round((Math.log(f / SPEC_LO) / Math.log(SPEC_HI / SPEC_LO)) * w);
    const edge = f === SPEC_LO ? 'left' : f === SPEC_HI ? 'right' : null;
    if (!edge) {
      c.fillStyle = 'rgba(255, 255, 255, 0.08)';
      c.fillRect(x, 0, dpr, h);
    }
    c.fillStyle = 'rgba(255, 255, 255, 0.3)';
    c.textAlign = edge === 'right' ? 'right' : 'left';
    const pad = Math.round(4 * dpr);
    c.fillText(f >= 1000 ? f / 1000 + 'k' : String(f), edge === 'right' ? x - pad : x + pad, pad);
  }
  // level lines every 10 dB, labelled at the right edge (same mapping as the bars)
  c.textAlign = 'right';
  c.textBaseline = 'bottom';
  for (let db = SPEC_DB_HI - 10; db > SPEC_DB_LO; db -= 10) {
    const y = Math.round(h - ((db - SPEC_DB_LO) / (SPEC_DB_HI - SPEC_DB_LO)) * (h - 8 * dpr));
    c.fillStyle = 'rgba(255, 255, 255, 0.1)';
    for (let x = 0; x < w - 44 * dpr; x += Math.round(6 * dpr)) c.fillRect(x, y, Math.round(3 * dpr), dpr);
    c.fillStyle = 'rgba(255, 255, 255, 0.3)';
    c.fillText(`${db} dB`, w - Math.round(4 * dpr), y + Math.round(4 * dpr));
  }
}
function drawSpectrum(on = true) {
  const { c, w, h, dpr } = prepare(els.spectrum);
  drawSpectrumGrid(c, w, h, dpr);
  if (!on || !audio) return;
  const { analyser, ctx } = audio;
  if (!specBins || specBins.length !== analyser.frequencyBinCount) specBins = new Float32Array(analyser.frequencyBinCount);
  analyser.getFloatFrequencyData(specBins);
  const hzPerBin = ctx.sampleRate / analyser.fftSize;
  const barW = 3 * dpr, cols = Math.floor(w / barW);
  c.fillStyle = traceColor(0.85);
  for (let i = 0; i < cols; i++) {
    const f0 = SPEC_LO * (SPEC_HI / SPEC_LO) ** (i / cols), f1 = SPEC_LO * (SPEC_HI / SPEC_LO) ** ((i + 1) / cols);
    const b0 = Math.floor(f0 / hzPerBin), b1 = Math.max(b0, Math.ceil(f1 / hzPerBin));
    let db = SPEC_DB_LO;
    for (let b = b0; b <= b1; b++) db = Math.max(db, specBins[b]);
    const v = Math.max(0, Math.min(1, (db - SPEC_DB_LO) / (SPEC_DB_HI - SPEC_DB_LO)));
    if (v === 0) continue;
    const bh = Math.max(dpr, v * (h - 8 * dpr));
    c.fillRect(i * barW, h - bh, barW - dpr, bh);
  }
}

// Absolute pitch on a log axis, 40 Hz - 5 kHz: from a bass's low E up to the top of a piano.
// Hz gridlines left of a centred tick column (a tick per semitone, C labelled on the right).
// The open strings of bass and guitar sit on the column in their own colours, the heard pitch is a line across.
const RANGE_LO = 40, RANGE_HI = 5000, RANGE_PAD = 36;
const RANGE_HZ = [50, 100, 200, 500, 1000, 2000, 5000];
let rangeFreq = null;
function drawRange(freq = rangeFreq) {
  rangeFreq = freq;
  const { c, w, h, dpr } = prepare(els.range);
  const top = RANGE_PAD * dpr, span = h - 2 * top;
  if (span <= 0) return;
  const y = f => Math.round(top + (1 - Math.log(f / RANGE_LO) / Math.log(RANGE_HI / RANGE_LO)) * span);
  const ym = m => y(midiToFreq(m, state.a4));
  const px = v => Math.round(v * dpr);
  const axis = Math.round(w / 2);
  const tick = (half, yy, thick = dpr) => c.fillRect(axis - px(half), yy - (thick > dpr ? dpr : 0), px(2 * half), thick);
  c.font = `${px(8)}px ${getComputedStyle(document.body).fontFamily}`;
  c.textBaseline = 'middle';

  c.textAlign = 'right';
  c.fillStyle = 'rgba(255, 255, 255, 0.3)';
  for (const f of RANGE_HZ) {
    const yy = y(f);
    c.fillText(f >= 1000 ? f / 1000 + 'k' : String(f), axis - px(16), yy);
    c.fillRect(axis - px(13), yy, px(4), dpr);
  }

  const lo = Math.ceil(freqToMidi(RANGE_LO, state.a4)), hi = Math.floor(freqToMidi(RANGE_HI, state.a4));
  c.textAlign = 'left';
  for (let m = lo; m <= hi; m++) {
    const yy = ym(m), isC = m % 12 === 0;
    c.fillStyle = isC ? 'rgba(255, 255, 255, 0.35)' : 'rgba(255, 255, 255, 0.12)';
    tick(isC ? 5 : 3, yy);
    if (isC) {
      c.fillStyle = 'rgba(255, 255, 255, 0.5)';
      c.fillText('C' + octave(m), axis + px(10), yy);
    }
  }

  // open strings; the one closest to the heard pitch, within a semitone, lights up
  const heard = freq == null ? null : freqToMidi(freq, state.a4);
  const strings = INSTRUMENTS.flatMap(inst => inst.strings.map(s => ({ s, inst })));
  const nearest = heard == null ? null
    : strings.reduce((a, b) => (Math.abs(heard - b.s) < Math.abs(heard - a.s) ? b : a));
  const lit = nearest && Math.abs(heard - nearest.s) < 1 ? nearest : null;
  const col = (inst, a) => `hsla(${inst.hue}, 100%, 70%, ${a})`;
  for (const str of strings) {
    if (str === lit) { c.fillStyle = c.shadowColor = traceColor(1); c.shadowBlur = px(8); }
    else c.fillStyle = col(str.inst, 0.85);
    tick(7, ym(str.s), px(2));
    c.shadowBlur = 0;
  }

  // legend in the bottom margin
  c.textAlign = 'center';
  INSTRUMENTS.forEach((inst, i) => {
    c.fillStyle = col(inst, lit?.inst === inst ? 1 : 0.6);
    c.fillText(inst.label.toUpperCase(), axis, h - px(24 - i * 12));
  });

  if (freq == null) return;
  const yy = y(Math.max(RANGE_LO, Math.min(RANGE_HI, freq)));
  c.fillStyle = c.shadowColor = traceColor(1);
  c.shadowBlur = px(10);
  c.fillRect(px(4), yy - dpr, w - px(8), px(2));
  c.shadowBlur = 0;
}
window.addEventListener('resize', () => drawRange());
document.fonts?.ready.then(() => drawRange());

let ctx = null;
function getCtx() { return (ctx ||= new AudioContext()); }

// ------------------------------------------------------------------ PWA

function toast(msg, actionLabel, action) {
  els.toast.replaceChildren(msg + ' ');
  const b = Object.assign(document.createElement('button'), { type: 'button', className: 'btn', textContent: actionLabel });
  b.addEventListener('click', action);
  els.toast.append(b);
  els.toast.hidden = false;
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').then(reg => {
    const offer = worker => toast('New version ready', 'Reload', () => worker.postMessage('skip-waiting'));
    if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w?.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) offer(w); });
    });
  }).catch(() => {});
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloading) { reloading = true; location.reload(); } });
}

// ------------------------------------------------------------------ boot

setHint('hint.idle');
