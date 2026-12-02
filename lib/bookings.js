// Every change to a booking goes through here. Each function runs in one
// transaction that also writes a booking_events row, so a booking never changes
// without a record of who changed it.
//
// Double-booking is stopped twice: the database's bookings_no_overlap rule, and a
// check here (under a per-barber advisory lock) that also covers basket holds and
// gives a clear "that time has gone" error instead of a database error.
//
// Each function takes an optional { tx } so several changes (e.g. a whole basket
// at checkout) can share one transaction; otherwise it opens its own.

const crypto = require('crypto');
const db = require('../db');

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

class BookingError extends Error {
  // code: SLOT_TAKEN, NOT_FOUND, BAD_STATUS, INVALID
  constructor(code, message, details) {
    super(message);
    this.name = 'BookingError';
    this.code = code;
    this.details = details;
  }
}

const newToken = () => crypto.randomBytes(24).toString('base64url');

function toDate(v, field) {
  const d = v instanceof Date ? new Date(v.getTime()) : new Date(v);
  if (v === undefined || v === null || v === '' || Number.isNaN(d.getTime())) throw new BookingError('INVALID', `${field} is not a valid time`);
  return d;
}

const withTx = (tx, fn) => (tx ? fn(tx) : db.transaction(fn));

// One lock per barber (pg_advisory_xact_lock(1, barber_id); the 1 keeps these apart
// from other advisory locks), held until the transaction ends, so two requests can't both
// see a time as free and both take it. Locks are taken in id order to avoid deadlocks.
async function lockBarbers(tx, ...barberIds) {
  for (const id of [...new Set(barberIds.map(Number))].sort((a, b) => a - b)) {
    await tx.query('SELECT pg_advisory_xact_lock(1, $1::int)', [id]);
  }
}

async function logEvent(tx, bookingId, actor, action, details = {}) {
  await tx.query('INSERT INTO booking_events (booking_id, actor, action, details) VALUES ($1, $2, $3, $4)',
    [bookingId, actor, action, JSON.stringify(details)]);
}

// Throws SLOT_TAKEN if the barber has a booking (that holds time) or someone
// else's unexpired hold overlapping [start, end).
async function assertFree(tx, { barberId, start, end, ignoreBookingId = null, basketId = null }) {
  const clash = await tx.query(
    `SELECT id, starts_at, ends_at FROM bookings
     WHERE barber_id = $1 AND status = ANY($2::text[]) AND starts_at < $4 AND ends_at > $3
       AND ($5::int IS NULL OR id <> $5::int)
     LIMIT 1`,
    [barberId, HOLDS_TIME, start, end, ignoreBookingId]);
  if (clash.length) throw new BookingError('SLOT_TAKEN', 'That time has gone. Please choose another.', { bookingId: clash[0].id });
  const held = await tx.query(
    `SELECT id FROM holds
     WHERE barber_id = $1 AND expires_at > now() AND starts_at < $3 AND ends_at > $2
       AND ($4::text IS NULL OR basket_id <> $4::text)
     LIMIT 1`,
    [barberId, start, end, basketId]);
  if (held.length) throw new BookingError('SLOT_TAKEN', 'That time is being booked by someone else. Please choose another.', { holdId: held[0].id });
}

// The database's own overlap rule (bookings_no_overlap) is the last line of defence.
function translateDbError(e) {
  if (e && e.code === '23P01') return new BookingError('SLOT_TAKEN', 'That time has gone. Please choose another.');
  return e;
}

async function getForUpdate(tx, bookingId) {
  const [b] = await tx.query('SELECT * FROM bookings WHERE id = $1 FOR UPDATE', [bookingId]);
  if (!b) throw new BookingError('NOT_FOUND', 'Booking not found');
  return b;
}

/**
 * Creates a booking.
 * input: { shopId, barberId, serviceId, startsAt, clientId?, forName?, channel,
 *          notes?, createdBy, checkoutId?, basketId?, pricePence? }
 * ends_at = start + the service's duration. Price defaults to the service price.
 * basketId: that basket's own holds don't count as a clash.
 */
async function createBooking(input, { tx } = {}) {
  const shopId = Number(input.shopId);
  const barberId = Number(input.barberId);
  const serviceId = Number(input.serviceId);
  const start = toDate(input.startsAt, 'Start time');
  if (!CHANNELS.includes(input.channel)) throw new BookingError('INVALID', `Channel must be one of ${CHANNELS.join(', ')}`);
  const createdBy = String(input.createdBy || '').trim();
  if (!createdBy) throw new BookingError('INVALID', 'createdBy is required');

  return withTx(tx, async (t) => {
    await lockBarbers(t, barberId);
    const [service] = await t.query('SELECT id, name, price_pence, duration_mins, active FROM services WHERE id = $1 AND shop_id = $2', [serviceId, shopId]);
    if (!service || !service.active) throw new BookingError('INVALID', 'That service is not offered at this shop');
    const [works] = await t.query(
      `SELECT 1 FROM barber_shops bs JOIN barbers b ON b.id = bs.barber_id
       WHERE bs.barber_id = $1 AND bs.shop_id = $2 AND b.active`, [barberId, shopId]);
    if (!works) throw new BookingError('INVALID', 'That barber does not work at this shop');

    const end = new Date(start.getTime() + service.duration_mins * 60000);
    await assertFree(t, { barberId, start, end, basketId: input.basketId || null });

    const price = input.pricePence === undefined || input.pricePence === null ? service.price_pence : Number(input.pricePence);
    if (!Number.isInteger(price) || price < 0) throw new BookingError('INVALID', 'Price must be whole pence, 0 or more');

    let booking;
    try {
      [booking] = await t.query(
        `INSERT INTO bookings (shop_id, barber_id, client_id, service_id, for_name, starts_at, ends_at, price_pence,
                               channel, notes, manage_token, checkout_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
        [shopId, barberId, input.clientId ?? null, serviceId, input.forName ?? null, start, end, price,
          input.channel, input.notes ?? null, newToken(), input.checkoutId ?? null, createdBy]);
    } catch (e) {
      throw translateDbError(e);
    }
    await logEvent(t, booking.id, createdBy, 'created', {
      shop_id: shopId, barber_id: barberId, service_id: serviceId, starts_at: start.toISOString(), ends_at: end.toISOString(),
      price_pence: price, channel: input.channel,
    });
    return booking;
  });
}

/**
 * Moves a booking to a new start time, and optionally another barber or shop.
 * Keeps its length. Only booked or arrived bookings can be moved.
 */
async function moveBooking(bookingId, { startsAt, barberId, shopId }, actor, { tx } = {}) {
  const start = toDate(startsAt, 'New start time');
  if (!actor) throw new BookingError('INVALID', 'actor is required');

  return withTx(tx, async (t) => {
    const [peek] = await t.query('SELECT barber_id FROM bookings WHERE id = $1', [bookingId]);
    if (!peek) throw new BookingError('NOT_FOUND', 'Booking not found');
    const toBarber = barberId === undefined || barberId === null ? peek.barber_id : Number(barberId);
    await lockBarbers(t, peek.barber_id, toBarber);
    const b = await getForUpdate(t, bookingId);
    if (b.barber_id !== peek.barber_id) await lockBarbers(t, b.barber_id); // moved meanwhile
    if (!['booked', 'arrived'].includes(b.status)) throw new BookingError('BAD_STATUS', `A ${b.status} booking can't be moved`);
    const toShop = shopId === undefined || shopId === null ? b.shop_id : Number(shopId);

    if (toBarber !== b.barber_id || toShop !== b.shop_id) {
      const [works] = await t.query(
        `SELECT 1 FROM barber_shops bs JOIN barbers br ON br.id = bs.barber_id
         WHERE bs.barber_id = $1 AND bs.shop_id = $2 AND br.active`, [toBarber, toShop]);
      if (!works) throw new BookingError('INVALID', 'That barber does not work at this shop');
    }
    if (toShop !== b.shop_id) {
      const [offered] = await t.query('SELECT 1 FROM services WHERE id = $1 AND shop_id = $2 AND active', [b.service_id, toShop]);
      if (!offered) throw new BookingError('INVALID', 'That service is not offered at the other shop');
    }

    const length = new Date(b.ends_at).getTime() - new Date(b.starts_at).getTime();
    const end = new Date(start.getTime() + length);
    await assertFree(t, { barberId: toBarber, start, end, ignoreBookingId: b.id });

    let moved;
    try {
      [moved] = await t.query('UPDATE bookings SET starts_at = $1, ends_at = $2, barber_id = $3, shop_id = $4 WHERE id = $5 RETURNING *',
        [start, end, toBarber, toShop, b.id]);
    } catch (e) {
      throw translateDbError(e);
    }
    await logEvent(t, b.id, actor, 'moved', {
      from: { starts_at: new Date(b.starts_at).toISOString(), barber_id: b.barber_id, shop_id: b.shop_id },
      to: { starts_at: start.toISOString(), barber_id: toBarber, shop_id: toShop },
    });
    return moved;
  });
}

/**
 * Changes a booking's status (see TRANSITIONS). Keeps the client's no-show count
 * up to date. reason is optional and saved in the event.
 */
async function setStatus(bookingId, status, actor, { reason, tx } = {}) {
  if (!STATUSES.includes(status)) throw new BookingError('INVALID', `Status must be one of ${STATUSES.join(', ')}`);
  if (!actor) throw new BookingError('INVALID', 'actor is required');

  return withTx(tx, async (t) => {
    const [peek] = await t.query('SELECT barber_id FROM bookings WHERE id = $1', [bookingId]);
    if (!peek) throw new BookingError('NOT_FOUND', 'Booking not found');
    await lockBarbers(t, peek.barber_id);
    const b = await getForUpdate(t, bookingId);
    if (b.barber_id !== peek.barber_id) await lockBarbers(t, b.barber_id); // moved meanwhile
    if (b.status === status) return b;
    if (!TRANSITIONS[b.status].includes(status)) {
      throw new BookingError('BAD_STATUS', `A ${b.status} booking can't be marked ${status}`);
    }
    // Going back to a status that holds time: the slot may have been rebooked since.
    if (!HOLDS_TIME.includes(b.status) && HOLDS_TIME.includes(status)) {
      await assertFree(t, { barberId: b.barber_id, start: b.starts_at, end: b.ends_at, ignoreBookingId: b.id });
    }

    let updated;
    try {
      [updated] = await t.query('UPDATE bookings SET status = $1 WHERE id = $2 RETURNING *', [status, b.id]);
    } catch (e) {
      throw translateDbError(e);
    }
    if (b.client_id) {
      if (status === 'noshow') await t.query('UPDATE clients SET no_show_count = no_show_count + 1 WHERE id = $1', [b.client_id]);
      if (b.status === 'noshow') await t.query('UPDATE clients SET no_show_count = GREATEST(no_show_count - 1, 0) WHERE id = $1', [b.client_id]);
    }
    await logEvent(t, b.id, actor, 'status', { from: b.status, to: status, ...(reason ? { reason } : {}) });
    return updated;
  });
}

module.exports = { createBooking, moveBooking, setStatus, assertFree, lockBarbers, BookingError, STATUSES, CHANNELS, HOLDS_TIME, TRANSITIONS };
