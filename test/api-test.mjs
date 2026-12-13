// API tests against in-memory D1 and R2 and fake AIs (silent, no network): node test/api-test.mjs
import assert from 'node:assert/strict';
import { mockD1, mockR2, mockAI, mockFetch } from './mocks.mjs';
import { handle, VERSION } from '../lib/api.js';
import { parseRange, roleFlags, pickScene } from '../lib/scenes.js';
import { parseNames, parseNumbered, shortName, checkScene, voiceHints, earlierHints, parseScores } from '../lib/factory-api.js';

const net = mockFetch();
globalThis.fetch = net.fetch; // the other AI services are fake too: no network

const KEY = 'test-factory-key-0123456789';
const ctx = { waitUntil: () => {} };
const newEnv = (extra = {}) => ({ DB: mockD1(), MEDIA: mockR2(), AI: mockAI(), FACTORY_KEY: KEY, ...extra });
const call = async (env, method, path, { body, headers = {}, raw = false } = {}) => {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) { init.body = JSON.stringify(body); init.headers['content-type'] = 'application/json'; }
  const r = await handle(new Request('http://x' + path, init), env, ctx);
  if (raw) return r;
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null, headers: r.headers };
};
const auth = { authorization: 'Bearer ' + KEY };

// ---- health: both bindings answer ----
{
  const r = await call({ DB: mockD1(), MEDIA: mockR2() }, 'GET', '/api/health');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, db: true, r2: true, version: VERSION });
  assert.equal(r.headers.get('cache-control'), 'no-store');
}
{
  const r = await call({ DB: mockD1(), MEDIA: mockR2() }, 'GET', '/api/health/');
  assert.equal(r.status, 200, 'a trailing slash is fine');
}

// ---- health: a broken binding is reported, not hidden ----
{
  const r = await call({ DB: mockD1({ broken: true }), MEDIA: mockR2() }, 'GET', '/api/health');
  assert.equal(r.status, 503);
  assert.deepEqual(r.body, { ok: false, db: false, r2: true, version: VERSION });
}
{
  const r = await call({ DB: mockD1(), MEDIA: mockR2({ broken: true }) }, 'GET', '/api/health');
  assert.equal(r.status, 503);
  assert.deepEqual(r.body, { ok: false, db: true, r2: false, version: VERSION });
}
{
  const r = await call({ DB: mockD1() }, 'GET', '/api/health');
  assert.equal(r.body.r2, false, 'a missing binding counts as broken');
}

// ---- unknown routes ----
{
  const r = await call(newEnv(), 'GET', '/api/nope');
  assert.equal(r.status, 404);
  assert.equal(r.body.error, 'Not found');
}
{
  const r = await call(newEnv(), 'POST', '/api/health');
  assert.equal(r.status, 404, 'health is GET only');
}

// ---- pure helpers ----
assert.deepEqual(parseRange('bytes=0-99', 4000), { start: 0, end: 99 });
assert.deepEqual(parseRange('bytes=3990-', 4000), { start: 3990, end: 3999 });
assert.deepEqual(parseRange('bytes=-50', 4000), { start: 3950, end: 3999 });
assert.deepEqual(parseRange('bytes=-5000', 4000), { start: 0, end: 3999 }, 'a suffix longer than the file is the whole file');
assert.deepEqual(parseRange('bytes=100-99999', 4000), { start: 100, end: 3999 }, 'the end is clamped');
assert.equal(parseRange('bytes=4000-', 4000), 'unsatisfiable');
assert.equal(parseRange('bytes=-0', 4000), 'unsatisfiable');
assert.equal(parseRange('bytes=0-1,5-6', 4000), null, 'several ranges: send the whole file');
assert.equal(parseRange('items=0-1', 4000), null);
assert.equal(parseRange('bytes=9-3', 4000), null);
assert.deepEqual(roleFlags([{ s: 0, t0: 0, t1: 1 }, { s: 0, t0: 2, t1: 3 }, { s: 1, t0: 4, t1: 7.5 }, { s: 2, t0: 8, t1: 9 }], 3), [true, true, false],
  '2 lines, or 3+ s, make a role; one short line does not');
assert.equal(shortName('Rick'), 'Rick');
assert.equal(shortName('Professor Dumbledore'), 'Dumbledore');
assert.equal(shortName('**Ilsa**'), 'Ilsa');
assert.equal(shortName('Supercalifragilistic Expialidociousness'), 'Supercalifragili');
assert.deepEqual(parseNames('Here you go: {"title":"Casablanca (1942): Goodbye","names":["Rick","Ilsa"]}', 2), { names: ['Rick', 'Ilsa'], title: 'Casablanca (1942): Goodbye' });
assert.equal(parseNames('{"names":["Rick"]}', 2), null, 'one name per speaker');
assert.equal(parseNames('{"names":["Rick","rick"]}', 2), null, 'names must differ');
assert.equal(parseNames('no json here', 2), null);
assert.deepEqual(parseNames('{"names":["A","B"],"title":""}', 2), { names: ['A', 'B'], title: null });
assert.deepEqual(parseNumbered('Sigur:\n1. Bună.\n2) [S2] Ce faci?\n3: „Hai acasă.”', 3), ['Bună.', 'Ce faci?', 'Hai acasă.']);
assert.equal(parseNumbered('1. Bună.\n3. Hai.', 3), null, 'every line is needed');
assert.deepEqual(parseNumbered('1. [Rick] Bună.\n2. [Ilsa] Ce faci?', 2), ['Bună.', 'Ce faci?'], 'speaker labels echoed back are dropped');

// ---- a scene as the factory sends it ----
const VID = 'dQw4w9WgXcQ';
const sceneJson = (over = {}) => ({
  source: 'yt', videoId: VID, start: 61.2, end: 104.9, lang: 'en',
  video: { title: "Casablanca (1942) - Here's Looking at You Scene", channel: 'Movieclips', duration: 182,
    description: 'Casablanca movie clips: https://example.com/buy\nCLIP DESCRIPTION:\nRick (Humphrey Bogart) sends Ilsa (Ingrid Bergman) away.' },
  lines: [
    { s: 1, t0: 4.6, t1: 6.1, text: 'Rick, what about us?', gain: 0.18 },
    { s: 0, t0: 1.84, t1: 3.9, text: "Here's looking at you,   kid.", gain: 0.21 },
    { s: 0, t0: 7, t1: 9.5, text: "We'll always have Paris.", gain: 0.2 },
    { s: 1, t0: 10, t1: 12, text: 'I said I would never leave you.', gain: 0.19 },
    { s: 2, t0: 13, t1: 13.8, text: 'Boarding!', gain: 0.3 }, // an extra: one short line, keeps the original voice
  ],
  checks: { leakWords: 0, overlap: 0.02, conf: 0.81, separator: 'htdemucs' },
  ...over,
});
const bytes = (n, seed = 1) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * seed + 7) & 255; return b; };
const BG = bytes(4000, 1);
const VOICE = bytes(3000, 3);
async function postScene(env, s, { key = KEY, bg = BG, voice = VOICE } = {}) {
  const fd = new FormData();
  if (s !== undefined) fd.append('scene', typeof s === 'string' ? s : JSON.stringify(s));
  if (bg) fd.append('bg', new Blob([bg], { type: 'audio/mp4' }), 'bg.m4a');
  if (voice) fd.append('voice', new Blob([voice], { type: 'audio/mp4' }), 'voice.m4a');
  const r = await handle(new Request('http://x/api/factory/scene', { method: 'POST', body: fd, headers: key ? { authorization: 'Bearer ' + key } : {} }), env, ctx);
  return { status: r.status, body: await r.json() };
}

// ---- factory key ----
{
  const env = newEnv();
  assert.equal((await postScene(env, sceneJson(), { key: null })).status, 401, 'no key');
  assert.equal((await postScene(env, sceneJson(), { key: 'wrong' })).status, 401, 'wrong key');
  assert.equal((await postScene(env, sceneJson(), { key: KEY + 'x' })).status, 401, 'longer key');
  for (const route of ['known', 'reject', 'status']) {
    assert.equal((await call(env, 'POST', '/api/factory/' + route, { body: {} })).status, 401, route + ' needs the key');
  }
  const noKey = newEnv({ FACTORY_KEY: undefined });
  const r = await postScene(noKey, sceneJson());
  assert.equal(r.status, 503, 'without the FACTORY_KEY secret the factory is closed');
  assert.match(r.body.error, /FACTORY_KEY/);
  assert.equal(env.DB._scenes.size, 0);
  assert.equal(env.MEDIA.store.size, 0);
  assert.equal((await call(env, 'GET', '/api/factory/status')).status, 200, 'the status page is open');
  assert.equal((await call(env, 'GET', '/api/factory/scene', { headers: auth })).status, 404);
}

// ---- saving a scene: AI names, title and Romanian lines ----
const env = newEnv();
let sceneId;
{
  const r = await postScene(env, sceneJson());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  sceneId = r.body.id;
  assert.match(sceneId, /^[0-9a-f]{10}$/);
  assert.equal(r.body.n, 2, 'two roles: the extra with one short line is not one');
  assert.equal(r.body.speakers, 3);
  assert.deepEqual(r.body.chars, ['Rick', 'Ilsa', 'Sam']);
  assert.equal(r.body.ro, true);
  assert.deepEqual(r.body.ai, { names: 'cloudflare', ro: 'cloudflare' });
  assert.equal(env.AI.calls, 2, 'one call for the names, one for the translation');
  const namesPrompt = env.AI.prompts.find((p) => /re-dub/.test(p.system)).user;
  assert.match(namesPrompt, /Video title: Casablanca/);
  assert.match(namesPrompt, /Channel: Movieclips/);
  assert.match(namesPrompt, /S1: Here's looking at you, kid\.\nS2: Rick, what about us\?/, 'the transcript is in time order, spaces tidied');
  assert.match(namesPrompt, /Video description:\nCLIP DESCRIPTION:\nRick \(Humphrey Bogart\) sends Ilsa/, 'the description, from the part that names the characters');
  assert.doesNotMatch(namesPrompt, /movie clips:/, 'the boilerplate before it is left out');
  assert.doesNotMatch(namesPrompt, /https?:/, 'links are left out of the description');
  const roCall = env.AI.prompts.findIndex((p) => /Romanian/.test(p.system));
  assert.ok(roCall > env.AI.prompts.findIndex((p) => /re-dub/.test(p.system)), 'names first, then the translation');
  const roPrompt = env.AI.prompts[roCall].user;
  assert.match(roPrompt, /1\. \[Rick\] Here's looking at you, kid\.\n2\. \[Ilsa\] Rick, what about us\?/, 'each line says who speaks it');
  assert.match(roPrompt, /About the clip:\n/);

  const row = env.DB._scenes.get(sceneId);
  assert.equal(row.status, 'ready');
  assert.equal(row.n, 2);
  assert.equal(row.video_id, VID);
  assert.equal(row.start, 61.2);
  assert.equal(row.end, 104.9);
  assert.equal(row.title, 'Casablanca (1942): At the airport');
  const data = JSON.parse(row.data);
  assert.equal(data.duration, 43.7);
  assert.deepEqual(data.chars.map((c) => [c.name, c.role]), [['Rick', true], ['Ilsa', true], ['Sam', false]]);
  assert.deepEqual(data.chars.map((c) => c.color), ['#ff4d6d', '#ffd23f', '#3ee8d4']);
  assert.deepEqual(data.lines.map((l) => l.c), [0, 1, 0, 1, 2], 'lines sorted by time');
  assert.deepEqual(data.lines[0], { c: 0, t0: 1.84, t1: 3.9, text: "Here's looking at you, kid.", gain: 0.21, ro: "RO Here's looking at you, kid." });
  assert.equal(data.checks.separator, 'htdemucs');

  const bg = env.MEDIA.store.get(`scenes/${sceneId}/bg.m4a`);
  const voice = env.MEDIA.store.get(`scenes/${sceneId}/voice.m4a`);
  assert.deepEqual(new Uint8Array(bg.body), BG);
  assert.deepEqual(new Uint8Array(voice.body), VOICE);
  assert.equal(bg.httpMetadata.contentType, 'audio/mp4');
}

// ---- reading it back ----
{
  const r = await call(env, 'GET', '/api/scenes/' + sceneId);
  assert.equal(r.status, 200);
  assert.equal(r.body.videoId, VID);
  assert.equal(r.body.source, 'yt');
  assert.equal(r.body.start, 61.2);
  assert.equal(r.body.end, 104.9);
  assert.equal(r.body.duration, 43.7);
  assert.equal(r.body.n, 2);
  assert.equal(r.body.lines.length, 5);
  assert.equal(r.body.chars[2].role, false);
  assert.equal((await call(env, 'GET', '/api/scenes/0123456789')).status, 404);
  assert.equal((await call(env, 'GET', '/api/scenes/nope')).status, 404);
}

// ---- the background and voice tracks, with Range ----
{
  const url = `/api/media/${sceneId}/bg.m4a`;
  let r = await call(env, 'GET', url, { raw: true });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'audio/mp4');
  assert.equal(r.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(r.headers.get('accept-ranges'), 'bytes');
  assert.equal(r.headers.get('content-length'), '4000');
  assert.ok(r.headers.get('etag'));
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), BG);

  r = await call(env, 'GET', url, { raw: true, headers: { range: 'bytes=0-99' } });
  assert.equal(r.status, 206);
  assert.equal(r.headers.get('content-range'), 'bytes 0-99/4000');
  assert.equal(r.headers.get('content-length'), '100');
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), BG.slice(0, 100));

  r = await call(env, 'GET', url, { raw: true, headers: { range: 'bytes=-50' } });
  assert.equal(r.status, 206);
  assert.equal(r.headers.get('content-range'), 'bytes 3950-3999/4000');
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), BG.slice(3950));

  r = await call(env, 'GET', url, { raw: true, headers: { range: 'bytes=5000-' } });
  assert.equal(r.status, 416);
  assert.equal(r.headers.get('content-range'), 'bytes */4000');

  r = await call(env, 'GET', url, { raw: true, headers: { range: 'bytes=nonsense' } });
  assert.equal(r.status, 200, 'a malformed range is ignored');
  assert.equal((await r.arrayBuffer()).byteLength, 4000);

  r = await call(env, 'HEAD', url, { raw: true });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-length'), '4000');
  assert.equal((await r.arrayBuffer()).byteLength, 0);

  r = await call(env, 'GET', `/api/media/${sceneId}/voice.m4a`, { raw: true, headers: { range: 'bytes=10-19' } });
  assert.equal(r.status, 206);
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), VOICE.slice(10, 20));

  assert.equal((await call(env, 'GET', `/api/media/${sceneId}/other.m4a`)).status, 404);
  assert.equal((await call(env, 'GET', '/api/media/0123456789/bg.m4a')).status, 404);
  assert.equal((await call(env, 'GET', '/api/media/../bg.m4a')).status, 404);
  assert.equal((await call(env, 'POST', url)).status, 404);
}

// ---- the same stretch of the same video again: the existing scene, not a copy ----
{
  const calls = env.AI.calls;
  const r = await postScene(env, sceneJson({ start: 70, end: 110 }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { id: sceneId, dup: true });
  assert.equal(env.DB._scenes.size, 1);
  assert.equal(env.AI.calls, calls, 'no AI work for a duplicate');
  const other = await postScene(env, sceneJson({ start: 120, end: 160 }));
  assert.notEqual(other.body.id, sceneId, 'another stretch of the same video is a new scene');
  assert.equal(env.DB._scenes.size, 2);
}

// ---- a scene turned off doesn't count: pasting the link again makes it anew ----
{
  const e = newEnv();
  const first = await postScene(e, sceneJson());
  e.DB._scenes.get(first.body.id).status = 'off';
  let r = await call(e, 'POST', '/api/factory/known', { headers: auth, body: { ids: [VID] } });
  assert.deepEqual(r.body.used, [], 'a video whose only scene is off is not "used"');
  const again = await postScene(e, sceneJson());
  assert.equal(again.status, 200);
  assert.ok(!again.body.dup, 'not a duplicate of the turned-off scene');
  assert.notEqual(again.body.id, first.body.id);
  r = await call(e, 'POST', '/api/factory/known', { headers: auth, body: { ids: [VID] } });
  assert.deepEqual(r.body.used, [VID]);
}

// ---- what the factory sends is checked ----
{
  const e = newEnv();
  const bad = async (s, re, opts) => {
    const r = await postScene(e, s, opts);
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(r.body.error, re);
  };
  await bad(sceneJson({ videoId: 'short' }), /videoId/);
  await bad(sceneJson({ source: 'vimeo' }), /source/);
  await bad(sceneJson({ end: 70 }), /duration/);
  await bad(sceneJson({ end: 200 }), /duration/);
  await bad(sceneJson({ lang: 'English' }), /lang/);
  await bad(sceneJson({ lines: [] }), /lines/);
  await bad(sceneJson({ lines: [...sceneJson().lines, { s: 0, t0: 40, t1: 50, text: 'too late' }] }), /line 6: times/);
  await bad(sceneJson({ lines: [...sceneJson().lines, { s: 0, t0: 20, t1: 21, text: '   ' }] }), /line 6: text/);
  await bad(sceneJson({ lines: sceneJson().lines.map((l) => ({ ...l, s: l.s === 2 ? 3 : l.s })) }), /none missing/);
  await bad(sceneJson({ lines: sceneJson().lines.map((l) => ({ ...l, s: 0 })) }), /1 speakers have a real part/);
  await bad('{not json', /not valid JSON/);
  await bad(undefined, /missing part: scene/);
  await bad(sceneJson(), /missing file part: voice/, { voice: null });
  await bad(sceneJson(), /bg: 100 bytes/, { bg: bytes(100) });
  await bad(sceneJson(), /bg: 3145729 bytes/, { bg: bytes(3 * 1024 * 1024 + 1) });
  const notForm = await call(e, 'POST', '/api/factory/scene', { headers: auth, body: sceneJson() });
  assert.equal(notForm.status, 400);
  assert.match(notForm.body.error, /multipart/);
  assert.equal(e.DB._scenes.size, 0);
  assert.equal(e.MEDIA.store.size, 0, 'nothing stored when the scene is refused');
  assert.equal(e.AI.calls, 0);
  assert.equal(checkScene(sceneJson({ lines: [{ s: 0, t0: 1, t1: 5, text: 'a' }, { s: 1, t0: 6, t1: 9.5, text: 'b' }] })).n, 2, 'one long line each is enough');
}

// ---- voice pitch: hints for the names, kept on the characters ----
{
  const e = newEnv();
  const r = await postScene(e, sceneJson({ pitch: [118, 214.6, 170] }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const names = e.AI.prompts.find((p) => /re-dub movie scenes/.test(p.system));
  assert.match(names.system, /Voice pitch/);
  assert.match(names.user, /Voices:\nS1: low voice \(about 118 Hz, probably a man\)\nS2: high voice \(about 215 Hz, probably a woman or a child\)\nS3: medium voice \(about 170 Hz\)\nFrom lowest to highest: S1, S3, S2\.\n/);
  assert.match(names.system, /belongs to someone else/);
  const data = JSON.parse(e.DB._scenes.get(r.body.id).data);
  assert.deepEqual(data.chars.map((c) => c.f0), [118, 215, 170]);
  assert.deepEqual(checkScene(sceneJson({ pitch: [118, 'x', 9999] })).pitch, [118, null, null], 'odd values are dropped');
  assert.equal(checkScene(sceneJson({ pitch: [118] })).pitch, null, 'one per speaker or none');
  assert.equal(checkScene(sceneJson()).pitch, null);
  assert.equal(voiceHints(null), '');
  assert.equal(voiceHints([null, null]), '');
  assert.match(voiceHints([282, 229]), /From lowest to highest: S2, S1\.\n$/, 'both "high": the order still tells them apart');
  assert.doesNotMatch(voiceHints([200, 210]), /lowest/, 'too close to order');
  assert.doesNotMatch(voiceHints([200, null]), /lowest/);
}

// ---- the whole clip and the names other scenes of it gave: one clip names its voices the same way ----
{
  const e = newEnv();
  const ctx = 'S1: Here is looking at you, kid.\nX1: Play it, Sam.\n[scene starts]\nS2: Rick, what about us?\n[scene ends]';
  const r1 = await postScene(e, sceneJson({ voices: ['SPEAKER_02', 'SPEAKER_00', 'SPEAKER_05'], context: ctx }));
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  const p1 = e.AI.prompts.find((p) => /re-dub movie scenes/.test(p.system));
  assert.match(p1.user, /The whole clip, for context \(this scene's speakers are S1, S2, …; other voices X1, X2, …\):\nS1: Here is looking/);
  assert.match(p1.user, /This scene's transcript:\nS1: Here's looking at you/);
  assert.doesNotMatch(p1.user, /Names other scenes/, 'the first scene of a clip has none');
  assert.match(p1.system, /keep that name unless/);
  const d1 = JSON.parse(e.DB._scenes.get(r1.body.id).data);
  assert.deepEqual(d1.chars.map((c) => c.v), ['SPEAKER_02', 'SPEAKER_00', 'SPEAKER_05']);
  assert.equal(d1.ctx, ctx, 'kept privately');
  const pub = await call(e, 'GET', '/api/scenes/' + r1.body.id);
  assert.equal(pub.body.ctx, undefined, 'never public');
  assert.equal(pub.body.desc, undefined);

  // a later scene of the same clip: speaker 1 is SPEAKER_00 (named Ilsa above), speaker 2 a new voice
  const before = e.AI.prompts.length;
  const r2 = await postScene(e, sceneJson({ start: 120, end: 150, voices: ['SPEAKER_00', 'SPEAKER_09', 'SPEAKER_02'] }));
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.ok(!r2.body.dup);
  const p2 = e.AI.prompts.slice(before).find((p) => /re-dub movie scenes/.test(p.system));
  assert.match(p2.user, /Names other scenes of this clip gave to the same voices:\nS1: Ilsa\nS3: Rick\n/);

  assert.equal(checkScene(sceneJson({ voices: ['A', 'B'] })).voices, null, 'one per speaker or none');
  assert.equal(checkScene(sceneJson({ voices: ['A', 'B', 'bad label!'] })).voices, null);
  assert.equal(checkScene(sceneJson({ context: 'x'.repeat(9000) })).context.length, 6000);
  assert.equal(earlierHints(null), '');
  assert.equal(earlierHints([null, null]), '');
}

// ---- rating found clips: very famous and funny ----
{
  assert.deepEqual(parseScores('1. 7\n2. 10/10\n3. 0', 3), [7, 10, 0]);
  assert.equal(parseScores('1. 7\n2. eleven', 2), null);
  assert.equal(parseScores('1. 7\n2. 11', 2), null, '0-10 only');
  assert.equal(parseScores('1. 7', 2), null, 'every title');

  const e = newEnv();
  const titles = ['Friends: Ross Cheats on Rachel (Season 3 Clip) | TBS', 'Sing (2016) - Shake It Off Song Scene', 'The Boy Next Door (1/10) Movie CLIP'];
  let r = await call(e, 'POST', '/api/factory/rate', { body: { titles } });
  assert.equal(r.status, 401, 'needs the key');
  r = await call(e, 'POST', '/api/factory/rate', { headers: auth, body: { titles } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.scores, [9, 1, 5]);
  const p = e.AI.prompts.at(-1);
  assert.match(p.user, /^1\. Friends: Ross Cheats/);
  r = await call(e, 'POST', '/api/factory/rate', { headers: auth, body: { titles: [] } });
  assert.equal(r.status, 400);
  e.AI.junk = true;
  r = await call(e, 'POST', '/api/factory/rate', { headers: auth, body: { titles } });
  assert.equal(r.status, 200);
  assert.equal(r.body.scores, null, 'AI busy: no scores, the factory goes by views');
}

// ---- a random scene for N players: at least N roles, the closest first ----
{
  const rows = [{ id: 'a', n: 2 }, { id: 'b', n: 2 }, { id: 'c', n: 3 }, { id: 'd', n: 5 }];
  assert.ok(['a', 'b'].includes(pickScene(rows, 2)));
  assert.equal(pickScene(rows, 3), 'c');
  assert.equal(pickScene(rows, 4), 'd', 'more roles than players is fine');
  assert.equal(pickScene(rows, 6), null);
  assert.equal(pickScene(rows, 2, ['a']), 'b', 'skips scenes already played');
  assert.equal(pickScene(rows, 2, ['a', 'b']), 'c', 'a fresh scene with an extra role beats a repeat');
  assert.ok(['a', 'b'].includes(pickScene(rows, 2, ['a', 'b', 'c', 'd'])), 'all played: the closest again');
  assert.equal(pickScene(rows, 3, ['c']), 'd', 'the next size up before repeating');

  const e = newEnv();
  let r = await call(e, 'GET', '/api/scenes/random?players=2');
  assert.equal(r.status, 404);
  const s1 = await postScene(e, sceneJson());
  const sceneN = e.DB._scenes.get(s1.body.id).n;
  r = await call(e, 'GET', '/api/scenes/random?players=2');
  assert.deepEqual(r.body, { id: s1.body.id });
  r = await call(e, 'GET', `/api/scenes/random?players=${sceneN + 1}`);
  assert.equal(r.status, 404, 'not enough roles');
  e.DB._scenes.get(s1.body.id).status = 'ai';
  r = await call(e, 'GET', '/api/scenes/random?players=2');
  assert.equal(r.status, 404, 'only ready scenes');
}

// ---- a Romanian scene is not translated ----
{
  const e = newEnv();
  const r = await postScene(e, sceneJson({ lang: 'ro' }));
  assert.equal(r.status, 200);
  assert.equal(r.body.ro, true);
  assert.equal(e.AI.calls, 1, 'only the names');
  const data = JSON.parse(e.DB._scenes.get(r.body.id).data);
  assert.equal(data.lines[0].ro, data.lines[0].text);
  assert.equal(data.ai.ro, 'original');
}

// ---- every AI service down: the scene is saved as 'ai' (waiting), with plain names and no translation ----
{
  const e = newEnv();
  e.AI.fail = true;
  const r = await postScene(e, sceneJson());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, 'ai');
  assert.deepEqual(r.body.chars, ['Character 1', 'Character 2', 'Character 3']);
  assert.equal(r.body.ro, false);
  assert.deepEqual(r.body.ai, { names: null, ro: null });
  const row = e.DB._scenes.get(r.body.id);
  assert.equal(row.status, 'ai', 'not shown to players yet');
  assert.equal(row.title, "Casablanca (1942) - Here's Looking at You Scene", 'the video title stands in');
  const data = JSON.parse(row.data);
  assert.ok(data.chars.every((c) => c.fallback === true));
  assert.ok(data.lines.every((l) => l.ro === undefined));
  assert.match(data.desc, /Rick \(Humphrey Bogart\)/, 'the description is kept for later');
  assert.ok(net.calls.ovh > 0 && net.calls.pollinations > 0, 'the keyless services were tried too');
  assert.ok(e.DB._ai.get('cloudflare').until > Date.now(), 'a failed service rests');

  const pub = await call(e, 'GET', '/api/scenes/' + r.body.id);
  assert.equal(pub.body.status, 'ai');
  assert.equal(pub.body.desc, undefined, 'the description is never public');

  // still down: nothing changes
  let x = await call(e, 'POST', '/api/factory/redo-ai', { headers: auth, body: {} });
  assert.equal(x.status, 200, JSON.stringify(x.body));
  assert.deepEqual(x.body, { fixed: [], still: [r.body.id], left: 1 });
  x = await call(e, 'POST', '/api/factory/redo-ai', { body: {} });
  assert.equal(x.status, 401, 'needs the key');

  // the AI is back (and its rest is over)
  e.AI.fail = false;
  e.DB._ai.clear();
  const before = e.AI.prompts.length;
  x = await call(e, 'POST', '/api/factory/redo-ai', { headers: auth, body: { limit: 3 } });
  assert.deepEqual(x.body, { fixed: [r.body.id], still: [], left: 0 });
  const fixedRow = e.DB._scenes.get(r.body.id);
  assert.equal(fixedRow.status, 'ready');
  assert.equal(fixedRow.title, 'Casablanca (1942): At the airport');
  const d2 = JSON.parse(fixedRow.data);
  assert.deepEqual(d2.chars.map((c) => c.name), ['Rick', 'Ilsa', 'Sam']);
  assert.ok(d2.chars.every((c) => !('fallback' in c)));
  assert.ok(d2.lines.every((l) => l.ro && l.ro.startsWith('RO ')), 'translated');
  assert.match(d2.desc, /Rick \(Humphrey Bogart\)/, 'the description stays (privately) for a later re-naming');
  assert.equal(d2.ai.names, 'cloudflare');
  assert.match(e.AI.prompts[before].user, /Video description:\nCLIP DESCRIPTION:/, 'the kept description is used');
  assert.match(e.AI.prompts[before + 1].user, /\[Rick\]/, 'translated knowing who speaks');
  x = await call(e, 'POST', '/api/factory/redo-ai', { headers: auth, body: {} });
  assert.deepEqual(x.body, { fixed: [], still: [], left: 0 });
}

// ---- names fine but the translation failed: only the translation is redone ----
{
  const e = newEnv();
  e.AI.junkRo = true;
  const r = await postScene(e, sceneJson());
  assert.equal(r.body.status, 'ai');
  assert.deepEqual(r.body.chars, ['Rick', 'Ilsa', 'Sam']);
  e.AI.junkRo = false;
  e.DB._ai.clear();
  const calls = e.AI.calls;
  const x = await call(e, 'POST', '/api/factory/redo-ai', { headers: auth, body: {} });
  assert.deepEqual(x.body.fixed, [r.body.id]);
  assert.equal(e.AI.calls, calls + 1, 'the names are not asked for again');
  const d = JSON.parse(e.DB._scenes.get(r.body.id).data);
  assert.deepEqual(d.chars.map((c) => c.name), ['Rick', 'Ilsa', 'Sam']);
  assert.ok(d.lines.every((l) => l.ro));
}
{
  const e = newEnv();
  e.AI.junk = true;
  const r = await postScene(e, sceneJson());
  assert.equal(r.status, 200);
  assert.equal(r.body.chars[0], 'Character 1', 'an unusable answer counts as no answer');
}

// ---- known videos and rejects ----
{
  let r = await call(env, 'POST', '/api/factory/reject', { headers: auth, body: { videoId: 'aaaaaaaaaaa', reason: 'no scene: 1 speaker' } });
  assert.equal(r.status, 200);
  r = await call(env, 'POST', '/api/factory/reject', { headers: auth, body: { videoId: 'aaaaaaaaaaa', reason: 'voices leak' } });
  assert.equal(env.DB._rejects.get('aaaaaaaaaaa').reason, 'voices leak', 'a second reject updates the reason');
  r = await call(env, 'POST', '/api/factory/reject', { headers: auth, body: { videoId: 'x', reason: 'r' } });
  assert.equal(r.status, 400);
  r = await call(env, 'POST', '/api/factory/reject', { headers: auth, body: { videos: [{ videoId: 'ccccccccccc', reason: 'not famous and funny enough (3/10)' }, { videoId: 'ddddddddddd', reason: 'rated 2/10' }] } });
  assert.equal(r.status, 200);
  assert.equal(r.body.count, 2, 'many at once');
  assert.equal(env.DB._rejects.get('ccccccccccc').reason, 'not famous and funny enough (3/10)');
  r = await call(env, 'POST', '/api/factory/reject', { headers: auth, body: { videos: [{ videoId: 'eeeeeeeeeee' }, { videoId: 'bad' }] } });
  assert.equal(r.status, 400, 'one bad id: none saved');
  assert.equal(env.DB._rejects.has('eeeeeeeeeee'), false);
  r = await call(env, 'POST', '/api/factory/reject', { headers: auth, body: { videos: [] } });
  assert.equal(r.status, 400);
  r = await call(env, 'POST', '/api/factory/known', { headers: auth, body: { ids: [VID, 'aaaaaaaaaaa', 'bbbbbbbbbbb', 'bad id', 5] } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { used: [VID], rejected: ['aaaaaaaaaaa'] });
  r = await call(env, 'POST', '/api/factory/known', { headers: auth, body: {} });
  assert.deepEqual(r.body, { used: [], rejected: [] });
}

// ---- the download chain's state, and the open status page ----
{
  const t = Date.now();
  let r = await call(env, 'POST', '/api/factory/status', { headers: auth, body: { rows: [{ name: 'dl:pot', until: t + 6 * 3600e3, failed: t, err: 'Sign in to confirm you are not a bot' }, { name: 'dl:cookies', until: 0, ok: t }] } });
  assert.equal(r.status, 200);
  assert.equal(r.body.saved, 2);
  r = await call(env, 'GET', '/api/factory/status');
  assert.ok(r.body.chain['dl:pot'].resting.startsWith('until '));
  assert.equal(r.body.chain['dl:pot'].until, t + 6 * 3600e3);
  assert.match(r.body.chain['dl:pot'].err, /not a bot/);
  assert.equal(r.body.chain['dl:cookies'].resting, false);
  assert.deepEqual(r.body.scenes, { ready: { 2: 2 } });
  assert.equal(r.body.rejects, 3, "one, then two at once");
  assert.ok(!JSON.stringify(r.body).includes(sceneId), 'no scene ids on the open page');

  await call(env, 'POST', '/api/factory/status', { headers: auth, body: { rows: [{ name: 'dl:pot', until: 0, ok: t + 1 }] } });
  r = await call(env, 'GET', '/api/factory/status');
  assert.equal(r.body.chain['dl:pot'].resting, false);
  assert.match(r.body.chain['dl:pot'].err, /not a bot/, 'the last error stays visible after a success');
  assert.ok(r.body.chain['dl:pot'].lastOk);
  r = await call(env, 'POST', '/api/factory/status', { headers: auth, body: { rows: [{ name: 'DROP TABLE' }] } });
  assert.equal(r.status, 400);
}

// ---- AI chain status ----
{
  const r = await call(env, 'GET', '/api/ai');
  assert.equal(r.status, 200);
  assert.equal(r.body.services[0].name, 'cloudflare');
  assert.equal(r.body.services[0].ready, true);
  assert.equal((await call(env, 'POST', '/api/ai', { body: { test: 'nope' } })).status, 400);
  const t = await call(env, 'POST', '/api/ai', { body: { test: 'cloudflare' } });
  assert.equal(t.body.ok, true);
}

console.log('All API tests passed.');

await import('./player-test.mjs');
