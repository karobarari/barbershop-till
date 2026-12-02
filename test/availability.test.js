const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { tempDir, removeDir } = require('./helpers');

const dir = tempDir();
process.env.PGLITE_DIR = path.join(dir, 'db');
const db = require('../db');
const { createBooking, setStatus } = require('../lib/bookings');
const {
  startsForDay, freeStarts, deskStarts, anyBarber, londonTime, londonParts, addDays, isDate,
} = require('../lib/availability');

const z = (s) => new Date(s); // a UTC instant
const times = (list) => list.map((s) => s.time);
const day = (over) => startsForDay({ date: '2027-01-05', hours: [{ start_min: 9 * 60, end_min: 12 * 60 }], durationMins: 30, now: z('2027-01-01T00:00Z'), ...over });

// ---------- UK time ----------

test('UK times convert to UTC in winter and summer', () => {
  assert.equal(londonTime('2027-01-05', 9 * 60).toISOString(), '2027-01-05T09:00:00.000Z');
  assert.equal(londonTime('2027-06-01', 9 * 60).toISOString(), '2027-06-01T08:00:00.000Z');
  assert.equal(londonTime('2027-01-05', 1440).toISOString(), '2027-01-06T00:00:00.000Z');
  assert.deepEqual(londonParts(z('2027-06-01T23:30Z')), { date: '2027-06-02', minutes: 30 });
});

test('UK times on the clock-change days', () => {
  // 28 Mar 2027: 01:00 GMT becomes 02:00 BST; 01:30 doesn't exist and counts as 02:30 BST.
  assert.equal(londonTime('2027-03-28', 60 + 30).toISOString(), '2027-03-28T01:30:00.000Z');
  assert.equal(londonTime('2027-03-28', 10 * 60).toISOString(), '2027-03-28T09:00:00.000Z');
  // 31 Oct 2027: 02:00 BST becomes 01:00 GMT; 01:30 happens twice and means the first.
  assert.equal(londonTime('2027-10-31', 60 + 30).toISOString(), '2027-10-31T00:30:00.000Z');
  assert.equal(londonTime('2027-10-31', 10 * 60).toISOString(), '2027-10-31T10:00:00.000Z');
});

test('dates', () => {
  assert.equal(addDays('2027-01-31', 1), '2027-02-01');
  assert.equal(addDays('2027-12-31', 1), '2028-01-01');
  assert.ok(isDate('2027-02-28'));
  assert.ok(!isDate('2027-02-30'));
  assert.ok(!isDate('5/1/2027'));
});

// ---------- the calculation ----------

test('every quarter hour inside working hours, ending by closing', () => {
  const list = day();
  assert.equal(list[0].time, '09:00');
  assert.equal(list.at(-1).time, '11:30');
  assert.equal(list.length, 11);
  assert.equal(list[0].startsAt.toISOString(), '2027-01-05T09:00:00.000Z');
});

test('a barber off that day has no times', () => {
  assert.deepEqual(day({ hours: [] }), []);
});

test('split shifts: nothing that runs into the break; touching periods join up', () => {
  const split = day({ hours: [{ start_min: 540, end_min: 600 }, { start_min: 660, end_min: 720 }], durationMins: 45 });
  assert.deepEqual(times(split), ['09:00', '09:15', '11:00', '11:15']);
  const joined = day({ hours: [{ start_min: 540, end_min: 600 }, { start_min: 600, end_min: 660 }], durationMins: 60 });
  assert.deepEqual(times(joined), ['09:00', '09:15', '09:30', '09:45', '10:00']);
});

test('working hours that start off the quarter hour', () => {
  assert.equal(day({ hours: [{ start_min: 9 * 60 + 10, end_min: 10 * 60 }] })[0].time, '09:15');
});

test('back-to-back: a booking ending exactly when another starts is fine', () => {
  const list = times(day({ bookings: [{ id: 1, starts_at: z('2027-01-05T10:00Z'), ends_at: z('2027-01-05T10:30Z'), status: 'booked' }] }));
  assert.ok(list.includes('09:30')); // ends 10:00, exactly when the booking starts
  assert.ok(!list.includes('09:45'));
  assert.ok(!list.includes('10:00'));
  assert.ok(!list.includes('10:15'));
  assert.ok(list.includes('10:30')); // starts exactly when the booking ends
});

test('buffers: an existing booking\'s clean-up gap and the new service\'s own', () => {
  const booking = { id: 1, starts_at: z('2027-01-05T10:00Z'), ends_at: z('2027-01-05T10:30Z'), status: 'booked', buffer_mins: 10 };
  const after = times(day({ bookings: [booking] }));
  assert.ok(!after.includes('10:30'));
  assert.ok(after.includes('10:45'));
  const own = times(day({ bookings: [{ ...booking, buffer_mins: 0 }], bufferMins: 15 }));
  assert.ok(!own.includes('09:30')); // 09:30 + 30 + 15 runs into 10:00
  assert.ok(own.includes('09:15'));
  // The last cut can finish at closing with its clean-up after.
  assert.equal(times(day({ bufferMins: 15 })).at(-1), '11:30');
});

test('cancelled and no-show bookings don\'t block; arrived and completed do', () => {
  const at10 = (status) => ({ id: 1, starts_at: z('2027-01-05T10:00Z'), ends_at: z('2027-01-05T10:30Z'), status });
  for (const s of ['cancelled', 'noshow']) assert.ok(times(day({ bookings: [at10(s)] })).includes('10:00'), s);
  for (const s of ['booked', 'arrived', 'completed']) assert.ok(!times(day({ bookings: [at10(s)] })).includes('10:00'), s);
});

test('a booking being moved doesn\'t block itself', () => {
  const b = { id: 7, starts_at: z('2027-01-05T10:00Z'), ends_at: z('2027-01-05T10:30Z'), status: 'booked' };
  assert.ok(times(day({ bookings: [b], ignoreBookingId: 7 })).includes('10:15'));
  assert.ok(!times(day({ bookings: [b], ignoreBookingId: 8 })).includes('10:15'));
});

test('holds block until they expire, except for their own basket', () => {
  const hold = { starts_at: z('2027-01-05T10:00Z'), ends_at: z('2027-01-05T10:30Z'), basket_id: 'abc', expires_at: z('2027-01-05T08:10Z') };
  const now = z('2027-01-05T08:00Z');
  assert.ok(!times(day({ holds: [hold], now })).includes('10:00'));
  assert.ok(times(day({ holds: [hold], now, basketId: 'abc' })).includes('10:00'));
  assert.ok(times(day({ holds: [hold], now: z('2027-01-05T08:10Z') })).includes('10:00'));
});

test('time off across midnight blocks the morning after', () => {
  const list = day({
    hours: [{ start_min: 540, end_min: 1020 }],
    timeOff: [{ starts_at: z('2027-01-04T22:00Z'), ends_at: z('2027-01-05T11:00Z') }],
  });
  assert.equal(list[0].time, '11:00');
});

test('the earliest time limits the first start (minimum notice)', () => {
  assert.equal(day({ earliest: z('2027-01-05T09:50Z').getTime() })[0].time, '10:00');
  assert.equal(day({ earliest: z('2027-01-05T10:20Z').getTime() })[0].time, '10:30');
});

test('clocks going forward (28 Mar 2027): UK times and real lengths are right', () => {
  const morning = day({ date: '2027-03-28', hours: [{ start_min: 600, end_min: 720 }] });
  assert.equal(morning[0].time, '10:00');
  assert.equal(morning[0].startsAt.toISOString(), '2027-03-28T09:00:00.000Z');
  assert.equal(morning.at(-1).time, '11:30');
  // Midnight to 04:00 is only 3 real hours that night, and 01:xx never shows.
  const night = day({ date: '2027-03-28', hours: [{ start_min: 0, end_min: 240 }], durationMins: 15 });
  assert.equal(night.length, 12);
  assert.ok(!night.some((s) => s.time.startsWith('01:')));
  assert.deepEqual(times(night).slice(3, 5), ['00:45', '02:00']);
  // A booking at 00:30 GMT for an hour runs to 02:30 BST.
  const b = { id: 1, starts_at: z('2027-03-28T00:30Z'), ends_at: z('2027-03-28T01:30Z'), status: 'booked' };
  const around = times(day({ date: '2027-03-28', hours: [{ start_min: 0, end_min: 240 }], durationMins: 15, bookings: [b] }));
  assert.ok(!around.includes('02:15'));
  assert.ok(around.includes('02:30'));
});

test('clocks going back (31 Oct 2027): UK times and real lengths are right', () => {
  const morning = day({ date: '2027-10-31', hours: [{ start_min: 600, end_min: 720 }] });
  assert.equal(morning[0].time, '10:00');
  assert.equal(morning[0].startsAt.toISOString(), '2027-10-31T10:00:00.000Z');
  // Midnight to 04:00 is 5 real hours that night, and 01:00 shows twice.
  const night = day({ date: '2027-10-31', hours: [{ start_min: 0, end_min: 240 }], durationMins: 15 });
  assert.equal(night.length, 20);
  assert.equal(times(night).filter((t) => t === '01:00').length, 2);
  assert.equal(night[0].startsAt.toISOString(), '2027-10-30T23:00:00.000Z');
  assert.equal(night.at(-1).startsAt.toISOString(), '2027-10-31T03:45:00.000Z');
});

test('the summer day before and after the change uses BST', () => {
  assert.equal(day({ date: '2027-03-29' })[0].startsAt.toISOString(), '2027-03-29T08:00:00.000Z');
  assert.equal(day({ date: '2027-10-30' })[0].startsAt.toISOString(), '2027-10-30T08:00:00.000Z');
  assert.equal(day({ date: '2027-11-01' })[0].startsAt.toISOString(), '2027-11-01T09:00:00.000Z');
});

// ---------- with the database ----------

let joe; let ali; let cut; let wax; let lena;
const tue = '2027-01-05'; // a Tuesday in winter, so UK time = UTC
const at = (hhmm, d = tue) => new Date(`${d}T${hhmm}:00Z`);
const NOW = at('08:00');

async function clear() {
  for (const sql of ['DELETE FROM booking_events', 'DELETE FROM holds', 'DELETE FROM bookings', 'DELETE FROM time_off', "DELETE FROM settings WHERE key IN ('min_notice_mins', 'booking_window_days')"]) await db.query(sql);
}
const book = (barberId, hhmm, over = {}) => createBooking({
  shopId: 1, barberId, serviceId: cut.id, startsAt: at(hhmm), channel: 'phone', createdBy: 'test', ...over,
});

test.before(async () => {
  await db.init();
  [{ id: joe }] = await db.query(`INSERT INTO barbers (name, shop_id, sort) VALUES ('Joe', 1, 1) RETURNING id`);
  [{ id: ali }] = await db.query(`INSERT INTO barbers (name, shop_id, sort) VALUES ('Ali', 1, 2) RETURNING id`);
  [{ id: lena }] = await db.query(`INSERT INTO barbers (name, shop_id) VALUES ('Lena', 2) RETURNING id`);
  await db.query('INSERT INTO barber_shops (barber_id, shop_id) VALUES ($1, 1), ($2, 1), ($3, 2)', [joe, ali, lena]);
  // Joe and Ali: every day 09:00-17:00 at Bramhall.
  for (const b of [joe, ali]) {
    for (let wd = 0; wd < 7; wd++) {
      await db.query('INSERT INTO working_hours (barber_id, shop_id, weekday, start_min, end_min) VALUES ($1, 1, $2, 540, 1020)', [b, wd]);
    }
  }
  [cut] = await db.query(`SELECT * FROM services WHERE shop_id = 1 AND name = 'Haircut'`);
  [wax] = await db.query(`SELECT * FROM services WHERE shop_id = 1 AND lower(name) = 'hair wax'`);
});
test.after(async () => {
  await db.close();
  removeDir(dir);
});

const online = (over = {}) => freeStarts({ barberId: joe, shopId: 1, date: tue, serviceId: cut.id, now: NOW, ...over });

test('freeStarts gives the day\'s times, minus bookings', async () => {
  await clear();
  await book(joe, '10:00');
  const list = times(await online());
  assert.equal(list[0], '09:00');
  assert.equal(list.at(-1), '16:30');
  assert.ok(!list.includes('10:00'));
  assert.ok(list.includes('10:30'));
});

test('every time offered can actually be booked, and then disappears', async () => {
  await clear();
  const first = (await online())[0];
  await book(joe, '09:00', { startsAt: first.startsAt });
  assert.ok(!times(await online()).includes(first.time));
});

test('online needs 30 minutes\' notice; the front desk doesn\'t but can\'t book the past', async () => {
  await clear();
  const now = at('09:50');
  assert.equal((await online({ now }))[0].time, '10:30');
  assert.equal((await deskStarts({ barberId: joe, shopId: 1, date: tue, serviceId: cut.id, now }))[0].time, '10:00');
  assert.deepEqual(await online({ now, date: '2027-01-04' }), []);
});

test('minimum notice and booking window come from settings', async () => {
  await clear();
  assert.ok((await online({ date: addDays(tue, 28) })).length > 0);
  assert.deepEqual(await online({ date: addDays(tue, 29) }), []);
  // The desk can book further ahead.
  assert.ok((await deskStarts({ barberId: joe, shopId: 1, date: addDays(tue, 60), serviceId: cut.id, now: NOW })).length > 0);
  await db.query(`INSERT INTO settings (key, value) VALUES ('booking_window_days', '7'), ('min_notice_mins', '120')`);
  assert.deepEqual(await online({ date: addDays(tue, 8) }), []);
  assert.equal((await online({ now: at('09:00') }))[0].time, '11:00');
});

test('time off blocks the barber', async () => {
  await clear();
  await db.query('INSERT INTO time_off (barber_id, starts_at, ends_at, reason) VALUES ($1, $2, $3, $4)', [joe, at('12:00'), at('14:00'), 'dentist']);
  const list = times(await online());
  assert.ok(list.includes('11:30'));
  assert.ok(!list.includes('12:00'));
  assert.ok(!list.includes('13:45'));
  assert.ok(list.includes('14:00'));
});

test('a rota change on a date: valid_from and valid_to', async () => {
  await clear();
  const newRota = '2027-01-12';
  await db.query(
    `INSERT INTO working_hours (barber_id, shop_id, weekday, start_min, end_min, valid_from) VALUES ($1, 2, 2, 600, 720, $2)`,
    [lena, newRota]);
  const [haleCut] = await db.query(`SELECT id FROM services WHERE shop_id = 2 AND name = 'Haircut'`);
  const at2 = (date) => freeStarts({ barberId: lena, shopId: 2, date, serviceId: haleCut.id, now: NOW });
  assert.deepEqual(await at2(tue), []); // before the new rota starts she has no Tuesday hours
  assert.deepEqual(times(await at2(newRota)).slice(0, 2), ['10:00', '10:15']);
});

test('bookings at the other shop block the barber too', async () => {
  await clear();
  await db.query('INSERT INTO barber_shops (barber_id, shop_id) VALUES ($1, 2) ON CONFLICT DO NOTHING', [joe]);
  const [haleCut] = await db.query(`SELECT id FROM services WHERE shop_id = 2 AND name = 'Haircut'`);
  await createBooking({ shopId: 2, barberId: joe, serviceId: haleCut.id, startsAt: at('10:00'), channel: 'phone', createdBy: 'test' });
  assert.ok(!times(await online()).includes('10:00'));
});

test('a moved booking doesn\'t block its own time; a cancelled one frees it', async () => {
  await clear();
  const b = await book(joe, '10:00');
  assert.ok(times(await online({ ignoreBookingId: b.id })).includes('10:15'));
  await setStatus(b.id, 'cancelled', 'test');
  assert.ok(times(await online()).includes('10:00'));
});

test('Hair Wax can\'t be booked online; wrong shop or barber is refused', async () => {
  await clear();
  await assert.rejects(online({ serviceId: wax.id }), (e) => e.code === 'INVALID');
  assert.ok((await deskStarts({ barberId: joe, shopId: 1, date: tue, serviceId: wax.id, now: NOW })).length > 0);
  await assert.rejects(online({ barberId: lena }), (e) => e.code === 'INVALID');
  await assert.rejects(online({ date: '05/01/2027' }), (e) => e.code === 'INVALID');
});

test('anyBarber picks the free barber with the fewest bookings that day', async () => {
  await clear();
  const pick = (hhmm, over = {}) => anyBarber({ shopId: 1, date: tue, serviceId: cut.id, start: at(hhmm), now: NOW, ...over });
  assert.equal(await pick('12:00'), joe); // a tie goes to the first in admin order
  await book(joe, '09:00');
  await book(joe, '09:30');
  await book(ali, '10:00');
  assert.equal(await pick('12:00'), ali); // Ali has 1, Joe has 2
  assert.equal(await pick('10:00'), joe); // Ali is busy then
  await book(joe, '11:00');
  await book(ali, '11:00');
  assert.equal(await pick('11:00'), null); // nobody free
  assert.equal(await pick('12:07'), null); // not a start time
});

test('a moved booking keeps its own length after the service\'s length changes', async () => {
  await clear();
  const b = await book(joe, '10:00'); // 30 minutes
  await book(joe, '11:00');
  await db.query('UPDATE services SET duration_mins = 60 WHERE id = $1', [cut.id]);
  try {
    const moving = times(await online({ ignoreBookingId: b.id }));
    assert.ok(moving.includes('10:30')); // 30 minutes still fits before 11:00
    assert.ok(!times(await online()).includes('10:00')); // a new 60-minute cut doesn't
  } finally {
    await db.query('UPDATE services SET duration_mins = 30 WHERE id = $1', [cut.id]);
  }
});

test('blank or non-number settings fall back to the defaults', async () => {
  await clear();
  await db.query(`INSERT INTO settings (key, value) VALUES ('booking_window_days', ''), ('min_notice_mins', 'abc')`);
  assert.ok((await online({ date: addDays(tue, 28) })).length > 0);
  assert.equal((await online({ now: at('09:50') }))[0].time, '10:30');
});

test('anyBarber doesn\'t count the booking being moved', async () => {
  await clear();
  const mine = await book(joe, '09:00');
  await book(ali, '09:00');
  // Without ignoring it, it's a tie (1 each) and Joe wins on order anyway; give Ali the edge in order to test.
  await db.query('UPDATE barbers SET sort = 0 WHERE id = $1', [ali]);
  try {
    const pick = (over) => anyBarber({ shopId: 1, date: tue, serviceId: cut.id, start: at('12:00'), now: NOW, ...over });
    assert.equal(await pick({}), ali);
    assert.equal(await pick({ ignoreBookingId: mine.id }), joe);
  } finally {
    await db.query('UPDATE barbers SET sort = 1 WHERE id = $1', [joe]);
    await db.query('UPDATE barbers SET sort = 2 WHERE id = $1', [ali]);
  }
});
