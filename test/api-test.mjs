// API tests against in-memory D1 and R2 (silent, no network): node test/api-test.mjs
import assert from 'node:assert/strict';
import { mockD1, mockR2 } from './mocks.mjs';
import { handle, VERSION } from '../lib/api.js';

const ctx = { waitUntil: () => {} };
const call = async (env, method, path) => {
  const r = await handle(new Request('http://x' + path, { method }), env, ctx);
  return { status: r.status, body: await r.json(), headers: r.headers };
};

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
  const r = await call({ DB: mockD1(), MEDIA: mockR2() }, 'GET', '/api/nope');
  assert.equal(r.status, 404);
  assert.equal(r.body.error, 'Not found');
}
{
  const r = await call({ DB: mockD1(), MEDIA: mockR2() }, 'POST', '/api/health');
  assert.equal(r.status, 404, 'health is GET only');
}

console.log('All API tests passed.');
