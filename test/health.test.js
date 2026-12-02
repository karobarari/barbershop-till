const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { tempDir, removeDir } = require('./helpers');

// The app in this process, on a fresh PGlite in a temp folder.
const dir = tempDir();
process.env.PGLITE_DIR = path.join(dir, 'db');
const db = require('../db');
const { app } = require('../server');

let server;
let base;
test.before(async () => {
  server = app.listen(0);
  // db.init() can take several seconds; keep idle connections open past that so
  // fetch doesn't reuse one the server has already closed.
  server.keepAliveTimeout = 60000;
  await new Promise((r) => server.once('listening', r));
  base = `http://localhost:${server.address().port}`;
});
test.after(async () => {
  await new Promise((r) => server.close(r));
  await db.close();
  removeDir(dir);
});

test('/api/health is 503 when the database is not answering', async () => {
  const res = await fetch(`${base}/api/health`);
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { ok: false, error: 'Database not answering' });
});

test('/api/health is 200 once the database answers', async () => {
  await db.init();
  const res = await fetch(`${base}/api/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});

test('/api/health is 503 after 3 seconds when the database hangs', async () => {
  const realPing = db.ping;
  db.ping = () => new Promise(() => {}); // never answers
  try {
    const started = Date.now();
    const res = await fetch(`${base}/api/health`);
    const took = Date.now() - started;
    assert.equal(res.status, 503);
    assert.ok(took >= 2900 && took < 6000, `took ${took}ms`);
  } finally {
    db.ping = realPing;
  }
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
});

test('the seeded till data is there after migrations', async () => {
  const shops = await db.query('SELECT name FROM shops ORDER BY sort');
  assert.deepEqual(shops.map((s) => s.name), ['Bramhall', 'Hale']);
  const [{ n }] = await db.query('SELECT COUNT(*)::int AS n FROM services WHERE active');
  assert.ok(n > 0);
});

test('adding or moving a barber in admin records their home shop in barber_shops', async () => {
  const login = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'admin123' }) });
  const { token } = await login.json();
  const call = (method, url, body) => fetch(`${base}${url}`, {
    method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
  const res = await call('POST', '/api/admin/barbers', { name: 'Kai', shop_id: 1, commission_rate: 0.5 });
  assert.equal(res.status, 200);
  const { id } = await res.json();
  const shopsOf = async () => (await db.query('SELECT shop_id FROM barber_shops WHERE barber_id = $1 ORDER BY shop_id', [id])).map((r) => r.shop_id);
  assert.deepEqual(await shopsOf(), [1]);
  assert.equal((await call('PUT', `/api/admin/barbers/${id}`, { name: 'Kai', shop_id: 2, commission_rate: 0.5 })).status, 200);
  assert.deepEqual(await shopsOf(), [1, 2]); // still at Bramhall until Step 4's admin says otherwise
});

test('/api/health is 503 again if the database goes away', async () => {
  await db.close();
  const res = await fetch(`${base}/api/health`);
  assert.equal(res.status, 503);
});
