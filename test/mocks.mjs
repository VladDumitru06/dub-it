// In-memory stand-ins for the Cloudflare bindings and the AI services, so the API can be tested in plain Node
// with no network.

// D1: only knows the exact SQL the API uses (whitespace aside). Add each new query here, so a typo fails the test.
export function mockD1({ broken = false } = {}) {
  const scenes = new Map();
  const rejects = new Map();
  const factory = new Map();
  const ai = new Map();
  const exec = (sql, a) => {
    if (broken) throw new Error('D1 is down');
    sql = sql.replace(/\s+/g, ' ').trim();
    if (sql === 'SELECT 1 AS ok') return { results: [{ ok: 1 }] };
    if (sql.startsWith('CREATE')) return { results: [], meta: { changes: 0 } };

    // scenes
    if (sql === 'SELECT id, source, video_id, start, "end", n, lang, title, data, status FROM scenes WHERE id = ?') {
      const r = scenes.get(a[0]);
      return { results: r ? [{ id: r.id, source: r.source, video_id: r.video_id, start: r.start, end: r.end, n: r.n, lang: r.lang, title: r.title, data: r.data, status: r.status }] : [] };
    }
    if (sql === `SELECT id, start, "end", data FROM scenes WHERE video_id = ? AND status != 'off'`) {
      return { results: [...scenes.values()].filter((r) => r.video_id === a[0] && r.status !== 'off').map((r) => ({ id: r.id, start: r.start, end: r.end, data: r.data })) };
    }
    if (sql === 'INSERT INTO scenes (id, source, video_id, start, "end", n, lang, title, data, status, plays, reports, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)') {
      if (scenes.has(a[0])) throw new Error('UNIQUE constraint failed: scenes.id');
      const [id, source, video_id, start, end, n, lang, title, data, status, created] = a;
      scenes.set(id, { id, source, video_id, start, end, n, lang, title, data, status, plays: 0, reports: 0, created });
      return { meta: { changes: 1 } };
    }
    if (sql === `SELECT DISTINCT video_id FROM scenes WHERE status != 'off' AND video_id IN (SELECT value FROM json_each(?))`) {
      const ids = JSON.parse(a[0]);
      return { results: [...new Set([...scenes.values()].filter((r) => r.status !== 'off').map((r) => r.video_id))].filter((v) => ids.includes(v)).map((video_id) => ({ video_id })) };
    }
    if (sql === `SELECT id, n FROM scenes WHERE status = 'ready' AND n >= ?`) {
      return { results: [...scenes.values()].filter((r) => r.status === 'ready' && r.n >= a[0]).map(({ id, n }) => ({ id, n })) };
    }
    if (sql === `SELECT id, lang, title, data FROM scenes WHERE status = 'ai' ORDER BY created LIMIT ?`) {
      return { results: [...scenes.values()].filter((r) => r.status === 'ai').sort((x, y) => x.created - y.created).slice(0, a[0]).map(({ id, lang, title, data }) => ({ id, lang, title, data })) };
    }
    if (sql === 'UPDATE scenes SET title = ?, data = ?, status = ? WHERE id = ? AND status = ?') {
      const r = scenes.get(a[3]);
      if (r && r.status === a[4]) Object.assign(r, { title: a[0], data: a[1], status: a[2] });
      return { meta: { changes: r ? 1 : 0 } };
    }
    if (sql === `SELECT COUNT(*) AS c FROM scenes WHERE status = 'ai'`) {
      return { results: [{ c: [...scenes.values()].filter((r) => r.status === 'ai').length }] };
    }
    if (sql === 'SELECT n, status, COUNT(*) AS c FROM scenes GROUP BY n, status') {
      const g = new Map();
      for (const r of scenes.values()) { const k = r.n + '|' + r.status; g.set(k, (g.get(k) || 0) + 1); }
      return { results: [...g].map(([k, c]) => ({ n: Number(k.split('|')[0]), status: k.split('|')[1], c })) };
    }

    // rejects
    if (sql === 'SELECT video_id FROM rejects WHERE video_id IN (SELECT value FROM json_each(?))') {
      const ids = JSON.parse(a[0]);
      return { results: [...rejects.keys()].filter((v) => ids.includes(v)).map((video_id) => ({ video_id })) };
    }
    if (sql === 'INSERT INTO rejects (video_id, reason, created) VALUES (?, ?, ?) ON CONFLICT(video_id) DO UPDATE SET reason = excluded.reason, created = excluded.created') {
      rejects.set(a[0], { video_id: a[0], reason: a[1], created: a[2] });
      return { meta: { changes: 1 } };
    }
    if (sql === 'SELECT COUNT(*) AS c FROM rejects') return { results: [{ c: rejects.size }] };

    // factory (download chain state)
    if (sql === 'SELECT name, until, ok, failed, err, updated FROM factory') return { results: [...factory.values()].map((x) => ({ ...x })) };
    if (sql === 'INSERT INTO factory (name, until, ok, failed, err, updated) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET until = excluded.until, ok = COALESCE(excluded.ok, factory.ok), failed = COALESCE(excluded.failed, factory.failed), err = COALESCE(excluded.err, factory.err), updated = excluded.updated') {
      const [name, until, ok, failed, err, updated] = a;
      const cur = factory.get(name) || {};
      factory.set(name, { name, until, ok: ok ?? cur.ok ?? null, failed: failed ?? cur.failed ?? null, err: err ?? cur.err ?? null, updated });
      return { meta: { changes: 1 } };
    }

    // ai (lib/ai.js, copied from Impostor)
    if (sql === 'SELECT name, until, ok, failed, err FROM ai') return { results: [...ai.values()].map((x) => ({ ...x })) };
    if (sql.startsWith('INSERT INTO ai (name, until, failed, err)')) { ai.set(a[0], { ...(ai.get(a[0]) || {}), name: a[0], until: a[1], failed: a[2], err: a[3] }); return { meta: { changes: 1 } }; }
    if (sql.startsWith('INSERT INTO ai (name, until, ok)')) { ai.set(a[0], { ...(ai.get(a[0]) || {}), name: a[0], until: 0, ok: a[1] }); return { meta: { changes: 1 } }; }

    throw new Error('mockD1: unknown SQL: ' + sql);
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const stmt = (sql, args = []) => ({
    bind: (...b) => stmt(sql, b),
    first: async () => { await tick(); return exec(sql, args).results?.[0] ?? null; },
    all: async () => { await tick(); return exec(sql, args); },
    run: async () => { await tick(); return exec(sql, args); },
    _run: () => exec(sql, args),
  });
  return {
    prepare: (sql) => stmt(sql),
    batch: async (list) => { await tick(); return list.map((s) => s._run()); },
    _scenes: scenes, _rejects: rejects, _factory: factory, _ai: ai,
  };
}

// R2: a Map of key -> { body: ArrayBuffer, httpMetadata }.
export function mockR2({ broken = false } = {}) {
  const store = new Map();
  const check = () => { if (broken) throw new Error('R2 is down'); };
  const meta = (key, o) => ({ key, size: o.body.byteLength, httpEtag: `"${o.etag}"`, etag: o.etag, httpMetadata: o.httpMetadata });
  let etags = 0;
  return {
    store,
    async head(key) { check(); const o = store.get(key); return o ? meta(key, o) : null; },
    async get(key, opts = {}) {
      check();
      const o = store.get(key);
      if (!o) return null;
      let body = o.body;
      if (opts.range) {
        const { offset = 0, length = body.byteLength - offset } = opts.range;
        body = body.slice(offset, offset + length);
      }
      return { ...meta(key, o), body: new Blob([body]).stream(), arrayBuffer: async () => body };
    },
    async put(key, body, opts = {}) {
      check();
      const buf = body instanceof ArrayBuffer ? body : await new Response(body).arrayBuffer();
      store.set(key, { body: buf, httpMetadata: opts.httpMetadata, etag: 'e' + (++etags) });
    },
    async delete(key) { check(); store.delete(key); },
  };
}

// What the fake AIs answer: character names and a scene title as JSON, or numbered "RO" lines.
const FAKE_NAMES = ['Rick', 'Ilsa', 'Sam', 'Victor', 'Louis', 'Ugarte', 'Ferrari', 'Yvonne', 'Carl', 'Annina'];
export function fakeAnswer(system, user) {
  if (/re-dub movie scenes/.test(system)) {
    const n = Number(/Speakers: (\d+)/.exec(user)[1]);
    return 'Sure!\n```json\n' + JSON.stringify({ title: 'Casablanca (1942): At the airport', names: FAKE_NAMES.slice(0, n) }) + '\n```';
  }
  if (/Rate each one from 0 to 10/.test(system)) { // clip rating: sitcoms high, songs low, the rest middling
    return user.split('\n').map((l) => /^(\d+)\. (.*)$/.exec(l)).filter(Boolean)
      .map(([, n, t]) => `${n}. ${/song|trailer/i.test(t) ? 1 : /friends|office/i.test(t) ? '9/10' : 5}`).join('\n');
  }
  if (/into Romanian/.test(system)) {
    return user.split('\n').filter((l) => /^\d+\. /.test(l)).map((l) => l.replace(/^(\d+)\. \[[^\]]+\] (.*)$/, '$1. RO $2')).join('\n');
  }
  return 'ok';
}

// Stand-in for Workers AI. `fail` makes it throw, `junk` answers with something unusable (`junkRo`: only the
// translation); `calls` counts requests.
export function mockAI() {
  const ai = {
    calls: 0, fail: false, junk: false, junkRo: false, prompts: [],
    async run(model, input) {
      ai.calls++;
      if (ai.fail) throw new Error('AI down');
      const system = input.input[0].content;
      const user = input.input[1].content;
      ai.prompts.push({ system, user });
      const text = ai.junk || (ai.junkRo && /into Romanian/.test(system)) ? 'I cannot help with that.' : fakeAnswer(system, user);
      return { output: [{ type: 'message', content: [{ type: 'output_text', text }] }] };
    },
  };
  return ai;
}

// Stand-in for fetch, so the other AI services never reach the network. `down` → 503 everywhere.
export function mockFetch() {
  const net = { calls: {}, down: true };
  net.fetch = async (url, init) => {
    const name = ['groq', 'googleapis', 'openrouter', 'ovh', 'pollinations'].find((n) => String(url).includes(n)) || 'other';
    net.calls[name] = (net.calls[name] || 0) + 1;
    if (net.down) return new Response('down for maintenance', { status: 503 });
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: fakeAnswer(body.messages[0].content, body.messages[1].content) } }] }), { status: 200 });
  };
  return net;
}
