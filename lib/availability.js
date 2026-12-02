// Free appointment times.
//
// startsForDay() is the calculation itself: pure, no database, given one barber's
// rows for one day. freeStarts() (online), deskStarts() (front desk) and
// anyBarber() load those rows and call it.
//
// A start time s is free when:
// - s is on a quarter hour (09:00, 09:15...) inside one of the barber's working
//   periods that day, and the service itself ends by the end of that period (the
//   clean-up gap after it may run past closing);
// - [s, s + duration + buffer) doesn't touch: time off, a booking that holds time
//   (with that booking's own buffer after it), or someone else's unexpired hold.
//   A hold's ends_at already includes its service's buffer (whoever creates
//   holds must store start + duration + buffer), as assertFree() assumes too.
//   This is the same rule lib/bookings.js assertFree() uses, so any time offered
//   here can be booked;
// - online only: s is at least the minimum notice from now (setting
//   min_notice_mins, default 30) and the day is within the booking window
//   (booking_window_days, default 28). The front desk has neither, but still
//   can't book in the past.
//
// Days and working hours are in UK time (Europe/London); everything stored is UTC.

const db = require('../db');
const { BookingError, HOLDS_TIME, barberWorksAt, toId, toDate } = require('./bookings');

const TZ = 'Europe/London';
const MINUTE = 60000;
const DAY = 24 * 60 * MINUTE;
const STEP_MINS = 15;
// Longest a booking can reach past the end of its day: 8h service + 2h buffer.
const SPILL = 10 * 60 * MINUTE;
const SETTING_DEFAULTS = { min_notice_mins: 30, booking_window_days: 28 };

// ---------- UK time ----------

const londonFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});

const toMs = (v) => (v instanceof Date ? v.getTime() : typeof v === 'number' ? v : new Date(v).getTime());

// The UK date ('YYYY-MM-DD') and minutes after midnight of an instant.
function londonParts(when) {
  const p = {};
  for (const { type, value } of londonFormat.formatToParts(new Date(toMs(when)))) p[type] = value;
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}

function dateMs(date) {
  const [y, m, d] = date.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}
const addDays = (date, n) => new Date(dateMs(date) + n * DAY).toISOString().slice(0, 10);
const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && addDays(v, 0) === v;
const weekdayOf = (date) => new Date(dateMs(date)).getUTCDay(); // 0 = Sunday
const hhmm = (mins) => `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;

// Minutes the UK is ahead of UTC at an instant: 60 in summer (BST), 0 in winter.
function offsetMins(ms) {
  const m = Math.floor(ms / MINUTE) * MINUTE;
  const { date, minutes } = londonParts(m);
  return (dateMs(date) + minutes * MINUTE - m) / MINUTE;
}

// The instant of a UK date and time (minutes after midnight; 1440 = next midnight).
// On the autumn change 01:00-01:59 happens twice: this gives the first (BST).
// On the spring change 01:00-01:59 doesn't exist: this gives the time an hour
// later, e.g. 01:30 becomes 02:30 BST.
function londonTime(date, minutes) {
  const naive = dateMs(date) + minutes * MINUTE;
  for (const off of [60, 0]) {
    const t = naive - off * MINUTE;
    if (offsetMins(t) === off) return new Date(t);
  }
  return new Date(naive - offsetMins(naive - 60 * MINUTE) * MINUTE);
}

// ---------- the calculation ----------

/**
 * Free start times for one barber on one day. Pure: everything comes in as rows.
 *   date:     'YYYY-MM-DD' (UK)
 *   hours:    [{start_min, end_min}] this barber's working periods at this shop that day
 *   timeOff:  [{starts_at, ends_at}]
 *   bookings: [{id, starts_at, ends_at, status, buffer_mins}] this barber's, any shop
 *   holds:    [{starts_at, ends_at, expires_at, basket_id}]
 *   durationMins, bufferMins: the service being booked
 *   earliest: no start before this instant (null = no limit)
 *   now:      for hold expiry
 *   ignoreBookingId: a booking being moved doesn't block itself
 *   basketId: that basket's own holds don't block it
 * Returns [{ startsAt: Date, time: 'HH:MM' (UK) }] in time order.
 */
function startsForDay({
  date, hours = [], timeOff = [], bookings = [], holds = [], durationMins, bufferMins = 0,
  earliest = null, now = Date.now(), ignoreBookingId = null, basketId = null,
}) {
  const nowMs = toMs(now);
  const periods = hours
    .map((h) => [londonTime(date, h.start_min).getTime(), londonTime(date, h.end_min).getTime()])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  // Join overlapping or touching periods (09:00-12:00 + 12:00-17:00 is one day).
  const merged = [];
  for (const p of periods) {
    const last = merged[merged.length - 1];
    if (last && p[0] <= last[1]) last[1] = Math.max(last[1], p[1]);
    else merged.push([...p]);
  }

  const busy = [
    ...timeOff.map((t) => [toMs(t.starts_at), toMs(t.ends_at)]),
    ...bookings
      .filter((b) => HOLDS_TIME.includes(b.status ?? 'booked') && (ignoreBookingId === null || b.id !== ignoreBookingId))
      .map((b) => [toMs(b.starts_at), toMs(b.ends_at) + (b.buffer_mins || 0) * MINUTE]),
    ...holds
      .filter((h) => toMs(h.expires_at) > nowMs && (basketId === null || h.basket_id !== basketId))
      .map((h) => [toMs(h.starts_at), toMs(h.ends_at)]),
  ];

  const length = durationMins * MINUTE;
  const taken = (durationMins + bufferMins) * MINUTE;
  const step = STEP_MINS * MINUTE;
  const out = [];
  for (const [from, to] of merged) {
    // UK quarter hours are UTC quarter hours (the offset is whole hours).
    for (let s = Math.ceil(from / step) * step; s + length <= to; s += step) {
      if (earliest !== null && s < earliest) continue;
      const e = s + taken;
      if (busy.some(([bs, be]) => bs < e && be > s)) continue;
      out.push({ startsAt: new Date(s), time: hhmm(londonParts(s).minutes) });
    }
  }
  return out;
}

// ---------- loading from the database ----------

async function getSettings(q = db) {
  const rows = await q.query('SELECT key, value FROM settings WHERE key = ANY($1::text[])', [Object.keys(SETTING_DEFAULTS)]);
  const out = { ...SETTING_DEFAULTS };
  for (const r of rows) {
    // Whole numbers only: a blank box must not become 0.
    if (/^\s*\d+\s*$/.test(r.value)) out[r.key] = Number(r.value);
  }
  return out;
}

// One barber's rows for one UK day at one shop. Bookings, time off and holds
// count at either shop.
async function loadDay(q, { barberId, shopId, date, now, ignoreBookingId, basketId }) {
  const from = londonTime(date, 0);
  const to = new Date(londonTime(addDays(date, 1), 0).getTime() + SPILL);
  const hours = await q.query(
    `SELECT start_min, end_min FROM working_hours
     WHERE barber_id = $1 AND shop_id = $2 AND weekday = $3
       AND (valid_from IS NULL OR valid_from <= $4::date) AND (valid_to IS NULL OR valid_to >= $4::date)`,
    [barberId, shopId, weekdayOf(date), date]);
  const timeOff = await q.query(
    'SELECT starts_at, ends_at FROM time_off WHERE barber_id = $1 AND cancelled_at IS NULL AND starts_at < $3 AND ends_at > $2',
    [barberId, from, to]);
  const bookings = await q.query(
    `SELECT b.id, b.starts_at, b.ends_at, b.status, s.buffer_mins
     FROM bookings b JOIN services s ON s.id = b.service_id
     WHERE b.barber_id = $1 AND b.status = ANY($2::text[])
       AND b.starts_at < $4 AND b.ends_at + s.buffer_mins * interval '1 minute' > $3
       AND ($5::int IS NULL OR b.id <> $5::int)`,
    [barberId, HOLDS_TIME, from, to, ignoreBookingId]);
  const holds = await q.query(
    `SELECT starts_at, ends_at, expires_at, basket_id FROM holds
     WHERE barber_id = $1 AND expires_at > $4 AND starts_at < $3 AND ends_at > $2
       AND ($5::text IS NULL OR basket_id <> $5::text)`,
    [barberId, from, to, new Date(now), basketId]);
  return { hours, timeOff, bookings, holds };
}

async function serviceAt(q, serviceId, shopId, online) {
  const [service] = await q.query(
    'SELECT id, name, duration_mins, buffer_mins, active, bookable_online FROM services WHERE id = $1 AND shop_id = $2',
    [serviceId, shopId]);
  if (!service || !service.active) throw new BookingError('INVALID', 'That service is not offered at this shop');
  if (online && !service.bookable_online) throw new BookingError('INVALID', `${service.name} can't be booked online`);
  return service;
}

function checkDate(date) {
  if (!isDate(date)) throw new BookingError('INVALID', 'Date must be YYYY-MM-DD');
}

async function starts(opts, online) {
  const q = opts.tx || db;
  const barberId = toId(opts.barberId, 'Barber');
  const shopId = toId(opts.shopId, 'Shop');
  const serviceId = toId(opts.serviceId, 'Service');
  const ignoreBookingId = toId(opts.ignoreBookingId, 'Booking', { optional: true });
  const basketId = opts.basketId ? String(opts.basketId) : null;
  const nowMs = toDate(opts.now ?? new Date(), 'now').getTime();
  checkDate(opts.date);
  const { date } = opts;

  const service = await serviceAt(q, serviceId, shopId, online);
  if (!(await barberWorksAt(q, barberId, shopId))) throw new BookingError('INVALID', 'That barber does not work at this shop');

  const today = londonParts(nowMs).date;
  if (date < today) return [];
  let earliest = nowMs;
  if (online) {
    const settings = await getSettings(q);
    if (date > addDays(today, settings.booking_window_days)) return [];
    earliest = nowMs + settings.min_notice_mins * MINUTE;
  }
  // A booking being moved keeps its own length while it stays on the same
  // service (moveBooking does the same), even if the service's length changed since.
  let durationMins = service.duration_mins;
  if (ignoreBookingId !== null) {
    const [moving] = await q.query('SELECT service_id, starts_at, ends_at FROM bookings WHERE id = $1', [ignoreBookingId]);
    if (moving && moving.service_id === serviceId) {
      durationMins = Math.round((new Date(moving.ends_at).getTime() - new Date(moving.starts_at).getTime()) / MINUTE);
    }
  }
  const day = await loadDay(q, { barberId, shopId, date, now: nowMs, ignoreBookingId, basketId });
  return startsForDay({
    ...day, date, durationMins, bufferMins: service.buffer_mins,
    earliest, now: nowMs, ignoreBookingId, basketId,
  });
}

/**
 * Free start times for clients booking online.
 * { barberId, shopId, date: 'YYYY-MM-DD', serviceId, now?, ignoreBookingId?, basketId?, tx? }
 */
const freeStarts = (opts) => starts(opts, true);

/** The same for the front desk: no minimum notice or booking window, any active service. */
const deskStarts = (opts) => starts(opts, false);

/**
 * Picks a barber for "anyone" at this shop: of those free at start, the one with
 * the fewest bookings that day (ties: barber order in admin). null if nobody is free.
 * { shopId, date, serviceId, start, now?, desk?, basketId?, ignoreBookingId?, tx? }
 * ignoreBookingId: a booking being moved to "anyone" doesn't count for its barber.
 */
async function anyBarber(opts) {
  const q = opts.tx || db;
  const shopId = toId(opts.shopId, 'Shop');
  checkDate(opts.date);
  const start = toDate(opts.start, 'Start time').getTime();
  const barbers = await q.query(
    `SELECT br.id FROM barbers br JOIN barber_shops bs ON bs.barber_id = br.id
     WHERE bs.shop_id = $1 AND br.active ORDER BY br.sort, br.id`, [shopId]);

  const free = [];
  for (const { id } of barbers) {
    const list = await starts({ ...opts, barberId: id }, !opts.desk);
    if (list.some((s) => s.startsAt.getTime() === start)) free.push(id);
  }
  if (!free.length) return null;

  const counts = await q.query(
    `SELECT barber_id, COUNT(*)::int AS n FROM bookings
     WHERE barber_id = ANY($1::int[]) AND status = ANY($2::text[]) AND starts_at >= $3 AND starts_at < $4
       AND ($5::int IS NULL OR id <> $5::int)
     GROUP BY barber_id`,
    [free, HOLDS_TIME, londonTime(opts.date, 0), londonTime(addDays(opts.date, 1), 0),
      toId(opts.ignoreBookingId, 'Booking', { optional: true })]);
  const n = new Map(counts.map((c) => [c.barber_id, c.n]));
  let best = free[0];
  for (const id of free) if ((n.get(id) || 0) < (n.get(best) || 0)) best = id;
  return best;
}

module.exports = {
  freeStarts, deskStarts, anyBarber, startsForDay, getSettings,
  londonTime, londonParts, addDays, isDate, weekdayOf, SETTING_DEFAULTS, STEP_MINS,
};
