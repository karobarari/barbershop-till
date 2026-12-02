// Where and when barbers work: the shops they work at, weekly hours per shop,
// and time off. Used by the admin pages; lib/availability.js reads the same tables.
//
// Changing a rota never rewrites the past: hours that were in use before today
// get an end date (valid_to = yesterday) and the new hours start today. Hours
// that start today or later are replaced outright (they're settings, and the
// admin page only ever sets hours from today). Time off is cancelled, not deleted.

const db = require('../db');
const { BookingError, toId } = require('./bookings');
const { londonTime, londonParts, addDays, isDate } = require('./availability');

const invalid = (msg) => new BookingError('INVALID', msg);
const today = (now = new Date()) => londonParts(now).date;

// 'HH:MM' -> minutes after midnight. '24:00' is allowed as an end time.
function toMins(v, field) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v ?? '').trim());
  const mins = m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
  if (!m || Number(m[2]) > 59 || mins > 1440) throw invalid(`${field} must be a time like 09:30`);
  return mins;
}
const hhmm = (mins) => `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
const overlaps = (a, b) => a.start_min < b.end_min && b.start_min < a.end_min;

// lock: inside a transaction, hold the barber row until it ends, so two rota
// saves for one barber can't both pass the overlap checks.
async function barberExists(q, barberId, { lock = false } = {}) {
  const [b] = await q.query(`SELECT id, shop_id FROM barbers WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [barberId]);
  if (!b) throw new BookingError('NOT_FOUND', 'Barber not found');
  return b;
}

// Rows in use today (and any that start later).
const CURRENT = '(valid_to IS NULL OR valid_to >= $3::date)';

/** This barber's weekly hours at a shop, as in use today: [{weekday, start, end}]. */
async function getHours(barberId, shopId, { now, tx } = {}) {
  const q = tx || db;
  const rows = await q.query(
    `SELECT weekday, start_min, end_min FROM working_hours
     WHERE barber_id = $1 AND shop_id = $2 AND ${CURRENT} AND (valid_from IS NULL OR valid_from <= $3::date)
     ORDER BY weekday, start_min`,
    [toId(barberId, 'Barber'), toId(shopId, 'Shop'), today(now)]);
  return rows.map((r) => ({ weekday: r.weekday, start: hhmm(r.start_min), end: hhmm(r.end_min) }));
}

// Ends a barber's hours at a shop from today on (see top of file).
async function endHours(tx, barberId, shopId, day) {
  await tx.query(
    'DELETE FROM working_hours WHERE barber_id = $1 AND shop_id = $2 AND valid_from >= $3::date',
    [barberId, shopId, day]);
  await tx.query(
    `UPDATE working_hours SET valid_to = $4::date
     WHERE barber_id = $1 AND shop_id = $2 AND ${CURRENT}`,
    [barberId, shopId, day, addDays(day, -1)]);
}

/**
 * Replaces a barber's weekly hours at a shop, from today.
 * hours: [{weekday 0-6 (0 = Sunday), start 'HH:MM', end 'HH:MM'}], several per day allowed.
 * Refused if they overlap each other or the barber's hours at another shop.
 */
async function setHours(barberId, shopId, hours, { now } = {}) {
  const bId = toId(barberId, 'Barber');
  const sId = toId(shopId, 'Shop');
  if (!Array.isArray(hours) || hours.length > 50) throw invalid('Hours must be a list');
  const rows = hours.map((h, i) => {
    const weekday = Number(h && h.weekday);
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) throw invalid(`Row ${i + 1}: day is not valid`);
    const row = { weekday, start_min: toMins(h.start, 'Start'), end_min: toMins(h.end, 'Finish') };
    if (row.start_min >= 1440) throw invalid('Start must be before midnight');
    if (row.end_min <= row.start_min) throw invalid('Finish must be after start');
    return row;
  });
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      if (rows[i].weekday === rows[j].weekday && overlaps(rows[i], rows[j])) throw invalid('Two periods on the same day overlap');
    }
  }
  const day = today(now);

  return db.transaction(async (tx) => {
    await barberExists(tx, bId, { lock: true });
    const [works] = await tx.query('SELECT 1 FROM barber_shops WHERE barber_id = $1 AND shop_id = $2', [bId, sId]);
    if (!works) throw invalid('Tick this shop under "Works at" first');
    const elsewhere = await tx.query(
      `SELECT w.weekday, w.start_min, w.end_min, s.name FROM working_hours w JOIN shops s ON s.id = w.shop_id
       WHERE w.barber_id = $1 AND w.shop_id <> $2 AND (w.valid_to IS NULL OR w.valid_to >= $3::date)`,
      [bId, sId, day]);
    for (const r of rows) {
      const clash = elsewhere.find((o) => o.weekday === r.weekday && overlaps(o, r));
      if (clash) throw invalid(`Those hours overlap their hours at ${clash.name}`);
    }
    await endHours(tx, bId, sId, day);
    for (const r of rows) {
      await tx.query(
        'INSERT INTO working_hours (barber_id, shop_id, weekday, start_min, end_min, valid_from) VALUES ($1, $2, $3, $4, $5, $6::date)',
        [bId, sId, r.weekday, r.start_min, r.end_min, day]);
    }
    return getHours(bId, sId, { now, tx });
  });
}

/**
 * Sets which shops a barber works at. Their home shop is always one. Taking a
 * shop away ends their hours there, and is refused while they have upcoming
 * bookings at it.
 */
async function setShops(barberId, shopIds, { now = new Date() } = {}) {
  const bId = toId(barberId, 'Barber');
  if (!Array.isArray(shopIds)) throw invalid('Shops must be a list');
  const wanted = [...new Set(shopIds.map((s) => toId(s, 'Shop')))];
  return db.transaction(async (tx) => {
    const barber = await barberExists(tx, bId, { lock: true });
    if (!wanted.includes(barber.shop_id)) throw invalid('A barber always works at their home shop');
    const known = await tx.query('SELECT id FROM shops WHERE id = ANY($1::int[])', [wanted]);
    if (known.length !== wanted.length) throw invalid('Shop not found');
    const had = (await tx.query('SELECT shop_id FROM barber_shops WHERE barber_id = $1', [bId])).map((r) => r.shop_id);
    for (const shopId of had.filter((s) => !wanted.includes(s))) {
      const [{ n }] = await tx.query(
        `SELECT COUNT(*)::int AS n FROM bookings
         WHERE barber_id = $1 AND shop_id = $2 AND status = ANY($3::text[]) AND ends_at > $4`,
        [bId, shopId, ['booked', 'arrived'], now]);
      if (n) throw invalid(`They have ${n} booking${n === 1 ? '' : 's'} still to come (or in progress) at that shop. Move them first.`);
      await endHours(tx, bId, shopId, today(now));
      await tx.query('DELETE FROM barber_shops WHERE barber_id = $1 AND shop_id = $2', [bId, shopId]);
    }
    for (const shopId of wanted) {
      await tx.query('INSERT INTO barber_shops (barber_id, shop_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [bId, shopId]);
    }
    return wanted.sort((a, b) => a - b);
  });
}

const OFF_SELECT = `
  SELECT t.id, t.barber_id, b.name AS barber_name, t.starts_at, t.ends_at, t.reason,
         to_char(t.starts_at AT TIME ZONE 'Europe/London', 'YYYY-MM-DD HH24:MI') AS starts_local,
         to_char(t.ends_at AT TIME ZONE 'Europe/London', 'YYYY-MM-DD HH24:MI') AS ends_local
  FROM time_off t JOIN barbers b ON b.id = t.barber_id`;

/** Time off that hasn't finished yet, soonest first. barberId optional. */
async function listTimeOff({ barberId, now = new Date() } = {}) {
  const bId = toId(barberId, 'Barber', { optional: true });
  return db.query(
    `${OFF_SELECT} WHERE t.cancelled_at IS NULL AND t.ends_at > $1 AND ($2::int IS NULL OR t.barber_id = $2::int) ORDER BY t.starts_at, t.id`,
    [now, bId]);
}

/**
 * Adds time off. Dates are UK dates; leave the times out for whole days
 * (from the start of fromDate to the end of toDate).
 * Returns { timeOff, clashes }: clashes are bookings still to come in that time,
 * which need moving.
 */
async function addTimeOff({ barberId, fromDate, fromTime, toDate, toTime, reason, now = new Date() }) {
  const bId = toId(barberId, 'Barber');
  const endDate = toDate || fromDate;
  if (!isDate(fromDate) || !isDate(endDate)) throw invalid('Choose the dates');
  const start = londonTime(fromDate, fromTime ? toMins(fromTime, 'From time') : 0);
  const end = londonTime(endDate, toTime ? toMins(toTime, 'To time') : 1440);
  if (end <= start) throw invalid('The end must be after the start');
  if (end - start > 366 * 24 * 3600 * 1000) throw invalid('Time off can be a year at most');
  const text = reason ? String(reason).trim().slice(0, 200) : null;
  await barberExists(db, bId);
  const [row] = await db.query(
    'INSERT INTO time_off (barber_id, starts_at, ends_at, reason) VALUES ($1, $2, $3, $4) RETURNING id',
    [bId, start, end, text || null]);
  const [timeOff] = await db.query(`${OFF_SELECT} WHERE t.id = $1`, [row.id]);
  const clashes = await db.query(
    `SELECT id, for_name, to_char(starts_at AT TIME ZONE 'Europe/London', 'YYYY-MM-DD HH24:MI') AS starts_local
     FROM bookings WHERE barber_id = $1 AND status = ANY($2::text[]) AND starts_at < $4 AND ends_at > GREATEST($3::timestamptz, $5::timestamptz)
     ORDER BY starts_at`,
    [bId, ['booked', 'arrived'], start, end, now]);
  return { timeOff, clashes };
}

/** Cancels time off (a holiday called off). Kept with cancelled_at set. Past time off can't be cancelled. */
async function removeTimeOff(id, { now = new Date() } = {}) {
  const rows = await db.query(
    'UPDATE time_off SET cancelled_at = now() WHERE id = $1 AND cancelled_at IS NULL AND ends_at > $2 RETURNING id',
    [toId(id, 'Time off'), now]);
  if (!rows.length) throw new BookingError('NOT_FOUND', 'Time off not found, already removed or already over');
}

module.exports = { getHours, setHours, setShops, listTimeOff, addTimeOff, removeTimeOff, toMins };
