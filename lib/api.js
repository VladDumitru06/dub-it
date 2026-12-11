// Dub It: the API behind the game (Cloudflare Pages Function, D1 database bound as `DB`, R2 bucket as `MEDIA`).
//
// For now this only answers GET /api/health, which checks that both bindings work. The rooms, recordings,
// scenes and factory routes come next (see PLAN.md, "API (Pages Functions)").

export const VERSION = '0.1.0';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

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

export async function handle(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  try {
    if (path === '/api/health' && request.method === 'GET') {
      const h = await health(env);
      return json(h, h.ok ? 200 : 503);
    }
    throw new HttpError(404, 'Not found');
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    return json({ error: 'Server error' }, 500);
  }
}
