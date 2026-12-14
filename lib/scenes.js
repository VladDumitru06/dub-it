// The scene catalog: the D1 tables, the public scene read, and the media files in R2 (PLAN.md sections 3 and 7).
import { HttpError } from './util.js';

// `end` is an SQL keyword, so the column is always written "end".
export const SCENES_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS scenes (id TEXT PRIMARY KEY, source TEXT NOT NULL, video_id TEXT NOT NULL, start REAL NOT NULL, "end" REAL NOT NULL, n INTEGER NOT NULL, lang TEXT NOT NULL, title TEXT NOT NULL, data TEXT NOT NULL, status TEXT NOT NULL, plays INTEGER NOT NULL DEFAULT 0, reports INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL)`,
  'CREATE INDEX IF NOT EXISTS scenes_pick ON scenes (status, n)',
  'CREATE INDEX IF NOT EXISTS scenes_video ON scenes (video_id)',
  // Videos the factory tried and couldn't use, so they aren't tried again.
  'CREATE TABLE IF NOT EXISTS rejects (video_id TEXT PRIMARY KEY, reason TEXT NOT NULL, created INTEGER NOT NULL)',
  // The factory's download chain (rest times, like the AI chain) and its last run.
  'CREATE TABLE IF NOT EXISTS factory (name TEXT PRIMARY KEY, until INTEGER NOT NULL DEFAULT 0, ok INTEGER, failed INTEGER, err TEXT, updated INTEGER)',
];

// Character colours (Impostor's palette). A scene has at most 14 speakers.
export const PALETTE = ['#ff4d6d', '#ffd23f', '#3ee8d4', '#9b7bff', '#ff8a3d', '#5cdb6f', '#4fb4ff', '#f2a1ff', '#c6ff4f', '#ffb3c7', '#7fffd4', '#ff6bd6', '#b0e0ff', '#ffe08a'];

// A character with a real part (2+ lines or 3+ s of speech) can be given to a player. The others keep their
// original voice. A scene suits a room when it has at least as many roles as there are players.
export const ROLE_MIN_LINES = 2;
export const ROLE_MIN_SECONDS = 3;
export function roleFlags(lines, speakers) {
  const count = new Array(speakers).fill(0);
  const secs = new Array(speakers).fill(0);
  for (const l of lines) { count[l.s ?? l.c]++; secs[l.s ?? l.c] += l.t1 - l.t0; }
  return count.map((c, i) => c >= ROLE_MIN_LINES || secs[i] >= ROLE_MIN_SECONDS - 1e-9);
}

export const SCENE_ID = /^[0-9a-f]{10}$/;
export const MEDIA_FILES = ['bg', 'voice'];
export const mediaKey = (id, file) => `scenes/${id}/${file}.m4a`;

// The scene for a group of `players`: a random 'ready' scene with at least that many roles, closest first (n =
// players, then players + 1, …), skipping `not` ids when it can. PLAN.md section 4. Null when there is none.
export function pickScene(rows, players, not = [], rand = Math.random) {
  const fits = rows.filter((r) => r.n >= players);
  const fresh = fits.filter((r) => !not.includes(r.id));
  const pool = fresh.length ? fresh : fits;
  if (!pool.length) return null;
  const n = Math.min(...pool.map((r) => r.n));
  const best = pool.filter((r) => r.n === n);
  return best[Math.floor(rand() * best.length)].id;
}

// GET /api/scenes/random?players=N&not=id,id: one id from pickScene, for the dev page (and the game's casting).
export async function randomScene(env, url) {
  const players = Math.min(10, Math.max(1, Math.round(Number(url.searchParams.get('players')) || 2)));
  const not = String(url.searchParams.get('not') || '').split(',').filter((x) => SCENE_ID.test(x)).slice(0, 200);
  const rows = await env.DB.prepare(`SELECT id, n FROM scenes WHERE status = 'ready' AND n >= ?`).bind(players).all();
  const id = pickScene(rows.results || [], players, not);
  if (!id) throw new HttpError(404, `No scene for ${players} players yet`);
  return { id };
}

// GET /api/scenes/fit: how many ready scenes suit a group of k players, for k = 2…10. `fit`: one role each
// (n >= k). `shared`: about how many work when two players may share a character (n >= k/2). Shown in the lobby.
export async function sceneFit(env) {
  const rows = (await env.DB.prepare(`SELECT n, COUNT(*) AS c FROM scenes WHERE status = 'ready' GROUP BY n`).all()).results || [];
  const count = (min) => rows.filter((r) => r.n >= min).reduce((s, r) => s + r.c, 0);
  const fit = {};
  const shared = {};
  for (let k = 2; k <= 10; k++) { fit[k] = count(k); shared[k] = count(Math.ceil(k / 2)); }
  return { fit, shared };
}

// How many players a scene can take when two may share a character: a role with 2+ lines takes 2, else 1.
export function capacity(scene) {
  return scene.chars.reduce((s, c, i) => s + (!c.role ? 0 : scene.lines.filter((l) => l.c === i).length >= 2 ? 2 : 1), 0);
}

// GET /api/scenes/<id>: everything a player needs to play the scene. Ids are random, so knowing one is the key.
export async function getScene(env, id) {
  if (!SCENE_ID.test(id)) throw new HttpError(404, 'Not found');
  const row = await env.DB.prepare('SELECT id, source, video_id, start, "end", n, lang, title, data, status FROM scenes WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'Not found');
  const { desc, ctx, ...data } = JSON.parse(row.data); // desc, ctx: the video description and the whole clip's transcript, kept privately for redoing the names
  return { id: row.id, source: row.source, videoId: row.video_id, start: row.start, end: row.end, n: row.n, lang: row.lang, title: row.title, status: row.status, ...data };
}

// "bytes=a-b", "bytes=a-" or "bytes=-n" → {start, end} (inclusive). 'unsatisfiable' when it can't be served,
// null when the header should be ignored (malformed, or several ranges): then the whole file is sent.
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start;
  let end;
  if (m[1] === '') { // the last n bytes
    const n = Number(m[2]);
    if (n === 0) return 'unsatisfiable';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
    if (m[2] !== '' && Number(m[2]) < start) return null;
  }
  if (start >= size || size === 0) return 'unsatisfiable';
  return { start, end };
}

// GET|HEAD /api/media/<id>/(bg|voice).m4a from R2. Never changes once written, so browsers keep it for a year.
// Supports Range, which iOS needs for media elements.
export async function media(request, env, id, file) {
  if (!SCENE_ID.test(id) || !MEDIA_FILES.includes(file)) throw new HttpError(404, 'Not found');
  const key = mediaKey(id, file);
  const head = request.method === 'HEAD';
  const headers = {
    'content-type': 'audio/mp4',
    'accept-ranges': 'bytes',
    'cache-control': 'public, max-age=31536000, immutable',
  };
  const rangeHeader = request.headers.get('range');
  if (!rangeHeader) {
    const obj = head ? await env.MEDIA.head(key) : await env.MEDIA.get(key);
    if (!obj) throw new HttpError(404, 'Not found');
    return new Response(head ? null : obj.body, { status: 200, headers: { ...headers, etag: obj.httpEtag, 'content-length': String(obj.size) } });
  }
  const meta = await env.MEDIA.head(key);
  if (!meta) throw new HttpError(404, 'Not found');
  const r = parseRange(rangeHeader, meta.size);
  if (r === 'unsatisfiable') {
    return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${meta.size}` } });
  }
  if (!r) {
    const obj = head ? meta : await env.MEDIA.get(key);
    return new Response(head ? null : obj.body, { status: 200, headers: { ...headers, etag: meta.httpEtag, 'content-length': String(meta.size) } });
  }
  const length = r.end - r.start + 1;
  const obj = head ? null : await env.MEDIA.get(key, { range: { offset: r.start, length } });
  return new Response(head ? null : obj.body, {
    status: 206,
    headers: { ...headers, etag: meta.httpEtag, 'content-length': String(length), 'content-range': `bytes ${r.start}-${r.end}/${meta.size}` },
  });
}
