// /api/factory/*: what the scene factory (factory/, on GitHub Actions) talks to. PLAN.md sections 7 and 8.
// Every route needs `Authorization: Bearer <FACTORY_KEY>`, except GET /api/factory/status, which shows counts only.
// A scene saved while every AI service was busy gets status 'ai' (not shown to players) and keeps the video
// description privately, so POST /api/factory/redo-ai can name and translate it later.
import { HttpError, json, rid, within, sameSecret } from './util.js';
import { ask } from './ai.js';
import { PALETTE, roleFlags, mediaKey } from './scenes.js';

const MAX_SPEAKERS = 10;
const MIN_ROLES = 2;
const MAX_ROLES = 8;
const MAX_LINES = 200;
const MAX_TEXT = 300;
const MIN_DURATION = 15;
const MAX_DURATION = 90;
const MIN_AUDIO = 1024;
const MAX_AUDIO = 3 * 1024 * 1024;
const AI_DEADLINE_MS = 80000; // both AI calls together; Cloudflare gives up on a response after about 100 s
const NAMES_DEADLINE_MS = 30000; // names come first: the translation needs them (Romanian agrees with the speaker's gender)
const MAX_DESCRIPTION = 1500;
const MAX_CONTEXT = 6000; // the whole clip's transcript, for naming
const NAME_MAX = 16;
const REDO_START_MS = 15000; // redo-ai starts another scene only this soon after the request came in

function needKey(request, env) {
  if (!env.FACTORY_KEY) throw new HttpError(503, 'The factory is not set up (no FACTORY_KEY secret)');
  const m = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') || '');
  if (!m || !sameSecret(m[1].trim(), env.FACTORY_KEY)) throw new HttpError(401, 'Wrong or missing factory key');
}

const round3 = (x) => Math.round(x * 1000) / 1000;
const bad = (msg) => { throw new HttpError(400, msg); };

// Checks what the factory sent and puts it in the stored shape (lines sorted, times rounded, speakers counted).
export function checkScene(s) {
  if (!s || typeof s !== 'object') bad('scene: not a JSON object');
  if (s.source !== 'yt') bad('source must be "yt"');
  if (!/^[\w-]{11}$/.test(String(s.videoId || ''))) bad('videoId: not a YouTube id');
  const start = Number(s.start);
  const end = Number(s.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0) bad('start/end: not numbers');
  const duration = round3(end - start);
  if (!(duration >= MIN_DURATION && duration <= MAX_DURATION)) bad(`duration ${duration} s: must be ${MIN_DURATION}–${MAX_DURATION} s`);
  const lang = String(s.lang || '');
  if (!/^[a-z]{2,3}$/.test(lang)) bad('lang: expected a language code like "en"');
  if (!Array.isArray(s.lines) || !s.lines.length || s.lines.length > MAX_LINES) bad(`lines: 1–${MAX_LINES} needed`);
  const lines = s.lines.map((l, i) => {
    const t0 = Number(l && l.t0);
    const t1 = Number(l && l.t1);
    const sp = Number(l && l.s);
    const text = String((l && l.text) || '').replace(/\s+/g, ' ').trim();
    if (!Number.isInteger(sp) || sp < 0 || sp >= MAX_SPEAKERS) bad(`line ${i + 1}: speaker must be 0–${MAX_SPEAKERS - 1}`);
    if (!(t0 >= 0 && t1 > t0 && t1 <= duration + 0.05)) bad(`line ${i + 1}: times must be inside the scene (0–${duration} s)`);
    if (!text || text.length > MAX_TEXT) bad(`line ${i + 1}: text must be 1–${MAX_TEXT} characters`);
    const gain = Number(l.gain);
    return { s: sp, t0: round3(t0), t1: round3(Math.min(t1, duration)), text, gain: Number.isFinite(gain) && gain > 0 ? round3(gain) : 0.1 };
  }).sort((a, b) => a.t0 - b.t0);
  const speakers = Math.max(...lines.map((l) => l.s)) + 1;
  for (let i = 0; i < speakers; i++) if (!lines.some((l) => l.s === i)) bad(`speakers must be numbered 0…${speakers - 1} with none missing (no lines for ${i})`);
  const roles = roleFlags(lines, speakers);
  const n = roles.filter(Boolean).length;
  if (n < MIN_ROLES || n > MAX_ROLES) bad(`${n} speakers have a real part (2+ lines or 3+ s); ${MIN_ROLES}–${MAX_ROLES} needed`);
  const video = s.video && typeof s.video === 'object' ? s.video : {};
  let desc = String(video.description || '');
  const about = desc.search(/clip description/i); // Movieclips: boilerplate first, then who is in the clip
  if (about > 0) desc = desc.slice(about);
  const description = desc.replace(/https?:\/\/\S+/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_DESCRIPTION);
  // Each speaker's median voice pitch in Hz (measured by the factory), or null; ignored unless one per speaker.
  const pitch = Array.isArray(s.pitch) && s.pitch.length === speakers
    ? s.pitch.map((f) => (Number.isFinite(Number(f)) && f !== null && Number(f) >= 50 && Number(f) <= 600 ? Math.round(Number(f)) : null))
    : null;
  // The clip-wide speaker label of each scene speaker (e.g. "SPEAKER_03"): scenes from one clip share them, so a
  // voice named in one scene can keep its name in the next. And the whole clip's transcript (this scene's speakers
  // as S1…, other voices as X1…), because names are often said outside the scene.
  const voices = Array.isArray(s.voices) && s.voices.length === speakers && s.voices.every((v) => typeof v === 'string' && /^[\w-]{1,24}$/.test(v)) ? s.voices : null;
  const context = typeof s.context === 'string' ? s.context.trim().slice(0, MAX_CONTEXT) : '';
  return {
    pitch,
    voices,
    context,
    description, // for the AI prompts; kept privately (data.desc), never shown
    videoId: s.videoId, start: round3(start), end: round3(end), duration, lang, lines, speakers, roles, n,
    video: { title: String(video.title || '').slice(0, 200), channel: String(video.channel || '').slice(0, 100), duration: Number(video.duration) || null },
    checks: s.checks && typeof s.checks === 'object' ? s.checks : {},
  };
}

// ---- AI: who the characters are, and the Romanian lines ----

// "S1: low voice (about 120 Hz, probably a man)", one per speaker, for the names prompt.
export function voiceHints(pitch) {
  if (!Array.isArray(pitch) || !pitch.some((f) => f)) return '';
  const each = pitch.map((f, i) => `S${i + 1}: ${!f ? 'unknown' : f < 160 ? `low voice (about ${f} Hz, probably a man)` : f > 185 ? `high voice (about ${f} Hz, probably a woman or a child)` : `medium voice (about ${f} Hz)`}`);
  // Shouting raises a man's voice, so the order says more than the numbers: Vinny (229 Hz, yelling) next to Lisa (282 Hz).
  const known = pitch.map((f, i) => ({ f, i })).filter((v) => v.f).sort((a, b) => a.f - b.f);
  const order = known.length >= 2 && known[known.length - 1].f >= known[0].f * 1.15
    ? `From lowest to highest: ${known.map((v) => `S${v.i + 1}`).join(', ')}.\n` : '';
  return 'Voices:\n' + each.join('\n') + '\n' + order;
}

function transcript(sc, maxChars = 6000) {
  let out = '';
  for (const l of sc.lines) {
    const row = `S${l.s + 1}: ${l.text}\n`;
    if (out.length + row.length > maxChars) break;
    out += row;
  }
  return out;
}

// "Professor Dumbledore" → "Dumbledore" when the whole name is too long.
export function shortName(name) {
  const n = String(name || '').replace(/["*_`]/g, '').replace(/\s+/g, ' ').trim();
  if (n.length <= NAME_MAX) return n;
  const words = n.split(' ');
  const last = words[words.length - 1];
  if (last.length <= NAME_MAX) return last;
  return words[0].slice(0, NAME_MAX);
}

const NAMES_SYSTEM = [
  'You help a party game where friends re-dub movie scenes with their own voices.',
  'You get a scene transcript where each speaker is labelled S1, S2, and so on.',
  'Work out which movie or show it is from and who each speaker is. The video description, when there is one, usually names the characters in this clip: trust it over your memory.',
  'Only use characters who are in this scene. Match them by what they say (who asks, who answers, who is addressed by name).',
  'A name said in a line ("Oh, Vinny, …", "Thanks, Rachel") almost always belongs to someone else, usually the next or previous speaker, not the one saying it. Names may be misheard ("Finny" for "Vinny").',
  'You may also get the whole clip\'s transcript: names said anywhere in it help. When other scenes of the same clip already named a voice, keep that name unless the lines clearly show it is wrong.',
  'Voice pitch, when given, was measured from the audio: a high voice is usually a woman or a child, a low voice a man, but a man shouting can sound high. When two speakers differ, the lower one is more likely the man. Use it to tell apart speakers whose lines alone don\'t say who they are.',
  'Answer with JSON only, no other text: {"title": "<Movie or show (year)>: <a few words naming the scene>", "names": ["<name of S1>", "<name of S2>"]}.',
  'Rules: exactly one name per speaker, in order. Use the name the audience knows (first name, surname or nickname), at most 16 characters.',
  'When a speaker has no known name, use a short role, like "Waiter", "Officer" or "Scout". Prefer a role to a number ("Girl Scout", not "Girl1"). Every name must be different. Keep the title under 70 characters.',
].join('\n');

export function parseNames(text, count) {
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  let o;
  try { o = JSON.parse(text.slice(a, b + 1)); } catch { return null; }
  if (!o || !Array.isArray(o.names) || o.names.length !== count) return null;
  const names = o.names.map(shortName);
  if (names.some((x) => !x)) return null;
  if (new Set(names.map((x) => x.toLowerCase())).size !== names.length) return null;
  const title = String(o.title || '').replace(/\s+/g, ' ').trim();
  return { names, title: title && title.length <= 90 ? title : null };
}

const RO_SYSTEM = [
  'You translate movie dialogue into Romanian for a dubbing game. Players read your lines aloud in time with the video.',
  'Write plain, everyday spoken Romanian, the way people really talk. Use short, common words.',
  'Keep each line about as long as the original, with a similar number of syllables, so it fits the same time.',
  'Translate the meaning. Never translate idioms word for word. Keep names as they are. Use Romanian diacritics (ă, â, î, ș, ț).',
  'Each line says who speaks it. Read the whole scene first, so questions, answers and jokes still work in Romanian.',
  'Make adjectives and participles agree with the speaker and with the person spoken to (sigur/sigură, obosit/obosită). Use "tu" between friends and family, "dumneavoastră" when it is formal.',
  'A line that is only part of a sentence stays a part of a sentence.',
  'Answer with the numbered lines only, one per line, in the same order and with the same numbers: "1. ...". No notes.',
].join('\n');

export function parseNumbered(text, count) {
  const out = new Array(count).fill(null);
  for (const raw of String(text).split('\n')) {
    const m = /^\s*(\d+)\s*[.):]\s*(.+?)\s*$/.exec(raw);
    if (!m) continue;
    const i = Number(m[1]) - 1;
    if (i < 0 || i >= count || out[i]) continue;
    const line = m[2].replace(/^\[[^\]\n]{1,24}\]\s*/, '').replace(/^S\d+:\s*/, '').replace(/^["„“”]+|["„“”]+$/g, '').trim();
    if (line) out[i] = line.slice(0, MAX_TEXT);
  }
  return out.every(Boolean) ? out : null;
}

// ---- rating found clips: very famous and funny ----

const RATE_MAX = 100; // titles per request
const RATE_DEADLINE_MS = 60000;
const RATE_SYSTEM = [
  'You pick clips for a party game where friends re-dub famous funny movie and TV scenes with their own voices.',
  'You get numbered YouTube video titles. Rate each one from 0 to 10:',
  '10: an iconic funny scene almost everyone knows, from a classic comedy film or sitcom, with people talking to each other.',
  '7-9: a funny dialogue scene from a very famous comedy film, sitcom or animated film.',
  '4-6: famous but not funny (drama, thriller, action, horror, romance), or funny but little known.',
  '0-3: not a dialogue scene (songs, singing, dancing, fights, chases, action), trailers, compilations, reactions, or anything sexual.',
  'Answer with one line per title and nothing else, like:\n1. 7\n2. 2',
].join('\n');

// "1. 7\n2. 10" → [7, 10]; null unless every title got a whole number from 0 to 10.
export function parseScores(text, count) {
  const lines = parseNumbered(text, count);
  if (!lines) return null;
  const out = lines.map((l) => { const m = /^(\d{1,2})(?:\s*\/\s*10)?\b/.exec(l); return m && Number(m[1]) <= 10 ? Number(m[1]) : null; });
  return out.every((x) => x !== null) ? out : null;
}

// POST {titles: [...]} → {scores: [0-10, …], by}, or {scores: null} when the AI is busy (the factory then goes by views only).
async function rateClips(request, env) {
  const a = await request.json().catch(() => ({}));
  const titles = Array.isArray(a.titles) ? a.titles.slice(0, RATE_MAX).map((t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 150)) : [];
  if (!titles.length) bad('titles: a list of 1-100 video titles');
  const user = titles.map((t, i) => `${i + 1}. ${t}`).join('\n');
  const r = await within(ask(env, RATE_SYSTEM, user, { effort: 'low', accept: (t) => parseScores(t, titles.length) }), RATE_DEADLINE_MS);
  return json(r ? { scores: r.value, by: r.by } : { scores: null });
}

// "S1: Logan" for scene speakers whose voice another scene of the same clip already named.
export function earlierHints(earlier) {
  if (!Array.isArray(earlier) || !earlier.some(Boolean)) return '';
  return 'Names other scenes of this clip gave to the same voices:\n' + earlier.map((n, i) => (n ? `S${i + 1}: ${n}\n` : '')).join('');
}

async function nameCharacters(env, sc) {
  const user = `Video title: ${sc.video.title || '(unknown)'}\nChannel: ${sc.video.channel || '(unknown)'}\n` +
    (sc.description ? `Video description:\n${sc.description}\n` : '') +
    `Speakers: ${sc.speakers}\n` + voiceHints(sc.pitch) + earlierHints(sc.earlier) +
    (sc.context ? `\nThe whole clip, for context (this scene's speakers are S1, S2, …; other voices X1, X2, …):\n${sc.context}\n` : '') +
    `\nThis scene's transcript:\n${transcript(sc)}`;
  const r = await ask(env, NAMES_SYSTEM, user, { effort: 'low', accept: (t) => parseNames(t, sc.speakers) });
  return { ...r.value, by: r.by };
}

async function translate(env, sc, names) {
  const who = (s) => (names ? names.names[s] : `S${s + 1}`);
  const numbered = sc.lines.map((l, i) => `${i + 1}. [${who(l.s)}] ${l.text}`).join('\n');
  const user = `Video: ${(names && names.title) || sc.video.title || '(unknown)'}\n` +
    (sc.description ? `About the clip:\n${sc.description.slice(0, 600)}\n` : '') +
    `\nLines:\n${numbered}`;
  const r = await ask(env, RO_SYSTEM, user, { effort: 'medium', accept: (t) => parseNumbered(t, sc.lines.length) });
  return { lines: r.value, by: r.by };
}

// ---- routes ----

async function saveScene(request, env) {
  let form;
  try { form = await request.formData(); } catch { bad('expected multipart/form-data with parts scene, bg and voice'); }
  const raw = form.get('scene'); // a text field or a file named scene.json
  if (raw == null) bad('missing part: scene');
  let s;
  try { s = JSON.parse(typeof raw === 'string' ? raw : await raw.text()); } catch { bad('scene: not valid JSON'); }
  const sc = checkScene(s);
  const audio = {};
  for (const name of ['bg', 'voice']) {
    const f = form.get(name);
    if (!f || typeof f === 'string') bad(`missing file part: ${name}`);
    const buf = await f.arrayBuffer();
    if (buf.byteLength < MIN_AUDIO || buf.byteLength > MAX_AUDIO) bad(`${name}: ${buf.byteLength} bytes; 1 KB – 3 MB allowed`);
    audio[name] = buf;
  }

  // The same stretch of the same video already made a scene (a re-run): answer with that one. Scenes turned off
  // don't count, so "set it off, paste the link again" makes it anew with the current factory.
  const same = await env.DB.prepare(`SELECT id, start, "end", data FROM scenes WHERE video_id = ? AND status != 'off'`).bind(sc.videoId).all();
  const dup = (same.results || []).find((r) => r.start < sc.end && sc.start < r.end);
  if (dup) return json({ id: dup.id, dup: true });
  if (sc.voices) {
    const named = {};
    for (const r of same.results || []) {
      let d = null;
      try { d = JSON.parse(r.data); } catch { /* skip */ }
      for (const c of (d && d.chars) || []) if (c.v && !c.fallback && !named[c.v]) named[c.v] = c.name;
    }
    sc.earlier = sc.voices.map((v) => named[v] || null);
  }

  const began = Date.now();
  const names = await within(nameCharacters(env, sc), NAMES_DEADLINE_MS);
  const ro = sc.lang === 'ro' ? null : await within(translate(env, sc, names), Math.max(20000, AI_DEADLINE_MS - (Date.now() - began)));
  const chars = Array.from({ length: sc.speakers }, (_, i) => {
    const c = { name: names ? names.names[i] : `Character ${i + 1}`, color: PALETTE[i % PALETTE.length], role: sc.roles[i] };
    if (sc.pitch && sc.pitch[i]) c.f0 = sc.pitch[i];
    if (sc.voices) c.v = sc.voices[i];
    if (!names) c.fallback = true;
    return c;
  });
  const lines = sc.lines.map((l, i) => {
    const out = { c: l.s, t0: l.t0, t1: l.t1, text: l.text, gain: l.gain };
    if (sc.lang === 'ro') out.ro = l.text;
    else if (ro) out.ro = ro.lines[i];
    return out;
  });
  const title = (names && names.title) || sc.video.title.slice(0, 90) || 'Scene';
  const data = { chars, lines, duration: sc.duration, bgGain: 1, video: sc.video, checks: sc.checks, ai: { names: names ? names.by : null, ro: sc.lang === 'ro' ? 'original' : ro ? ro.by : null } };
  const pending = !names || (sc.lang !== 'ro' && !ro);
  // Private (GET /api/scenes strips them), kept so the names can be redone later with the same information.
  if (sc.description) data.desc = sc.description;
  if (sc.context) data.ctx = sc.context;
  const status = pending ? 'ai' : 'ready';

  const id = rid(5);
  for (const name of ['bg', 'voice']) {
    await env.MEDIA.put(mediaKey(id, name), audio[name], { httpMetadata: { contentType: 'audio/mp4', cacheControl: 'public, max-age=31536000, immutable' } });
  }
  await env.DB.prepare('INSERT INTO scenes (id, source, video_id, start, "end", n, lang, title, data, status, plays, reports, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)')
    .bind(id, 'yt', sc.videoId, sc.start, sc.end, sc.n, sc.lang, title, JSON.stringify(data), status, Date.now()).run();
  return json({ id, title, status, n: sc.n, speakers: sc.speakers, chars: chars.map((c) => c.name), ro: sc.lang === 'ro' || !!ro, ai: data.ai });
}

// POST {limit}: scenes saved while the AI was busy (status 'ai'), oldest first, get the missing names and
// translation. Done → 'ready'. Answers {fixed, still, left}; the factory calls it at the start of each run.
async function redoAi(request, env) {
  const a = await request.json().catch(() => ({}));
  const limit = Math.min(5, Math.max(1, Math.round(Number(a.limit) || 2)));
  const rows = await env.DB.prepare(`SELECT id, lang, title, data FROM scenes WHERE status = 'ai' ORDER BY created LIMIT ?`).bind(limit).all();
  const began = Date.now();
  const fixed = [];
  const still = [];
  for (const r of rows.results || []) {
    if (Date.now() - began > REDO_START_MS) { still.push(r.id); continue; }
    const t0 = Date.now();
    const d = JSON.parse(r.data);
    const sc = { speakers: d.chars.length, lines: d.lines.map((l) => ({ s: l.c, text: l.text })), video: d.video || {}, description: d.desc || '', context: d.ctx || '', lang: r.lang, pitch: d.chars.map((c) => c.f0 || null) };
    const plain = d.chars.some((c) => c.fallback);
    const names = plain ? await within(nameCharacters(env, sc), NAMES_DEADLINE_MS) : { names: d.chars.map((c) => c.name), title: r.title };
    let title = r.title;
    if (plain && names) {
      d.chars = d.chars.map(({ fallback, ...c }, i) => ({ ...c, name: names.names[i] }));
      title = names.title || title;
      d.ai.names = names.by;
    }
    if (r.lang !== 'ro' && d.lines.some((l) => !l.ro)) {
      const ro = await within(translate(env, sc, names), Math.max(20000, AI_DEADLINE_MS - (Date.now() - t0)));
      if (ro) {
        d.lines.forEach((l, i) => { l.ro = ro.lines[i]; });
        d.ai.ro = ro.by;
      }
    }
    const done = !d.chars.some((c) => c.fallback) && (r.lang === 'ro' || d.lines.every((l) => l.ro));
    await env.DB.prepare('UPDATE scenes SET title = ?, data = ?, status = ? WHERE id = ? AND status = ?')
      .bind(title, JSON.stringify(d), done ? 'ready' : 'ai', r.id, 'ai').run();
    (done ? fixed : still).push(r.id);
  }
  const left = await env.DB.prepare(`SELECT COUNT(*) AS c FROM scenes WHERE status = 'ai'`).first();
  return json({ fixed, still, left: (left && left.c) || 0 });
}

async function known(request, env) {
  const a = await request.json().catch(() => ({}));
  const ids = Array.isArray(a.ids) ? a.ids.filter((x) => typeof x === 'string' && /^[\w-]{11}$/.test(x)).slice(0, 500) : [];
  if (!ids.length) return json({ used: [], rejected: [] });
  const list = JSON.stringify(ids);
  const used = await env.DB.prepare(`SELECT DISTINCT video_id FROM scenes WHERE status != 'off' AND video_id IN (SELECT value FROM json_each(?))`).bind(list).all();
  const rej = await env.DB.prepare('SELECT video_id FROM rejects WHERE video_id IN (SELECT value FROM json_each(?))').bind(list).all();
  return json({ used: (used.results || []).map((r) => r.video_id), rejected: (rej.results || []).map((r) => r.video_id) });
}

// {videoId, reason}, or many at once: {videos: [{videoId, reason}, …]} (up to 500; clips the AI rated low).
async function reject(request, env) {
  const a = await request.json().catch(() => ({}));
  const list = Array.isArray(a.videos) ? a.videos.slice(0, 500) : [a];
  if (!list.length) bad('videos: an empty list');
  for (const v of list) if (!/^[\w-]{11}$/.test(String(v?.videoId || ''))) bad('videoId: not a YouTube id');
  const now = Date.now();
  const st = env.DB.prepare('INSERT INTO rejects (video_id, reason, created) VALUES (?, ?, ?) ON CONFLICT(video_id) DO UPDATE SET reason = excluded.reason, created = excluded.created');
  await env.DB.batch(list.map((v) => st.bind(v.videoId, String(v.reason || 'unknown').replace(/\s+/g, ' ').slice(0, 300), now)));
  return json({ ok: true, count: list.length });
}

// POST: the factory saves its download chain's state ({rows: [{name, until, ok, failed, err}]}).
async function saveStatus(request, env) {
  const a = await request.json().catch(() => ({}));
  const rows = Array.isArray(a.rows) ? a.rows.slice(0, 20) : [];
  const now = Date.now();
  for (const r of rows) {
    if (!r || !/^[a-z0-9:_-]{1,32}$/.test(String(r.name || ''))) bad('rows[].name: letters, digits, ":", "_" or "-"');
    const num = (x) => (Number.isFinite(Number(x)) && x !== null && x !== undefined ? Math.round(Number(x)) : null);
    await env.DB.prepare('INSERT INTO factory (name, until, ok, failed, err, updated) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET until = excluded.until, ok = COALESCE(excluded.ok, factory.ok), failed = COALESCE(excluded.failed, factory.failed), err = COALESCE(excluded.err, factory.err), updated = excluded.updated')
      .bind(r.name, num(r.until) || 0, num(r.ok), num(r.failed), r.err == null ? null : String(r.err).slice(0, 500), now).run();
  }
  return json({ ok: true, saved: rows.length });
}

// GET: the chain's state and how many scenes there are (never their ids).
async function showStatus(env) {
  const now = Date.now();
  const iso = (t) => (t ? new Date(t).toISOString() : null);
  const f = await env.DB.prepare('SELECT name, until, ok, failed, err, updated FROM factory').all();
  const counts = await env.DB.prepare('SELECT n, status, COUNT(*) AS c FROM scenes GROUP BY n, status').all();
  const rej = await env.DB.prepare('SELECT COUNT(*) AS c FROM rejects').first();
  const chain = {};
  for (const r of f.results || []) {
    chain[r.name] = { until: r.until || 0, resting: r.until > now ? `until ${iso(r.until)}` : false, lastOk: iso(r.ok), lastFailed: iso(r.failed), err: r.err || null, updated: iso(r.updated) };
  }
  const scenes = {};
  for (const r of counts.results || []) {
    scenes[r.status] = scenes[r.status] || {};
    scenes[r.status][r.n] = r.c;
  }
  return json({ now, chain, scenes, rejects: (rej && rej.c) || 0 });
}

export async function factory(request, env, route, method) {
  if (route === 'status' && method === 'GET') return showStatus(env);
  needKey(request, env);
  if (method !== 'POST') throw new HttpError(404, 'Not found');
  if (route === 'scene') return saveScene(request, env);
  if (route === 'known') return known(request, env);
  if (route === 'reject') return reject(request, env);
  if (route === 'status') return saveStatus(request, env);
  if (route === 'redo-ai') return redoAi(request, env);
  if (route === 'rate') return rateClips(request, env);
  throw new HttpError(404, 'Not found');
}
