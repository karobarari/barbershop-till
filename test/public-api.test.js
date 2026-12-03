const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const express = require('express');
const { tempDir, removeDir } = require('./helpers');

const dir = tempDir();
process.env.PGLITE_DIR = path.join(dir, 'db');
const db = require('../db');
const { publicRouter, jsonErrors } = require('../lib/public-api');
const { clientKey } = require('../lib/rate-limit');
const { londonParts, addDays, londonTime } = require('../lib/availability');

// The public routes on their own app, with limits high enough for the tests
// (the rate limit itself is tested at the end with low ones).
function serve(limits = { read: 10000, write: 10000 }) {
  const app = express();
  app.use(express.json());
  app.use('/api/public', publicRouter({ limits }));
  app.use(jsonErrors);
  const server = app.listen(0);
  server.keepAliveTimeout = 60000;
  return new Promise((r) => server.once('listening', () => r({ server, base: `http://localhost:${server.address().port}` })));
}

let server; let base;
let joe; let ali; let cut; let wax; let haleCut;
const day = addDays(londonParts(new Date()).date, 7); // a week ahead: inside the window, well past the notice
const at = (hhmm) => londonTime(day, Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3))).toISOString();

test.before(async () => {
  await db.init();
  ({ server, base } = await serve());
  [{ id: joe }] = await db.query(`INSERT INTO barbers (name, shop_id, sort) VALUES ('Joe', 1, 1) RETURNING id`);
  [{ id: ali }] = await db.query(`INSERT INTO barbers (name, shop_id, sort) VALUES ('Ali', 1, 2) RETURNING id`);
  await db.query('INSERT INTO barber_shops (barber_id, shop_id) VALUES ($1, 1), ($2, 1)', [joe, ali]);
  for (const b of [joe, ali]) {
    for (let wd = 0; wd < 7; wd++) {
      await db.query('INSERT INTO working_hours (barber_id, shop_id, weekday, start_min, end_min) VALUES ($1, 1, $2, 540, 1020)', [b, wd]);
    }
  }
  [cut] = await db.query(`SELECT * FROM services WHERE shop_id = 1 AND name = 'Haircut'`);
  [wax] = await db.query(`SELECT * FROM services WHERE shop_id = 1 AND lower(name) = 'hair wax'`);
  [haleCut] = await db.query(`SELECT * FROM services WHERE shop_id = 2 AND name = 'Haircut'`);
});
test.after(async () => {
  await new Promise((r) => server.close(r));
  await db.close();
  removeDir(dir);
});

async function clear() {
  for (const sql of ['DELETE FROM booking_events', 'DELETE FROM notifications', 'DELETE FROM holds', 'DELETE FROM bookings', 'DELETE FROM clients']) await db.query(sql);
}
const req = (method, url, body, b = base) => fetch(`${b}/api/public${url}`, {
  method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
});
async function json(resP, status = 200) {
  const res = await resP;
  const data = await res.json();
  assert.equal(res.status, status, JSON.stringify(data));
  return data;
}
const hold = (over = {}) => req('POST', '/holds', { shop_id: 1, barber_id: joe, service_id: cut.id, starts_at: at('10:00'), ...over });
const details = { name: 'Sam Smith', mobile: '07700 900123', email: 'sam@example.com' };
const checkout = (basket, holds, over = {}) => req('POST', '/checkout', {
  basket_id: basket, items: holds.map((h) => ({ hold_id: h.hold_id ?? h })), ...details, ...over,
});

// ---------- reading ----------

test('shops, barbers and online services', async () => {
  const shops = await json(req('GET', '/shops'));
  assert.deepEqual(shops.map((s) => s.name), ['Bramhall', 'Hale']);
  const barbers = await json(req('GET', '/barbers?shop=1'));
  assert.deepEqual(barbers.map((b) => b.name), ['Joe', 'Ali']);
  assert.deepEqual(await json(req('GET', '/barbers?shop=2')), []);
  // A till-only "barber" with no working hours isn't offered online.
  const [{ id: products }] = await db.query(`INSERT INTO barbers (name, shop_id) VALUES ('HAIR PRODUCTS', 1) RETURNING id`);
  await db.query('INSERT INTO barber_shops (barber_id, shop_id) VALUES ($1, 1)', [products]);
  assert.deepEqual((await json(req('GET', '/barbers?shop=1'))).map((b) => b.name), ['Joe', 'Ali']);
  await db.query('UPDATE barbers SET active = FALSE WHERE id = $1', [products]);
  const services = await json(req('GET', '/services?shop=1'));
  assert.ok(services.some((s) => s.id === cut.id && s.duration_mins === 30));
  assert.ok(!services.some((s) => s.id === wax.id), 'Hair Wax is not bookable online');
  await json(req('GET', '/barbers?shop=abc'), 400);
});

test('availability per day, for one barber or anyone', async () => {
  await clear();
  const days = await json(req('GET', `/availability?shop=1&barber=${joe}&service=${cut.id}&from=${day}&days=2`));
  assert.deepEqual(days.map((d) => d.date), [day, addDays(day, 1)]);
  assert.equal(days[0].times[0].time, '09:00');
  assert.equal(days[0].times[0].starts_at, at('09:00'));
  // Joe busy at 10:00: still free with "anyone" (Ali).
  await json(hold());
  const joeDay = (await json(req('GET', `/availability?shop=1&barber=${joe}&service=${cut.id}&from=${day}&days=1`)))[0];
  assert.ok(!joeDay.times.some((t) => t.time === '10:00'));
  const anyDay = (await json(req('GET', `/availability?shop=1&barber=any&service=${cut.id}&from=${day}&days=1`)))[0];
  assert.ok(anyDay.times.some((t) => t.time === '10:00'));
  await json(req('GET', `/availability?shop=1&barber=${joe}&service=${cut.id}&from=${day}&days=15`), 400);
  await json(req('GET', `/availability?shop=1&barber=${joe}&service=${wax.id}&from=${day}`), 400);
});

// ---------- holds ----------

test('a hold keeps the time for 10 minutes and blocks other baskets', async () => {
  await clear();
  const h = await json(hold());
  assert.ok(h.basket_id.length >= 16);
  assert.equal(h.barber_id, joe);
  const mins = (new Date(h.expires_at) - Date.now()) / 60000;
  assert.ok(mins > 9 && mins <= 10, `${mins}`);
  const other = await json(hold(), 409);
  assert.equal(other.error, 'That time has gone. Please choose another.');
  await json(hold({ starts_at: at('09:45') }), 409); // would run into the held 10:00
  await json(hold({ starts_at: at('10:30') })); // right after it is fine
  // An expired hold no longer blocks.
  await db.query(`UPDATE holds SET expires_at = now() - interval '1 minute' WHERE id = $1`, [h.hold_id]);
  await json(hold());
});

test('the same basket: more items, no overlaps, at most 5', async () => {
  await clear();
  const first = await json(hold());
  const basket = first.basket_id;
  await json(hold({ basket_id: basket }), 409); // the same time twice
  await json(hold({ basket_id: basket, barber_id: ali })); // someone else at the same time
  for (const t of ['11:00', '12:00', '13:00']) await json(hold({ basket_id: basket, starts_at: at(t) }));
  const sixth = await json(hold({ basket_id: basket, starts_at: at('14:00') }), 400);
  assert.match(sixth.error, /up to 5/);
});

test('holding "anyone" picks a free barber; impossible times are refused', async () => {
  await clear();
  await json(hold());
  const any = await json(hold({ barber_id: 'any' }));
  assert.equal(any.barber_id, ali);
  await json(hold({ barber_id: 'any' }), 409); // both busy now
  await json(hold({ starts_at: at('08:00') }), 409); // before opening
  await json(hold({ starts_at: at('10:07') }), 409); // not a start time
  await json(hold({ starts_at: new Date(Date.now() + 5 * 60000).toISOString() }), 409); // under 30 minutes' notice
  await json(hold({ service_id: wax.id }), 400); // not bookable online
  await json(hold({ basket_id: 'short' }), 400);
});

test('removing an item frees its time', async () => {
  await clear();
  const h = await json(hold());
  await json(req('DELETE', `/holds/${h.hold_id}?basket=wrong-basket-1234567`), 404);
  await json(req('DELETE', `/holds/${h.hold_id}?basket=${h.basket_id}`));
  await json(hold());
});

// ---------- checkout ----------

test('checkout books every item, saves the client and clears the basket', async () => {
  await clear();
  const a = await json(hold());
  const b = await json(hold({ basket_id: a.basket_id, barber_id: ali }));
  const done = await json(req('POST', '/checkout', {
    basket_id: a.basket_id, ...details, notes: 'Short back and sides', marketing_opt_in: true,
    items: [{ hold_id: a.hold_id, for_name: 'Sam' }, { hold_id: b.hold_id, for_name: 'Sam junior' }],
  }));
  assert.equal(done.bookings.length, 2);
  assert.deepEqual(done.bookings.map((x) => [x.barber_name, x.time, x.for_name, x.status]), [['Joe', '10:00', 'Sam', 'booked'], ['Ali', '10:00', 'Sam junior', 'booked']]);
  const rows = await db.query('SELECT channel, created_by, checkout_id, client_id, notes FROM bookings ORDER BY id');
  assert.ok(rows.every((r) => r.channel === 'online' && r.created_by === 'online' && r.checkout_id === done.checkout_id && r.notes === 'Short back and sides'));
  const [client] = await db.query('SELECT * FROM clients');
  assert.deepEqual([client.name, client.mobile, client.email, client.marketing_opt_in, client.source], ['Sam Smith', '+447700900123', 'sam@example.com', true, 'online']);
  assert.ok(rows.every((r) => r.client_id === client.id));
  assert.equal((await db.query('SELECT * FROM holds')).length, 0);
  const [{ n }] = await db.query(`SELECT COUNT(*)::int AS n FROM booking_events WHERE action = 'created' AND actor = 'online'`);
  assert.equal(n, 2);
  // The same mobile next time is the same client; their details aren't overwritten.
  const c = await json(hold({ starts_at: at('15:00') }));
  await json(checkout(c.basket_id, [c], { name: 'Someone Else', mobile: '+44 7700 900123', email: 'other@example.com', marketing_opt_in: false }));
  const clients = await db.query('SELECT name, email, marketing_opt_in FROM clients');
  assert.deepEqual(clients, [{ name: 'Sam Smith', email: 'sam@example.com', marketing_opt_in: true }]);
  // Anyone else in the basket is booked under the client's name if no name is given.
  const [last] = await db.query('SELECT for_name FROM bookings ORDER BY id DESC LIMIT 1');
  assert.equal(last.for_name, 'Someone Else');
});

test('checkout checks the details and the honeypot', async () => {
  await clear();
  const h = await json(hold());
  for (const [over, re] of [
    [{ website: 'http://spam' }, /went wrong/],
    [{ name: '' }, /your name/],
    [{ mobile: '0161 496 0000' }, /UK mobile/],
    [{ mobile: '12345' }, /UK mobile/],
    [{ email: 'not-an-email' }, /email/],
    [{ items: [] }, /empty/],
    [{ basket_id: 'nope' }, /expired/],
  ]) {
    const r = await json(checkout(h.basket_id, [h], over), 400);
    assert.match(r.error, re);
  }
  assert.equal((await db.query('SELECT * FROM bookings')).length, 0);
  await json(checkout(h.basket_id, [h]));
});

test('an item that has gone means nothing is booked, and the page is told which', async () => {
  await clear();
  const a = await json(hold());
  const b = await json(hold({ basket_id: a.basket_id, starts_at: at('11:00') }));
  // b's hold runs out and someone else takes 11:00.
  await db.query(`UPDATE holds SET expires_at = now() - interval '1 minute' WHERE id = $1`, [b.hold_id]);
  const other = await json(hold({ starts_at: at('11:00') }));
  await json(checkout(other.basket_id, [other]));
  const r = await json(checkout(a.basket_id, [a, b]), 409);
  assert.equal(r.error, 'That time has gone. Please choose another.');
  assert.deepEqual(r.failed, [b.hold_id]);
  assert.equal((await db.query(`SELECT * FROM bookings WHERE barber_id = $1 AND starts_at = $2`, [joe, at('10:00')])).length, 0);
  // An item not in the basket (or removed) is reported the same way.
  const missing = await json(checkout(a.basket_id, [a, { hold_id: 999999 }]), 409);
  assert.deepEqual(missing.failed, [999999]);
  // After choosing again, the rest still books.
  await json(checkout(a.basket_id, [a]));
});

test('an expired hold still books if the time is free', async () => {
  await clear();
  const h = await json(hold());
  await db.query(`UPDATE holds SET expires_at = now() - interval '1 minute' WHERE id = $1`, [h.hold_id]);
  const done = await json(checkout(h.basket_id, [h]));
  assert.equal(done.bookings[0].time, '10:00');
});

// ---------- races ----------

test('two clients holding the same time at once: exactly one gets it', async () => {
  await clear();
  const results = await Promise.all([hold(), hold(), hold()]);
  const codes = results.map((r) => r.status).sort();
  assert.deepEqual(codes, [200, 409, 409]);
});

test('two checkouts racing for the same slot: exactly one wins, the other is told it has gone', async () => {
  await clear();
  // Both baskets held 10:00 earlier and both holds ran out, so neither protects it.
  const a = await json(hold());
  await db.query(`UPDATE holds SET expires_at = now() - interval '1 minute'`);
  const b = await json(hold());
  await db.query(`UPDATE holds SET expires_at = now() - interval '1 minute'`);
  const [ra, rb] = await Promise.all([
    checkout(a.basket_id, [a], { mobile: '07700 900001' }),
    checkout(b.basket_id, [b], { mobile: '07700 900002' }),
  ]);
  const outcomes = [ra.status, rb.status].sort();
  assert.deepEqual(outcomes, [200, 409]);
  const loser = ra.status === 409 ? await ra.json() : await rb.json();
  assert.equal(loser.error, 'That time has gone. Please choose another.');
  assert.equal((await db.query(`SELECT * FROM bookings WHERE status = 'booked'`)).length, 1);
});

// ---------- manage link ----------

test('manage link: view, move and cancel', async () => {
  await clear();
  const a = await json(hold());
  const b = await json(hold({ basket_id: a.basket_id, starts_at: at('12:00') }));
  const { manage_token: token, bookings } = await json(checkout(a.basket_id, [a, b]));
  const view = await json(req('GET', `/manage/${token}`));
  assert.deepEqual(view.bookings.map((x) => x.time), ['10:00', '12:00']);
  assert.ok(!('mobile' in view.bookings[0]));
  // Any booking's link shows the whole checkout.
  const [second] = await db.query('SELECT manage_token FROM bookings WHERE id = $1', [bookings[1].id]);
  assert.equal((await json(req('GET', `/manage/${second.manage_token}`))).bookings.length, 2);

  // Move 10:00 to 14:00, then try a taken time.
  const moved = await json(req('POST', `/manage/${token}`, { action: 'move', booking_id: bookings[0].id, starts_at: at('14:00') }));
  assert.deepEqual(moved.bookings.map((x) => x.time), ['12:00', '14:00']);
  await json(req('POST', `/manage/${token}`, { action: 'move', booking_id: bookings[0].id, starts_at: at('12:15') }), 409);
  await json(req('POST', `/manage/${token}`, { action: 'move', booking_id: bookings[0].id, starts_at: at('07:00') }), 409);
  const [{ n: moves }] = await db.query(`SELECT COUNT(*)::int AS n FROM booking_events WHERE booking_id = $1 AND action = 'moved' AND actor = 'online'`, [bookings[0].id]);
  assert.equal(moves, 1);

  // Cancel 12:00: it frees the time.
  const after = await json(req('POST', `/manage/${token}`, { action: 'cancel', booking_id: bookings[1].id }));
  assert.equal(after.bookings.find((x) => x.id === bookings[1].id).status, 'cancelled');
  await json(req('POST', `/manage/${token}`, { action: 'cancel', booking_id: bookings[1].id }), 409);
  await json(req('POST', `/manage/${token}`, { action: 'move', booking_id: bookings[1].id, starts_at: at('15:00') }), 409);
  await json(hold({ starts_at: at('12:00') }));

  // Wrong links and other people's bookings.
  await json(req('GET', '/manage/not-a-real-token-at-all-123'), 404);
  await json(req('GET', '/manage/x'), 404);
  const other = await json(hold({ starts_at: at('16:00'), barber_id: ali }));
  const otherDone = await json(checkout(other.basket_id, [other], { mobile: '07700 900999' }));
  await json(req('POST', `/manage/${token}`, { action: 'cancel', booking_id: otherDone.bookings[0].id }), 404);
  await json(req('POST', `/manage/${token}`, { action: 'delete', booking_id: bookings[0].id }), 400);
});

test('a booking that has started can\'t be changed from the link', async () => {
  await clear();
  const h = await json(hold());
  const { manage_token: token, bookings } = await json(checkout(h.basket_id, [h]));
  await db.query(`UPDATE bookings SET starts_at = now() - interval '5 minutes', ends_at = now() + interval '25 minutes' WHERE id = $1`, [bookings[0].id]);
  const r = await json(req('POST', `/manage/${token}`, { action: 'cancel', booking_id: bookings[0].id }), 409);
  assert.match(r.error, /already started/);
});

// ---------- protection ----------

test('each IP is limited per minute', async () => {
  const small = await serve({ read: 3, write: 2 });
  try {
    for (let i = 0; i < 3; i++) await json(req('GET', '/shops', undefined, small.base));
    const r = await req('GET', '/shops', undefined, small.base);
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) > 0);
    await json(req('POST', '/checkout', {}, small.base), 400);
    await json(req('POST', '/checkout', {}, small.base), 400);
    await json(req('POST', '/checkout', {}, small.base), 429);
  } finally {
    await new Promise((r) => small.server.close(r));
  }
});

// ---------- review fixes ----------

test('an existing client\'s email and consent are never changed from a public checkout', async () => {
  await clear();
  await db.query(`INSERT INTO clients (name, mobile, source) VALUES ('Desk Client', '+447700900555', 'desk')`);
  const h = await json(hold());
  await json(checkout(h.basket_id, [h], { mobile: '07700 900555', email: 'stranger@example.com', marketing_opt_in: true }));
  const [c] = await db.query(`SELECT name, email, marketing_opt_in FROM clients WHERE mobile = '+447700900555'`);
  assert.deepEqual(c, { name: 'Desk Client', email: null, marketing_opt_in: false });
});

test('one address can hold at most 10 times at once, across baskets', async () => {
  await clear();
  const times = ['09:00', '10:00', '11:00', '12:00', '13:00'];
  for (const barber of [joe, ali]) for (const t of times) await json(hold({ barber_id: barber, starts_at: at(t) }));
  const r = await json(hold({ starts_at: at('15:00') }), 400);
  assert.match(r.error, /Too many times are being held/);
  const [{ key }] = await db.query('SELECT DISTINCT client_key AS key FROM holds');
  assert.ok(key === '127.0.0.1' || key.endsWith('::/64'), key);
});

test('time off added while a time is held stops the checkout', async () => {
  await clear();
  const h = await json(hold({ starts_at: at('15:00') }));
  await db.query('INSERT INTO time_off (barber_id, starts_at, ends_at) VALUES ($1, $2, $3)', [joe, at('14:00'), at('17:00')]);
  try {
    const r = await json(checkout(h.basket_id, [h]), 409);
    assert.deepEqual(r.failed, [h.hold_id]);
  } finally {
    await db.query('DELETE FROM time_off');
  }
});

test('a booking the desk has marked arrived can\'t be cancelled from the link', async () => {
  await clear();
  const h = await json(hold());
  const { manage_token: token, bookings } = await json(checkout(h.basket_id, [h]));
  await db.query(`UPDATE bookings SET status = 'arrived' WHERE id = $1`, [bookings[0].id]);
  await json(req('POST', `/manage/${token}`, { action: 'cancel', booking_id: bookings[0].id }), 409);
  await json(req('POST', `/manage/${token}`, { action: 'move', booking_id: bookings[0].id, starts_at: at('14:00') }), 409);
  const [b] = await db.query('SELECT status FROM bookings WHERE id = $1', [bookings[0].id]);
  assert.equal(b.status, 'arrived');
});

test('bad JSON gets a plain JSON error, not a web page', async () => {
  const res = await fetch(`${base}/api/public/checkout`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"name": ' });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /^{"error":/);
});

test('client keys: IPv4 as itself, IPv6 by its /64', () => {
  assert.equal(clientKey('203.0.113.7'), '203.0.113.7');
  assert.equal(clientKey('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(clientKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1:2::/64');
  assert.equal(clientKey('2001:0db8:0001:0002::1'), '2001:db8:1:2::/64');
  assert.equal(clientKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(clientKey('::1'), '0:0:0:0::/64');
  assert.equal(clientKey(''), 'unknown');
});

test('behind Render (3 proxy hops) the limits see the client, not the proxy, and ignore faked addresses', async () => {
  const app = express();
  app.set('trust proxy', 3);
  app.use('/api/public', publicRouter({ showClientIp: true }));
  const s = app.listen(0);
  await new Promise((r) => s.once('listening', r));
  try {
    const who = async (xff) => (await fetch(`http://localhost:${s.address().port}/api/public/whoami`, { headers: { 'X-Forwarded-For': xff } })).json();
    assert.equal((await who('148.252.147.50, 104.22.233.50, 10.24.31.5')).ip, '148.252.147.50');
    assert.equal((await who('1.2.3.4,148.252.147.50, 172.71.178.81, 10.28.190.31')).ip, '148.252.147.50');
  } finally {
    await new Promise((r) => s.close(r));
  }
});
