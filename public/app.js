// Dub It: the game (PLAN.md sections 4 and 6). Rooms are on the server (lib/rooms.js); every phone long-polls the
// room and shows the screen for its phase. Screens are built once per key and then updated, so the YouTube player
// in them survives the polls (Backwards' pattern; Impostor redraws everything, which would reload the video).
//
// ?test (kept for the tab): everything muted, a pretend mic, and the room login kept per tab, so one browser can
// be several players. Used for checks in Chrome.
import { ScenePlayer, unlock, audioContext, TAKE_LEAD, TAKE_TAIL, outputLatencyMs } from './scene-player.js';
import { openMic, warm, encodeWav, parseWav, alignShift, takeGain, normalize, fakeTake, micError, OUT_RATE } from './rec.js';

const TEST = (() => {
  const q = /[?&]test\b/.test(location.search);
  try { if (q) sessionStorage.setItem('dubit:test', '1'); return sessionStorage.getItem('dubit:test') === '1'; } catch { return q; }
})();
const $app = document.getElementById('app');
const store = TEST ? sessionStorage : localStorage;
const LS = {
  get(k, d) { try { const v = store.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { store.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
  del(k) { try { store.removeItem(k); } catch { /* */ } },
};

// ---------- small helpers ----------
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'disabled' || k === 'hidden') { el[k] = !!v; continue; } // disabled: 0 must not disable
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(5)) if (k !== null && k !== undefined && k !== false) el.append(k.nodeType ? k : String(k));
  return el;
}
// Replaces el's children like h() fills them: arrays are flattened, null/false are skipped.
function put(el, ...kids) {
  el.replaceChildren(...kids.flat(5).filter((k) => k !== null && k !== undefined && k !== false).map((k) => (k.nodeType ? k : String(k))));
}
let toastTimer;
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3500);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const buzz = (ms = 40) => { try { navigator.vibrate && navigator.vibrate(ms); } catch { /* */ } };
const plural = (n, one, many) => (n === 1 ? `1 ${one}` : `${n} ${n >= 20 ? 'de ' : ''}${many}`);
// Two taps to confirm (no browser pop-ups).
function confirmBtn(cls, label, sure, onConfirm) {
  let armed = false;
  let timer;
  const b = h('button', { class: cls, onclick: () => {
    if (!armed) { armed = true; b.textContent = sure; timer = setTimeout(() => { armed = false; b.textContent = label; }, 3000); return; }
    clearTimeout(timer);
    onConfirm();
  } }, label);
  return b;
}
async function api(path, body) {
  const r = await fetch(path, body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({ error: 'Nu merge internetul?' }));
  if (!r.ok) throw Object.assign(new Error(j.error || 'Ceva n-a mers'), { status: r.status });
  return j;
}
function qr(text) {
  if (window.qrcode) { const q = window.qrcode(0, 'M'); q.addData(text); q.make(); return h('img', { src: q.createDataURL(8, 0), alt: 'Cod QR pentru intrare' }); }
  const box = h('div', { class: 'muted small', style: 'color:#333;padding:20px' }, 'Se încarcă…');
  setTimeout(() => { if (window.qrcode && box.isConnected) box.replaceWith(qr(text)); }, 800);
  return box;
}
const joinUrl = (code) => location.origin + '/?j=' + code;
async function share(code) {
  const url = joinUrl(code);
  try {
    if (navigator.share) { await navigator.share({ title: 'Dub It', text: `Hai la Dub It! Codul camerei: ${code}`, url }); return; }
  } catch { return; }
  try { await navigator.clipboard.writeText(url); toast('Am copiat linkul'); } catch { toast(url); }
}
// Keeps the screen on while you're in a room (a locked phone stops the video and the mic).
const Wake = (() => {
  let lock = null;
  let want = false;
  const get = () => {
    if (!want || lock || !navigator.wakeLock || document.visibilityState !== 'visible') return;
    navigator.wakeLock.request('screen').then((l) => { lock = l; l.addEventListener('release', () => { if (lock === l) lock = null; }); }, () => {});
  };
  document.addEventListener('visibilitychange', get);
  document.addEventListener('click', get, true);
  return (on) => { want = on; if (on) get(); else if (lock) { lock.release().catch(() => {}); lock = null; } };
})();

// ---------- room state ----------
const S = { room: null, busy: false, joinCode: '' };
const roomKey = (code) => 'dubit:room:' + code;
const st = () => S.room && S.room.state;
const R = () => st() && st().round;
const me = () => S.room && S.room.me;
const myId = () => S.room && S.room.playerId;
const isHost = () => st() && st().hostId === myId();
const player = (id) => (st() && st().players.find((p) => p.id === id)) || { id, name: '—', color: '#888', score: 0 };

async function createRoom(name) {
  S.busy = true; render();
  try {
    LS.set('dubit:name', name);
    const j = await api('/api/create', { name });
    LS.set(roomKey(j.code), { playerId: j.playerId, token: j.token });
    LS.set('dubit:last', j.code);
    enterRoom(j.code, j);
  } catch (e) { toast(e.message); } finally { S.busy = false; render(); }
}
async function joinRoom(code, name) {
  code = String(code || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
  if (code.length !== 4) { toast('Codul are 4 litere'); return; }
  const creds = LS.get(roomKey(code), null);
  if (!creds && !name) { S.joinCode = code; S.page = 'join'; render(); return; }
  S.busy = true; render();
  try {
    if (name) LS.set('dubit:name', name);
    const j = await api('/api/join', { code, name, ...(creds || {}) });
    LS.set(roomKey(code), { playerId: j.playerId, token: j.token });
    LS.set('dubit:last', code);
    enterRoom(code, j);
  } catch (e) {
    if (creds && e.status === 404) { LS.del(roomKey(code)); LS.del('dubit:last'); }
    toast(e.message);
    if (e.status === 404) S.page = 'home';
    else if (!name) { S.joinCode = code; S.page = 'join'; }
  } finally { S.busy = false; render(); }
}
function enterRoom(code, j) {
  S.room = { code, playerId: j.playerId, token: j.token, version: j.version, state: j.state, me: j.me };
  history.replaceState(null, '', '?j=' + code);
  Wake(true);
  startPolling();
}
function leaveRoomLocally() {
  if (S.room) { LS.del(roomKey(S.room.code)); LS.del('dubit:last'); }
  S.room = null;
  S.page = 'home';
  stopPolling();
  Wake(false);
  history.replaceState(null, '', location.pathname);
  render();
}
function applyRoom(j) {
  if (!S.room || !j || !j.state || j.version < S.room.version) return;
  const before = S.room.state;
  S.room.version = j.version;
  S.room.state = j.state;
  S.room.me = j.me;
  if (!j.state.players.some((p) => p.id === S.room.playerId)) { toast('Ai ieșit din cameră'); leaveRoomLocally(); return; }
  if (before && before.phase !== j.state.phase) buzz(60);
  const e = j.state.error;
  if (e && (!before || !before.error || before.error.at !== e.at) && Date.now() - e.at < 30000) toast(e.msg);
  render();
}
async function act(type, extra) {
  if (!S.room) return null;
  try {
    const j = await api('/api/action', { code: S.room.code, playerId: S.room.playerId, token: S.room.token, type, ...(extra || {}) });
    applyRoom(j);
    return j;
  } catch (e) { toast(e.message); return null; }
}
const actRound = (type, extra) => act(type, { round: R() && R().no, ...(extra || {}) });

// Long poll: each request waits on the server until the room changes (or ~18 s). Hidden for 2 min → pause.
let pollGen = 0;
let pollCtl = null;
let hiddenAt = 0;
function startPolling() {
  const gen = ++pollGen;
  if (pollCtl) pollCtl.abort();
  (async () => {
    let fails = 0;
    while (gen === pollGen && S.room) {
      if (document.hidden && Date.now() - hiddenAt > 120000) return; // resumes on visibilitychange
      const r = S.room;
      pollCtl = new AbortController();
      try {
        const q = new URLSearchParams({ code: r.code, v: String(r.version), pid: r.playerId, token: r.token });
        const res = await fetch('/api/state?' + q, { signal: pollCtl.signal, cache: 'no-store' });
        const j = await res.json();
        if (res.status === 404) { toast(j.error || 'Camera nu mai există'); leaveRoomLocally(); return; }
        if (!res.ok) throw new Error(j.error);
        fails = 0;
        document.body.classList.remove('offline');
        if (gen === pollGen) applyRoom(j);
      } catch {
        if (gen !== pollGen) return;
        fails++;
        if (fails > 1) document.body.classList.add('offline');
        await sleep(Math.min(8000, 1000 * fails));
      }
    }
  })();
}
function stopPolling() { pollGen++; if (pollCtl) pollCtl.abort(); }
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hiddenAt = Date.now();
  else if (S.room) startPolling();
});

// ---------- scenes and takes ----------
const sceneCache = new Map();
function loadScene(id) {
  if (!sceneCache.has(id)) {
    sceneCache.set(id, api('/api/scenes/' + id).catch((e) => { sceneCache.delete(id); throw e; }));
  }
  return sceneCache.get(id);
}
const charName = (scene, c) => (scene && scene.chars[c] ? scene.chars[c].name : 'Personajul ' + (c + 1));
const charColor = (scene, c) => (scene && scene.chars[c] ? scene.chars[c].color : '#fff');
// Each line → the player who dubs it (two players can share a character: they take turns). Rounds from before
// shared characters have no `owner`: one player per character.
const owners = (round) => round.owner || round.lineChar.map((c) => Object.keys(round.cast).find((p) => round.cast[p] === c) || null);
const ownLines = (round, pid) => owners(round).flatMap((o, i) => (o === pid ? [i] : []));
const partnersOf = (round, pid) => Object.keys(round.cast).filter((p) => p !== pid && round.cast[p] === round.cast[pid]);
function toBuffer(pcm, rate = OUT_RATE) {
  const b = audioContext().createBuffer(1, Math.max(1, pcm.length), rate);
  if (b.copyToChannel) b.copyToChannel(pcm, 0); else b.getChannelData(0).set(pcm);
  return b;
}
const takeUrl = (round, of, line, k) => '/api/rec?' + new URLSearchParams({
  code: S.room.code, pid: S.room.playerId, token: S.room.token, round: String(round), of, line: String(line), k,
});
// A take from the server → {buffer, shift, gain}, kept by its id (takes never change).
const takeCache = new Map();
function fetchTake(round, of, line, t, lineGain) {
  if (!takeCache.has(t.k)) {
    takeCache.set(t.k, (async () => {
      const r = await fetch(takeUrl(round, of, line, t.k));
      if (!r.ok) throw new Error('take ' + r.status);
      const { pcm, rate } = parseWav(await r.arrayBuffer());
      return { buffer: toBuffer(pcm, rate), shift: t.s, gain: takeGain(pcm, rate, lineGain) };
    })().catch((e) => { takeCache.delete(t.k); throw e; }));
  }
  return takeCache.get(t.k);
}
// Runs fn over items, `limit` at a time.
async function pool(items, limit, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } }));
}

// My takes this round, in memory: line → {pcm, buffer, shift, gain, status: 'up'|'ok'|'err', k}. Survives the
// record screen being rebuilt (e.g. after "Mă răzgândesc").
const mine = { round: null, takes: {}, chain: {} };
function myTakes() {
  const r = R();
  if (!r) return mine.takes;
  if (mine.round !== r.no) { mine.round = r.no; mine.takes = {}; mine.chain = {}; }
  const server = (r.takes || {})[myId()] || {};
  for (const [i, t] of Object.entries(server)) {
    const cur = mine.takes[i];
    if (!cur || (cur.status === 'ok' && cur.k !== t.k)) mine.takes[i] = { status: 'ok', k: t.k, shift: t.s };
  }
  return mine.takes;
}
async function uploadTake(line, take) {
  const round = R().no;
  const q = new URLSearchParams({ code: S.room.code, pid: S.room.playerId, token: S.room.token, round: String(round), line: String(line), shift: String(take.shift) });
  take.status = 'up';
  const wav = encodeWav(take.pcm);
  for (let k = 0; k < 4; k++) {
    try {
      const res = await fetch('/api/rec?' + q, { method: 'PUT', headers: { 'content-type': 'audio/wav' }, body: wav });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status >= 400 && res.status < 500) { take.status = 'err'; toast(j.error || 'Înregistrarea n-a fost primită'); render(); return; }
        throw new Error(j.error);
      }
      if (mine.takes[line] === take) {
        take.status = 'ok';
        take.k = j.state.round.takes[myId()][line].k;
      }
      applyRoom(j);
      return;
    } catch { await sleep(1500 * (k + 1)); }
  }
  take.status = 'err';
  render();
}
// Uploads for one line go one after another, so the newest take is the one the room keeps.
function queueUpload(line, take) {
  mine.chain[line] = (mine.chain[line] || Promise.resolve()).then(() => (mine.takes[line] === take ? uploadTake(line, take) : null));
}
async function myTakeBuffer(line, lineGain) {
  const t = myTakes()[line];
  if (!t) return null;
  if (t.buffer) return t;
  const loaded = await fetchTake(R().no, myId(), line, { k: t.k, s: t.shift }, lineGain);
  Object.assign(t, { buffer: loaded.buffer, gain: loaded.gain });
  return t;
}

// A scene player in `el`, muted in ?test. Returns {ready: Promise<ScenePlayer>, destroy}.
function makePlayer(el, scene, opts) {
  let sp = null;
  let dead = false;
  const ready = ScenePlayer.create(el, scene, {
    silent: TEST,
    nudgeMs: Number(LS.get('dubit:nudge', 0)) || 0,
    onError: ({ code, reason }) => {
      toast(reason);
      if (S.room && R() && [100, 101, 150].includes(code)) actRound('report', { error: code });
    },
    onLog: (m) => { if (TEST) console.log('[dubit]', m); },
    ...opts,
  }).then((p) => { sp = p; if (dead) p.destroy(); return p; });
  return { ready, destroy: () => { dead = true; if (sp) sp.destroy(); } };
}

// ---------- screens ----------
let cur = null;
function spec() {
  if (!S.room) {
    if (S.page === 'join') return { key: 'join', build: joinScreen };
    return { key: 'home', build: homeScreen };
  }
  const s = st();
  const r = s.round;
  if (s.phase === 'lobby' || !r) return { key: 'lobby', build: lobbyScreen };
  const inRound = me() && me().inRound;
  if (s.phase === 'cast') return { key: 'cast-' + r.no, build: castScreen };
  if (s.phase === 'record') {
    if (!inRound) return { key: 'spectate-' + r.no, build: waitScreen };
    if (r.submitted.includes(myId())) return { key: 'wait-' + r.no, build: waitScreen };
    if (!r.watched.includes(myId())) return { key: 'watch-' + r.no, build: watchScreen };
    return { key: 'record-' + r.no, build: recordScreen };
  }
  if (s.phase === 'premiere') return { key: 'premiere-' + r.no, build: premiereScreen };
  return { key: 'reveal-' + r.no, build: revealScreen };
}
function render() {
  const sp = spec();
  if (!cur || cur.key !== sp.key) {
    if (cur && cur.destroy) cur.destroy();
    cur = sp.build();
    cur.key = sp.key;
    $app.replaceChildren(cur.el);
    window.scrollTo(0, 0);
  }
  if (cur.update) cur.update();
}
const topBar = () => h('div', { class: 'top' }, h('span', { class: 'logo' }, 'Dub It'), h('span', { class: 'grow' }),
  S.room ? h('span', { class: 'chip' }, 'Camera ', h('b', {}, S.room.code)) : null);
function playerList(showScore, hostTools) {
  const s = st();
  return h('ul', { class: 'players' }, s.players.map((p) => h('li', {},
    h('span', { class: 'dot', style: `background:${p.color}` }),
    h('span', { class: 'nm' }, p.name, p.id === myId() ? h('span', { class: 'muted' }, ' (tu)') : null),
    p.id === s.hostId ? h('span', { class: 'pill' }, '👑 gazdă') : null,
    showScore ? h('span', { class: 'pts' }, p.score) : null,
    hostTools && isHost() && p.id !== myId() ? [
      h('button', { class: 'x', title: 'Fă-l gazdă', onclick: () => act('host', { target: p.id }) }, '👑'),
      confirmBtn('x', '✕', 'Sigur?', () => act('kick', { target: p.id })),
    ] : null)));
}
const leaveBtn = () => confirmBtn('btn ghost slim', 'Ieși din cameră', 'Apasă încă o dată ca să ieși', () => { act('leave'); leaveRoomLocally(); });
const emotionBadge = (e, big) => h('div', { class: 'emotion' + (big ? ' big' : '') }, h('span', { class: 'em' }, e.emoji), h('span', {}, e.name));

function homeScreen() {
  const name = h('input', { class: 'field', type: 'text', maxlength: '16', placeholder: 'Numele tău', value: LS.get('dubit:name', ''), autocomplete: 'given-name' });
  const code = h('input', { class: 'field code', type: 'text', maxlength: '4', placeholder: 'COD', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false' });
  const prime = () => { unlock(); if (!TEST) warm(); };
  const create = () => { prime(); const n = name.value.trim(); if (!n) { toast('Scrie-ți numele'); name.focus(); return; } createRoom(n); };
  const join = () => { prime(); const n = name.value.trim(); if (!n) { toast('Scrie-ți numele'); name.focus(); return; } joinRoom(code.value, n); };
  code.addEventListener('keydown', (e) => { if (e.key === 'Enter') join(); });
  const last = LS.get('dubit:last', null);
  const el = h('div', { class: 'wrap stack home' },
    h('div', { class: 'hero' }, h('div', { class: 'clap' }, '🎬'), h('h1', { class: 'logo huge' }, 'Dub It'),
      h('p', { class: 'muted' }, 'Fiecare primește un personaj dintr-o scenă de film și îi dă voce, cu o emoție secretă. Ceilalți ghicesc emoția.')),
    last ? h('button', { class: 'btn cyan', onclick: () => { prime(); joinRoom(last); } }, `↩ Înapoi în camera ${last}`) : null,
    h('div', { class: 'card stack' },
      name,
      h('button', { class: 'btn primary', onclick: create }, '🎬 Fă o cameră'),
      h('div', { class: 'divider' }, 'sau intră într-o cameră'),
      h('div', { class: 'row' }, code, h('button', { class: 'btn', onclick: join }, 'Intră'))),
    h('div', { class: 'card stack small' },
      h('h2', {}, 'Cum se joacă'),
      h('ol', { class: 'how' },
        h('li', {}, 'Intrați toți în aceeași cameră, fiecare de pe telefonul lui.'),
        h('li', {}, 'Primești un personaj dintr-o scenă de film și o emoție secretă.'),
        h('li', {}, 'Înregistrezi replicile personajului cu emoția ta.'),
        h('li', {}, 'La premieră vă uitați la scenă cu vocile voastre.'),
        h('li', {}, 'Ghiciți emoțiile celorlalți: ghicești, iei un punct; te ghicește cineva, iei și tu unul.'))),
    h('p', { class: 'center small' }, h('a', { href: '/dev.html' }, 'Încearcă o scenă'), ' · ', h('a', { href: 'https://vlads-games.pages.dev' }, 'Alte jocuri')));
  return { el, update() { el.querySelectorAll('.btn').forEach((b) => { b.disabled = S.busy; }); } };
}

function joinScreen() {
  const name = h('input', { class: 'field', type: 'text', maxlength: '16', placeholder: 'Numele tău', value: LS.get('dubit:name', '') });
  const go = () => { unlock(); if (!TEST) warm(); const n = name.value.trim(); if (!n) { toast('Scrie-ți numele'); return; } joinRoom(S.joinCode, n); };
  name.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  const el = h('div', { class: 'wrap stack' }, topBar(),
    h('div', { class: 'card stack center' },
      h('h2', {}, `Intri în camera ${S.joinCode}`),
      name,
      h('button', { class: 'btn primary', onclick: go }, 'Intră'),
      h('button', { class: 'btn ghost slim', onclick: () => { S.page = 'home'; history.replaceState(null, '', location.pathname); render(); } }, '← Înapoi')));
  setTimeout(() => name.focus(), 50);
  return { el, update() { el.querySelectorAll('.btn').forEach((b) => { b.disabled = S.busy; }); } };
}

function lobbyScreen() {
  let fit = null;
  api('/api/scenes/fit').then((f) => { fit = f; update(); }).catch(() => {});
  const players = h('div');
  const fitEl = h('p', { class: 'muted small center' });
  const bottom = h('div', { class: 'stack' });
  const s = st();
  const el = h('div', { class: 'wrap stack' }, topBar(),
    h('div', { class: 'card center stack' },
      h('div', { class: 'muted' }, 'Codul camerei'),
      h('div', { class: 'codebig' }, s.code),
      h('div', { class: 'qrbox' }, qr(joinUrl(s.code))),
      h('button', { class: 'btn slim', onclick: () => share(s.code) }, '📤 Trimite linkul')),
    h('div', { class: 'card' }, players),
    fitEl, bottom, leaveBtn());
  function update() {
    const x = st();
    const n = x.players.length;
    put(players, h('h2', {}, `Jucători (${n})`), playerList(x.roundNo > 0, true),
      isHost() && x.roundNo > 0 ? h('button', { class: 'btn ghost slim', onclick: () => act('reset-scores') }, 'Pune punctele pe zero') : null);
    const k = Math.max(2, n);
    const solo = fit && fit.fit ? fit.fit[k] || 0 : null;
    const shared = fit && fit.shared ? fit.shared[k] || 0 : 0;
    const scenes = solo === null ? null : solo + shared;
    fitEl.textContent = solo === null ? '' : `Scene pentru ${plural(k, 'jucător', 'jucători')}: ${solo}` +
      (shared > solo ? ` · cu personaje împărțite: ${shared}` : '');
    const busy = x.picking && Date.now() - x.picking < 30000;
    put(bottom, isHost()
      ? h('button', { class: 'btn primary', disabled: n < 2 || scenes === 0 || busy, onclick: () => { unlock(); act('start'); } },
        busy ? 'Aleg o scenă…' : n < 2 ? 'Mai trebuie un jucător' : scenes === 0 ? `Nu sunt încă scene pentru ${n} jucători` : '▶ Începe')
      : h('div', { class: 'card wait' }, h('div', { class: 'spinner' }), `Așteaptă ca ${player(x.hostId).name} să înceapă.`));
  }
  return { el, update };
}

function castScreen() {
  const r = R();
  const body = h('div', { class: 'stack' }, h('p', { class: 'muted center' }, 'Se încarcă scena…'));
  const hostBox = h('div', { class: 'stack' });
  const el = h('div', { class: 'wrap stack' }, topBar(), h('h1', { class: 'center' }, r.title), body, hostBox);
  let scene = null;
  loadScene(r.sceneId).then((sc) => { scene = sc; update(); }).catch((e) => toast(e.message));
  function update() {
    const x = R();
    const m = me();
    if (scene) {
      const byChar = new Map();
      for (const [pid, c] of Object.entries(x.cast)) byChar.set(c, [...(byChar.get(c) || []), pid]);
      const castLines = [...byChar].map(([c, pids]) => h('li', {},
        pids.map((pid, k) => [k ? ' + ' : null, h('span', { class: 'dot', style: `background:${player(pid).color}` }), h('span', {}, player(pid).name)]),
        ' → ', h('b', { style: `color:${charColor(scene, c)}` }, charName(scene, c))));
      const played = new Set(Object.values(x.cast));
      const mates = m && m.inRound ? partnersOf(x, myId()) : [];
      const others = scene.chars.map((c, i) => i).filter((i) => !played.has(i)).map((i) => charName(scene, i));
      put(body, 
        m && m.inRound ? [
          h('div', { class: 'card center stack you' },
            h('div', { class: 'muted' }, 'Tu ești'),
            h('div', { class: 'charname', style: `color:${charColor(scene, m.char)}` }, charName(scene, m.char)),
            mates.length ? h('div', {}, `Împreună cu ${mates.map((p) => player(p).name).join(', ')}: spuneți replicile pe rând.`) : null,
            h('div', { class: 'muted' }, `Ai ${plural(ownLines(x, myId()).length, 'replică', 'replici')}.`)),
          h('div', { class: 'card center stack secret' },
            h('div', { class: 'muted' }, 'Citește replicile cu:'),
            emotionBadge(m.emotion, true),
            h('div', { class: 'small muted' }, '🤫 E secret! Ceilalți o vor ghici la final.')),
        ] : h('div', { class: 'card center' }, 'Runda asta a pornit fără tine. Intri de la scena următoare.'),
        h('div', { class: 'card' }, h('h2', {}, 'Distribuția'), h('ul', { class: 'cast' }, castLines),
          others.length ? h('p', { class: 'small muted' }, `Cu vocea originală: ${others.join(', ')}`) : null));
    }
    put(hostBox, isHost()
      ? [h('button', { class: 'btn primary', onclick: () => { unlock(); actRound('go'); } }, '▶ Începem'),
        h('div', { class: 'row' },
          h('button', { class: 'btn', disabled: !!st().picking, onclick: () => actRound('reroll') }, '🎲 Altă scenă'),
          h('button', { class: 'btn', onclick: () => actRound('shuffle') }, '🔀 Amestecă rolurile'))]
      : h('div', { class: 'card wait' }, h('div', { class: 'spinner' }), `Așteaptă ca ${player(st().hostId).name} să pornească.`));
  }
  return { el, update };
}

function watchScreen() {
  const r = R();
  const m = me();
  const box = h('div');
  const playBtn = h('button', { class: 'btn primary', disabled: true }, '▶ Vezi scena');
  const stopBtn = h('button', { class: 'btn', hidden: true }, '■ Stop');
  const el = h('div', { class: 'wrap stack' }, topBar(),
    h('div', { class: 'row tight' }, h('b', { class: 'grow' }, r.title), emotionBadge(m.emotion)),
    box,
    h('p', { class: 'muted small' }, 'Uită-te la scenă cu sunetul original. Replicile personajului tău sunt mai mari.'),
    h('div', { class: 'row' }, playBtn, stopBtn),
    h('button', { class: 'btn cyan', onclick: () => actRound('watched') }, '✅ Sunt gata, hai să înregistrez'));
  let p = null;
  loadScene(r.sceneId).then((scene) => {
    p = makePlayer(box, scene, { sound: 'original', subtitles: { highlightLines: new Set(ownLines(R(), myId())) }, onEnd: () => { playBtn.hidden = false; stopBtn.hidden = true; } });
    return p.ready;
  }).then((sp) => {
    playBtn.disabled = false;
    playBtn.onclick = () => { sp.play(); playBtn.hidden = true; stopBtn.hidden = false; };
    stopBtn.onclick = () => { sp.stop(); playBtn.hidden = false; stopBtn.hidden = true; };
  }).catch((e) => toast(e.message));
  return { el, destroy: () => { if (p) p.destroy(); } };
}

// Recording: one line at a time. A take = a 2.5 s cue (the other voices), a 3-2-1, the line, then 1 s more;
// it plays straight back, then "Încă o dată" or "Bună, mai departe" (it uploads in the background).
function recordScreen() {
  const r = R();
  const m = me();
  const myChar = m.char;
  const lines = ownLines(r, myId());
  const mineSet = new Set(lines);
  const dubbed = (l, i) => mineSet.has(i); // only your lines go quiet; a partner's keep the original voice
  const box = h('div');
  const cue = h('div', { class: 'cue' });
  const lineCard = h('div', { class: 'card stack center linecard' });
  const actions = h('div', { class: 'stack' });
  const list = h('ul', { class: 'mylines' });
  const footer = h('div', { class: 'stack' });
  const el = h('div', { class: 'wrap stack' }, topBar(),
    h('div', { class: 'row tight' }, h('b', { class: 'grow' }, r.title), emotionBadge(m.emotion)),
    box, cue, lineCard, actions, h('div', { class: 'card' }, h('h2', {}, 'Replicile tale'), list), footer);
  let scene = null;
  let sp = null;
  let p = null;
  let mic = null;
  let mode = 'load'; // load | idle | rec | review | play
  let current = null;
  let draft = null; // the take just recorded, before "Bună"
  let raf = 0;
  let onEnd = null;
  const takes = () => myTakes();
  const firstMissing = () => lines.find((i) => !takes()[i]);

  loadScene(r.sceneId).then((sc) => {
    scene = sc;
    current = firstMissing() ?? lines[0];
    p = makePlayer(box, scene, { sound: 'dub', voiced: dubbed, subtitles: { highlightLines: mineSet }, onEnd: () => onEnd && onEnd() });
    return p.ready;
  }).then((x) => { sp = x; mode = 'idle'; update(); }).catch((e) => { toast(e.message); });

  const stopAll = () => { cancelAnimationFrame(raf); cue.textContent = ''; onEnd = null; if (sp) sp.stop(); };
  function countdown(l) {
    const tick = () => {
      const t = sp.now();
      if (t !== null) {
        if (t < l.t0 - 3) cue.textContent = '👂 Ascultă…';
        else if (t < l.t0) cue.textContent = String(Math.ceil(l.t0 - t));
        else if (t <= l.t1) cue.textContent = '🔴 Acum!';
        else cue.textContent = '🔴 …';
        cue.className = 'cue' + (t >= l.t0 - 0.05 ? ' live' : '');
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
  }
  async function record() {
    unlock();
    if (mode === 'rec' || !sp) return;
    const line = current;
    const l = scene.lines[line];
    if (!TEST && !mic) {
      try { mic = await openMic(audioContext()); } catch (e) { toast(micError(e)); return; }
    }
    const from = Math.max(0, l.t0 - 2.5);
    const to = Math.min(scene.duration, l.t1 + TAKE_TAIL);
    sp.setOptions({ sound: 'dub', voiced: dubbed, takes: null, duck: [[l.t0 - TAKE_LEAD, to, 0.25]] });
    sp.lastMap = null;
    mode = 'rec';
    draft = null;
    update();
    countdown(l);
    onEnd = async () => {
      onEnd = null;
      cancelAnimationFrame(raf);
      cue.textContent = '';
      cue.className = 'cue';
      await sleep(300); // the mic's last chunk
      const c = audioContext();
      const a = sp.ctxAt(l.t0 - TAKE_LEAD);
      const b = sp.ctxAt(to);
      if (a === null || b === null || b <= a) { mode = 'idle'; update(); toast('Sunetul n-a pornit. Mai încearcă.'); return; }
      let pcm;
      if (TEST) pcm = fakeTake(b - a, l.t1 - l.t0);
      else {
        const lat = outputLatencyMs(c) / 1000 + mic.inputLatency;
        pcm = mic.cut(a + lat, b + lat);
      }
      pcm = normalize(pcm);
      draft = { line, pcm, shift: alignShift(pcm, OUT_RATE), gain: takeGain(pcm, OUT_RATE, l.gain) };
      draft.buffer = toBuffer(pcm);
      if (TEST) console.log('[dubit] take', line, 'shift', draft.shift, 'gain', draft.gain.toFixed(2), 'samples', pcm.length);
      review();
    };
    sp.play(from, to);
  }
  function review() {
    if (!draft) return;
    const l = scene.lines[draft.line];
    mode = 'review';
    update();
    sp.setOptions({ sound: 'dub', voiced: dubbed, takes: { [draft.line]: draft }, duck: null });
    onEnd = () => { onEnd = null; update(); };
    sp.play(Math.max(0, l.t0 - 1), Math.min(scene.duration, l.t1 + TAKE_TAIL));
  }
  function keep() {
    if (!draft) return;
    stopAll();
    const t = { ...draft, status: 'up' };
    myTakes()[draft.line] = t;
    queueUpload(draft.line, t);
    draft = null;
    current = firstMissing() ?? current;
    mode = 'idle';
    update();
  }
  async function hearAll() {
    unlock();
    if (!sp) return;
    mode = 'play';
    update();
    const all = {};
    try {
      for (const i of lines) { const t = await myTakeBuffer(i, scene.lines[i].gain); if (t) all[i] = t; }
    } catch { toast('Nu am putut încărca o înregistrare'); }
    sp.setOptions({ sound: 'dub', voiced: dubbed, takes: all, duck: null });
    onEnd = () => { onEnd = null; mode = 'idle'; update(); };
    sp.play();
  }
  function update() {
    if (!scene) return;
    const tk = takes();
    const l = current !== null ? scene.lines[current] : null;
    const k = lines.indexOf(current) + 1;
    put(lineCard, 
      h('div', { class: 'muted small' }, `Replica ${k} din ${lines.length}`),
      h('div', { class: 'bigline', style: `border-color:${charColor(scene, myChar)}` }, l ? l.text : ''));
    const btn = (cls, label, fn, dis) => h('button', { class: 'btn ' + cls, disabled: !!dis, onclick: fn }, label);
    if (mode === 'load') put(actions, h('p', { class: 'muted center' }, 'Se încarcă…'));
    else if (mode === 'rec') put(actions, btn('', '⏹ Oprește', () => { stopAll(); mode = 'idle'; update(); }));
    else if (mode === 'review') {
      put(actions, 
        h('div', { class: 'row' }, btn('', '🔁 Încă o dată', () => { stopAll(); record(); }), btn('primary', '✅ Bună, mai departe', keep)),
        btn('slim ghost', '▶ Ascult-o iar', () => { unlock(); review(); }));
    } else if (mode === 'play') put(actions, btn('', '■ Stop', () => { stopAll(); mode = 'idle'; update(); }));
    else put(actions, btn('primary rec', tk[current] ? '🎙 Înregistrează din nou' : '🎙 Înregistrează', record));
    put(list, ...lines.map((i, n) => {
      const t = tk[i];
      const icon = !t ? '⚪' : t.status === 'up' ? '⏳' : t.status === 'err' ? '⚠️' : '🟢';
      return h('li', { class: i === current ? 'on' : '', onclick: () => {
        if (mode === 'rec') return;
        if (t && t.status === 'err') queueUpload(i, t);
        stopAll(); draft = null; current = i; mode = 'idle'; update();
      } }, h('span', { class: 'ic' }, icon), h('span', { class: 'n' }, `${n + 1}.`), h('span', {}, scene.lines[i].text));
    }));
    const done = lines.every((i) => tk[i]);
    const uploaded = lines.every((i) => tk[i] && tk[i].status === 'ok');
    put(footer, done ? [
      h('div', { class: 'row' },
        btn('', '▶ Ascultă tot', hearAll, mode === 'rec' || mode === 'play'),
        btn('cyan', uploaded ? '📤 Trimite' : '⏳ Se trimit înregistrările…', () => { stopAll(); actRound('submit'); }, !uploaded || mode === 'rec')),
      h('p', { class: 'muted small center' }, 'Poți reface orice replică: apas-o în listă.'),
    ] : h('p', { class: 'muted small center' }, `Mai ai ${plural(lines.filter((i) => !tk[i]).length, 'replică', 'replici')} de înregistrat.`));
  }
  return {
    el, update,
    destroy() { cancelAnimationFrame(raf); onEnd = null; if (p) p.destroy(); if (mic) mic.close(); },
  };
}

// After submitting (or a round you're not in): who is done, "Mă răzgândesc", and the host's "start without".
function waitScreen() {
  const list = h('ul', { class: 'players' });
  const bottom = h('div', { class: 'stack' });
  const inRound = me() && me().inRound;
  const el = h('div', { class: 'wrap stack' }, topBar(),
    h('div', { class: 'card center stack' },
      h('div', { class: 'clap small' }, inRound ? '✅' : '⏳'),
      h('h2', {}, inRound ? 'Ai trimis replicile!' : 'Runda asta a pornit fără tine'),
      h('p', { class: 'muted' }, inRound ? 'Așteptăm să termine și ceilalți. Apoi vine premiera.' : 'Intri de la scena următoare. Premiera o poți vedea și tu.')),
    h('div', { class: 'card' }, h('h2', {}, 'Cine a terminat'), list), bottom);
  function update() {
    const r = R();
    put(list, ...r.players.map((id) => h('li', {}, h('span', { class: 'dot', style: `background:${player(id).color}` }),
      h('span', { class: 'nm' }, player(id).name), h('span', {}, r.submitted.includes(id) ? '✅ gata' : r.watched.includes(id) ? '🎙 înregistrează' : '👀 se uită'))));
    const missing = r.players.filter((id) => !r.submitted.includes(id));
    put(bottom, 
      inRound ? h('button', { class: 'btn', onclick: () => actRound('unsubmit') }, '↩ Mă răzgândesc') : null,
      isHost() && missing.length && r.submitted.length
        ? confirmBtn('btn ghost', `⏩ Începe fără ${missing.map((id) => player(id).name).join(', ')}`, 'Apasă încă o dată ca să pornești premiera', () => actRound('force'))
        : null);
  }
  return { el, update };
}

// The premiere player: every submitted take, loaded and laid in. Used by the premiere and the reveal.
function premierePlayer(r, onState) {
  const box = h('div');
  const status = h('p', { class: 'muted small center' }, 'Se încarcă scena…');
  const playBtn = h('button', { class: 'btn primary', disabled: true }, '▶ Premiera');
  const stopBtn = h('button', { class: 'btn', hidden: true }, '■ Stop');
  const el = h('div', { class: 'stack' }, box, status, h('div', { class: 'row' }, playBtn, stopBtn));
  let p = null;
  let dead = false;
  (async () => {
    const scene = await loadScene(r.sceneId);
    if (dead) return;
    const actors = r.actors || [];
    const jobs = [];
    for (const a of actors) for (const [line, t] of Object.entries(r.takes[a] || {})) jobs.push([a, Number(line), t]);
    const takes = {};
    let done = 0;
    status.textContent = `Se încarcă vocile: 0 din ${jobs.length}`;
    await pool(jobs, 6, async ([a, line, t]) => {
      try { takes[line] = await fetchTake(r.no, a, line, t, scene.lines[line].gain); } catch { /* that line stays silent */ }
      done++;
      if (!dead) status.textContent = `Se încarcă vocile: ${done} din ${jobs.length}`;
    });
    if (dead) return;
    if (TEST) console.log('[dubit] premiere takes', Object.keys(takes).length, 'of', jobs.length);
    const sent = new Set(actors);
    const own = owners(r);
    const voiced = (l, i) => sent.has(own[i]); // lines of players who sent; the rest keep the original voice
    const m = me();
    p = makePlayer(box, scene, { sound: 'dub', voiced, takes, subtitles: { highlightLines: new Set(m && m.inRound ? ownLines(r, myId()) : []) }, onEnd: () => { playBtn.hidden = false; stopBtn.hidden = true; } });
    const sp = await p.ready;
    status.textContent = Object.keys(takes).length < jobs.length ? `Gata (${jobs.length - Object.keys(takes).length} replici n-au putut fi încărcate)` : 'Gata! Strângeți-vă în jurul unui telefon și dați volumul mare.';
    playBtn.disabled = false;
    playBtn.onclick = () => { sp.play(); playBtn.hidden = true; stopBtn.hidden = false; if (onState) onState('play'); };
    stopBtn.onclick = () => { sp.stop(); playBtn.hidden = false; stopBtn.hidden = true; };
  })().catch((e) => { status.textContent = 'Nu am putut încărca premiera: ' + e.message; });
  return { el, destroy: () => { dead = true; if (p) p.destroy(); } };
}

function premiereScreen() {
  const r = R();
  const pp = premierePlayer(r);
  const guesses = h('div', { class: 'stack' });
  const bottom = h('div', { class: 'stack' });
  const el = h('div', { class: 'wrap stack' }, topBar(), h('h1', { class: 'center' }, '🎬 Premiera'), h('p', { class: 'center muted' }, r.title), pp.el, guesses, bottom);
  let scene = null;
  loadScene(r.sceneId).then((sc) => { scene = sc; update(); }).catch(() => {});
  function update() {
    const x = R();
    const m = me();
    const mineG = (m && m.guesses) || {};
    const others = x.actors.filter((a) => a !== myId());
    const inRound = m && m.inRound;
    put(guesses, 
      inRound && x.actors.includes(myId()) ? h('div', { class: 'card center small' }, 'Emoția ta a fost ', h('b', {}, `${m.emotion.emoji} ${m.emotion.name}`), '. Vezi dacă o ghicesc ceilalți!') : null,
      inRound ? others.map((a) => h('div', { class: 'card stack guess' },
        h('div', {}, 'Ce emoție a jucat ', h('b', { style: `color:${player(a).color}` }, player(a).name),
          scene ? [' (', h('b', { style: `color:${charColor(scene, x.cast[a])}` }, charName(scene, x.cast[a])), ')'] : null, '?'),
        h('div', { class: 'choices' }, x.choices[a].map((e) => h('button', {
          class: 'btn choice' + (mineG[a] === e.id ? ' on' : ''), onclick: () => actRound('guess', { actor: a, emotion: e.id }),
        }, h('span', { class: 'em' }, e.emoji), e.name))))) : h('p', { class: 'muted center' }, 'Uită-te la premieră. Intri de la scena următoare.'));
    const done = x.players.filter((v) => x.actors.every((a) => a === v || ((x.guessed[v] || []).includes(a))));
    put(bottom, 
      h('p', { class: 'muted small center' }, `Au ghicit tot: ${done.length} din ${x.players.length}`),
      isHost() ? confirmBtn('btn ghost', '🏁 Arată rezultatele', 'Apasă încă o dată (unii n-au ghicit tot)', () => actRound('force')) : null);
  }
  return { el, update, destroy: () => pp.destroy() };
}

function revealScreen() {
  const r = R();
  const body = h('div', { class: 'stack' });
  const replay = h('div');
  const bottom = h('div', { class: 'stack' });
  let pp = null;
  const el = h('div', { class: 'wrap stack' }, topBar(), h('h1', { class: 'center' }, '🏁 Rezultate'), body, replay, bottom);
  replay.append(h('button', { class: 'btn slim ghost', onclick: () => { pp = premierePlayer(R()); put(replay, pp.el); } }, '▶ Revezi premiera'));
  let scene = null;
  loadScene(r.sceneId).then((sc) => { scene = sc; update(); }).catch(() => {});
  function update() {
    const x = R();
    const res = x.result;
    if (!res) return;
    const emoOf = (a, id) => (x.choices[a] || []).find((e) => e.id === id);
    put(body, ...x.actors.filter((a) => res.emotions[a]).map((a) => {
      const real = res.emotions[a];
      const right = res.right[a] || [];
      const guessers = Object.entries(res.guesses).filter(([v, g]) => g[a]);
      return h('div', { class: 'card stack' },
        h('div', {}, h('b', { style: `color:${player(a).color}` }, player(a).name),
          scene ? [' (', h('span', { style: `color:${charColor(scene, x.cast[a])}` }, charName(scene, x.cast[a])), ')'] : null, ' a jucat:'),
        emotionBadge(real, true),
        h('ul', { class: 'guesses' }, guessers.map(([v, g]) => {
          const e = emoOf(a, g[a]);
          return h('li', {}, g[a] === real.id ? '✅ ' : '❌ ', player(v).name, ': ', e ? `${e.emoji} ${e.name}` : '—');
        })),
        h('div', { class: 'small muted' }, right.length ? `+${right.length} pentru ${player(a).name}` : 'N-a ghicit nimeni.'));
    }), h('div', { class: 'card' }, h('h2', {}, 'Scor'), h('ul', { class: 'players' },
      [...st().players].sort((p1, p2) => p2.score - p1.score).map((p) => h('li', {},
        h('span', { class: 'dot', style: `background:${p.color}` }), h('span', { class: 'nm' }, p.name, p.id === myId() ? h('span', { class: 'muted' }, ' (tu)') : null),
        res.points[p.id] ? h('span', { class: 'plus' }, `+${res.points[p.id]}`) : null, h('span', { class: 'pts' }, p.score))))));
    put(bottom, isHost()
      ? [h('button', { class: 'btn primary', onclick: () => { unlock(); act('next'); } }, '▶ Scena următoare'), h('button', { class: 'btn ghost slim', onclick: () => act('lobby') }, 'Înapoi în cameră')]
      : h('div', { class: 'card wait' }, h('div', { class: 'spinner' }), `Așteaptă ca ${player(st().hostId).name} să pornească scena următoare.`), leaveBtn());
  }
  return { el, update, destroy: () => { if (pp) pp.destroy(); } };
}

// ---------- start ----------
const params = new URLSearchParams(location.search);
const jc = (params.get('j') || '').toUpperCase();
if (jc) joinRoom(jc);
else render();
if (TEST) window.dubit = { S, act, actRound, render, mine };
