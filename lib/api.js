// Dub It: the API behind the game (Cloudflare Pages Function, D1 database bound as `DB`, R2 bucket as `MEDIA`,
// Workers AI as `AI`). Routes: PLAN.md section 7.
import { HttpError, json } from './util.js';
import { AI_SCHEMA, PROVIDERS, ask, status as aiStatus } from './ai.js';
import { SCENES_SCHEMA, getScene, media, randomScene, sceneFit } from './scenes.js';
import { factory, needKey } from './factory-api.js';
import { ROOMS_SCHEMA, rooms } from './rooms.js';

export { HttpError };
export const VERSION = '0.3.0';

// Can we read from D1 and R2? Each check reports true/false, so a broken binding doesn't hide the other one.
async function health(env) {
  let db = false;
  let r2 = false;
  try {
    const row = await env.DB.prepare('SELECT 1 AS ok').first();
    db = row?.ok === 1;
  } catch { db = false; }
  try {
    await env.MEDIA.head('health-check'); // null when missing, which is fine: the bucket answered
    r2 = true;
  } catch { r2 = false; }
  return { ok: db && r2, db, r2, version: VERSION };
}

// The tables are created on the first request each server instance handles.
const schemaDone = new WeakSet();
async function ensureSchema(env) {
  if (!env.DB) throw new HttpError(500, 'The D1 binding "DB" is missing');
  if (schemaDone.has(env.DB)) return;
  await env.DB.batch([ROOMS_SCHEMA, ...SCENES_SCHEMA, AI_SCHEMA].map((s) => env.DB.prepare(s)));
  schemaDone.add(env.DB);
}

export async function handle(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  const method = request.method;
  let m;
  try {
    if (path === '/api/health') {
      if (method !== 'GET') throw new HttpError(404, 'Not found');
      const h = await health(env);
      return json(h, h.ok ? 200 : 503);
    }
    if ((m = /^\/api\/media\/([^/]+)\/([a-z]+)\.m4a$/.exec(path)) && (method === 'GET' || method === 'HEAD')) {
      return await media(request, env, m[1], m[2]);
    }
    await ensureSchema(env);
    if (path === '/api/scenes/random' && method === 'GET') return json(await randomScene(env, url));
    if (path === '/api/scenes/fit' && method === 'GET') return json(await sceneFit(env));
    if ((m = /^\/api\/scenes\/([^/]+)$/.exec(path)) && method === 'GET') return json(await getScene(env, m[1]));
    if (path.startsWith('/api/factory/')) return await factory(request, env, path.slice('/api/factory/'.length), method);
    const game = await rooms(request, env, ctx, path, url);
    if (game) return game;

    // Which AI services are set up, which are resting, and their last errors (codes only). POST {test: name} asks
    // one of them a tiny question, to check a newly added key: it needs the factory key, since every call uses up
    // some of the free AI's daily allowance (the repo is public, so anyone can see this route).
    if (path === '/api/ai') {
      if (method === 'POST') {
        needKey(request, env);
        const a = await request.json().catch(() => ({}));
        if (!PROVIDERS.some((p) => p.name === a.test)) throw new HttpError(400, 'test: ' + PROVIDERS.map((p) => p.name).join(', '));
        const t0 = Date.now();
        try {
          const r = await ask(env, 'Answer in Romanian, one short line only.', 'Say hello to a group of friends about to dub a movie scene.', { only: a.test });
          return json({ ok: true, by: r.by, answer: r.text.trim().slice(0, 200), ms: Date.now() - t0 });
        } catch (e) {
          return json({ ok: false, error: e.message, ms: Date.now() - t0 });
        }
      }
      if (method === 'GET') return json({ services: await aiStatus(env) });
    }
    throw new HttpError(404, 'Not found');
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    console.error(e);
    return json({ error: 'Server error: ' + String((e && e.message) || e).slice(0, 200) }, 500);
  }
}
