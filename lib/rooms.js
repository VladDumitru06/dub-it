// Rooms: the game itself (PLAN.md sections 3, 4 and 7), ported from Impostor's lib/api.js. Each room is one JSON
// row in D1, changed with read-modify-write and a version number; every phone long-polls /api/state.
//
// Phases: lobby → cast (scene, roles and secret emotions dealt) → record (each phone: watch, record, submit)
// → premiere (the dubbed scene + guessing the emotions) → reveal (points) → cast again for the next scene.
// Secrets (tokens, emotions, guesses) live in `secrets` and never reach a phone; each player gets their own
// character and emotion separately, as `me`.
import { HttpError, json, rid, rnd, shuffle, sleep } from './util.js';
import { choicesFor, dealEmotions, emotionById } from './emotions.js';
import { capacity, getScene, pickScene } from './scenes.js';

export const ROOMS_SCHEMA = 'CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, version INTEGER NOT NULL, state TEXT NOT NULL, updated INTEGER NOT NULL)';

export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 10; // more players than roles: two players share a character
export const POINTS_RIGHT = 1; // a right guess: +1 for the guesser and +1 for the actor
const ROOM_TTL_MS = 24 * 60 * 60 * 1000;
const POLL_WINDOW_MS = 18000;
const POLL_EVERY_MS = 500;
const POLL_MAX_QUERIES = 40;
const PICK_TIMEOUT_MS = 30000;
const PLAYED_KEEP = 500;
export const MAX_SHIFT = 0.6; // auto-align moves a take by at most this much (s)
export const MAX_TAKE_BYTES = 1024 * 1024;
// YouTube errors that mean the video never plays outside youtube.com (removed, private, embedding blocked).
export const BROKEN_CODES = [100, 101, 150];
const COLORS = ['#ff4d6d', '#ffd23f', '#3ee8d4', '#9b7bff', '#ff8a3d', '#5cdb6f', '#4fb4ff', '#f2a1ff', '#c6ff4f', '#ffb3c7'];
const SHARE_TRIES = 6; // scenes loaded to find one that fits with shared characters
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

function makeCode() {
  const b = new Uint8Array(4);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => LETTERS[x % LETTERS.length]).join('');
}
export const cleanCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
const cleanName = (n) => String(n || '').replace(/\s+/g, ' ').trim().slice(0, 16);

const readRoom = (env, code) => env.DB.prepare('SELECT version, state FROM rooms WHERE code = ?').bind(code).first();
const readVersion = (env, code) => env.DB.prepare('SELECT version FROM rooms WHERE code = ?').bind(code).first();
const GONE = 'Camera asta nu mai există';

// Read-modify-write with optimistic concurrency (retries if someone else wrote first). `fn` returns false when
// nothing changed (then nothing is written).
async function mutate(env, code, fn) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const row = await readRoom(env, code);
    if (!row) throw new HttpError(404, GONE);
    const st = JSON.parse(row.state);
    const out = fn(st);
    if (out === false) return { version: row.version, st, out };
    const res = await env.DB.prepare('UPDATE rooms SET state = ?, version = version + 1, updated = ? WHERE code = ? AND version = ?')
      .bind(JSON.stringify(st), Date.now(), code, row.version).run();
    if (res.meta && res.meta.changes === 1) return { version: row.version + 1, st, out };
    await sleep(15 + Math.random() * 60);
  }
  throw new HttpError(409, 'Încearcă încă o dată');
}

// Everyone sees this. Until the reveal, guesses show only WHO has guessed whom, not what.
export function publicState(st) {
  const p = { ...st };
  delete p.secrets;
  if (st.round) {
    const g = (st.secrets.round && st.secrets.round.guesses) || {};
    p.round = { ...st.round, guessed: Object.fromEntries(Object.entries(g).map(([v, m]) => [v, Object.keys(m)])) };
  }
  return p;
}
// What only this player may see: their character, their secret emotion and their own guesses.
function mine(st, pid) {
  if (!pid) return null;
  const r = st.round;
  const s = st.secrets.round;
  if (!r || !s || !r.players.includes(pid)) return { inRound: false };
  return { inRound: true, round: r.no, char: r.cast[pid], emotion: emotionById(s.emotions[pid]), guesses: { ...(s.guesses[pid] || {}) } };
}
function who(st, a) {
  const id = a && a.playerId;
  return id && st.secrets.players[id] && st.secrets.players[id] === a.token ? id : null;
}
const reply = (r, pid, extra) => json({ version: r.version, state: publicState(r.st), me: mine(r.st, pid), ...(extra || {}) });
const fail = (st, msg) => { st.error = { at: Date.now(), msg }; };

// The lines `pid` dubs this round (indexes into scene.lines).
export const ownLines = (r, pid) => owners(r).flatMap((o, i) => (o === pid ? [i] : []));
const owners = (r) => r.owner || lineOwners(r.lineChar, r.cast); // rounds dealt before shared characters
const hasAllTakes = (r, pid) => ownLines(r, pid).every((i) => r.takes[pid] && r.takes[pid][i]);

// A new round on `scene`: the room's players get random roles and different secret emotions.
function deal(st, scene) {
  const players = st.players.map((p) => p.id);
  const roles = scene.chars.map((c, i) => (c.role ? i : -1)).filter((i) => i >= 0);
  st.roundNo += 1;
  st.round = {
    no: st.roundNo, sceneId: scene.id, title: scene.title, n: scene.n, players, roles,
    lineChar: scene.lines.map((l) => l.c), cast: {}, owner: [], watched: [], takes: {}, submitted: [],
    actors: null, choices: null, result: null,
  };
  st.secrets.round = { emotions: {}, guesses: {} };
  recast(st);
  st.secrets.played = [...(st.secrets.played || []).filter((id) => id !== scene.id), scene.id].slice(-PLAYED_KEEP);
  st.phase = 'cast';
  st.error = null;
}
function recast(st) {
  const r = st.round;
  r.cast = castPlayers(r.players, r.roles, r.lineChar);
  r.owner = lineOwners(r.lineChar, r.cast);
  st.secrets.round.emotions = dealEmotions(r.players);
}
// Players → characters. With no more players than roles, each gets a different role at random. With more, every
// role gets a player and the rest double up on the roles with the most lines (2+ lines, at most 2 players each).
export function castPlayers(players, roles, lineChar, rand = rnd) {
  const order = [...players];
  const mix = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  mix(order);
  const rs = mix([...roles]);
  const cast = {};
  if (order.length <= rs.length) { order.forEach((pid, k) => { cast[pid] = rs[k]; }); return cast; }
  const lines = (c) => lineChar.filter((x) => x === c).length;
  rs.forEach((c, k) => { cast[order[k]] = c; });
  const doubles = rs.filter((c) => lines(c) >= 2).sort((a, b) => lines(b) - lines(a));
  order.slice(rs.length).forEach((pid, k) => { if (k < doubles.length) cast[pid] = doubles[k]; });
  return cast;
}
// Each line of a played character → the player who says it. A shared character's lines alternate between its two
// players, in order. Lines of characters nobody plays → null (original voice).
export function lineOwners(lineChar, cast) {
  const by = {};
  for (const [pid, c] of Object.entries(cast)) (by[c] = by[c] || []).push(pid);
  const seen = {};
  return lineChar.map((c) => {
    const ps = by[c];
    if (!ps) return null;
    const k = seen[c] = (seen[c] ?? -1) + 1;
    return ps[k % ps.length];
  });
}

// Everyone in the round has submitted → the premiere. Each actor (a player who submitted) gets 4 choices.
function maybePremiere(st) {
  const r = st.round;
  if (st.phase === 'record' && r.players.length && r.players.every((id) => r.submitted.includes(id))) premiere(st);
}
function premiere(st) {
  const r = st.round;
  r.actors = r.players.filter((id) => r.submitted.includes(id));
  r.choices = Object.fromEntries(r.actors.map((id) => [id, choicesFor(st.secrets.round.emotions[id]).map(emotionById)]));
  st.phase = 'premiere';
  maybeReveal(st);
}
// Who still has to guess whom: every player in the round guesses every actor but themselves.
function missingGuesses(st) {
  const r = st.round;
  const g = st.secrets.round.guesses;
  const out = [];
  for (const v of r.players) for (const a of r.actors) if (a !== v && !(g[v] && g[v][a])) out.push([v, a]);
  return out;
}
function maybeReveal(st) {
  if (st.phase === 'premiere' && !missingGuesses(st).length) reveal(st);
}
// Points: a right guess gives POINTS_RIGHT to the guesser and POINTS_RIGHT to the actor.
function reveal(st) {
  const r = st.round;
  const s = st.secrets.round;
  const present = new Set(st.players.map((p) => p.id));
  const points = {};
  const right = {};
  for (const [v, m] of Object.entries(s.guesses)) {
    for (const [a, e] of Object.entries(m)) {
      if (!present.has(v) || !present.has(a) || !r.actors.includes(a) || e !== s.emotions[a]) continue;
      points[v] = (points[v] || 0) + POINTS_RIGHT;
      points[a] = (points[a] || 0) + POINTS_RIGHT;
      (right[a] = right[a] || []).push(v);
    }
  }
  for (const p of st.players) if (points[p.id]) p.score += points[p.id];
  r.result = {
    emotions: Object.fromEntries(r.actors.map((a) => [a, emotionById(s.emotions[a])])),
    guesses: JSON.parse(JSON.stringify(s.guesses)),
    right, points,
  };
  st.phase = 'reveal';
}

function removePlayer(st, id) {
  st.players = st.players.filter((p) => p.id !== id);
  delete st.secrets.players[id];
  if (st.hostId === id) st.hostId = st.players[0] ? st.players[0].id : null;
  const r = st.round;
  if (!r) return;
  // Their character keeps its original voice from now on.
  r.players = r.players.filter((x) => x !== id);
  delete r.cast[id];
  r.owner = owners(r).map((o) => (o === id ? null : o));
  delete r.takes[id];
  r.watched = r.watched.filter((x) => x !== id);
  r.submitted = r.submitted.filter((x) => x !== id);
  const s = st.secrets.round;
  if (s) {
    delete s.guesses[id];
    for (const m of Object.values(s.guesses)) delete m[id];
  }
  if (r.actors) {
    r.actors = r.actors.filter((x) => x !== id);
    if (r.choices) delete r.choices[id];
  }
  if (!r.players.length && st.phase !== 'reveal') { st.phase = 'lobby'; st.round = null; st.secrets.round = null; return; }
  maybePremiere(st);
  maybeReveal(st);
}

// The actions that need no database work. Returns false when nothing changed (a double press, an old round).
function applyAction(st, a) {
  const pid = who(st, a);
  if (!pid) throw new HttpError(403, 'Nu ești în camera asta');
  const isHost = pid === st.hostId;
  const needHost = () => { if (!isHost) throw new HttpError(403, 'Doar gazda poate face asta'); };
  const r = st.round;
  const thisRound = () => !!r && r.no === Number(a.round);
  const needPlayer = () => { if (!r.players.includes(pid)) throw new HttpError(400, 'Nu joci runda asta'); };
  switch (a.type) {
    case 'shuffle': {
      needHost();
      if (st.phase !== 'cast' || !thisRound()) return false;
      recast(st);
      return true;
    }
    case 'go': {
      needHost();
      if (st.phase !== 'cast' || !thisRound()) return false;
      st.phase = 'record';
      return true;
    }
    case 'watched': {
      if (st.phase !== 'record' || !thisRound()) return false;
      needPlayer();
      if (r.watched.includes(pid)) return false;
      r.watched.push(pid);
      return true;
    }
    case 'submit': {
      if (st.phase !== 'record' || !thisRound()) return false;
      needPlayer();
      if (r.submitted.includes(pid)) return false;
      if (!hasAllTakes(r, pid)) throw new HttpError(400, 'Mai ai replici neînregistrate');
      r.submitted.push(pid);
      maybePremiere(st);
      return true;
    }
    case 'unsubmit': {
      if (st.phase !== 'record' || !thisRound() || !r.submitted.includes(pid)) return false;
      r.submitted = r.submitted.filter((x) => x !== pid);
      return true;
    }
    case 'force': {
      needHost();
      if (!thisRound()) return false;
      if (st.phase === 'record') {
        if (!r.submitted.length) throw new HttpError(400, 'Nimeni n-a trimis încă replicile');
        premiere(st);
        return true;
      }
      if (st.phase === 'premiere') { reveal(st); return true; }
      return false;
    }
    case 'guess': {
      if (st.phase !== 'premiere' || !thisRound()) return false;
      needPlayer();
      const actor = String(a.actor || '');
      if (actor === pid) throw new HttpError(400, 'Nu poți ghici propria emoție');
      if (!r.actors.includes(actor)) throw new HttpError(400, 'Jucătorul ăsta n-a jucat runda asta');
      if (!r.choices[actor].some((e) => e.id === a.emotion)) throw new HttpError(400, 'Alege una dintre cele 4 emoții');
      const g = st.secrets.round.guesses;
      if (g[pid] && g[pid][actor] === a.emotion) return false;
      (g[pid] = g[pid] || {})[actor] = a.emotion;
      maybeReveal(st);
      return true;
    }
    case 'lobby': {
      needHost();
      if (st.phase === 'lobby') return false;
      st.phase = 'lobby';
      st.round = null;
      st.secrets.round = null;
      return true;
    }
    case 'reset-scores': {
      needHost();
      for (const p of st.players) p.score = 0;
      return true;
    }
    case 'kick': {
      needHost();
      if (a.target === pid || !st.players.some((p) => p.id === a.target)) return false;
      removePlayer(st, a.target);
      return true;
    }
    case 'leave': {
      removePlayer(st, pid);
      return true;
    }
    case 'host': {
      needHost();
      if (a.target === pid || !st.players.some((p) => p.id === a.target)) return false;
      st.hostId = a.target;
      return true;
    }
    default:
      throw new HttpError(400, 'Comandă necunoscută');
  }
}

// A new scene for the room (start, next, another scene, or a scene YouTube won't play). Picking reads D1, so it
// runs outside the room's read-modify-write: mark the room as "picking", pick, then deal if nothing changed.
async function startRound(env, code, a, why) {
  let pid;
  const pre = await mutate(env, code, (st) => {
    pid = who(st, a);
    if (!pid) throw new HttpError(403, 'Nu ești în camera asta');
    if (why === 'report') {
      if (!st.round || st.round.no !== Number(a.round) || (st.phase !== 'cast' && st.phase !== 'record')) return false;
    } else {
      if (pid !== st.hostId) throw new HttpError(403, 'Doar gazda poate face asta');
      if (why === 'reroll' && (st.phase !== 'cast' || !st.round || st.round.no !== Number(a.round))) return false;
      if (why !== 'reroll' && st.phase !== 'lobby' && st.phase !== 'reveal') return false;
    }
    if (st.players.length < MIN_PLAYERS) throw new HttpError(400, `Trebuie să fiți cel puțin ${MIN_PLAYERS} jucători`);
    if (st.picking && Date.now() - st.picking < PICK_TIMEOUT_MS) return false;
    st.picking = Date.now();
    return true;
  });
  if (pre.out !== true) return { r: pre, pid };
  const roundNo = pre.st.roundNo;
  const count = pre.st.players.length;
  let scene = null;
  let err = null;
  try {
    const played = pre.st.secrets.played || [];
    const rows = (await env.DB.prepare(`SELECT id, n FROM scenes WHERE status = 'ready' AND n >= ?`).bind(Math.ceil(count / 2)).all()).results || [];
    const id = pickScene(rows, count, played, rnd);
    if (id) scene = await getScene(env, id);
    else {
      // No scene with a role for everyone: two players share a character. Most roles first, unseen first.
      const order = shuffle([...rows]).sort((a, b) => (played.includes(a.id) - played.includes(b.id)) || b.n - a.n);
      for (const c of order.slice(0, SHARE_TRIES)) {
        const sc = await getScene(env, c.id);
        if (capacity(sc) >= count) { scene = sc; break; }
      }
      if (!scene) err = `Nu sunt încă scene pentru ${count} jucători. Încercați cu mai puțini.`;
    }
  } catch (e) {
    err = 'Nu am putut alege o scenă. Mai încearcă o dată.';
  }
  const r = await mutate(env, code, (st) => {
    st.picking = 0;
    if (st.roundNo !== roundNo) return true;
    if (!scene) { fail(st, err); return true; }
    if (capacity(scene) < st.players.length) { fail(st, 'A mai intrat cineva între timp. Apasă încă o dată.'); return true; }
    deal(st, scene);
    return true;
  });
  if (scene && r.st.round && r.st.round.sceneId === scene.id && r.st.round.no === roundNo + 1) {
    await env.DB.prepare('UPDATE scenes SET plays = plays + 1 WHERE id = ?').bind(scene.id).run().catch(() => {});
  }
  return { r, pid };
}

// ---- takes (one WAV per line, in R2 under rec/<code>/<round>/<pid>/<line>-<take>.wav) ----

const isWav = (buf) => {
  if (buf.byteLength < 44) return false;
  const s = new TextDecoder().decode(new Uint8Array(buf, 0, 12));
  return s.startsWith('RIFF') && s.slice(8, 12) === 'WAVE';
};
export const takeKey = (code, round, pid, line, take) => `rec/${code}/${round}/${pid}/${line}-${take}.wav`;
const intParam = (v) => (/^\d{1,4}$/.test(String(v ?? '')) ? Number(v) : NaN);

// PUT /api/rec?code&pid&token&round&line&shift, body = the take as WAV.
async function putTake(request, env, url) {
  const q = url.searchParams;
  const code = cleanCode(q.get('code'));
  const a = { playerId: q.get('pid'), token: q.get('token') };
  const round = intParam(q.get('round'));
  const line = intParam(q.get('line'));
  const shift = Math.round(Math.max(-MAX_SHIFT, Math.min(MAX_SHIFT, Number(q.get('shift')) || 0)) * 1000) / 1000;
  const len = Number(request.headers.get('content-length'));
  if (len > MAX_TAKE_BYTES) throw new HttpError(413, 'Înregistrarea e prea lungă');
  // Checked before reading the body, then again when the room is written.
  const check = (st, pid) => {
    if (!pid) throw new HttpError(403, 'Nu ești în camera asta');
    const r = st.round;
    if (st.phase !== 'record' || !r || r.no !== round) throw new HttpError(409, 'Runda asta s-a terminat');
    if (!r.players.includes(pid)) throw new HttpError(400, 'Nu joci runda asta');
    if (!(line >= 0 && line < r.lineChar.length) || owners(r)[line] !== pid) throw new HttpError(400, 'Replica asta nu e a ta');
    if (r.submitted.includes(pid)) throw new HttpError(409, 'Ai trimis deja replicile. Apasă „Mă răzgândesc” ca să schimbi ceva.');
  };
  const row = await readRoom(env, code);
  if (!row) throw new HttpError(404, GONE);
  const st0 = JSON.parse(row.state);
  const pid = who(st0, a);
  check(st0, pid);
  const buf = await request.arrayBuffer();
  if (buf.byteLength > MAX_TAKE_BYTES) throw new HttpError(413, 'Înregistrarea e prea lungă');
  if (!isWav(buf)) throw new HttpError(400, 'Înregistrarea nu e un fișier WAV');
  const take = rid(4);
  await env.MEDIA.put(takeKey(code, round, pid, line, take), buf, { httpMetadata: { contentType: 'audio/wav' } });
  const r = await mutate(env, code, (st) => {
    check(st, who(st, a));
    (st.round.takes[pid] = st.round.takes[pid] || {})[line] = { s: shift, k: take };
    return true;
  });
  return reply(r, pid);
}

// GET /api/rec?code&pid&token&round&of&line&k: a take. Your own any time; the others' from the premiere on.
// Every take has its own id (k), so it never changes and phones may keep it.
async function getTake(env, url) {
  const q = url.searchParams;
  const code = cleanCode(q.get('code'));
  const round = intParam(q.get('round'));
  const line = intParam(q.get('line'));
  const of = String(q.get('of') || '');
  const k = String(q.get('k') || '');
  if (!/^[0-9a-f]{8}$/.test(k) || !/^[0-9a-f]{12}$/.test(of) || Number.isNaN(round) || Number.isNaN(line)) throw new HttpError(400, 'Cerere greșită');
  const row = await readRoom(env, code);
  if (!row) throw new HttpError(404, GONE);
  const st = JSON.parse(row.state);
  const pid = who(st, { playerId: q.get('pid'), token: q.get('token') });
  if (!pid) throw new HttpError(403, 'Nu ești în camera asta');
  const r = st.round;
  const open = r && r.no === round && (st.phase === 'premiere' || st.phase === 'reveal');
  if (of !== pid && !open) throw new HttpError(403, 'Înregistrările celorlalți se aud la premieră');
  const obj = await env.MEDIA.get(takeKey(code, round, of, line, k));
  if (!obj) throw new HttpError(404, 'Înregistrarea nu mai există');
  return new Response(obj.body, { status: 200, headers: { 'content-type': 'audio/wav', 'cache-control': 'private, max-age=86400, immutable' } });
}

// ---- routes ----

export async function rooms(request, env, ctx, path, url) {
  const method = request.method;
  const later = (p) => { try { ctx.waitUntil(p); } catch { /* not in tests */ } };

  if (path === '/api/create' && method === 'POST') {
    const a = await request.json().catch(() => ({}));
    const name = cleanName(a.name);
    if (!name) throw new HttpError(400, 'Scrie-ți numele');
    for (let i = 0; i < 8; i++) {
      const code = makeCode();
      const id = rid(6);
      const token = rid(12);
      const st = {
        code, phase: 'lobby', hostId: id, players: [{ id, name, color: COLORS[0], score: 0 }], roundNo: 0, round: null,
        picking: 0, error: null, created: Date.now(), secrets: { players: { [id]: token }, played: [], round: null },
      };
      const res = await env.DB.prepare('INSERT OR IGNORE INTO rooms (code, version, state, updated) VALUES (?, 1, ?, ?)')
        .bind(code, JSON.stringify(st), Date.now()).run();
      if (res.meta && res.meta.changes === 1) {
        later(env.DB.prepare('DELETE FROM rooms WHERE updated < ?').bind(Date.now() - ROOM_TTL_MS).run().catch(() => {}));
        return reply({ version: 1, st }, id, { code, playerId: id, token });
      }
    }
    throw new HttpError(500, 'Nu am putut face camera, mai încearcă');
  }

  if (path === '/api/join' && method === 'POST') {
    const a = await request.json().catch(() => ({}));
    const code = cleanCode(a.code);
    const name = cleanName(a.name);
    let creds = null;
    const r = await mutate(env, code, (st) => {
      const known = who(st, a);
      if (known) {
        creds = { playerId: known, token: a.token };
        const p = st.players.find((x) => x.id === known);
        if (p && name && p.name !== name) { p.name = name; return true; }
        return false;
      }
      if (!name) throw new HttpError(400, 'Scrie-ți numele');
      if (st.players.length >= MAX_PLAYERS) throw new HttpError(400, `Camera e plină (${MAX_PLAYERS} jucători)`);
      const used = new Set(st.players.map((p) => p.color));
      const color = COLORS.find((c) => !used.has(c)) || COLORS[st.players.length % COLORS.length];
      let finalName = name;
      let k = 2;
      while (st.players.some((p) => p.name.toLowerCase() === finalName.toLowerCase())) finalName = `${name.slice(0, 13)} ${k++}`;
      const id = rid(6);
      const token = rid(12);
      st.players.push({ id, name: finalName, color, score: 0 });
      st.secrets.players[id] = token;
      if (!st.hostId) st.hostId = id;
      creds = { playerId: id, token };
      return true;
    });
    return reply(r, creds.playerId, { code, ...creds });
  }

  if (path === '/api/state' && method === 'GET') {
    // Long poll: answers as soon as the room changes, otherwise after POLL_WINDOW_MS.
    const code = cleanCode(url.searchParams.get('code'));
    const since = Number(url.searchParams.get('v'));
    const a = { playerId: url.searchParams.get('pid'), token: url.searchParams.get('token') };
    const deadline = Date.now() + POLL_WINDOW_MS;
    for (let q = 1; ; q++) {
      const row = await readVersion(env, code);
      if (!row) throw new HttpError(404, GONE);
      if (!(row.version <= since) || Date.now() >= deadline || q >= POLL_MAX_QUERIES) {
        const full = await readRoom(env, code);
        if (!full) throw new HttpError(404, GONE);
        const st = JSON.parse(full.state);
        return reply({ version: full.version, st }, who(st, a));
      }
      await sleep(POLL_EVERY_MS);
    }
  }

  if (path === '/api/action' && method === 'POST') {
    const a = await request.json().catch(() => ({}));
    const code = cleanCode(a.code);
    if (a.type === 'start' || a.type === 'next' || a.type === 'reroll') {
      const { r, pid } = await startRound(env, code, a, a.type);
      return reply(r, pid);
    }
    if (a.type === 'report') {
      // A YouTube error on a phone. "Can't play outside youtube.com" errors mark the scene broken for everyone,
      // and a room still before its premiere moves on to another scene.
      const row = await readRoom(env, code);
      if (!row) throw new HttpError(404, GONE);
      const st = JSON.parse(row.state);
      const pid = who(st, a);
      if (!pid) throw new HttpError(403, 'Nu ești în camera asta');
      const err = Number(a.error);
      if (!BROKEN_CODES.includes(err) || !st.round || st.round.no !== Number(a.round)) return reply({ version: row.version, st }, pid);
      await env.DB.prepare(`UPDATE scenes SET status = 'broken' WHERE id = ? AND status = 'ready'`).bind(st.round.sceneId).run();
      const out = await startRound(env, code, a, 'report');
      return reply(out.r, out.pid);
    }
    const r = await mutate(env, code, (st) => applyAction(st, a));
    return reply(r, who(r.st, a));
  }

  if (path === '/api/rec' && method === 'PUT') return putTake(request, env, url);
  if (path === '/api/rec' && method === 'GET') return getTake(env, url);
  return null;
}
