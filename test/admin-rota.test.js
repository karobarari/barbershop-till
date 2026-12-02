const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { tempDir, removeDir } = require('./helpers');

// The app on a fresh PGlite, called over HTTP like the admin page does.
const dir = tempDir();
process.env.PGLITE_DIR = path.join(dir, 'db');
const db = require('../db');
const { app } = require('../server');
const { createBooking } = require('../lib/bookings');
const { londonParts, addDays, weekdayOf, londonTime } = require('../lib/availability');

let server; let base; let token;
let joe; let cut; let haleCut;
const today = londonParts(new Date()).date;
const inWeek = addDays(today, 7); // a day a week ahead (same weekday next week)

test.before(async () => {
  await db.init();
  server = app.listen(0);
  server.keepAliveTimeout = 60000;
  await new Promise((r) => server.once('listening', r));
  base = `http://localhost:${server.address().port}`;
  ({ token } = await (await fetch(`${base}/api/admin/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'admin123' }),
  })).json());
  ({ id: joe } = await call('POST', '/api/admin/barbers', { name: 'Joe', shop_id: 1, commission_rate: 0.5 }).then((r) => r.json()));
  [cut] = await db.query(`SELECT * FROM services WHERE shop_id = 1 AND name = 'Haircut'`);
  [haleCut] = await db.query(`SELECT * FROM services WHERE shop_id = 2 AND name = 'Haircut'`);
});
test.after(async () => {
  await new Promise((r) => server.close(r));
  await db.close();
  removeDir(dir);
});

function call(method, url, body, auth = true) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = `Bearer ${token}`;
  return fetch(`${base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
const json = async (res, status = 200) => {
  const data = await res.json();
  assert.equal(res.status, status, JSON.stringify(data));
  return data;
};

test('the new admin routes need the admin login', async () => {
  assert.equal((await call('GET', `/api/admin/barbers/${joe}/hours?shopId=1`, undefined, false)).status, 401);
  assert.equal((await call('POST', '/api/admin/time-off', {}, false)).status, 401);
  assert.equal((await call('GET', '/api/admin/free-times', undefined, false)).status, 401);
});

// ---------- services ----------

test('services: length, clean-up and online switch', async () => {
  const list = await json(await call('GET', '/api/admin/services'));
  const c = list.find((s) => s.id === cut.id);
  assert.equal(c.duration_mins, 30);
  assert.equal(c.buffer_mins, 0);
  assert.equal(c.bookable_online, true);
  const base = { name: c.name, price_pence: c.price_pence, active: true, sort: c.sort };
  await json(await call('PUT', `/api/admin/services/${cut.id}`, { ...base, duration_mins: 45, buffer_mins: 10, bookable_online: false }));
  let [row] = await db.query('SELECT duration_mins, buffer_mins, bookable_online FROM services WHERE id = $1', [cut.id]);
  assert.deepEqual(row, { duration_mins: 45, buffer_mins: 10, bookable_online: false });
  // The till's own save (no booking fields) keeps them.
  await json(await call('PUT', `/api/admin/services/${cut.id}`, base));
  [row] = await db.query('SELECT duration_mins, buffer_mins, bookable_online FROM services WHERE id = $1', [cut.id]);
  assert.deepEqual(row, { duration_mins: 45, buffer_mins: 10, bookable_online: false });
  await json(await call('PUT', `/api/admin/services/${cut.id}`, { ...base, duration_mins: 0 }), 400);
  await json(await call('PUT', `/api/admin/services/${cut.id}`, { ...base, duration_mins: 30.5 }), 400);
  await json(await call('PUT', `/api/admin/services/${cut.id}`, { ...base, buffer_mins: 121 }), 400);
  await json(await call('PUT', `/api/admin/services/${cut.id}`, { ...base, duration_mins: 30, buffer_mins: 0, bookable_online: true }));
  const { id } = await json(await call('POST', '/api/admin/services', { shop_id: 1, name: 'Beard trim', price_pence: 1000 }));
  [row] = await db.query('SELECT duration_mins, buffer_mins, bookable_online FROM services WHERE id = $1', [id]);
  assert.deepEqual(row, { duration_mins: 30, buffer_mins: 0, bookable_online: true });
});

// ---------- settings ----------

test('settings: online booking settings with defaults and checks', async () => {
  let s = await json(await call('GET', '/api/admin/settings'));
  assert.equal(s.min_notice_mins, '30');
  assert.equal(s.booking_window_days, '28');
  assert.equal(s.reminder_hours, '24');
  await json(await call('PUT', '/api/admin/settings', { min_notice_mins: '60', booking_window_days: 14, reminder_hours: 2 }));
  s = await json(await call('GET', '/api/admin/settings'));
  assert.deepEqual([s.min_notice_mins, s.booking_window_days, s.reminder_hours], ['60', '14', '2']);
  for (const bad of [{ booking_window_days: 0 }, { booking_window_days: '' }, { min_notice_mins: 'abc' }, { reminder_hours: 1.5 }, { booking_window_days: 366 }]) {
    await json(await call('PUT', '/api/admin/settings', bad), 400);
  }
  await json(await call('PUT', '/api/admin/settings', { wax_price_pence: 1200 })); // the old settings still save
  await json(await call('PUT', '/api/admin/settings', { min_notice_mins: 30, booking_window_days: 28, reminder_hours: 24 }));
});

// ---------- shops and hours ----------

test('works at: home shop always, the other shop can be added', async () => {
  await json(await call('PUT', `/api/admin/barbers/${joe}/shops`, { shop_ids: [2] }), 400);
  assert.deepEqual((await json(await call('PUT', `/api/admin/barbers/${joe}/shops`, { shop_ids: [1, 2] }))).shops, [1, 2]);
  const barbers = await json(await call('GET', '/api/admin/barbers'));
  assert.deepEqual(barbers.find((b) => b.id === joe).shops, [1, 2]);
  await json(await call('PUT', `/api/admin/barbers/${joe}/shops`, { shop_ids: [1, 99] }), 400);
  await json(await call('PUT', '/api/admin/barbers/9999/shops', { shop_ids: [1] }), 404);
});

const week = (start, end, days = [0, 1, 2, 3, 4, 5, 6]) => days.map((weekday) => ({ weekday, start, end }));

test('weekly hours: save, read back and check', async () => {
  const saved = await json(await call('PUT', `/api/admin/barbers/${joe}/hours`, { shop_id: 1, hours: week('09:00', '17:00', [1, 2, 3, 4, 5]) }));
  assert.equal(saved.length, 5);
  assert.deepEqual(saved[0], { weekday: 1, start: '09:00', end: '17:00' });
  assert.deepEqual(await json(await call('GET', `/api/admin/barbers/${joe}/hours?shopId=1`)), saved);
  const put = (body) => call('PUT', `/api/admin/barbers/${joe}/hours`, body);
  await json(await put({ shop_id: 1, hours: [{ weekday: 1, start: '17:00', end: '09:00' }] }), 400);
  await json(await put({ shop_id: 1, hours: [{ weekday: 1, start: '9am', end: '17:00' }] }), 400);
  await json(await put({ shop_id: 1, hours: [{ weekday: 7, start: '09:00', end: '17:00' }] }), 400);
  await json(await put({ shop_id: 1, hours: [{ weekday: 1, start: '09:00', end: '12:00' }, { weekday: 1, start: '11:00', end: '17:00' }] }), 400);
  // Split shifts are fine.
  await json(await put({ shop_id: 1, hours: [{ weekday: 1, start: '09:00', end: '12:00' }, { weekday: 1, start: '13:00', end: '17:00' }, ...week('09:00', '17:00', [2, 3, 4, 5])] }));
  // The other shop: refused if it overlaps Bramhall on the same day, fine on other days.
  await json(await put({ shop_id: 2, hours: [{ weekday: 2, start: '16:00', end: '19:00' }] }), 400);
  const hale = await json(await put({ shop_id: 2, hours: [{ weekday: 6, start: '10:00', end: '16:00' }] }));
  assert.deepEqual(hale, [{ weekday: 6, start: '10:00', end: '16:00' }]);
});

test('changing hours keeps the old rota with an end date', async () => {
  await db.query(
    `INSERT INTO working_hours (barber_id, shop_id, weekday, start_min, end_min, valid_from) VALUES ($1, 1, 0, 600, 900, '2020-01-05')`, [joe]);
  // Not Saturday: he's at Hale then.
  await json(await call('PUT', `/api/admin/barbers/${joe}/hours`, { shop_id: 1, hours: week('10:00', '18:00', [0, 1, 2, 3, 4, 5]) }));
  const [old] = await db.query(`SELECT to_char(valid_to, 'YYYY-MM-DD') AS valid_to FROM working_hours WHERE barber_id = $1 AND valid_from = '2020-01-05'`, [joe]);
  assert.equal(old.valid_to, addDays(today, -1));
  const current = await json(await call('GET', `/api/admin/barbers/${joe}/hours?shopId=1`));
  assert.equal(current.length, 6);
  assert.ok(current.every((h) => h.start === '10:00' && h.end === '18:00'));
  // Saved again today: today's rows are replaced, not piled up.
  await json(await call('PUT', `/api/admin/barbers/${joe}/hours`, { shop_id: 1, hours: week('09:00', '17:00', [0, 1, 2, 3, 4, 5]) }));
  const [{ n }] = await db.query(`SELECT COUNT(*)::int AS n FROM working_hours WHERE barber_id = $1 AND shop_id = 1 AND valid_from = $2::date`, [joe, today]);
  assert.equal(n, 6);
});

test('a shop can\'t be taken away while there are bookings there; otherwise its hours end', async () => {
  const start = londonTime(inWeek, 12 * 60);
  // Saturday hours at Hale may not include this weekday, so book straight in.
  const b = await createBooking({ shopId: 2, barberId: joe, serviceId: haleCut.id, startsAt: start, channel: 'phone', createdBy: 'test' });
  const res = await json(await call('PUT', `/api/admin/barbers/${joe}/shops`, { shop_ids: [1] }), 400);
  assert.match(res.error, /1 booking still to come/);
  await db.query(`UPDATE bookings SET status = 'cancelled' WHERE id = $1`, [b.id]);
  await json(await call('PUT', `/api/admin/barbers/${joe}/shops`, { shop_ids: [1] }));
  assert.deepEqual(await rotaHale(), []);
  await json(await call('PUT', `/api/admin/barbers/${joe}/shops`, { shop_ids: [1, 2] }));
  assert.deepEqual(await rotaHale(), []); // coming back doesn't bring old hours back
});
const rotaHale = async () => json(await call('GET', `/api/admin/barbers/${joe}/hours?shopId=2`));

test('hours at a shop the barber doesn\'t work at are refused', async () => {
  const { id: ali } = await json(await call('POST', '/api/admin/barbers', { name: 'Ali', shop_id: 1 }));
  const res = await json(await call('PUT', `/api/admin/barbers/${ali}/hours`, { shop_id: 2, hours: week('09:00', '17:00') }), 400);
  assert.match(res.error, /Works at/);
});

// ---------- time off ----------

test('time off: whole days, part days, list and remove', async () => {
  const whole = await json(await call('POST', '/api/admin/time-off', { barber_id: joe, from_date: inWeek, to_date: addDays(inWeek, 1), reason: 'Holiday' }));
  assert.equal(whole.timeOff.starts_local, `${inWeek} 00:00`);
  assert.equal(whole.timeOff.ends_local, `${addDays(inWeek, 2)} 00:00`);
  assert.equal(whole.timeOff.reason, 'Holiday');
  const part = await json(await call('POST', '/api/admin/time-off', { barber_id: joe, from_date: addDays(inWeek, 3), from_time: '12:00', to_time: '14:00' }));
  assert.equal(part.timeOff.starts_local, `${addDays(inWeek, 3)} 12:00`);
  assert.equal(part.timeOff.ends_local, `${addDays(inWeek, 3)} 14:00`);
  const list = await json(await call('GET', `/api/admin/time-off?barberId=${joe}`));
  assert.deepEqual(list.map((t) => t.id), [whole.timeOff.id, part.timeOff.id]);
  await json(await call('DELETE', `/api/admin/time-off/${part.timeOff.id}`));
  await json(await call('DELETE', `/api/admin/time-off/${part.timeOff.id}`), 404);
  assert.equal((await json(await call('GET', `/api/admin/time-off?barberId=${joe}`))).length, 1);
  await json(await call('DELETE', `/api/admin/time-off/${whole.timeOff.id}`));
});

test('time off: checks, and bookings in that time are reported', async () => {
  const post = (body) => call('POST', '/api/admin/time-off', { barber_id: joe, ...body });
  await json(await post({ from_date: inWeek, from_time: '14:00', to_time: '12:00' }), 400);
  await json(await post({ from_date: 'next week' }), 400);
  await json(await post({ from_date: inWeek, from_time: '25:00' }), 400);
  await json(await call('POST', '/api/admin/time-off', { barber_id: 9999, from_date: inWeek }), 404);
  const b = await createBooking({ shopId: 1, barberId: joe, serviceId: cut.id, startsAt: londonTime(inWeek, 11 * 60), channel: 'phone', createdBy: 'test', forName: 'Sam' });
  const r = await json(await post({ from_date: inWeek, from_time: '10:00', to_time: '13:00' }));
  assert.deepEqual(r.clashes.map((c) => [c.id, c.for_name]), [[b.id, 'Sam']]);
  await json(await call('DELETE', `/api/admin/time-off/${r.timeOff.id}`));
  await db.query(`UPDATE bookings SET status = 'cancelled' WHERE id = $1`, [b.id]);
});

// ---------- done when: a real rota and a holiday give the right free times ----------

test('free times follow the rota and time off', async () => {
  const wd = weekdayOf(inWeek);
  await json(await call('PUT', `/api/admin/barbers/${joe}/hours`, { shop_id: 1, hours: [{ weekday: wd, start: '09:00', end: '12:00' }] }));
  const free = async (date = inWeek) => json(await call('GET', `/api/admin/free-times?${new URLSearchParams({ barberId: joe, shopId: 1, serviceId: cut.id, date })}`));
  let r = await free();
  assert.equal(r.desk[0], '09:00');
  assert.equal(r.desk.at(-1), '11:30');
  assert.deepEqual(r.online, r.desk);
  // A dentist appointment 10:00-11:00.
  const off = await json(await call('POST', '/api/admin/time-off', { barber_id: joe, from_date: inWeek, from_time: '10:00', to_time: '11:00' }));
  r = await free();
  assert.deepEqual(r.desk, ['09:00', '09:15', '09:30', '11:00', '11:15', '11:30']);
  // A whole-day holiday.
  await json(await call('DELETE', `/api/admin/time-off/${off.timeOff.id}`));
  await json(await call('POST', '/api/admin/time-off', { barber_id: joe, from_date: inWeek, reason: 'Holiday' }));
  assert.deepEqual((await free()).desk, []);
  // A day he doesn't work.
  assert.deepEqual((await free(addDays(inWeek, 1))).desk, []);
  // Hair Wax: front desk only.
  const [wax] = await db.query(`SELECT id FROM services WHERE shop_id = 1 AND lower(name) = 'hair wax'`);
  const w = await json(await call('GET', `/api/admin/free-times?${new URLSearchParams({ barberId: joe, shopId: 1, serviceId: wax.id, date: addDays(inWeek, 7) })}`));
  assert.equal(w.online, null);
  assert.ok(w.desk.length > 0);
  await json(await call('GET', `/api/admin/free-times?${new URLSearchParams({ barberId: joe, shopId: 1, serviceId: cut.id, date: 'soon' })}`), 400);
});

// ---------- review fixes ----------

test('removed time off is kept, marked cancelled, and stops blocking', async () => {
  const wd = weekdayOf(inWeek);
  await json(await call('PUT', `/api/admin/barbers/${joe}/hours`, { shop_id: 1, hours: [{ weekday: wd, start: '09:00', end: '12:00' }] }));
  await db.query(`UPDATE time_off SET cancelled_at = now() WHERE barber_id = $1 AND cancelled_at IS NULL`, [joe]);
  const { timeOff } = await json(await call('POST', '/api/admin/time-off', { barber_id: joe, from_date: inWeek, reason: 'Wedding' }));
  const free = async () => (await json(await call('GET', `/api/admin/free-times?${new URLSearchParams({ barberId: joe, shopId: 1, serviceId: cut.id, date: inWeek })}`))).desk;
  assert.deepEqual(await free(), []);
  await json(await call('DELETE', `/api/admin/time-off/${timeOff.id}`));
  const [row] = await db.query('SELECT cancelled_at FROM time_off WHERE id = $1', [timeOff.id]);
  assert.ok(row.cancelled_at, 'still there, marked cancelled');
  assert.equal((await free())[0], '09:00');
  assert.ok(!(await json(await call('GET', `/api/admin/time-off?barberId=${joe}`))).some((t) => t.id === timeOff.id));
  // Time off that's already over can't be removed.
  const [{ id: past }] = await db.query(
    `INSERT INTO time_off (barber_id, starts_at, ends_at) VALUES ($1, now() - interval '2 days', now() - interval '1 day') RETURNING id`, [joe]);
  await json(await call('DELETE', `/api/admin/time-off/${past}`), 404);
});

test('a shop with a client in the chair right now can\'t be taken away', async () => {
  await json(await call('PUT', `/api/admin/barbers/${joe}/shops`, { shop_ids: [1, 2] }));
  const b = await createBooking({ shopId: 2, barberId: joe, serviceId: haleCut.id, startsAt: new Date(Date.now() - 10 * 60000), channel: 'walkin', createdBy: 'test' });
  await json(await call('PUT', `/api/admin/barbers/${joe}/shops`, { shop_ids: [1] }), 400);
  await db.query(`UPDATE bookings SET status = 'cancelled' WHERE id = $1`, [b.id]);
});

test('time off only reports bookings still to come', async () => {
  const done = await createBooking({ shopId: 1, barberId: joe, serviceId: cut.id, startsAt: new Date(Date.now() - 3 * 3600000), channel: 'walkin', createdBy: 'test' });
  await db.query(`UPDATE bookings SET status = 'completed' WHERE id = $1`, [done.id]);
  const later = await createBooking({ shopId: 1, barberId: joe, serviceId: cut.id, startsAt: new Date(Date.now() + 3 * 3600000), channel: 'phone', createdBy: 'test' });
  const fromDate = londonParts(new Date(Date.now() - 4 * 3600000)).date;
  const toDate = londonParts(new Date(Date.now() + 4 * 3600000)).date;
  const r = await json(await call('POST', '/api/admin/time-off', { barber_id: joe, from_date: fromDate, to_date: toDate }));
  assert.deepEqual(r.clashes.map((c) => c.id), [later.id]);
  await json(await call('DELETE', `/api/admin/time-off/${r.timeOff.id}`));
  await db.query(`UPDATE bookings SET status = 'cancelled' WHERE id = $1`, [later.id]);
});

test('a blank minutes box uses the default', async () => {
  const { id } = await json(await call('POST', '/api/admin/services', { shop_id: 1, name: 'Kids cut', price_pence: 1500, duration_mins: '' }));
  const [row] = await db.query('SELECT duration_mins FROM services WHERE id = $1', [id]);
  assert.equal(row.duration_mins, 30);
});
