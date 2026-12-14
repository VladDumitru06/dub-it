// Rooms and the game itself (lib/rooms.js, lib/emotions.js) against in-memory D1 and R2. Run by test/api-test.mjs.
import assert from 'node:assert/strict';
import { mockD1, mockR2 } from './mocks.mjs';
import { handle } from '../lib/api.js';
import { EMOTIONS, dealEmotions, choicesFor, emotionById } from '../lib/emotions.js';
import { MAX_PLAYERS, castPlayers, lineOwners } from '../lib/rooms.js';

const ctx = { waitUntil: () => {} };
const newEnv = () => ({ DB: mockD1(), MEDIA: mockR2() });
async function call(env, method, path, body) {
  const init = { method, headers: {} };
  if (body instanceof ArrayBuffer) init.body = body;
  else if (body !== undefined) { init.body = JSON.stringify(body); init.headers['content-type'] = 'application/json'; }
  const r = await handle(new Request('http://x' + path, init), env, ctx);
  const type = r.headers.get('content-type') || '';
  const out = { status: r.status, headers: r.headers };
  if (type.includes('json')) out.body = await r.json();
  else out.bytes = await r.arrayBuffer();
  return out;
}
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };

// A scene with `roles` speaking parts (each with 2 lines) and one extra with a single short line.
let sceneNo = 0;
function addScene(env, roles, status = 'ready') {
  const id = (++sceneNo).toString(16).padStart(10, 'a');
  const chars = [];
  const lines = [];
  for (let c = 0; c < roles; c++) chars.push({ name: 'Char' + c, color: '#fff', role: true });
  chars.push({ name: 'Extra', color: '#888', role: false });
  let t = 1;
  for (let k = 0; k < 2; k++) for (let c = 0; c < roles; c++) { lines.push({ c, t0: t, t1: t + 1.5, text: `line ${c}.${k}`, gain: 0.2 }); t += 2; }
  lines.push({ c: roles, t0: t, t1: t + 0.5, text: 'hey', gain: 0.2 });
  env.DB._scenes.set(id, {
    id, source: 'yt', video_id: 'abcdefghijk', start: 10, end: 10 + t + 2, n: roles, lang: 'en', title: `Scene ${sceneNo}`,
    data: JSON.stringify({ chars, lines, duration: t + 2 }), status, plays: 0, reports: 0, created: sceneNo,
  });
  return id;
}
// A tiny valid WAV (44-byte header + `samples` 16-bit samples).
function wav(samples = 100, extra = 0) {
  const buf = new ArrayBuffer(44 + samples * 2 + extra);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + samples * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 32000, true);
  v.setUint32(28, 64000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, samples * 2, true);
  return buf;
}
const secretsOf = (env, code) => JSON.parse(env.DB._rooms.get(code).state).secrets;
// Nothing secret may ever be in what phones get: no tokens, no emotions or guesses before the reveal.
function noSecrets(env, code, body) {
  const s = JSON.stringify(body.state);
  assert.ok(!s.includes('"secrets"'), 'no secrets object');
  const sec = secretsOf(env, code);
  for (const t of Object.values(sec.players)) assert.ok(!s.includes(t), 'no token in the public state');
  if (sec.round && body.state.phase !== 'reveal') {
    for (const e of Object.values(sec.round.emotions)) assert.ok(!s.includes(`"${e}"`) || body.state.phase === 'premiere', 'no emotion before the premiere');
  }
}

async function room(env, names) {
  const host = ok(await call(env, 'POST', '/api/create', { name: names[0] }));
  const ps = [{ name: names[0], playerId: host.playerId, token: host.token }];
  for (const n of names.slice(1)) {
    const j = ok(await call(env, 'POST', '/api/join', { code: host.code, name: n }));
    ps.push({ name: n, playerId: j.playerId, token: j.token });
  }
  return { code: host.code, ps };
}
const act = (env, code, p, type, extra = {}) => call(env, 'POST', '/api/action', { code, playerId: p.playerId, token: p.token, type, ...extra });
const state = async (env, code, p) => ok(await call(env, 'GET', `/api/state?code=${code}&v=-1&pid=${p.playerId}&token=${p.token}`));
const put = (env, code, p, round, line, shift, body = wav()) =>
  call(env, 'PUT', `/api/rec?code=${code}&pid=${p.playerId}&token=${p.token}&round=${round}&line=${line}&shift=${shift}`, body);
const myLines = (st, p) => st.round.owner.flatMap((o, i) => (o === p.playerId ? [i] : []));
async function recordAll(env, code, p) {
  const s = await state(env, code, p);
  for (const i of myLines(s.state, p)) ok(await put(env, code, p, s.state.round.no, i, 0.1));
  return s;
}

// ---- emotions ----
{
  const groups = (ids) => ids.map((id) => EMOTIONS.find((e) => e.id === id).group || id);
  for (let k = 0; k < 50; k++) {
    const pids = Array.from({ length: MAX_PLAYERS }, (_, i) => 'p' + i);
    const d = dealEmotions(pids);
    assert.equal(Object.keys(d).length, MAX_PLAYERS);
    assert.equal(new Set(groups(Object.values(d))).size, MAX_PLAYERS, 'no two players get the same or a too-close emotion');
    const real = Object.values(d)[0];
    const c = choicesFor(real);
    assert.equal(c.length, 4);
    assert.ok(c.includes(real), 'the real emotion is one of the 4');
    assert.equal(new Set(groups(c)).size, 4, 'no two choices are too close');
  }
  assert.deepEqual(emotionById('furie'), { id: 'furie', name: 'Furie', emoji: '😠' });
  assert.equal(emotionById('nope'), null);
}

// ---- create, join, rejoin, names ----
{
  const env = newEnv();
  assert.equal((await call(env, 'POST', '/api/create', {})).status, 400, 'a name is needed');
  const { code, ps } = await room(env, ['Ana', 'ana', 'Bob']);
  const s = await state(env, code, ps[0]);
  assert.equal(s.state.phase, 'lobby');
  assert.deepEqual(s.state.players.map((p) => p.name), ['Ana', 'ana 2', 'Bob'], 'same names get a number');
  assert.equal(s.state.hostId, ps[0].playerId);
  noSecrets(env, code, s);
  const again = ok(await call(env, 'POST', '/api/join', { code, playerId: ps[2].playerId, token: ps[2].token }));
  assert.equal(again.playerId, ps[2].playerId, 'rejoin keeps the player');
  assert.equal(again.state.players.length, 3);
  assert.equal((await call(env, 'POST', '/api/join', { code: 'ZZZZ', name: 'X' })).status, 404);
  for (let i = 3; i < MAX_PLAYERS; i++) ok(await call(env, 'POST', '/api/join', { code, name: 'P' + i }));
  assert.equal((await call(env, 'POST', '/api/join', { code, name: 'Late' })).status, 400, 'the room is full');
}

// ---- a whole round with 3 players ----
{
  const env = newEnv();
  const s3a = addScene(env, 3);
  const s3b = addScene(env, 4);
  addScene(env, 2);
  addScene(env, 3, 'ai');
  const fit = ok(await call(env, 'GET', '/api/scenes/fit'));
  assert.deepEqual(fit.fit, { 2: 3, 3: 2, 4: 1, 5: 0, 6: 0, 7: 0, 8: 0, 9: 0, 10: 0 });
  assert.deepEqual(fit.shared, { 2: 3, 3: 3, 4: 3, 5: 2, 6: 2, 7: 1, 8: 1, 9: 0, 10: 0 }, 'sharing: scenes with n >= k/2');

  const { code, ps } = await room(env, ['Ana', 'Bob', 'Cris']);
  const [ana, bob, cris] = ps;
  assert.equal((await act(env, code, bob, 'start')).status, 403, 'only the host starts');
  let r = ok(await act(env, code, ana, 'start'));
  assert.equal(r.state.phase, 'cast');
  const round = r.state.round.no;
  assert.equal(round, 1);
  const first = r.state.round.sceneId;
  assert.ok([s3a, s3b].includes(first), 'a scene with at least 3 roles');
  assert.equal(env.DB._scenes.get(first).plays, 1);
  assert.deepEqual(Object.keys(r.state.round.cast).sort(), ps.map((p) => p.playerId).sort());
  assert.equal(new Set(Object.values(r.state.round.cast)).size, 3, 'different roles');
  assert.ok(r.me.emotion && r.me.emotion.name, 'the host sees their own emotion');
  noSecrets(env, code, r);
  const v = r.version;
  r = ok(await act(env, code, ana, 'start'));
  assert.equal(r.version, v, 'a second Start press changes nothing');

  // Another scene, then shuffled roles
  r = ok(await act(env, code, ana, 'reroll', { round }));
  assert.equal(r.state.round.no, 2);
  assert.notEqual(r.state.round.sceneId, first, 'another scene, not the one just seen');
  const round2 = r.state.round.no;
  assert.equal((await act(env, code, bob, 'shuffle', { round: round2 })).status, 403);
  r = ok(await act(env, code, ana, 'shuffle', { round: round2 }));
  assert.equal(new Set(Object.values(r.state.round.cast)).size, 3);
  r = ok(await act(env, code, ana, 'shuffle', { round: 1 }));
  assert.equal(r.state.round.no, round2, 'an old round number does nothing');
  r = ok(await act(env, code, ana, 'go', { round: round2 }));
  assert.equal(r.state.phase, 'record');

  // Each phone sees only its own emotion
  const sa = await state(env, code, ana);
  const sb = await state(env, code, bob);
  const sc = await state(env, code, cris);
  const emo = secretsOf(env, code).round.emotions;
  assert.equal(sa.me.emotion.id, emo[ana.playerId]);
  assert.equal(sb.me.emotion.id, emo[bob.playerId]);
  assert.equal(new Set(Object.values(emo)).size, 3);
  noSecrets(env, code, sa);

  // Takes: permissions
  const aLines = myLines(sa.state, ana);
  const bLines = myLines(sb.state, bob);
  assert.equal((await put(env, code, { ...ana, token: 'nope' }, round2, aLines[0], 0)).status, 403);
  assert.equal((await put(env, code, ana, round2, bLines[0], 0)).status, 400, "someone else's line");
  assert.equal((await put(env, code, ana, round2, 999, 0)).status, 400, 'no such line');
  assert.equal((await put(env, code, ana, 1, aLines[0], 0)).status, 409, 'an old round');
  assert.equal((await put(env, code, ana, round2, aLines[0], 0, new TextEncoder().encode('hello there, not a wav file at all, no no no').buffer)).status, 400);
  assert.equal((await put(env, code, ana, round2, aLines[0], 0, wav(10, 1024 * 1024))).status, 413);
  r = ok(await put(env, code, ana, round2, aLines[0], 5));
  const t0 = r.state.round.takes[ana.playerId][aLines[0]];
  assert.equal(t0.s, 0.6, 'the shift is kept within ±0.6 s');
  assert.match(t0.k, /^[0-9a-f]{8}$/);
  assert.ok(env.MEDIA.store.has(`rec/${code}/${round2}/${ana.playerId}/${aLines[0]}-${t0.k}.wav`));
  const getUrl = (p, of, line, k) => `/api/rec?code=${code}&pid=${p.playerId}&token=${p.token}&round=${round2}&of=${of.playerId}&line=${line}&k=${k}`;
  let g = await call(env, 'GET', getUrl(ana, ana, aLines[0], t0.k));
  assert.equal(g.status, 200, 'your own take, any time');
  assert.equal(g.bytes.byteLength, wav().byteLength);
  assert.equal(g.headers.get('content-type'), 'audio/wav');
  assert.equal((await call(env, 'GET', getUrl(bob, ana, aLines[0], t0.k))).status, 403, "others' takes wait for the premiere");

  // Submit needs every line
  assert.equal((await act(env, code, ana, 'submit', { round: round2 })).status, 400);
  await recordAll(env, code, ana);
  ok(await act(env, code, ana, 'submit', { round: round2 }));
  assert.equal((await put(env, code, ana, round2, aLines[0], 0)).status, 409, 'no takes after submitting');
  r = ok(await act(env, code, ana, 'unsubmit', { round: round2 }));
  assert.deepEqual(r.state.round.submitted, []);
  ok(await put(env, code, ana, round2, aLines[0], -0.2));
  ok(await act(env, code, ana, 'submit', { round: round2 }));
  r = ok(await act(env, code, ana, 'submit', { round: round2 }));
  assert.deepEqual(r.state.round.submitted, [ana.playerId], 'a double press counts once');
  ok(await act(env, code, cris, 'watched', { round: round2 }));
  await recordAll(env, code, bob);
  ok(await act(env, code, bob, 'submit', { round: round2 }));
  await recordAll(env, code, cris);
  assert.equal((await act(env, code, bob, 'guess', { round: round2, actor: ana.playerId, emotion: emo[ana.playerId] })).status, 200, 'guessing before the premiere does nothing');
  r = ok(await act(env, code, cris, 'submit', { round: round2 }));

  // Everyone submitted: the premiere, with 4 choices per actor
  assert.equal(r.state.phase, 'premiere');
  assert.deepEqual(r.state.round.actors.sort(), ps.map((p) => p.playerId).sort());
  for (const p of ps) {
    const c = r.state.round.choices[p.playerId];
    assert.equal(c.length, 4);
    assert.ok(c.some((e) => e.id === emo[p.playerId]));
  }
  const tb = r.state.round.takes[ana.playerId][aLines[0]];
  assert.equal((await call(env, 'GET', getUrl(bob, ana, aLines[0], tb.k))).status, 200, "others' takes play at the premiere");
  assert.equal(tb.s, -0.2, 'the redone take replaced the first');

  // Guesses. Right: Ana→Bob, Ana→Cris, Cris→Ana, Cris→Bob. Wrong: Bob→Ana, Bob→Cris.
  const wrong = (p) => r.state.round.choices[p.playerId].find((e) => e.id !== emo[p.playerId]).id;
  assert.equal((await act(env, code, ana, 'guess', { round: round2, actor: ana.playerId, emotion: emo[ana.playerId] })).status, 400, 'not your own');
  assert.equal((await act(env, code, ana, 'guess', { round: round2, actor: bob.playerId, emotion: 'x' })).status, 400, 'one of the 4');
  ok(await act(env, code, ana, 'guess', { round: round2, actor: bob.playerId, emotion: wrong(bob) }));
  r = ok(await act(env, code, ana, 'guess', { round: round2, actor: bob.playerId, emotion: emo[bob.playerId] }));
  assert.deepEqual(r.me.guesses, { [bob.playerId]: emo[bob.playerId] }, 'a guess can be changed');
  assert.deepEqual(r.state.round.guessed[ana.playerId], [bob.playerId], 'others see only who guessed whom');
  noSecrets(env, code, r);
  ok(await act(env, code, ana, 'guess', { round: round2, actor: cris.playerId, emotion: emo[cris.playerId] }));
  ok(await act(env, code, bob, 'guess', { round: round2, actor: ana.playerId, emotion: wrong(ana) }));
  ok(await act(env, code, bob, 'guess', { round: round2, actor: cris.playerId, emotion: wrong(cris) }));
  ok(await act(env, code, cris, 'guess', { round: round2, actor: ana.playerId, emotion: emo[ana.playerId] }));
  r = ok(await act(env, code, cris, 'guess', { round: round2, actor: bob.playerId, emotion: emo[bob.playerId] }));

  // Everyone guessed: the reveal. Ana 2 + 1 = 3, Bob 0 + 2 = 2, Cris 2 + 1 = 3.
  assert.equal(r.state.phase, 'reveal');
  const score = Object.fromEntries(r.state.players.map((p) => [p.name, p.score]));
  assert.deepEqual(score, { Ana: 3, Bob: 2, Cris: 3 });
  assert.equal(r.state.round.result.emotions[bob.playerId].id, emo[bob.playerId]);
  assert.deepEqual(r.state.round.result.right[bob.playerId].sort(), [ana.playerId, cris.playerId].sort());
  assert.deepEqual(r.state.round.result.points[bob.playerId], 2);

  // Next scene: the room has seen both 3+ role scenes, so one comes back
  r = ok(await act(env, code, ana, 'next'));
  assert.equal(r.state.phase, 'cast');
  assert.equal(r.state.round.no, 3);
  assert.deepEqual(r.state.players.map((p) => p.score), [3, 2, 3], 'scores add up over the rounds');
  r = ok(await act(env, code, ana, 'lobby'));
  assert.equal(r.state.phase, 'lobby');
  r = ok(await act(env, code, ana, 'reset-scores'));
  assert.deepEqual(r.state.players.map((p) => p.score), [0, 0, 0]);
}

// ---- the picker never repeats while there are fresh scenes ----
{
  const env = newEnv();
  const ids = [addScene(env, 2), addScene(env, 2), addScene(env, 2), addScene(env, 2)];
  const { code, ps } = await room(env, ['Ana', 'Bob']);
  const seen = [];
  for (let k = 0; k < 4; k++) {
    const st = (await state(env, code, ps[0])).state;
    const r = st.phase === 'cast'
      ? ok(await act(env, code, ps[0], 'reroll', { round: st.round.no }))
      : ok(await act(env, code, ps[0], 'start'));
    seen.push(r.state.round.sceneId);
  }
  assert.deepEqual([...seen].sort(), [...ids].sort(), 'four scenes, four different ones');
}

// ---- no scene for that many players, even sharing (a 2-role scene takes 4) ----
{
  const env = newEnv();
  addScene(env, 2);
  const { code, ps } = await room(env, ['Ana', 'Bob', 'Cris', 'Dan', 'Eva']);
  const r = ok(await act(env, code, ps[0], 'start'));
  assert.equal(r.state.phase, 'lobby');
  assert.match(r.state.error.msg, /Nu sunt încă scene pentru 5 jucători/);
  assert.equal((await act(env, code, ps[0], 'start')).status, 200, 'and it can be tried again');
}
{
  const env = newEnv();
  addScene(env, 2);
  const { code, ps } = await room(env, ['Ana']);
  assert.equal((await act(env, code, ps[0], 'start')).status, 400, 'one player is not enough');
}

// ---- kicking someone mid-recording; forcing; leaving ----
{
  const env = newEnv();
  addScene(env, 3);
  const { code, ps } = await room(env, ['Ana', 'Bob', 'Cris']);
  const [ana, bob, cris] = ps;
  let r = ok(await act(env, code, ana, 'start'));
  const round = r.state.round.no;
  ok(await act(env, code, ana, 'go', { round }));
  assert.equal((await act(env, code, ana, 'force', { round })).status, 400, 'nobody has submitted yet');
  await recordAll(env, code, ana);
  ok(await act(env, code, ana, 'submit', { round }));
  await recordAll(env, code, cris);
  const crisChar = r.state.round.cast[cris.playerId];
  assert.equal((await act(env, code, bob, 'kick', { target: cris.playerId })).status, 403, 'only the host kicks');
  r = ok(await act(env, code, ana, 'kick', { target: cris.playerId }));
  assert.equal(r.state.players.length, 2);
  assert.ok(!(cris.playerId in r.state.round.cast), "Cris's character keeps its original voice");
  assert.ok(!Object.values(r.state.round.cast).includes(crisChar));
  assert.ok(!(cris.playerId in r.state.round.takes));
  assert.equal((await act(env, code, cris, 'watched', { round })).status, 403, 'a kicked player is out');
  assert.equal(r.state.phase, 'record');
  await recordAll(env, code, bob);
  r = ok(await act(env, code, bob, 'submit', { round }));
  assert.equal(r.state.phase, 'premiere', 'the two left submitted: premiere');
  assert.deepEqual(r.state.round.actors.sort(), [ana.playerId, bob.playerId].sort());

  // Bob leaves during the premiere: Ana has nobody left to guess, so the reveal comes at once
  r = ok(await act(env, code, bob, 'leave'));
  assert.equal(r.state.phase, 'reveal');
  assert.equal(r.state.hostId, ana.playerId);
}
{
  const env = newEnv();
  addScene(env, 3);
  const { code, ps } = await room(env, ['Ana', 'Bob', 'Cris']);
  const [ana, bob, cris] = ps;
  let r = ok(await act(env, code, ana, 'start'));
  const round = r.state.round.no;
  ok(await act(env, code, ana, 'go', { round }));
  await recordAll(env, code, bob);
  ok(await act(env, code, bob, 'submit', { round }));
  r = ok(await act(env, code, ana, 'force', { round }));
  assert.equal(r.state.phase, 'premiere', 'the host goes on without the missing players');
  assert.deepEqual(r.state.round.actors, [bob.playerId], 'only Bob acted');
  assert.deepEqual(Object.keys(r.state.round.choices), [bob.playerId]);
  ok(await act(env, code, ana, 'guess', { round, actor: bob.playerId, emotion: r.state.round.choices[bob.playerId][0].id }));
  r = ok(await act(env, code, ana, 'force', { round }));
  assert.equal(r.state.phase, 'reveal', 'the host can reveal before everyone guessed');
  assert.ok(r.state.round.result);
  // The host leaves: the next player becomes host
  r = ok(await act(env, code, ana, 'leave'));
  assert.equal(r.state.hostId, bob.playerId);
  assert.equal((await act(env, code, cris, 'host', { target: bob.playerId })).status, 403);
}

// ---- a scene YouTube won't play: broken, and the room gets another ----
{
  const env = newEnv();
  const a = addScene(env, 2);
  const b = addScene(env, 2);
  const { code, ps } = await room(env, ['Ana', 'Bob']);
  let r = ok(await act(env, code, ps[0], 'start'));
  const bad = r.state.round.sceneId;
  r = ok(await act(env, code, ps[1], 'report', { round: r.state.round.no, error: 5 }));
  assert.equal(env.DB._scenes.get(bad).status, 'ready', 'error 5 is about the phone, not the video');
  r = ok(await act(env, code, ps[1], 'report', { round: r.state.round.no, error: 150 }));
  assert.equal(env.DB._scenes.get(bad).status, 'broken');
  assert.equal(r.state.phase, 'cast');
  assert.equal(r.state.round.sceneId, bad === a ? b : a, 'the room moved on to the other scene');
}

// ---- shared characters: casting and who says which line ----
{
  const seq = (k) => { let i = 0; return () => ((i++ * 0.37) % 1); };
  // lines: char 0 ×3, char 1 ×2, char 2 ×1 (a role by its 3 s), char 3 (not a role) ×1
  const lineChar = [0, 1, 0, 2, 1, 0, 3];
  const players = ['a', 'b', 'c', 'd', 'e'];
  for (let k = 0; k < 20; k++) {
    const cast = castPlayers(players, [0, 1, 2], lineChar, seq(k + 1));
    assert.equal(Object.keys(cast).length, 5, 'everyone gets a character');
    const per = {};
    for (const c of Object.values(cast)) per[c] = (per[c] || 0) + 1;
    assert.deepEqual(per, { 0: 2, 1: 2, 2: 1 }, 'every role played; doubles go to the roles with 2+ lines, most lines first');
    const own = lineOwners(lineChar, cast);
    assert.equal(own[6], null, 'a non-role keeps the original voice');
    for (const p of players) assert.ok(own.includes(p), 'everyone has a line');
    const zero = [0, 2, 5].map((i) => own[i]);
    assert.notEqual(zero[0], zero[1], 'a shared character\'s lines alternate');
    assert.equal(zero[0], zero[2]);
  }
  const solo = castPlayers(['a', 'b'], [0, 1, 2], lineChar);
  assert.equal(new Set(Object.values(solo)).size, 2, 'no sharing when there are roles enough');
  assert.deepEqual(lineOwners([0, 1, 0], { a: 0 }), ['a', null, 'a']);
}

// ---- 10 players on a 5-role scene ----
{
  const env = newEnv();
  addScene(env, 2); // room for 4 only: never picked for 10
  const five = addScene(env, 5);
  const names = Array.from({ length: 10 }, (_, i) => 'P' + i);
  const { code, ps } = await room(env, names);
  let r = ok(await act(env, code, ps[0], 'start'));
  assert.equal(r.state.round.sceneId, five, 'the only scene with room for 10 when sharing');
  const round = r.state.round.no;
  const per = {};
  for (const c of Object.values(r.state.round.cast)) per[c] = (per[c] || 0) + 1;
  assert.deepEqual(Object.values(per), [2, 2, 2, 2, 2], 'two players on each character');
  const own = r.state.round.owner;
  for (const p of ps) assert.equal(myLines(r.state, p).length, 1, 'each player says one of the two lines');
  assert.equal(own[own.length - 1], null, 'the extra keeps the original voice');
  noSecrets(env, code, r);
  ok(await act(env, code, ps[0], 'go', { round }));
  // Your partner's line is not yours
  const p0 = myLines(r.state, ps[0])[0];
  const mate = ps.find((p) => p !== ps[0] && r.state.round.cast[p.playerId] === r.state.round.cast[ps[0].playerId]);
  assert.equal((await put(env, code, ps[0], round, myLines(r.state, mate)[0], 0)).status, 400, "a partner's line");
  ok(await put(env, code, ps[0], round, p0, 0));
  ok(await act(env, code, ps[0], 'submit', { round }));
  // The partner leaves: their line goes back to the original voice
  r = ok(await act(env, code, ps[0], 'kick', { target: mate.playerId }));
  assert.equal(r.state.round.owner.filter((o) => o === mate.playerId).length, 0);
  assert.equal(r.state.round.owner.filter((o) => o === null).length, 2, 'the extra and the line of the one who left');
  for (const p of ps.slice(1)) if (p !== mate) { await recordAll(env, code, p); ok(await act(env, code, p, 'submit', { round })); }
  r = await state(env, code, ps[1]);
  assert.equal(r.state.phase, 'premiere');
  assert.equal(r.state.round.actors.length, 9);
}

// ---- sharing only when no scene has a role for everyone ----
{
  const env = newEnv();
  addScene(env, 2);
  const three = addScene(env, 3);
  const { code, ps } = await room(env, ['Ana', 'Bob', 'Cris']);
  const r = ok(await act(env, code, ps[0], 'start'));
  assert.equal(r.state.round.sceneId, three);
  assert.equal(new Set(Object.values(r.state.round.cast)).size, 3, 'one character each');
  const env2 = newEnv();
  const two = addScene(env2, 2);
  const x = await room(env2, ['Ana', 'Bob', 'Cris']);
  const r2 = ok(await act(env2, x.code, x.ps[0], 'start'));
  assert.equal(r2.state.round.sceneId, two, 'no 3-role scene: 3 players share a 2-role one');
  assert.equal(new Set(Object.values(r2.state.round.cast)).size, 2);
}

console.log('All room tests passed.');
