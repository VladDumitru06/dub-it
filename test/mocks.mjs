// In-memory stand-ins for the Cloudflare bindings, so the API can be tested in plain Node with no network.

// D1: only knows the exact SQL the API uses. Add each new query here, so a typo in SQL fails the test.
export function mockD1({ broken = false } = {}) {
  return {
    prepare(sql) {
      const stmt = {
        bind: () => stmt,
        async first() {
          if (broken) throw new Error('D1 is down');
          if (sql === 'SELECT 1 AS ok') return { ok: 1 };
          throw new Error('mockD1: unknown SQL: ' + sql);
        },
      };
      return stmt;
    },
  };
}

// R2: a Map of key -> { body, httpMetadata }.
export function mockR2({ broken = false } = {}) {
  const store = new Map();
  const check = () => { if (broken) throw new Error('R2 is down'); };
  return {
    store,
    async head(key) { check(); return store.has(key) ? { key, size: store.get(key).body.byteLength } : null; },
    async get(key) {
      check();
      const o = store.get(key);
      if (!o) return null;
      return { key, body: o.body, httpMetadata: o.httpMetadata, arrayBuffer: async () => o.body };
    },
    async put(key, body, opts = {}) { check(); store.set(key, { body: body instanceof ArrayBuffer ? body : await new Response(body).arrayBuffer(), httpMetadata: opts.httpMetadata }); },
    async delete(key) { check(); store.delete(key); },
  };
}
