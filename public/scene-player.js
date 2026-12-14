// The sync engine (PLAN.md section 5): plays a scene's video from embedded YouTube, and in dub mode its sound
// from our own tracks, in time with the picture.
//
//   const sp = await ScenePlayer.create(el, scene, {sound: 'original' | 'dub', voiced, subtitles, onEnd, onError, onStats});
//   sp.play(from, to);   // call it inside a tap: phones only start sound from a tap
//   sp.stop();
//
// Dub mode: YouTube is muted. bg.m4a (music and effects, no voices) plays all the time. voice.m4a (the original
// voices) is only opened during the lines of characters nobody dubs (`voiced` = the characters players do).
// The players' takes come in phase 2.
//
// Staying in sync: YouTube only reports its time every few hundred ms, so each fresh report is compared with
// what the listener hears now (getOutputTimestamp includes the output latency). The median of the last 5
// differences above 150 ms restarts the sound at the video's time. Nothing here touches the DOM at import time,
// so Node tests can import the helpers.
import { makePlayer, YT_STATE, ytErrorText } from './yt.js';

export const RESYNC_MS = 150;
export const RESYNC_GAP_MS = 2000;
export const SUB_LEAD = 0.15; // a subtitle shows a little before its line
export const SUB_HOLD = 0.6;  // and stays a little after, unless the next line has started

export function median(a) {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// The differences between sound and picture (ms) and when to resync.
export class DriftMeter {
  constructor(size = 5) { this.size = size; this.samples = []; }
  add(ms) { this.samples.push(ms); if (this.samples.length > this.size) this.samples.shift(); }
  reset() { this.samples = []; }
  get median() { return median(this.samples); }
  due(nowMs, lastResyncMs = -Infinity) {
    return this.samples.length >= 3 && Math.abs(this.median) > RESYNC_MS && nowMs - lastResyncMs >= RESYNC_GAP_MS;
  }
}

// Which lines' subtitles show at scene time t: at most 2, the newest last. A line in its "hold" time gives way
// once a later line has started.
export function activeLines(lines, t, lead = SUB_LEAD, hold = SUB_HOLD) {
  const on = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (t < l.t0 - lead || t > l.t1 + hold) continue;
    if (t > l.t1 && lines.some((m, j) => j !== i && m.t0 >= l.t1 && t >= m.t0 - lead)) continue;
    on.push(i);
  }
  return on.slice(-2);
}

// When the original-voice track is open: around the lines nobody dubs, merged. [[t0, t1], …] `voiced`: the
// characters players dub (a Set), or a test per line, (line, index) => dubbed, when two players share a character.
export function voiceGates(lines, voiced, before = 0.12, after = 0.25) {
  const dubbed = typeof voiced === 'function' ? voiced : (l) => voiced.has(l.c);
  const spans = lines.filter((l, i) => !dubbed(l, i)).map((l) => [Math.max(0, l.t0 - before), l.t1 + after]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last && s[0] <= last[1] + 0.1) last[1] = Math.max(last[1], s[1]);
    else out.push([...s]);
  }
  return out;
}

// A take covers the scene from TAKE_LEAD before its line to TAKE_TAIL after it (the recorder's window), moved by
// its auto-align shift. It is cut where the same character's next take starts, so two takes never overlap.
export const TAKE_LEAD = 0.4;
export const TAKE_TAIL = 1.0;
export const TAKE_FADE = 0.03;
export function takeSpans(lines, takes) {
  const out = [];
  const lastOf = new Map(); // character → the index in out of its latest take
  const idx = Object.keys(takes || {}).map(Number).filter((i) => lines[i] && takes[i] && takes[i].buffer).sort((a, b) => lines[a].t0 - lines[b].t0);
  for (const i of idx) {
    const l = lines[i];
    const t = takes[i];
    const start = l.t0 - TAKE_LEAD + (t.shift || 0);
    const span = { line: i, start, end: start + t.buffer.duration, gain: t.gain ?? 1 };
    const prev = lastOf.get(l.c);
    if (prev !== undefined && out[prev].end > start) out[prev].end = Math.max(out[prev].start, start);
    lastOf.set(l.c, out.length);
    out.push(span);
  }
  return out.filter((s) => s.end - s.start > 0.05);
}

// Background level windows [a, b, level] (e.g. turned down while the mic is on), merged and sorted.
export function duckWindows(duck) {
  return (duck || []).filter((d) => d && d[1] > d[0]).map((d) => [d[0], d[1], Math.max(0, Math.min(1, d[2]))]).sort((x, y) => x[0] - y[0]);
}

// Casting: `players` different roles picked at random (the characters players dub). Every other character, the
// roles left over and the extras, keeps its original voice. Null when the scene has fewer roles than players.
export function castRoles(chars, players, rand = Math.random) {
  const roles = chars.map((c, i) => (c.role ? i : -1)).filter((i) => i >= 0);
  if (players < 0 || players > roles.length) return null;
  for (let i = roles.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [roles[i], roles[j]] = [roles[j], roles[i]];
  }
  return new Set(roles.slice(0, players));
}

// ---- audio: one shared AudioContext, unlocked by the first tap ----

let ctx = null;
let silentEl = null;
export function audioContext() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    ctx = new AC();
  }
  return ctx;
}

function silentWavUrl() {
  const n = 4000;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 16000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

// The Audio Session type (iPhone): 'playback' normally, 'play-and-record' while the record screen has the mic open.
// unlock() sets it on every play, so it must not undo the recorder's choice.
let sessionType = 'playback';
export function setAudioSession(type) {
  sessionType = type;
  try { if (typeof navigator !== 'undefined' && navigator.audioSession) navigator.audioSession.type = type; } catch { /* ignore */ }
}

// Call inside a tap. iPhones mute Web Audio when the ringer switch is off, unless the page says it plays media
// (Audio Session API) or an <audio> element is playing (the old trick, as in Backwards' Snd.unlock).
export function unlock() {
  const c = audioContext();
  if (c.state !== 'running') c.resume().catch(() => {});
  try {
    const s = c.createBufferSource();
    s.buffer = c.createBuffer(1, 1, c.sampleRate);
    s.connect(c.destination);
    s.start(0);
  } catch { /* ignore */ }
  try {
    if (navigator.audioSession) navigator.audioSession.type = sessionType;
    else if (!silentEl && /iP(hone|ad|od)|Macintosh/.test(navigator.userAgent) && 'ontouchend' in document) {
      silentEl = new Audio(silentWavUrl());
      silentEl.loop = true;
      silentEl.play().catch(() => { silentEl = null; });
    }
  } catch { /* ignore */ }
}

// The AudioContext time being heard at performance.now()-time `perf` (output latency included when the browser
// reports it), and the other way round.
function outputStamp(c) {
  if (c.getOutputTimestamp) {
    const ts = c.getOutputTimestamp();
    if (ts && ts.performanceTime > 0 && ts.contextTime > 0) return ts;
  }
  return { contextTime: c.currentTime - (c.outputLatency || c.baseLatency || 0), performanceTime: performance.now() };
}
const ctxTimeAt = (c, perf) => { const ts = outputStamp(c); return ts.contextTime + (perf - ts.performanceTime) / 1000; };
const perfTimeAt = (c, ctxT) => { const ts = outputStamp(c); return ts.performanceTime + (ctxT - ts.contextTime) * 1000; };
export const outputLatencyMs = (c) => Math.max(0, (c.currentTime - ctxTimeAt(c, performance.now())) * 1000);

async function loadTrack(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const bytes = await r.arrayBuffer();
  return audioContext().decodeAudioData(bytes);
}

// ---- the player ----

export class ScenePlayer {
  static async create(el, scene, opts = {}) {
    const sp = new ScenePlayer(el, scene, opts);
    await sp.ready;
    return sp;
  }

  constructor(el, scene, opts = {}) {
    this.scene = scene;
    this.opts = { sound: 'dub', voiced: null, takes: null, duck: null, silent: false, nudgeMs: 0, subtitles: { lang: 'orig', highlightChar: -1 }, ...opts };
    this.el = el;
    el.classList.add('sp');
    el.innerHTML = '<div class="sp-video"><div class="sp-yt"></div><button type="button" class="sp-tap" hidden>▶ Atinge video-ul ca să pornească scena</button></div><div class="sp-subs" aria-live="off"></div>';
    this.subsEl = el.querySelector('.sp-subs');
    this.tapEl = el.querySelector('.sp-tap');
    this.tapEl.addEventListener('click', () => this._tapPlay());
    this.state = YT_STATE.UNSTARTED;
    this.playing = false;
    this.drift = new DriftMeter();
    this.resyncs = 0;
    this.lastDrift = null;
    this._sample = null;
    this._needFresh = true;
    this._audio = null;
    this._lastResync = -Infinity;
    this._onMessage = (e) => this._message(e);
    this.ready = this._init();
  }

  async _init() {
    const id = this.scene.id;
    const [player, bg, voice] = await Promise.all([
      makePlayer(this.el.querySelector('.sp-yt'), this.scene.videoId, { onState: (s) => this._state(s), onError: (c) => this._error(c) }),
      loadTrack(`/api/media/${id}/bg.m4a`),
      loadTrack(`/api/media/${id}/voice.m4a`).catch(() => null),
    ]);
    this.player = player;
    this.iframe = player.getIframe();
    this.bg = bg;
    this.voice = voice;
    const c = audioContext();
    this.master = c.createGain();
    this.master.gain.value = this.opts.silent ? 0 : 1; // ?test: everything muted
    this.master.connect(c.destination);
    this.bgGain = c.createGain();
    this.bgGain.gain.value = this.scene.bgGain || 1;
    this.bgGain.connect(this.master);
    this.voiceGain = c.createGain();
    this.voiceGain.gain.value = 0;
    this.voiceGain.connect(this.master);
    window.addEventListener('message', this._onMessage);
    this._log(`gata: video ${this.scene.videoId}, fundal ${bg.duration.toFixed(1)} s${voice ? `, voci ${voice.duration.toFixed(1)} s` : ''}`);
  }

  setOptions(o) {
    this.opts = { ...this.opts, ...o, subtitles: { ...this.opts.subtitles, ...(o.subtitles || {}) } };
    if ('silent' in o && this.master) this.master.gain.value = o.silent ? 0 : 1;
  }

  // Scene time (s) → video time, and the other way.
  get duration() { return this.scene.duration; }

  // Where the scene is now (s), from the video's clock; null before it started.
  now() { return this._videoNow(); }

  // The AudioContext time at which scene time `t` is heard, from the last time the sound started (kept after a
  // stop, so the recorder can cut its take afterwards). Null before any sound played.
  ctxAt(t) { return this.lastMap ? this.lastMap.ctxStart + (t - this.lastMap.offset) : null; }

  // Starts playing [from, to] of the scene. Call it inside a tap.
  play(from = 0, to = this.duration) {
    unlock();
    this._stopAudio();
    this.range = { from: Math.max(0, from), to: Math.min(to, this.duration) };
    this.playing = true;
    this._needFresh = true;
    this._sample = null; // the old position must not count (the countdown on the record screen reads now())
    this.drift.reset();
    this.lastDrift = null;
    const p = this.player;
    if (this.opts.sound === 'original' && !this.opts.silent) { p.unMute(); p.setVolume(100); } else p.mute();
    p.seekTo(this.scene.start + this.range.from, true);
    p.playVideo();
    this._log(`▶ ${this.opts.sound === 'original' ? 'original' : 'dublat'} de la ${this.range.from.toFixed(1)} s`);
    clearTimeout(this._tapTimer);
    this._tapTimer = setTimeout(() => { if (this.playing && this.state !== YT_STATE.PLAYING) this._showTap(true); }, 2500);
    this._run();
  }

  stop() {
    this.playing = false;
    clearTimeout(this._tapTimer);
    this._showTap(false);
    this._stopAudio();
    try { this.player.pauseVideo(); } catch { /* not ready */ }
    cancelAnimationFrame(this._raf);
    clearInterval(this._tick);
    this._tick = null;
    this.subsEl.replaceChildren();
    this._subsKey = null;
    this._lastLine = null;
    this._stats();
  }

  // Restarts the sound at the video's time (e.g. after the nudge changed).
  resync() {
    this._stopAudio();
    this.drift.reset();
  }

  destroy() {
    this.stop();
    window.removeEventListener('message', this._onMessage);
    try { this.player.destroy(); } catch { /* ignore */ }
  }

  // ---- what YouTube tells us ----

  _state(s) {
    this.state = s;
    if (s === YT_STATE.PLAYING) {
      this._showTap(false);
      // YouTube's own captions (shown when the viewer turned them on in YouTube) would cover ours.
      try { this.player.unloadModule('captions'); this.player.unloadModule('cc'); } catch { /* not loaded */ }
    } else if (s === YT_STATE.BUFFERING || s === YT_STATE.PAUSED || s === YT_STATE.ENDED) {
      if (this._audio) this._log(s === YT_STATE.BUFFERING ? 'video se încarcă: sunetul așteaptă' : 'video oprit: sunetul se oprește');
      this._stopAudio();
      this._needFresh = true;
    }
    this._stats();
  }

  _error(code) {
    const reason = ytErrorText(code);
    this._log(`eroare YouTube ${code}: ${reason}`);
    this.stop();
    if (this.opts.onError) this.opts.onError({ code, reason });
  }

  // YouTube's player posts its time to the page; taking it from the message itself tells us when it was fresh.
  _message(e) {
    if (!this.iframe || e.source !== this.iframe.contentWindow) return;
    let d = e.data;
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch { return; } }
    const t = d && d.event === 'infoDelivery' && d.info && d.info.currentTime;
    if (typeof t === 'number') { this._fromMessages = true; this._sampleIn(t, performance.now()); }
  }

  _sampleIn(vt, at) {
    if (this._sample && this._sample.vt === vt) return; // not a new value
    this._sample = { vt, at };
    if (!this.playing || this.state !== YT_STATE.PLAYING) return;
    const t = vt - this.scene.start;
    if (t < this.range.from - 0.5 || t > this.range.to + 0.5) return; // still seeking, or an ad
    if (this._needFresh) { this._needFresh = false; return; } // the first good value after a start can be stale
    if (!this._audio) return;
    const c = audioContext();
    const heard = this._audio.offset + (ctxTimeAt(c, at) - this._audio.ctxStart);
    const target = t - this.opts.nudgeMs / 1000;
    this.lastDrift = (heard - target) * 1000;
    this.drift.add(this.lastDrift);
    if (this.drift.due(performance.now(), this._lastResync)) {
      this._log(`resincronizare: decalaj ${Math.round(this.drift.median)} ms`);
      this.resyncs++;
      this._lastResync = performance.now();
      this._stopAudio();
      this.drift.reset();
    }
  }

  // Where the video is now (scene time), from the last report moved on by the clock.
  _videoNow(perf = performance.now()) {
    if (!this._sample) return null;
    const run = this.state === YT_STATE.PLAYING ? Math.min(1, (perf - this._sample.at) / 1000) : 0;
    return this._sample.vt + run - this.scene.start;
  }

  // ---- the loop: every 50 ms ----

  _run() {
    if (!this._tick) this._tick = setInterval(() => this._step(), 50);
    const frame = () => { this._drawSubs(); if (this.playing) this._raf = requestAnimationFrame(frame); };
    cancelAnimationFrame(this._raf);
    this._raf = requestAnimationFrame(frame);
  }

  _step() {
    if (!this.playing) return;
    const p = this.player;
    if (!this._fromMessages) { // no messages from YouTube: ask it
      const vt = p.getCurrentTime && p.getCurrentTime();
      if (typeof vt === 'number') this._sampleIn(vt, performance.now());
    }
    const t = this._videoNow();
    if (t !== null && this.state === YT_STATE.PLAYING && t >= this.range.to - 0.02 && !this._needFresh) {
      this.stop();
      this._log('■ sfârșitul scenei');
      if (this.opts.onEnd) this.opts.onEnd();
      return;
    }
    const ad = p.getVideoData && p.getVideoData().video_id && p.getVideoData().video_id !== this.scene.videoId;
    if (this.opts.sound === 'dub' && !this._audio && !this._needFresh && !ad && this.state === YT_STATE.PLAYING && t !== null && t >= this.range.from - 0.5) {
      this._startAudio();
    }
    if (++this._n % 4 === 0) this._stats();
  }

  _startAudio() {
    const c = audioContext();
    if (c.state !== 'running') { c.resume().catch(() => {}); return; }
    let ctxStart = c.currentTime + 0.06;
    let offset = this._videoNow(perfTimeAt(c, ctxStart)) - this.opts.nudgeMs / 1000;
    if (offset < 0) { ctxStart -= offset; offset = 0; }
    if (offset >= this.duration) return;
    const sources = [];
    const start = (buffer, gain) => {
      if (!buffer || offset >= buffer.duration) return;
      const s = c.createBufferSource();
      s.buffer = buffer;
      s.connect(gain);
      s.start(ctxStart, offset);
      sources.push(s);
    };
    start(this.bg, this.bgGain);
    if (this.voice) {
      const voiced = this.opts.voiced || new Set(this.scene.chars.map((_, i) => i));
      const g = this.voiceGain.gain;
      g.cancelScheduledValues(0);
      g.setValueAtTime(0, c.currentTime);
      for (const [g0, g1] of voiceGates(this.scene.lines, voiced)) {
        if (g1 <= offset) continue;
        const t0 = ctxStart + (g0 - offset);
        const t1 = ctxStart + (g1 - offset);
        if (t0 <= ctxStart) g.setValueAtTime(1, ctxStart);
        else { g.setValueAtTime(0, t0); g.linearRampToValueAtTime(1, t0 + 0.04); }
        g.setValueAtTime(1, Math.max(t1 - 0.04, ctxStart));
        g.linearRampToValueAtTime(0, t1);
      }
      start(this.voice, this.voiceGain);
    }
    // The background turned down in the duck windows (40 ms ramps).
    const base = this.scene.bgGain || 1;
    const bg = this.bgGain.gain;
    bg.cancelScheduledValues(0);
    bg.setValueAtTime(base, c.currentTime);
    for (const [a, b, level] of duckWindows(this.opts.duck)) {
      if (b <= offset) continue;
      const t0 = ctxStart + (a - offset);
      const t1 = ctxStart + (b - offset);
      if (t0 <= ctxStart) bg.setValueAtTime(base * level, ctxStart);
      else { bg.setValueAtTime(base, t0); bg.linearRampToValueAtTime(base * level, t0 + 0.04); }
      bg.setValueAtTime(base * level, Math.max(t1 - 0.04, ctxStart));
      bg.linearRampToValueAtTime(base, t1);
    }
    // The players' takes, each through its own gain with short fades.
    for (const sp of takeSpans(this.scene.lines, this.opts.takes)) {
      if (sp.end <= offset) continue;
      const buffer = this.opts.takes[sp.line].buffer;
      const g = c.createGain();
      g.connect(this.master);
      const at = ctxStart + Math.max(0, sp.start - offset);
      const from = Math.max(0, offset - sp.start);
      const stopAt = ctxStart + (sp.end - offset);
      if (from > 0) g.gain.setValueAtTime(sp.gain, at);
      else { g.gain.setValueAtTime(0, at); g.gain.linearRampToValueAtTime(sp.gain, at + TAKE_FADE); }
      g.gain.setValueAtTime(sp.gain, Math.max(at, stopAt - TAKE_FADE));
      g.gain.linearRampToValueAtTime(0, stopAt);
      const s = c.createBufferSource();
      s.buffer = buffer;
      s.connect(g);
      s.start(at, from);
      s.stop(stopAt + 0.01);
      sources.push(s);
    }
    this._audio = { ctxStart, offset, sources };
    this.lastMap = { ctxStart, offset };
    this._log(`sunet pornit la ${offset.toFixed(2)} s`);
  }

  _stopAudio() {
    if (!this._audio) return;
    for (const s of this._audio.sources) { try { s.stop(); s.disconnect(); } catch { /* already stopped */ } }
    this._audio = null;
    try { this.voiceGain.gain.cancelScheduledValues(0); this.voiceGain.gain.value = 0; } catch { /* ignore */ }
    try { this.bgGain.gain.cancelScheduledValues(0); this.bgGain.gain.value = this.scene.bgGain || 1; } catch { /* ignore */ }
  }

  // ---- what the page shows ----

  _showTap(on) {
    this.tapEl.hidden = !on;
    if (this.iframe) this.iframe.style.pointerEvents = on ? 'auto' : 'none';
  }

  _tapPlay() {
    this._showTap(false);
    unlock();
    this.player.playVideo();
  }

  _drawSubs() {
    const t = this._videoNow();
    const { lang, highlightChar, highlightLines } = this.opts.subtitles;
    const on = t === null ? [] : activeLines(this.scene.lines, t);
    // Your lines: `highlightLines` (a Set of line indexes) when given, else every line of `highlightChar`.
    const isMine = (i) => (highlightLines ? highlightLines.has(i) : this.scene.lines[i].c === highlightChar);
    const key = on.map((i) => i + (isMine(i) ? '*' : '')).join(',') + '|' + lang;
    if (key !== this._subsKey) {
      this._subsKey = key;
      this.subsEl.innerHTML = '';
      for (const i of on) {
        const l = this.scene.lines[i];
        const ch = this.scene.chars[l.c] || { name: '?', color: '#fff' };
        const row = document.createElement('div');
        row.className = 'sp-line' + (isMine(i) ? ' mine' : '');
        row.style.setProperty('--c', ch.color);
        const who = document.createElement('span');
        who.className = 'sp-who';
        who.textContent = ch.name;
        const text = document.createElement('span');
        text.className = 'sp-text';
        text.textContent = (lang === 'ro' && l.ro) || l.text;
        row.append(who, text);
        if (isMine(i)) {
          const bar = document.createElement('i');
          bar.className = 'sp-bar';
          bar.dataset.i = i;
          row.append(bar);
        }
        this.subsEl.append(row);
      }
    }
    for (const bar of this.subsEl.querySelectorAll('.sp-bar')) {
      const l = this.scene.lines[bar.dataset.i];
      bar.style.transform = `scaleX(${Math.min(1, Math.max(0, (t - l.t0) / (l.t1 - l.t0)))})`;
    }
    if (this.opts.onLine && on.length && on[on.length - 1] !== this._lastLine) {
      this._lastLine = on[on.length - 1];
      this.opts.onLine(this._lastLine);
    }
  }

  _stats() {
    if (!this.opts.onStats) return;
    const c = ctx;
    this.opts.onStats({
      state: this.state,
      playing: this.playing,
      time: this._videoNow(),
      audio: !!this._audio,
      drift: this.lastDrift,
      median: this.drift.samples.length ? this.drift.median : null,
      resyncs: this.resyncs,
      latency: c ? outputLatencyMs(c) : null,
      source: this._fromMessages ? 'mesaje' : 'întrebări',
    });
  }

  _log(msg) { if (this.opts.onLog) this.opts.onLog(msg); }
}

ScenePlayer.prototype._n = 0;
