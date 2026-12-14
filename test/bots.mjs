// Bots for trying the game alone: node test/bots.mjs CODE [count] [site]
// They join the room, and each round they record pretend takes for their lines (a noise burst where the line is),
// submit, and guess the others' emotions at random. Stop with Ctrl+C.
import { encodeWav, fakeTake, normalize, OUT_RATE } from '../public/rec.js';
import { TAKE_LEAD, TAKE_TAIL } from '../public/scene-player.js';

const [code, count = '2', site = 'https://dub-it.pages.dev'] = process.argv.slice(2);
if (!/^[A-Za-z]{4}$/.test(code || '')) { console.log('usage: node test/bots.mjs CODE [count] [site]'); process.exit(1); }
const NAMES = ['Robo', 'Bip', 'Zorro', 'Tudor', 'Mimi', 'Gigel', 'Lulu'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, body, method = body === undefined ? 'GET' : 'POST') {
  const r = await fetch(site + path, method === 'GET' ? {} : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${r.status} ${j.error || ''}`);
  return j;
}
const scenes = new Map();
const scene = (id) => { if (!scenes.has(id)) scenes.set(id, api('/api/scenes/' + id)); return scenes.get(id); };

async function bot(name) {
  const me = await api('/api/join', { code: code.toUpperCase(), name });
  const { playerId: pid, token } = me;
  const say = (...a) => console.log(`[${name}]`, ...a);
  say('joined', code.toUpperCase());
  const act = (type, extra) => api('/api/action', { code: code.toUpperCase(), playerId: pid, token, type, ...extra });
  let v = -1;
  const done = new Set();
  for (;;) {
    let j;
    try { j = await api(`/api/state?code=${code.toUpperCase()}&v=${v}&pid=${pid}&token=${token}`); } catch (e) {
      if (/^404/.test(e.message)) { say('the room is gone'); return; }
      await sleep(2000);
      continue;
    }
    v = j.version;
    const st = j.state;
    const r = st.round;
    if (!st.players.some((p) => p.id === pid)) { say('kicked'); return; }
    if (!r || !j.me || !j.me.inRound) continue;
    const key = (k) => `${r.no}:${k}`;
    try {
      if (st.phase === 'record' && !r.submitted.includes(pid) && !done.has(key('rec'))) {
        done.add(key('rec'));
        const sc = await scene(r.sceneId);
        const mine = r.lineChar.flatMap((c, i) => (c === j.me.char ? [i] : []));
        say(`round ${r.no}: ${sc.chars[j.me.char].name}, ${j.me.emotion.name}, ${mine.length} lines`);
        await act('watched', { round: r.no });
        for (const i of mine) {
          const l = sc.lines[i];
          const secs = Math.min(15, l.t1 - l.t0 + TAKE_LEAD + TAKE_TAIL);
          const wav = encodeWav(normalize(fakeTake(secs, l.t1 - l.t0)), OUT_RATE);
          const q = new URLSearchParams({ code: code.toUpperCase(), pid, token, round: String(r.no), line: String(i), shift: '-0.15' });
          const res = await fetch(`${site}/api/rec?${q}`, { method: 'PUT', headers: { 'content-type': 'audio/wav' }, body: wav });
          if (!res.ok) say('upload failed', i, res.status, (await res.json().catch(() => ({}))).error);
          await sleep(300);
        }
        await act('submit', { round: r.no });
        say('submitted');
      }
      if (st.phase === 'premiere') {
        const mineG = j.me.guesses || {};
        for (const a of r.actors) {
          if (a === pid || mineG[a]) continue;
          const c = r.choices[a];
          const pick = c[Math.floor(Math.random() * c.length)];
          await sleep(500);
          await act('guess', { round: r.no, actor: a, emotion: pick.id });
          say('guessed', st.players.find((p) => p.id === a)?.name, '→', pick.name);
        }
      }
      if (st.phase === 'reveal' && !done.has(key('rev'))) {
        done.add(key('rev'));
        say('reveal: score', st.players.find((p) => p.id === pid).score);
      }
    } catch (e) { say('error', e.message); }
  }
}

const n = Math.max(1, Math.min(7, Number(count) || 2));
await Promise.all(Array.from({ length: n }, (_, i) => bot(NAMES[i] + (n > NAMES.length ? i : ''))));
