const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { tempDir, removeDir } = require('./helpers');

// The app's database module on a fresh PGlite (migrations + seed: shops 1 Bramhall, 2 Hale).
const dir = tempDir();
process.env.PGLITE_DIR = path.join(dir, 'db');
const db = require('../db');
const { createBooking, moveBooking, setStatus, BookingError } = require('../lib/bookings');

let joe; let ali; let cut; let fade; let haleCut; let client;
const at = (hhmm, day = '2027-01-05') => new Date(`${day}T${hhmm}:00Z`);

test.before(async () => {
  await db.init();
  [{ id: joe }] = await db.query(`INSERT INTO barbers (name, shop_id) VALUES ('Joe', 1) RETURNING id`);
  [{ id: ali }] = await db.query(`INSERT INTO barbers (name, shop_id) VALUES ('Ali', 1) RETURNING id`);
  await db.query('INSERT INTO barber_shops (barber_id, shop_id) VALUES ($1, 1), ($2, 1), ($1, 2)', [joe, ali]);
  [cut] = await db.query(`SELECT * FROM services WHERE shop_id = 1 AND name = 'Haircut'`);
  [fade] = await db.query(`SELECT * FROM services WHERE shop_id = 1 AND name = 'Skin/Taper Fade'`);
  [haleCut] = await db.query(`SELECT * FROM services WHERE shop_id = 2 AND name = 'Haircut'`);
  [client] = await db.query(`INSERT INTO clients (name, mobile) VALUES ('Sam', '+447700900123') RETURNING *`);
});
test.after(async () => {
  await db.close();
  removeDir(dir);
});

const book = (over = {}) => createBooking({
  shopId: 1, barberId: joe, serviceId: cut.id, startsAt: at('10:00'), channel: 'phone', createdBy: 'desk', clientId: client.id, ...over,
});
const eventsFor = (id) => db.query('SELECT actor, action, details FROM booking_events WHERE booking_id = $1 ORDER BY id', [id]);
const rawInsert = (barberId, start, end, status = 'booked') => db.query(
  `INSERT INTO bookings (shop_id, barber_id, service_id, starts_at, ends_at, price_pence, status, channel, manage_token, created_by)
   VALUES (1, $1, $2, $3, $4, 2300, $5, 'phone', md5(random()::text), 'test') RETURNING id`,
  [barberId, cut.id, start, end, status]);
// Empties the booking tables between tests (test database only).
async function clear() {
  for (const sql of ['DELETE FROM booking_events', 'DELETE FROM notifications', 'DELETE FROM holds', 'DELETE FROM bookings']) await db.query(sql);
}

// ---------- the database itself refuses double-booking ----------

test('the database refuses two overlapping bookings for one barber', async () => {
  await clear();
  await rawInsert(joe, at('10:00'), at('10:30'));
  await assert.rejects(rawInsert(joe, at('10:15'), at('10:45')), (e) => e.code === '23P01' && /bookings_no_overlap/.test(e.message));
  await assert.rejects(rawInsert(joe, at('09:45'), at('10:05')), (e) => e.code === '23P01');
  await assert.rejects(rawInsert(joe, at('09:00'), at('11:00')), (e) => e.code === '23P01');
});

test('back-to-back bookings and other barbers are fine at the database', async () => {
  await clear();
  await rawInsert(joe, at('10:00'), at('10:30'));
  await rawInsert(joe, at('10:30'), at('11:00')); // starts exactly when the other ends
  await rawInsert(joe, at('09:30'), at('10:00')); // ends exactly when the other starts
  await rawInsert(ali, at('10:00'), at('10:30')); // another barber, same time
});

test('cancelled and no-show bookings do not block the time at the database', async () => {
  await clear();
  await rawInsert(joe, at('10:00'), at('10:30'), 'cancelled');
  await rawInsert(joe, at('10:00'), at('10:30'), 'noshow');
  await rawInsert(joe, at('10:00'), at('10:30'), 'booked');
  // ...but completed and arrived ones do.
  await clear();
  await rawInsert(joe, at('10:00'), at('10:30'), 'completed');
  await assert.rejects(rawInsert(joe, at('10:00'), at('10:30'), 'booked'), (e) => e.code === '23P01');
  // A cancelled booking can't be brought back over a new one.
  await clear();
  const [{ id }] = await rawInsert(joe, at('10:00'), at('10:30'), 'cancelled');
  await rawInsert(joe, at('10:00'), at('10:30'), 'booked');
  await assert.rejects(db.query(`UPDATE bookings SET status = 'booked' WHERE id = $1`, [id]), (e) => e.code === '23P01');
});

// ---------- lib/bookings.js ----------

test('createBooking uses the service length and price and writes a created event', async () => {
  await clear();
  const b = await book({ forName: 'Sam junior', notes: 'Wants a skin fade', checkoutId: 'co1' });
  assert.equal(b.status, 'booked');
  assert.equal(new Date(b.starts_at).toISOString(), '2027-01-05T10:00:00.000Z');
  assert.equal(new Date(b.ends_at).getTime() - new Date(b.starts_at).getTime(), cut.duration_mins * 60000);
  assert.equal(b.price_pence, cut.price_pence);
  assert.equal(b.for_name, 'Sam junior');
  assert.equal(b.checkout_id, 'co1');
  assert.match(b.manage_token, /^[A-Za-z0-9_-]{32}$/);
  const ev = await eventsFor(b.id);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].action, 'created');
  assert.equal(ev[0].actor, 'desk');
  assert.equal(ev[0].details.starts_at, '2027-01-05T10:00:00.000Z');
});

test('every booking gets its own manage token', async () => {
  await clear();
  const a = await book({ startsAt: at('10:00') });
  const b = await book({ startsAt: at('10:30') });
  assert.notEqual(a.manage_token, b.manage_token);
});

test('createBooking refuses an overlapping time with SLOT_TAKEN and saves nothing', async () => {
  await clear();
  await book({ startsAt: at('10:00') });
  await assert.rejects(book({ startsAt: at('10:15') }), (e) => e instanceof BookingError && e.code === 'SLOT_TAKEN' && /That time has gone/.test(e.message));
  assert.equal((await db.query('SELECT * FROM bookings')).length, 1);
  assert.equal((await db.query('SELECT * FROM booking_events')).length, 1);
  await book({ startsAt: at('10:30') }); // back-to-back is fine
  await book({ barberId: ali, startsAt: at('10:15') }); // another barber is fine
});

test('a cancelled or no-show booking frees the time for a new one', async () => {
  await clear();
  const a = await book({ startsAt: at('10:00') });
  await setStatus(a.id, 'cancelled', 'online');
  const b = await book({ startsAt: at('10:00') });
  await setStatus(b.id, 'noshow', 'desk');
  await book({ startsAt: at('10:00') });
});

test("someone else's unexpired hold blocks the time; your own basket's, or an expired one, doesn't", async () => {
  await clear();
  await db.query(`INSERT INTO holds (barber_id, starts_at, ends_at, basket_id, expires_at) VALUES ($1, $2, $3, 'basket-A', now() + interval '10 minutes')`,
    [joe, at('11:00'), at('11:30')]);
  await db.query(`INSERT INTO holds (barber_id, starts_at, ends_at, basket_id, expires_at) VALUES ($1, $2, $3, 'basket-B', now() - interval '1 minute')`,
    [joe, at('12:00'), at('12:30')]);
  await assert.rejects(book({ startsAt: at('11:15') }), (e) => e.code === 'SLOT_TAKEN');
  await assert.rejects(book({ startsAt: at('11:15'), basketId: 'basket-Z' }), (e) => e.code === 'SLOT_TAKEN');
  await book({ startsAt: at('11:00'), basketId: 'basket-A' });
  await book({ startsAt: at('12:00') });
});

test('createBooking checks the service and barber belong to the shop', async () => {
  await clear();
  await assert.rejects(book({ serviceId: haleCut.id }), (e) => e.code === 'INVALID' && /not offered at this shop/.test(e.message));
  await assert.rejects(book({ shopId: 2, barberId: ali, serviceId: haleCut.id }), (e) => e.code === 'INVALID' && /does not work at this shop/.test(e.message));
  await book({ shopId: 2, barberId: joe, serviceId: haleCut.id }); // Joe also works at Hale
  await assert.rejects(book({ channel: 'carrier pigeon' }), (e) => e.code === 'INVALID');
  await assert.rejects(book({ startsAt: 'not a time' }), (e) => e.code === 'INVALID');
  await assert.rejects(book({ createdBy: '' }), (e) => e.code === 'INVALID');
});

test('moveBooking keeps the length, writes a moved event, and may overlap its own old time', async () => {
  await clear();
  const b = await book({ serviceId: fade.id, startsAt: at('10:00') });
  const length = new Date(b.ends_at) - new Date(b.starts_at);
  const moved = await moveBooking(b.id, { startsAt: at('10:15') }, 'online');
  assert.equal(new Date(moved.starts_at).toISOString(), '2027-01-05T10:15:00.000Z');
  assert.equal(new Date(moved.ends_at) - new Date(moved.starts_at), length);
  const ev = await eventsFor(b.id);
  assert.deepEqual(ev.map((e) => e.action), ['created', 'moved']);
  assert.equal(ev[1].details.from.starts_at, '2027-01-05T10:00:00.000Z');
  assert.equal(ev[1].details.to.starts_at, '2027-01-05T10:15:00.000Z');
});

test('moveBooking refuses a taken time and leaves the booking where it was', async () => {
  await clear();
  const a = await book({ startsAt: at('10:00') });
  await book({ startsAt: at('11:00') });
  await assert.rejects(moveBooking(a.id, { startsAt: at('11:15') }, 'desk'), (e) => e.code === 'SLOT_TAKEN');
  const [still] = await db.query('SELECT starts_at FROM bookings WHERE id = $1', [a.id]);
  assert.equal(new Date(still.starts_at).toISOString(), '2027-01-05T10:00:00.000Z');
  assert.deepEqual((await eventsFor(a.id)).map((e) => e.action), ['created']);
});

test('moveBooking can change barber, and only for barbers at that shop', async () => {
  await clear();
  const a = await book({ startsAt: at('10:00') });
  const moved = await moveBooking(a.id, { startsAt: at('10:00'), barberId: ali }, 'desk');
  assert.equal(moved.barber_id, ali);
  await book({ startsAt: at('10:00') }); // Joe is free again
  await assert.rejects(moveBooking(a.id, { startsAt: at('10:00'), shopId: 2 }, 'desk'), (e) => e.code === 'INVALID');
});

test('cancelled and completed bookings cannot be moved', async () => {
  await clear();
  const a = await book();
  await setStatus(a.id, 'cancelled', 'online');
  await assert.rejects(moveBooking(a.id, { startsAt: at('12:00') }, 'desk'), (e) => e.code === 'BAD_STATUS');
  await assert.rejects(moveBooking(999999, { startsAt: at('12:00') }, 'desk'), (e) => e.code === 'NOT_FOUND');
});

test('setStatus follows the allowed steps and logs each one', async () => {
  await clear();
  const a = await book();
  await setStatus(a.id, 'arrived', 'desk');
  await setStatus(a.id, 'completed', 'till');
  await setStatus(a.id, 'arrived', 'till', { reason: 'till entry voided' });
  const ev = await eventsFor(a.id);
  assert.deepEqual(ev.map((e) => [e.action, e.details.from, e.details.to]),
    [['created', undefined, undefined], ['status', 'booked', 'arrived'], ['status', 'arrived', 'completed'], ['status', 'completed', 'arrived']]);
  assert.equal(ev[3].details.reason, 'till entry voided');
  // Same status again changes nothing and logs nothing.
  await setStatus(a.id, 'arrived', 'desk');
  assert.equal((await eventsFor(a.id)).length, 4);
});

test('setStatus refuses steps that are not allowed', async () => {
  await clear();
  const a = await book();
  await assert.rejects(setStatus(a.id, 'completed', 'desk'), (e) => e.code === 'BAD_STATUS'); // not arrived yet
  await setStatus(a.id, 'cancelled', 'online');
  await assert.rejects(setStatus(a.id, 'booked', 'desk'), (e) => e.code === 'BAD_STATUS');
  await assert.rejects(setStatus(a.id, 'lost', 'desk'), (e) => e.code === 'INVALID');
  await assert.rejects(setStatus(999999, 'arrived', 'desk'), (e) => e.code === 'NOT_FOUND');
});

test("no-shows count against the client, and undoing one takes it back off", async () => {
  await clear();
  await db.query('UPDATE clients SET no_show_count = 0 WHERE id = $1', [client.id]);
  const a = await book();
  await setStatus(a.id, 'noshow', 'desk');
  assert.equal((await db.query('SELECT no_show_count FROM clients WHERE id = $1', [client.id]))[0].no_show_count, 1);
  await setStatus(a.id, 'booked', 'desk', { reason: 'marked by mistake' });
  assert.equal((await db.query('SELECT no_show_count FROM clients WHERE id = $1', [client.id]))[0].no_show_count, 0);
});

test('undoing a no-show fails if the time has been rebooked', async () => {
  await clear();
  const a = await book();
  await setStatus(a.id, 'noshow', 'desk');
  await book(); // someone else took the slot
  await assert.rejects(setStatus(a.id, 'booked', 'desk'), (e) => e.code === 'SLOT_TAKEN');
  const [still] = await db.query('SELECT status FROM bookings WHERE id = $1', [a.id]);
  assert.equal(still.status, 'noshow');
});

test("a service's clean-up gap (buffer) must be free too", async () => {
  await clear();
  await db.query('UPDATE services SET buffer_mins = 10 WHERE id = $1', [fade.id]);
  try {
    await book({ serviceId: fade.id, startsAt: at('10:00') }); // 10:00-10:30, then 10 min clean-up
    await assert.rejects(book({ startsAt: at('10:30') }), (e) => e.code === 'SLOT_TAKEN'); // inside the gap
    await book({ startsAt: at('10:40') }); // straight after the gap
    // A new Fade needs its own gap before the next booking.
    await book({ startsAt: at('11:30') });
    await assert.rejects(book({ serviceId: fade.id, startsAt: at('11:00') }), (e) => e.code === 'SLOT_TAKEN');
    await book({ serviceId: fade.id, startsAt: at('12:00') });
  } finally {
    await db.query('UPDATE services SET buffer_mins = 0 WHERE id = $1', [fade.id]);
  }
});

test("online bookings can't be made for services that aren't bookable online", async () => {
  await clear();
  const [wax] = await db.query(`SELECT id FROM services WHERE shop_id = 1 AND name = 'Hair Wax'`);
  await assert.rejects(book({ serviceId: wax.id, channel: 'online' }), (e) => e.code === 'INVALID' && /can't be booked online/.test(e.message));
  await book({ serviceId: wax.id, channel: 'phone' }); // the desk still can
});

test('missing or bad ids give a clear INVALID error, not a database error', async () => {
  await clear();
  await assert.rejects(book({ barberId: undefined }), (e) => e.code === 'INVALID' && /Barber/.test(e.message));
  await assert.rejects(book({ shopId: 'abc' }), (e) => e.code === 'INVALID');
  await assert.rejects(book({ serviceId: 1.5 }), (e) => e.code === 'INVALID');
  await assert.rejects(book({ clientId: 999999 }), (e) => e.code === 'INVALID' && /not found/.test(e.message));
  await assert.rejects(moveBooking('x', { startsAt: at('10:00') }, 'desk'), (e) => e.code === 'INVALID');
  await assert.rejects(setStatus(null, 'arrived', 'desk'), (e) => e.code === 'INVALID');
});

test("moving to the other shop switches to that shop's matching service", async () => {
  await clear();
  await db.query('UPDATE services SET price_pence = 2500, duration_mins = 45 WHERE id = $1', [haleCut.id]);
  try {
    const a = await book({ startsAt: at('10:00') }); // Joe, Bramhall Haircut
    const moved = await moveBooking(a.id, { startsAt: at('14:00'), shopId: 2 }, 'desk');
    assert.equal(moved.shop_id, 2);
    assert.equal(moved.service_id, haleCut.id);
    assert.equal(moved.price_pence, 2500);
    assert.equal(new Date(moved.ends_at) - new Date(moved.starts_at), 45 * 60000);
    const [ev] = (await eventsFor(a.id)).filter((e) => e.action === 'moved');
    assert.equal(ev.details.from.service_id, cut.id);
    assert.equal(ev.details.to.service_id, haleCut.id);
    // Fade isn't on Hale's list under that name... Skin/Taper Fade is, so check a service Hale lacks.
    await db.query(`UPDATE services SET active = false WHERE shop_id = 2 AND name = 'Skin/Taper Fade'`);
    const f = await book({ serviceId: fade.id, startsAt: at('16:00') });
    await assert.rejects(moveBooking(f.id, { startsAt: at('16:00'), shopId: 2 }, 'desk'), (e) => e.code === 'INVALID' && /not offered at the other shop/.test(e.message));
  } finally {
    await db.query('UPDATE services SET price_pence = $2, duration_mins = $3 WHERE id = $1', [haleCut.id, haleCut.price_pence, haleCut.duration_mins]);
    await db.query(`UPDATE services SET active = true WHERE shop_id = 2 AND name = 'Skin/Taper Fade'`);
  }
});

test('database errors become plain booking errors', () => {
  const { translateDbError } = require('../lib/bookings');
  assert.equal(translateDbError({ code: '23P01' }).code, 'SLOT_TAKEN');
  assert.equal(translateDbError({ code: '23503' }).code, 'INVALID');
  assert.equal(translateDbError({ code: '40P01' }).code, 'BUSY');
  const other = new Error('x');
  assert.equal(translateDbError(other), other);
});

test('a checkout that locks all its barbers first can book several in one transaction', async () => {
  await clear();
  const { lockBarbers } = require('../lib/bookings');
  const made = await db.transaction(async (tx) => {
    await lockBarbers(tx, ali, joe); // any order in; taken in id order
    const one = await createBooking({ shopId: 1, barberId: ali, serviceId: cut.id, startsAt: at('09:00'), channel: 'online', createdBy: 'online', checkoutId: 'co3' }, { tx });
    const two = await createBooking({ shopId: 1, barberId: joe, serviceId: cut.id, startsAt: at('09:00'), channel: 'online', createdBy: 'online', checkoutId: 'co3' }, { tx });
    return [one, two];
  });
  assert.equal(made.length, 2);
  assert.equal((await db.query(`SELECT * FROM bookings WHERE checkout_id = 'co3'`)).length, 2);
});

test('several bookings in one transaction are saved together or not at all', async () => {
  await clear();
  await book({ barberId: ali, startsAt: at('15:00') });
  await assert.rejects(db.transaction(async (tx) => {
    await createBooking({ shopId: 1, barberId: joe, serviceId: cut.id, startsAt: at('14:00'), channel: 'online', createdBy: 'online', checkoutId: 'co2' }, { tx });
    await createBooking({ shopId: 1, barberId: ali, serviceId: cut.id, startsAt: at('15:00'), channel: 'online', createdBy: 'online', checkoutId: 'co2' }, { tx });
  }), (e) => e.code === 'SLOT_TAKEN');
  assert.equal((await db.query(`SELECT * FROM bookings WHERE checkout_id = 'co2'`)).length, 0);
  assert.equal((await db.query(`SELECT * FROM booking_events WHERE details->>'channel' = 'online'`)).length, 0);
});
