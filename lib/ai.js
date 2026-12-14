// The AI services that write the words, tried in this order. When one runs out of free use, or fails, the next one
// answers, and the one that ran out is skipped until its limit resets (the wait is kept in D1, table `ai`).
// All of them are free. A service with a key joins the chain only once its key is saved as a secret in the
// Cloudflare Pages project (Settings → Variables and Secrets); the last two need no key at all, but their limits
// count per server address, and Cloudflare's addresses are shared with many other sites, so they often say no.
// GET /api/ai shows what each one is doing (never the keys).

export const CF_MODEL = '@cf/openai/gpt-oss-120b';

export const PROVIDERS = [
  // 10,000 neurons a day, about 50 batches. Resets at 00:00 UTC.
  { name: 'cloudflare', label: 'Cloudflare Workers AI · gpt-oss-120b', timeout: 60000 },
  // 1,000 requests and 200,000 tokens a day. Same model as Cloudflare.
  { name: 'groq', label: 'Groq · gpt-oss-120b', key: 'GROQ_API_KEY', url: 'https://api.groq.com/openai/v1/chat/completions',
    model: (env) => env.GROQ_MODEL || 'openai/gpt-oss-120b', effort: true },
  // A few hundred requests a day on Flash-Lite. Good at Romanian.
  { name: 'gemini', label: 'Google Gemini', key: 'GEMINI_API_KEY', url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    model: (env) => env.GEMINI_MODEL || 'gemini-flash-lite-latest' },
  // 50 requests a day on the free models.
  { name: 'openrouter', label: 'OpenRouter · free models', key: 'OPENROUTER_API_KEY', url: 'https://openrouter.ai/api/v1/chat/completions',
    model: (env) => env.OPENROUTER_MODEL || 'google/gemma-4-31b-it:free' },
  // No key: 2 requests a minute for each server address.
  { name: 'ovh', label: 'OVHcloud AI Endpoints · gpt-oss-120b (no key)', url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
    model: () => 'gpt-oss-120b', effort: true },
  // No key: one reply every 45 seconds for each server address. With the optional secret POLLINATIONS_API_KEY
  // (free account at enter.pollinations.ai) it uses the account's free daily allowance instead.
  { name: 'pollinations', label: 'Pollinations', optionalKey: 'POLLINATIONS_API_KEY', model: () => 'openai',
    url: (env) => (env.POLLINATIONS_API_KEY ? 'https://gen.pollinations.ai/v1/chat/completions' : 'https://text.pollinations.ai/openai') },
];

const DAY = 86400000;
const nextUtcMidnight = (now) => Math.floor(now / DAY) * DAY + DAY;

export function aiText(res) {
  if (!res) return '';
  if (typeof res === 'string') return res;
  if (typeof res.response === 'string') return res.response;
  if (typeof res.output_text === 'string') return res.output_text;
  if (Array.isArray(res.output)) {
    const parts = [];
    for (const o of res.output) {
      if (o && o.type === 'message' && Array.isArray(o.content)) for (const c of o.content) if (c && typeof c.text === 'string') parts.push(c.text);
    }
    if (parts.length) return parts.join('\n');
  }
  if (res.choices && res.choices[0]) {
    const m = res.choices[0].message;
    if (m && typeof m.content === 'string') return m.content;
    if (typeof res.choices[0].text === 'string') return res.choices[0].text;
  }
  return '';
}

class AIError extends Error {
  constructor(status, message, retryAfter) { super(message); this.status = status; this.retryAfter = retryAfter; }
}

const ready = (p, env) => (p.name === 'cloudflare' ? !!env.AI : !p.key || !!env[p.key]);

function withTimeout(promise, ms) {
  let t;
  return Promise.race([promise, new Promise((_, no) => { t = setTimeout(() => no(new AIError(0, 'timed out after ' + ms / 1000 + ' s')), ms); })])
    .finally(() => clearTimeout(t));
}

async function callCloudflare(env, system, user, effort, p) {
  const res = await withTimeout(env.AI.run(CF_MODEL, {
    input: [{ role: 'system', content: system }, { role: 'user', content: user }],
    reasoning: { effort },
  }), p.timeout);
  return aiText(res);
}

// Every other service speaks the OpenAI chat-completions format.
async function callChat(env, system, user, effort, p) {
  const headers = { 'content-type': 'application/json', 'user-agent': 'impostor-party-game/1.0' };
  const key = env[p.key || p.optionalKey];
  if (key) headers.authorization = 'Bearer ' + key;
  const url = typeof p.url === 'function' ? p.url(env) : p.url;
  const body = { model: p.model(env), messages: [{ role: 'system', content: system }, { role: 'user', content: user }], max_tokens: 2500 };
  if (p.effort) body.reasoning_effort = effort;
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(p.timeout || 45000) });
  } catch (e) {
    throw new AIError(0, (e && e.name === 'TimeoutError' ? 'timed out' : 'no connection') + ': ' + ((e && e.message) || e));
  }
  const raw = await res.text();
  if (!res.ok) throw new AIError(res.status, `HTTP ${res.status}: ${raw.replace(/\s+/g, ' ').slice(0, 200)}`, res.headers.get('retry-after'));
  try { return aiText(JSON.parse(raw)); } catch (e) { throw new AIError(502, 'answer is not JSON: ' + raw.slice(0, 120)); }
}

// How long to leave a service alone after it fails.
export function restUntil(p, e, now, env = {}) {
  const msg = String((e && e.message) || e);
  if (p.name === 'cloudflare') return /4006|neuron|daily free allocation|quota/i.test(msg) ? nextUtcMidnight(now) : now + 2 * 60000;
  const status = (e && e.status) || 0;
  const after = Number(e && e.retryAfter);
  const hinted = /retry (?:after|in) (\d+) ?s/i.exec(msg); // "Retry after 28s"
  let rest;
  if (status === 429 || (status === 402 && hinted)) {
    const secs = after > 0 ? after : hinted ? Number(hinted[1]) : /day|daily|quota|RPD|TPD/i.test(msg) ? 3 * 3600 : 600;
    rest = Math.min(Math.max(secs, 20), 86400) * 1000;
  } else if (status === 401 || status === 403) rest = 6 * 3600000; // wrong key
  else if (status === 402) rest = 12 * 3600000; // free use is over
  else if (status === 400 || status === 404) rest = 3600000; // the model name or the request is wrong: see /api/ai
  else rest = 2 * 60000; // busy, down or slow
  // Without a key the limit is per server address, and the next request may leave from another one.
  if (!env[p.key || p.optionalKey]) rest = Math.min(rest, 5 * 60000);
  return now + rest;
}

async function readState(env) {
  try {
    const r = await env.DB.prepare('SELECT name, until, ok, failed, err FROM ai').all();
    return Object.fromEntries((r.results || []).map((x) => [x.name, x]));
  } catch (e) { return {}; }
}
const noteFail = (env, name, until, err) => env.DB.prepare('INSERT INTO ai (name, until, failed, err) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET until = excluded.until, failed = excluded.failed, err = excluded.err')
  .bind(name, until, Date.now(), String(err).slice(0, 300)).run().catch(() => {});
const noteOk = (env, name) => env.DB.prepare('INSERT INTO ai (name, until, ok) VALUES (?, 0, ?) ON CONFLICT(name) DO UPDATE SET until = 0, ok = excluded.ok')
  .bind(name, Date.now()).run().catch(() => {});

// Asks the first service that is set up and not resting. `accept` turns the answer into what the caller needs,
// or returns nothing when the answer is no use, and then the next service is asked. `only` tries one service.
export async function ask(env, system, user, { effort = 'low', accept = (t) => (t.trim() ? t : null), only = null } = {}) {
  const state = await readState(env);
  const problems = [];
  for (const p of PROVIDERS) {
    if (only ? p.name !== only : (!ready(p, env) || (state[p.name] && state[p.name].until > Date.now()))) continue;
    if (!ready(p, env)) { problems.push(p.name + ': no key'); continue; }
    try {
      const text = await (p.name === 'cloudflare' ? callCloudflare : callChat)(env, system, user, effort, p);
      const value = accept(text || '');
      if (value) { await noteOk(env, p.name); return { value, by: p.name, text }; }
      problems.push(p.name + ': unusable answer');
      await noteFail(env, p.name, 0, 'unusable answer: ' + String(text || '').slice(0, 150));
    } catch (e) {
      problems.push(p.name + ': ' + ((e && e.message) || e));
      await noteFail(env, p.name, restUntil(p, e, Date.now(), env), (e && e.message) || e);
    }
  }
  throw new Error('No AI service answered. ' + problems.join(' · ').slice(0, 600));
}

// For GET /api/ai: which services are set up, which are resting and why (keys are never shown).
export async function status(env) {
  const state = await readState(env);
  const now = Date.now();
  return PROVIDERS.map((p) => {
    const s = state[p.name] || {};
    return {
      name: p.name, label: p.label, ready: ready(p, env),
      needs: p.key && !ready(p, env) ? `secret ${p.key}` : undefined,
      key: p.optionalKey ? (env[p.optionalKey] ? 'set' : `optional secret ${p.optionalKey}`) : undefined,
      resting: s.until > now ? `until ${new Date(s.until).toISOString()}` : false,
      lastOk: s.ok ? new Date(s.ok).toISOString() : null,
      // Only the code ("HTTP 429", "4006"): the full text can name accounts and limits.
      lastError: s.err ? `${new Date(s.failed || 0).toISOString()} ${String(s.err).split(/[:\n{]/)[0].trim().slice(0, 40)}` : null,
    };
  });
}

export const AI_SCHEMA = 'CREATE TABLE IF NOT EXISTS ai (name TEXT PRIMARY KEY, until INTEGER NOT NULL DEFAULT 0, ok INTEGER, failed INTEGER, err TEXT)';
