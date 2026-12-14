// Recording takes (PLAN.md section 6). From Backwards: resample(), encodeWav(), parseWav(), micError(), the raw mic
// settings and the remembered mic. New here: one mic stream stays open for the whole record screen, tapped inside
// the scene player's own AudioContext (an AudioWorklet), and the mic's last seconds are kept with their audio-clock
// times, so a take is cut out afterwards by the times the scene player reports. Then auto-align and loudness.
// No DOM work at import: the pure helpers are tested in Node (test/rec-test.mjs).
import { TAKE_LEAD, setAudioSession } from './scene-player.js';

export const OUT_RATE = 32000; // 32 kHz keeps the whole voice ("s", "ș") and a 10 s take is ~640 KB
export const MAX_TAKE_S = 15;
export const MAX_SHIFT = 0.6;
const KEEP_S = 30;

// Clean sample-rate conversion (windowed sinc, Blackman window), from Backwards.
export function resample(x, from, to) {
  if (from === to || !x.length) return x;
  const ratio = from / to;
  const scale = Math.min(1, to / from);
  const fc = 0.47 * scale;
  const W = Math.ceil(16 / scale);
  const RES = 256;
  const tab = new Float32Array(W * RES + 2);
  for (let k = 0; k < tab.length; k++) {
    const d = k / RES;
    const u = d / W;
    tab[k] = u >= 1 ? 0 : (d === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * d) / (Math.PI * d)) * (0.42 + 0.5 * Math.cos(Math.PI * u) + 0.08 * Math.cos(2 * Math.PI * u));
  }
  const len = x.length;
  const n = Math.floor(len / ratio);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i * ratio;
    const c = Math.floor(t);
    let sum = 0;
    let norm = 0;
    for (let j = Math.max(0, c - W + 1), j1 = Math.min(len - 1, c + W); j <= j1; j++) {
      const p = Math.abs(t - j) * RES;
      const q = p | 0;
      if (q >= tab.length - 1) continue;
      const w = tab[q] + (tab[q + 1] - tab[q]) * (p - q);
      sum += x[j] * w;
      norm += w;
    }
    out[i] = norm > 1e-6 ? sum / norm : 0;
  }
  return out;
}

// Mono 16-bit PCM WAV.
export function encodeWav(x, rate = OUT_RATE) {
  const n = x.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) { const s = Math.max(-1, Math.min(1, x[i])); v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true); }
  return buf;
}
export function parseWav(buf) {
  const v = new DataView(buf);
  let off = 12;
  let dataOff = 44;
  let dataLen = buf.byteLength - 44;
  let rate = OUT_RATE;
  while (off + 8 <= buf.byteLength) {
    const id = String.fromCharCode(v.getUint8(off), v.getUint8(off + 1), v.getUint8(off + 2), v.getUint8(off + 3));
    const len = v.getUint32(off + 4, true);
    if (id === 'fmt ' && len >= 8) rate = v.getUint32(off + 12, true) || OUT_RATE;
    if (id === 'data') { dataOff = off + 8; dataLen = Math.min(len, buf.byteLength - dataOff); break; }
    off += 8 + len;
  }
  const n = Math.max(0, Math.floor(dataLen / 2));
  const pcm = new Float32Array(n);
  for (let i = 0; i < n; i++) pcm[i] = v.getInt16(dataOff + i * 2, true) / 32768;
  return { pcm, rate };
}

// 20 ms frame RMS values.
function frames(x, rate, frame = 0.02) {
  const size = Math.max(1, Math.round(rate * frame));
  const out = [];
  for (let i = 0; i + size <= x.length; i += size) {
    let s = 0;
    for (let j = i; j < i + size; j++) s += x[j] * x[j];
    out.push(Math.sqrt(s / size));
  }
  return { rms: out, size };
}

// Where speech starts (s): the first 20 ms frame above 8% of the loudest frame, with 3 such frames in a row.
// Null for a silent take.
export function speechStart(x, rate, { rel = 0.08, run = 3, floor = 0.004 } = {}) {
  const { rms, size } = frames(x, rate);
  const peak = Math.max(0, ...rms);
  if (peak < floor) return null;
  const th = Math.max(floor, peak * rel);
  for (let i = 0; i + run <= rms.length; i++) {
    let all = true;
    for (let k = 0; k < run; k++) if (rms[i + k] < th) { all = false; break; }
    if (all) return (i * size) / rate;
  }
  return null;
}
// The shift that puts the speech start where the original line starts (TAKE_LEAD into the take), within ±0.6 s.
export function alignShift(x, rate, lead = TAKE_LEAD, max = MAX_SHIFT) {
  const at = speechStart(x, rate);
  if (at === null) return 0;
  return Math.round(Math.max(-max, Math.min(max, lead - at)) * 1000) / 1000;
}
// The loudness of the speech in a take: RMS over the frames above 10% of the loudest.
export function speechRms(x, rate) {
  const { rms } = frames(x, rate);
  const peak = Math.max(0, ...rms);
  const loud = rms.filter((r) => r >= peak * 0.1 && r > 0);
  if (!loud.length) return 0;
  return Math.sqrt(loud.reduce((s, r) => s + r * r, 0) / loud.length);
}
// The gain that makes a take as loud as the original line (`target` = the line's RMS), at most 10×.
export function takeGain(x, rate, target, cap = 10) {
  const r = speechRms(x, rate);
  if (!(target > 0) || !(r > 0)) return 1;
  return Math.min(cap, target / r);
}
// Brings the loudest sample to 0.9 (at most 10× louder), so quiet takes keep their detail in 16 bits.
export function normalize(x, to = 0.9, cap = 10) {
  let peak = 0;
  for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > peak) peak = a; }
  if (peak < 1e-4) return x;
  const g = Math.min(cap, to / peak);
  const y = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) y[i] = x[i] * g;
  return y;
}

// A pretend take for ?test (no mic): quiet noise, and a loud burst where the line is spoken, 0.15 s late.
export function fakeTake(seconds, lineSeconds, rate = OUT_RATE) {
  const n = Math.round(seconds * rate);
  const x = new Float32Array(n);
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
  const a = Math.round((TAKE_LEAD + 0.15) * rate);
  const b = Math.min(n, a + Math.round(lineSeconds * rate));
  for (let i = 0; i < n; i++) x[i] = rnd() * (i >= a && i < b ? 0.5 : 0.004);
  return x;
}

export function micError(e) {
  const n = e && e.name;
  if (n === 'NotAllowedError' || n === 'SecurityError') return 'Microfonul e blocat. Permite accesul la microfon pentru acest site din setările browserului, apoi încearcă din nou.';
  if (n === 'NotFoundError' || n === 'OverconstrainedError') return 'Nu am găsit niciun microfon.';
  if (n === 'NotReadableError') return 'Microfonul e folosit de altă aplicație. Închide-o și încearcă din nou.';
  return 'Nu am putut porni microfonul.' + (e && e.message ? ' (' + e.message + ')' : '');
}

const MIC_KEY = 'dubit:mic';
const chosenMic = () => { try { return JSON.parse(localStorage.getItem(MIC_KEY)) || ''; } catch { return ''; } };

// Asks for the mic once early (e.g. on the first screen), so the prompt doesn't come mid-recording.
export function warm() {
  const md = navigator.mediaDevices;
  if (!md || !md.getUserMedia) return;
  md.getUserMedia({ audio: true }).then((s) => s.getTracks().forEach((t) => t.stop()), () => {});
}

// The mic, open in `ctx` (the scene player's AudioContext). rec.cut(a, b) gives the sound between context times
// a and b (as heard by the mic) at OUT_RATE; rec.inputLatency says how late the mic's sound arrives.
export async function openMic(ctx) {
  const md = navigator.mediaDevices;
  if (!md || !md.getUserMedia) throw Object.assign(new Error('Browserul ăsta nu poate înregistra.'), { name: 'NotSupported' });
  setAudioSession('play-and-record');
  const open = (id) => md.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, ...(id ? { deviceId: { exact: id } } : {}) } });
  const want = chosenMic();
  let stream;
  try {
    stream = await open(want).catch((err) => {
      if (want && err && /Overconstrained|NotFound|NotReadable/.test(err.name)) return open('');
      throw err;
    });
  } catch (e) {
    setAudioSession('playback');
    throw e;
  }
  if (ctx.state !== 'running') ctx.resume().catch(() => {});
  const src = ctx.createMediaStreamSource(stream);
  const sink = ctx.createGain();
  sink.gain.value = 0;
  sink.connect(ctx.destination);
  const chunks = [];
  const rec = { level: 0, inputLatency: 0.02, closed: false };
  const settings = stream.getAudioTracks()[0]?.getSettings?.() || {};
  if (typeof settings.latency === 'number' && settings.latency >= 0 && settings.latency < 0.5) rec.inputLatency = settings.latency;
  const add = (t, d) => {
    chunks.push({ t, d });
    let s = 0;
    for (let i = 0; i < d.length; i += 8) s += d[i] * d[i];
    rec.level = Math.sqrt(s / Math.ceil(d.length / 8));
    while (chunks.length && chunks[0].t < t - KEEP_S) chunks.shift();
  };
  let node;
  try {
    if (!ctx.audioWorklet) throw new Error('no AudioWorklet');
    if (!ctx.__recWorklet) ctx.__recWorklet = ctx.audioWorklet.addModule('/rec-worklet.js');
    await ctx.__recWorklet;
    node = new AudioWorkletNode(ctx, 'rec-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    node.port.onmessage = (e) => add(e.data.t, e.data.d);
  } catch {
    node = ctx.createScriptProcessor(2048, 1, 1); // older browsers
    node.onaudioprocess = (e) => {
      const d = new Float32Array(e.inputBuffer.getChannelData(0));
      add(ctx.currentTime - d.length / ctx.sampleRate, d);
    };
  }
  src.connect(node);
  node.connect(sink);
  rec.cut = (a, b) => {
    const rate = ctx.sampleRate;
    const n = Math.max(0, Math.min(Math.round((b - a) * rate), Math.round(MAX_TAKE_S * rate)));
    const out = new Float32Array(n);
    for (const { t, d } of chunks) {
      const i0 = Math.round((t - a) * rate);
      if (i0 >= n || i0 + d.length <= 0) continue;
      const from = Math.max(0, -i0);
      const to = Math.min(d.length, n - i0);
      out.set(d.subarray(from, to), i0 + from);
    }
    return resample(out, rate, OUT_RATE);
  };
  rec.close = () => {
    if (rec.closed) return;
    rec.closed = true;
    try { src.disconnect(); node.disconnect(); sink.disconnect(); } catch { /* ignore */ }
    if (node.port) node.port.onmessage = null;
    else node.onaudioprocess = null;
    stream.getTracks().forEach((t) => t.stop());
    setAudioSession('playback');
  };
  return rec;
}
