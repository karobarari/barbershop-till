// Every change to a booking goes through here. Each function runs in one
// transaction that also writes a booking_events row, so a booking never changes
// without a record of who changed it, and queues the client's texts and emails
// (lib/notify.js: reminder, moved, cancelled). Call notify.kick() after the
// transaction to send them straight away.
//
// Double-booking is stopped twice: the database's bookings_no_overlap rule, and a
// check here (under a per-barber advisory lock) that also covers basket holds and
// each service's clean-up gap (buffer), and gives a clear "that time has gone"
// error instead of a database error.
//
// Each function takes an optional { tx } so several changes (e.g. a whole basket
// at checkout) can share one transaction; otherwise it opens its own. When one
// transaction books several barbers, call lockBarbers(tx, ...allBarberIds) first,
// so every checkout takes its locks in the same order and can't deadlock another.

const crypto = require('crypto');
const db = require('../db');
const notify = require('./notify');

const STATUSES = ['booked', 'arrived', 'completed', 'cancelled', 'noshow'];
const CHANNELS = ['online', 'phone', 'walkin'];
// Statuses that hold the barber's time (the others free it up).
const HOLDS_TIME = ['booked', 'arrived', 'completed'];

// Allowed status changes. Anything else is refused.
const TRANSITIONS = {
  booked: ['arrived', 'cancelled', 'noshow'],
  arrived: ['completed', 'booked', 'cancelled', 'noshow'], // back to booked = checked in by mistake
  completed: ['arrived'], // the till entry was voided (Step 9)
  noshow: ['booked'], // marked as a no-show by mistake; only if the time is still free
  cancelled: [],
};

const TAKEN = 'That time has gone. Please choose another.';

class BookingError extends Error {
  // code: SLOT_TAKEN, NOT_FOUND, BAD_STATUS, INVALID, BUSY (try again)
  constructor(code, message, details) {
    super(message);
    this.name = 'BookingError';
    this.code = code;
    this.details = details;
  }
}

const newToken = () => crypto.randomBytes(24).toString('base64url');
const MINUTE = 60000;

function toDate(v, field) {
  const d = v instanceof Date ? new Date(v.getTime()) : new Date(v);
  if (v === undefined || v === null || v === '' || Number.isNaN(d.getTime())) throw new BookingError('INVALID', `${field} is not a valid time`);
  return d;
}

function toId(v, field, { optional = false } = {}) {
  if (optional && (v === undefined || v === null || v === '')) return null;
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (!Number.isInteger(n) || n <= 0) throw new BookingError('INVALID', `${field} is missing or not valid`);
  return n;
}

const withTx = (tx, fn) => (tx ? fn(tx) : db.transaction(fn));

// One lock per barber (pg_advisory_xact_lock(1, barber_id); the 1 keeps these apart
// from other advisory locks), held until the transaction ends, so two requests can't
// both see a time as free and both take it. Always taken in id order to avoid
// deadlocks. Taking a lock the transaction already holds is fine.
async function lockBarbers(tx, ...barberIds) {
  for (const id of [...new Set(barberIds.map(Number))].sort((a, b) => a - b)) {
    await tx.query('SELECT pg_advisory_xact_lock(1, $1::int)', [id]);
  }
}

async function logEvent(tx, bookingId, actor, action, details = {}) {
  await tx.query('INSERT INTO booking_events (booking_id, actor, action, details) VALUES ($1, $2, $3, $4)',
    [bookingId, actor, action, JSON.stringify(details)]);
}

// Throws SLOT_TAKEN unless the barber is free for [start, end + bufferMins).
// An existing booking blocks its own time plus its service's buffer; someone
// else's unexpired hold blocks its time (holds already include their buffer).
async function assertFree(tx, { barberId, start, end, bufferMins = 0, ignoreBookingId = null, basketId = null }) {
  const endWithBuffer = new Date(end.getTime() + bufferMins * MINUTE);
  const clash = await tx.query(
    `SELECT b.id FROM bookings b JOIN services s ON s.id = b.service_id
     WHERE b.barber_id = $1 AND b.status = ANY($2::text[])
       AND b.starts_at < $4 AND b.ends_at + s.buffer_mins * interval '1 minute' > $3
       AND ($5::int IS NULL OR b.id <> $5::int)
     LIMIT 1`,
    [barberId, HOLDS_TIME, start, endWithBuffer, ignoreBookingId]);
  if (clash.length) throw new BookingError('SLOT_TAKEN', TAKEN, { bookingId: clash[0].id });
  const held = await tx.query(
    `SELECT id FROM holds
     WHERE barber_id = $1 AND expires_at > now() AND starts_at < $3 AND ends_at > $2
       AND ($4::text IS NULL OR basket_id <> $4::text)
     LIMIT 1`,
    [barberId, start, endWithBuffer, basketId]);
  if (held.length) throw new BookingError('SLOT_TAKEN', 'That time is being booked by someone else. Please choose another.', { holdId: held[0].id });
}

// Database errors that have a plain-English meaning here.
function translateDbError(e) {
  if (!e) return e;
  if (e.code === '23P01') return new BookingError('SLOT_TAKEN', TAKEN); // bookings_no_overlap
  if (e.code === '23503') return new BookingError('INVALID', 'The client, barber, shop or service was not found');
  if (e.code === '40P01') return new BookingError('BUSY', 'Several bookings were made at once. Please try again.');
  return e;
}

// Runs fn, turning known database errors into BookingErrors.
async function translating(fn) {
  try {
    return await fn();
  } catch (e) {
    throw translateDbError(e);
  }
}

async function barberWorksAt(tx, barberId, shopId) {
  const [works] = await tx.query(
    `SELECT 1 FROM barber_shops bs JOIN barbers br ON br.id = bs.barber_id
     WHERE bs.barber_id = $1 AND bs.shop_id = $2 AND br.active`, [barberId, shopId]);
  return Boolean(works);
}

// Locks the booking's barber (plus any others given), then the booking row. If the
// booking moved to another barber between reading and locking, gives up with BUSY
// rather than take a lock out of order.
async function lockBooking(tx, bookingId, ...otherBarberIds) {
  const [peek] = await tx.query('SELECT barber_id FROM bookings WHERE id = $1', [bookingId]);
  if (!peek) throw new BookingError('NOT_FOUND', 'Booking not found');
  await lockBarbers(tx, peek.barber_id, ...otherBarberIds.filter((x) => x !== null));
  const [b] = await tx.query('SELECT * FROM bookings WHERE id = $1 FOR UPDATE', [bookingId]);
  if (b.barber_id !== peek.barber_id) throw new BookingError('BUSY', 'This booking was changed at the same moment. Please try again.');
  return b;
}

/**
 * Creates a booking.
 * input: { shopId, barberId, serviceId, startsAt, clientId?, forName?, channel,
 *          notes?, createdBy, checkoutId?, basketId?, pricePence? }
 * ends_at = start + the service's duration; its buffer must be free too. Price
 * defaults to the service price. basketId: that basket's own holds don't clash.
 */
async function createBooking(input, { tx } = {}) {
  const shopId = toId(input.shopId, 'Shop');
  const barberId = toId(input.barberId, 'Barber');
  const serviceId = toId(input.serviceId, 'Service');
  const clientId = toId(input.clientId, 'Client', { optional: true });
  const start = toDate(input.startsAt, 'Start time');
  if (!CHANNELS.includes(input.channel)) throw new BookingError('INVALID', `Channel must be one of ${CHANNELS.join(', ')}`);
  const createdBy = String(input.createdBy || '').trim();
  if (!createdBy) throw new BookingError('INVALID', 'createdBy is required');

  return translating(() => withTx(tx, async (t) => {
    await lockBarbers(t, barberId);
    const [service] = await t.query(
      'SELECT id, name, price_pence, duration_mins, buffer_mins, active, bookable_online FROM services WHERE id = $1 AND shop_id = $2',
      [serviceId, shopId]);
    if (!service || !service.active) throw new BookingError('INVALID', 'That service is not offered at this shop');
    if (input.channel === 'online' && !service.bookable_online) throw new BookingError('INVALID', `${service.name} can't be booked online`);
    if (!(await barberWorksAt(t, barberId, shopId))) throw new BookingError('INVALID', 'That barber does not work at this shop');

    const end = new Date(start.getTime() + service.duration_mins * MINUTE);
    await assertFree(t, { barberId, start, end, bufferMins: service.buffer_mins, basketId: input.basketId || null });

    const price = input.pricePence === undefined || input.pricePence === null ? service.price_pence : Number(input.pricePence);
    if (!Number.isInteger(price) || price < 0) throw new BookingError('INVALID', 'Price must be whole pence, 0 or more');

    const [booking] = await t.query(
      `INSERT INTO bookings (shop_id, barber_id, client_id, service_id, for_name, starts_at, ends_at, price_pence,
                             channel, notes, manage_token, checkout_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [shopId, barberId, clientId, serviceId, input.forName ?? null, start, end, price,
        input.channel, input.notes ?? null, newToken(), input.checkoutId ?? null, createdBy]);
    await logEvent(t, booking.id, createdBy, 'created', {
      shop_id: shopId, barber_id: barberId, service_id: serviceId, starts_at: start.toISOString(), ends_at: end.toISOString(),
      price_pence: price, channel: input.channel,
    });
    await notify.queueReminder(t, booking);
    return booking;
  }));
}

/**
 * Moves a booking to a new start time, and optionally another barber or shop.
 * Only booked or arrived bookings can be moved. Within a shop it keeps its length
 * and price. Moving to the other shop switches to that shop's service of the same
 * name, with its length and price.
 */
async function moveBooking(bookingId, { startsAt, barberId, shopId }, actor, { tx } = {}) {
  const id = toId(bookingId, 'Booking');
  const start = toDate(startsAt, 'New start time');
  const askedBarber = toId(barberId, 'Barber', { optional: true });
  const askedShop = toId(shopId, 'Shop', { optional: true });
  if (!actor) throw new BookingError('INVALID', 'actor is required');

  return translating(() => withTx(tx, async (t) => {
    const b = await lockBooking(t, id, askedBarber);
    if (!['booked', 'arrived'].includes(b.status)) throw new BookingError('BAD_STATUS', `A ${b.status} booking can't be moved`);
    const toBarber = askedBarber ?? b.barber_id;
    const toShop = askedShop ?? b.shop_id;

    if ((toBarber !== b.barber_id || toShop !== b.shop_id) && !(await barberWorksAt(t, toBarber, toShop))) {
      throw new BookingError('INVALID', 'That barber does not work at this shop');
    }

    let serviceId = b.service_id;
    let price = b.price_pence;
    let length = new Date(b.ends_at).getTime() - new Date(b.starts_at).getTime();
    const [current] = await t.query('SELECT name, buffer_mins FROM services WHERE id = $1', [b.service_id]);
    let bufferMins = current.buffer_mins;
    if (toShop !== b.shop_id) {
      const [there] = await t.query(
        `SELECT id, price_pence, duration_mins, buffer_mins FROM services
         WHERE shop_id = $1 AND active AND lower(name) = lower($2) ORDER BY sort, id LIMIT 1`, [toShop, current.name]);
      if (!there) throw new BookingError('INVALID', `${current.name} is not offered at the other shop`);
      serviceId = there.id;
      price = there.price_pence;
      length = there.duration_mins * MINUTE;
      bufferMins = there.buffer_mins;
    }

    const end = new Date(start.getTime() + length);
    await assertFree(t, { barberId: toBarber, start, end, bufferMins, ignoreBookingId: b.id });

    const [moved] = await t.query(
      `UPDATE bookings SET starts_at = $1, ends_at = $2, barber_id = $3, shop_id = $4, service_id = $5, price_pence = $6
       WHERE id = $7 RETURNING *`,
      [start, end, toBarber, toShop, serviceId, price, b.id]);
    await logEvent(t, b.id, actor, 'moved', {
      from: { starts_at: new Date(b.starts_at).toISOString(), barber_id: b.barber_id, shop_id: b.shop_id, service_id: b.service_id, price_pence: b.price_pence },
      to: { starts_at: start.toISOString(), barber_id: toBarber, shop_id: toShop, service_id: serviceId, price_pence: price },
    });
    await notify.queueMoved(t, moved);
    return moved;
  }));
}

/**
 * Changes a booking's status (see TRANSITIONS). Keeps the client's no-show count
 * up to date. reason is optional and saved in the event.
 */
async function setStatus(bookingId, status, actor, { reason, tx } = {}) {
  const id = toId(bookingId, 'Booking');
  if (!STATUSES.includes(status)) throw new BookingError('INVALID', `Status must be one of ${STATUSES.join(', ')}`);
  if (!actor) throw new BookingError('INVALID', 'actor is required');

  return translating(() => withTx(tx, async (t) => {
    const b = await lockBooking(t, id);
    if (b.status === status) return b;
    if (!TRANSITIONS[b.status].includes(status)) {
      throw new BookingError('BAD_STATUS', `A ${b.status} booking can't be marked ${status}`);
    }
    // Going back to a status that holds time: the slot may have been rebooked since.
    if (!HOLDS_TIME.includes(b.status) && HOLDS_TIME.includes(status)) {
      const [s] = await t.query('SELECT buffer_mins FROM services WHERE id = $1', [b.service_id]);
      await assertFree(t, { barberId: b.barber_id, start: new Date(b.starts_at), end: new Date(b.ends_at), bufferMins: s.buffer_mins, ignoreBookingId: b.id });
    }

    const [updated] = await t.query('UPDATE bookings SET status = $1 WHERE id = $2 RETURNING *', [status, b.id]);
    if (b.client_id) {
      if (status === 'noshow') await t.query('UPDATE clients SET no_show_count = no_show_count + 1 WHERE id = $1', [b.client_id]);
      if (b.status === 'noshow') await t.query('UPDATE clients SET no_show_count = GREATEST(no_show_count - 1, 0) WHERE id = $1', [b.client_id]);
    }
    await logEvent(t, b.id, actor, 'status', { from: b.status, to: status, ...(reason ? { reason } : {}) });
    if (status === 'cancelled') await notify.queueCancelled(t, updated);
    return updated;
  }));
}

module.exports = {
  createBooking, moveBooking, setStatus, assertFree, lockBarbers, translateDbError, barberWorksAt, toId, toDate,
  BookingError, STATUSES, CHANNELS, HOLDS_TIME, TRANSITIONS,
};
