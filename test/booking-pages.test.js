const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { tempDir, removeDir } = require('./helpers');

const dir = tempDir();
process.env.PGLITE_DIR = path.join(dir, 'db');
const db = require('../db');
const { app } = require('../server');
const { londonParts, addDays, londonTime } = require('../lib/availability');

let server; let base;
test.before(async () => {
  await db.init();
  server = app.listen(0);
  server.keepAliveTimeout = 60000;
  await new Promise((r) => server.once('listening', r));
  base = `http://localhost:${server.address().port}`;
});
test.after(async () => {
  await new Promise((r) => server.close(r));
  await db.close();
  removeDir(dir);
});

test('the booking page is served at /book and /book/<shop>', async () => {
  for (const url of ['/book', '/book/hale', '/book/bramhall']) {
    const res = await fetch(base + url);
    assert.equal(res.status, 200, url);
    assert.match(await res.text(), /<script src="\/book\.js"><\/script>/);
  }
});

test('a client link /b/<token> serves the manage page without passing the link on', async () => {
  const res = await fetch(`${base}/b/some-token-1234567890abc`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.match(await res.text(), /<script src="\/manage\.js"><\/script>/);
});

test('moving from the link offers times around the booking itself', async () => {
  const [{ id: joe }] = await db.query(`INSERT INTO barbers (name, shop_id) VALUES ('Joe', 1) RETURNING id`);
  await db.query('INSERT INTO barber_shops (barber_id, shop_id) VALUES ($1, 1)', [joe]);
  for (let wd = 0; wd < 7; wd++) await db.query('INSERT INTO working_hours (barber_id, shop_id, weekday, start_min, end_min) VALUES ($1, 1, $2, 540, 720)', [joe, wd]);
  const [cut] = await db.query(`SELECT id FROM services WHERE shop_id = 1 AND name = 'Haircut'`);
  const day = addDays(londonParts(new Date()).date, 7);
  const post = (url, body) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  const hold = await post('/api/public/holds', { shop_id: 1, barber_id: joe, service_id: cut.id, starts_at: londonTime(day, 600).toISOString() });
  const done = await post('/api/public/checkout', { basket_id: hold.basket_id, name: 'Sam', mobile: '07700 900123', items: [{ hold_id: hold.hold_id }] });
  const id = done.bookings[0].id;
  const res = await fetch(`${base}/api/public/manage/${done.manage_token}/times?booking=${id}&from=${day}&days=1`);
  assert.equal(res.status, 200);
  const [d] = await res.json();
  const times = d.times.map((t) => t.time);
  assert.ok(times.includes('10:15'), 'its own half hour counts as free when moving it');
  assert.ok(!times.includes('10:00'), 'its own time is not offered as a new time');
  const same = await post(`/api/public/manage/${done.manage_token}`, { action: 'move', booking_id: id, starts_at: londonTime(day, 600).toISOString() });
  assert.match(same.error, /already the time/);
  // If the service stops being bookable online, the link says to call the shop.
  await db.query('UPDATE services SET bookable_online = FALSE WHERE id = $1', [cut.id]);
  const off = await fetch(`${base}/api/public/manage/${done.manage_token}/times?booking=${id}&from=${day}&days=1`);
  assert.equal(off.status, 400);
  assert.match((await off.json()).error, /call the shop/);
  await db.query('UPDATE services SET bookable_online = TRUE WHERE id = $1', [cut.id]);
  // Public availability (no link) still shows it as taken.
  const pub = await (await fetch(`${base}/api/public/availability?shop=1&barber=${joe}&service=${cut.id}&from=${day}&days=1`)).json();
  assert.ok(!pub[0].times.some((t) => t.time === '10:15'));
  const other = await fetch(`${base}/api/public/manage/${done.manage_token}/times?booking=999999&from=${day}&days=1`);
  assert.equal(other.status, 404);
});
