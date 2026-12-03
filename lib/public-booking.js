// What clients can do without logging in: see shops, barbers, services and free
// times; hold times in a basket for 10 minutes; check out the basket; and view,
// cancel or move their bookings from the link (manage token).
//
// Every write takes the per-barber lock (lockBarbers) and re-checks the time
// under it, so two clients can never both get the same slot.

const crypto = require('crypto');
const db = require('../db');
const {
  createBooking, moveBooking, setStatus, assertFree, lockBarbers, BookingError, toId, toDate,
} = require('./bookings');
const { freeStarts, deskStarts, anyBarber, londonParts, addDays, isDate } = require('./availability');
const { normaliseRecipient } = require('./env');
const notify = require('./notify');

const HOLD_MINS = 10;
const MAX_ITEMS = 5;
const MAX_DAYS = 14;
const MAX_LIVE_PER_CLIENT = 10; // holds one address can have at once, across baskets
const MINUTE = 60000;
const TAKEN = 'That time has gone. Please choose another.';

const invalid = (msg) => new BookingError('INVALID', msg);
const taken = (details) => new BookingError('SLOT_TAKEN', TAKEN, details);
const randomId = () => crypto.randomBytes(16).toString('base64url');
const isBasketId = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(v);
const isToken = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{20,64}$/.test(v);

function text(v, field, { max, required = false } = {}) {
  const s = String(v ?? '').trim();
  if (required && !s) throw invalid(`Please enter ${field}`);
  if (s.length > max) throw invalid(`${field[0].toUpperCase()}${field.slice(1)} is too long (${max} characters at most)`);
  return s || null;
}

// UK mobiles only: stored as +447 and 9 digits.
function ukMobile(v) {
  const n = normaliseRecipient(v);
  if (!/^\+447\d{9}$/.test(n)) throw invalid('Please enter a UK mobile number, like 07700 900123');
  return n;
}

// ---------- reading ----------

const listShops = () => db.query('SELECT id, name FROM shops ORDER BY sort, id');

const barbersAt = (q, shopId) => q.query(
  `SELECT br.id, br.name FROM barbers br JOIN barber_shops bs ON bs.barber_id = br.id
   WHERE bs.shop_id = $1 AND br.active ORDER BY br.sort, br.id`, [shopId]);

// Only barbers with working hours at the shop (from today on) are shown to
// clients: that hides till-only entries such as "HAIR PRODUCTS" and anyone
// whose rota isn't set up yet.
const listBarbers = (shopId) => db.query(
  `SELECT br.id, br.name FROM barbers br JOIN barber_shops bs ON bs.barber_id = br.id
   WHERE bs.shop_id = $1 AND br.active
     AND EXISTS (SELECT 1 FROM working_hours w WHERE w.barber_id = br.id AND w.shop_id = bs.shop_id
                 AND (w.valid_to IS NULL OR w.valid_to >= $2::date))
   ORDER BY br.sort, br.id`, [toId(shopId, 'Shop'), londonParts(new Date()).date]);

const listServices = (shopId) => db.query(
  `SELECT id, name, price_pence, duration_mins FROM services
   WHERE shop_id = $1 AND active AND bookable_online ORDER BY sort, id`, [toId(shopId, 'Shop')]);

/**
 * Free start times per day. barberId: a barber's id or 'any' (times when anyone is free).
 * Returns [{ date, times: [{ time: 'HH:MM', starts_at: ISO }] }] for `days` days from `from`.
 */
async function availability({ shopId, barberId, serviceId, from, days = 7, now = new Date(), ignoreBookingId = null }) {
  const shop = toId(shopId, 'Shop');
  const service = toId(serviceId, 'Service');
  const start = from || londonParts(now).date;
  if (!isDate(start)) throw invalid('from must be a date like 2027-01-05');
  const n = Number(days);
  if (!Number.isInteger(n) || n < 1 || n > MAX_DAYS) throw invalid(`days must be 1 to ${MAX_DAYS}`);
  const barbers = barberId === 'any' ? (await barbersAt(db, shop)).map((b) => b.id) : [toId(barberId, 'Barber')];

  const out = [];
  for (let i = 0; i < n; i++) {
    const date = addDays(start, i);
    const seen = new Map();
    for (const b of barbers) {
      for (const s of await freeStarts({ barberId: b, shopId: shop, serviceId: service, date, now, ignoreBookingId })) {
        if (!seen.has(s.startsAt.getTime())) seen.set(s.startsAt.getTime(), s);
      }
    }
    const times = [...seen.values()].sort((a, b) => a.startsAt - b.startsAt)
      .map((s) => ({ time: s.time, starts_at: s.startsAt.toISOString() }));
    out.push({ date, times });
  }
  return out;
}

// ---------- basket holds ----------

/**
 * Holds one time for 10 minutes. barberId may be 'any'. basketId: the basket to
 * add to (left out, a new basket is started). Returns the hold and its basket_id.
 * A hold's ends_at includes the service's clean-up time (see lib/availability.js).
 */
async function createHold({ shopId, barberId, serviceId, startsAt, basketId, clientKey = 'unknown', now = new Date() }) {
  const shop = toId(shopId, 'Shop');
  const serviceIdN = toId(serviceId, 'Service');
  const start = toDate(startsAt, 'Start time');
  if (basketId !== undefined && basketId !== null && !isBasketId(basketId)) throw invalid('Basket not found');
  const basket = basketId || randomId();
  const date = londonParts(start).date;
  const any = barberId === 'any';
  const askedBarber = any ? null : toId(barberId, 'Barber');

  return db.transaction(async (tx) => {
    // The basket, then the client's address, then barbers: the counts below
    // can't be passed by several requests at once. (2 and 3 keep these locks
    // apart from the barber locks, which use 1.)
    await tx.query('SELECT pg_advisory_xact_lock(2, hashtext($1))', [basket]);
    await tx.query('SELECT pg_advisory_xact_lock(3, hashtext($1))', [clientKey]);
    // Old holds are only clutter: clear any that ran out over an hour ago.
    await tx.query('DELETE FROM holds WHERE expires_at < $1', [new Date(now.getTime() - 60 * MINUTE)]);
    const [{ n }] = await tx.query('SELECT COUNT(*)::int AS n FROM holds WHERE basket_id = $1 AND expires_at > $2', [basket, now]);
    if (n >= MAX_ITEMS) throw invalid(`You can book up to ${MAX_ITEMS} appointments at once`);
    const [{ live }] = await tx.query('SELECT COUNT(*)::int AS live FROM holds WHERE client_key = $1 AND expires_at > $2', [clientKey, now]);
    if (live >= MAX_LIVE_PER_CLIENT) throw invalid('Too many times are being held from your connection. Please finish or wait a few minutes.');

    let barber = askedBarber;
    if (any) {
      // Lock everyone at the shop first (in id order), then pick, so the pick
      // can't be taken before it's held and no other free barber is missed.
      await lockBarbers(tx, ...(await barbersAt(tx, shop)).map((b) => b.id));
      barber = await anyBarber({ shopId: shop, date, serviceId: serviceIdN, start, now, tx });
    }
    if (!barber) throw taken();
    await lockBarbers(tx, barber);
    // Under the lock: still a free start (hours, time off, notice, bookings, every hold)?
    const free = await freeStarts({ barberId: barber, shopId: shop, serviceId: serviceIdN, date, now, tx });
    if (!free.some((s) => s.startsAt.getTime() === start.getTime())) throw taken();
    const [service] = await tx.query('SELECT duration_mins, buffer_mins FROM services WHERE id = $1', [serviceIdN]);
    const end = new Date(start.getTime() + service.duration_mins * MINUTE);
    await assertFree(tx, { barberId: barber, start, end, bufferMins: service.buffer_mins });

    const expires = new Date(now.getTime() + HOLD_MINS * MINUTE);
    const [hold] = await tx.query(
      `INSERT INTO holds (barber_id, shop_id, service_id, starts_at, ends_at, basket_id, expires_at, client_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [barber, shop, serviceIdN, start, new Date(end.getTime() + service.buffer_mins * MINUTE), basket, expires, clientKey]);
    return { hold_id: hold.id, basket_id: basket, barber_id: barber, starts_at: start.toISOString(), expires_at: expires.toISOString() };
  });
}

/** Takes one item out of a basket. */
async function removeHold(holdId, basketId) {
  if (!isBasketId(basketId)) throw new BookingError('NOT_FOUND', 'Basket not found');
  const rows = await db.query('DELETE FROM holds WHERE id = $1 AND basket_id = $2 RETURNING id', [toId(holdId, 'Hold'), basketId]);
  if (!rows.length) throw new BookingError('NOT_FOUND', 'That item is no longer in your basket');
}

// ---------- checkout ----------

/**
 * Books every item in a basket, or none.
 * body: { basket_id, name, mobile, email?, notes?, marketing_opt_in?, website (must be empty),
 *         items: [{ hold_id, for_name? }] }
 * If any item is no longer free, nothing is booked and a SLOT_TAKEN error lists
 * them in details.failed (hold ids) so the page can ask for new times.
 */
async function checkout(body, opts = {}) {
  const result = await checkoutTx(body, opts);
  notify.kick();
  return result;
}

async function checkoutTx(body, { now = new Date() } = {}) {
  const b = body || {};
  // Hidden field people never see; bots fill it in.
  if (b.website) throw invalid('Something went wrong. Please try again.');
  if (!isBasketId(b.basket_id)) throw invalid('Your basket has expired. Please choose your times again.');
  const name = text(b.name, 'your name', { max: 100, required: true });
  const mobile = ukMobile(b.mobile);
  const email = text(b.email, 'your email', { max: 200 });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw invalid('Please check your email address');
  const notes = text(b.notes, 'notes', { max: 500 });
  if (!Array.isArray(b.items) || !b.items.length) throw invalid('Your basket is empty');
  if (b.items.length > MAX_ITEMS) throw invalid(`You can book up to ${MAX_ITEMS} appointments at once`);
  const items = b.items.map((it) => ({ holdId: toId(it && it.hold_id, 'Item'), forName: text(it && it.for_name, 'who it\'s for', { max: 100 }) }));
  if (new Set(items.map((i) => i.holdId)).size !== items.length) throw invalid('The same item is in your basket twice');

  return db.transaction(async (tx) => {
    const holds = await tx.query('SELECT * FROM holds WHERE basket_id = $1 AND id = ANY($2::int[])', [b.basket_id, items.map((i) => i.holdId)]);
    const byId = new Map(holds.map((h) => [h.id, h]));
    const missing = items.filter((i) => !byId.has(i.holdId)).map((i) => i.holdId);
    if (missing.length) throw taken({ failed: missing });

    await lockBarbers(tx, ...holds.map((h) => h.barber_id));
    const failed = [];
    for (const { holdId } of items) {
      const h = byId.get(holdId);
      const start = new Date(h.starts_at);
      // Still held: the notice and booking window were checked when it was held,
      // but the rota or time off may have changed since. Ran out: check it all again.
      const check = new Date(h.expires_at) > now ? deskStarts : freeStarts;
      const free = await check({
        barberId: h.barber_id, shopId: h.shop_id, serviceId: h.service_id, date: londonParts(start).date, now, basketId: b.basket_id, tx,
      });
      if (!free.some((s) => s.startsAt.getTime() === start.getTime())) failed.push(holdId);
    }
    if (failed.length) throw taken({ failed });

    // A new mobile makes a new client. An existing client's details (email,
    // marketing consent) are never changed from here: the mobile isn't verified,
    // so anyone could type it.
    await tx.query(
      `INSERT INTO clients (name, mobile, email, marketing_opt_in, source) VALUES ($1, $2, $3, $4, 'online')
       ON CONFLICT (mobile) DO NOTHING`,
      [name, mobile, email, b.marketing_opt_in === true]);
    const [client] = await tx.query('SELECT id FROM clients WHERE mobile = $1', [mobile]);

    const checkoutId = randomId();
    const bookings = [];
    for (const { holdId, forName } of items) {
      const h = byId.get(holdId);
      try {
        bookings.push(await createBooking({
          shopId: h.shop_id, barberId: h.barber_id, serviceId: h.service_id, startsAt: h.starts_at, clientId: client.id,
          // Only when it's for someone else; otherwise it's the client's own booking.
          forName: forName && forName.trim().toLowerCase() !== name.trim().toLowerCase() ? forName : null, channel: 'online', createdBy: 'online', checkoutId, basketId: b.basket_id, notes,
        }, { tx }));
      } catch (e) {
        if (e.code === 'SLOT_TAKEN') throw taken({ failed: [holdId] });
        throw e;
      }
    }
    await tx.query('DELETE FROM holds WHERE basket_id = $1', [b.basket_id]);
    await notify.queueCheckout(tx, checkoutId, { now });
    return { checkout_id: checkoutId, manage_token: bookings[0].manage_token, bookings: await describe(tx, bookings.map((x) => x.id)) };
  });
}

// ---------- manage link ----------

async function describe(q, ids) {
  return q.query(
    `SELECT b.id, b.shop_id, s.name AS shop_name, b.barber_id, br.name AS barber_name, b.service_id, sv.name AS service_name,
            b.for_name, b.starts_at, b.ends_at, b.price_pence, b.status,
            to_char(b.starts_at AT TIME ZONE 'Europe/London', 'YYYY-MM-DD') AS date,
            to_char(b.starts_at AT TIME ZONE 'Europe/London', 'HH24:MI') AS time
     FROM bookings b JOIN shops s ON s.id = b.shop_id JOIN barbers br ON br.id = b.barber_id JOIN services sv ON sv.id = b.service_id
     WHERE b.id = ANY($1::int[]) ORDER BY b.starts_at, b.id`, [ids]);
}

async function bookingsFor(q, token) {
  if (!isToken(token)) throw new BookingError('NOT_FOUND', 'Booking not found. Please check the link.');
  const [b] = await q.query('SELECT id, checkout_id FROM bookings WHERE manage_token = $1', [token]);
  if (!b) throw new BookingError('NOT_FOUND', 'Booking not found. Please check the link.');
  const ids = b.checkout_id
    ? (await q.query('SELECT id FROM bookings WHERE checkout_id = $1', [b.checkout_id])).map((r) => r.id)
    : [b.id];
  return describe(q, ids);
}

/** The bookings made in the same checkout as this link's booking. */
const manageView = (token) => bookingsFor(db, token);

// A booking from this link that can still be changed.
async function changeable(q, token, bookingId, now) {
  const id = toId(bookingId, 'Booking');
  const booking = (await bookingsFor(q, token)).find((x) => x.id === id);
  if (!booking) throw new BookingError('NOT_FOUND', 'Booking not found. Please check the link.');
  if (booking.status !== 'booked') throw new BookingError('BAD_STATUS', `This booking is ${booking.status === 'cancelled' ? 'already cancelled' : 'no longer open to changes'}`);
  if (new Date(booking.starts_at) <= now) throw new BookingError('BAD_STATUS', 'This booking has already started. Please call the shop.');
  return booking;
}

// Runs fn(tx, booking) in one transaction, with the booking's barber locked and
// its row re-checked after locking (the desk may have marked it arrived meanwhile).
function withChangeable(token, bookingId, now, fn) {
  return db.transaction(async (tx) => {
    const seen = await changeable(tx, token, bookingId, now);
    await lockBarbers(tx, seen.barber_id);
    const [row] = await tx.query('SELECT barber_id, status, starts_at FROM bookings WHERE id = $1 FOR UPDATE', [seen.id]);
    if (row.barber_id !== seen.barber_id) throw new BookingError('BUSY', 'This booking was changed at the same moment. Please try again.');
    const booking = await changeable(tx, token, bookingId, now);
    return fn(tx, booking);
  });
}

/** Free times to move a booking from this link to (its own time doesn't count as busy). */
// The online rules (service bookable online, barber still at the shop) are for
// new bookings; if they no longer hold for this one, the shop has to change it.
const CALL_SHOP = 'This booking can\'t be changed online any more. Please call the shop.';
const orCallShop = (e) => { throw e.code === 'INVALID' ? invalid(CALL_SHOP) : e; };

async function manageTimes(token, bookingId, { from, days = 14, now = new Date() } = {}) {
  const booking = await changeable(db, token, bookingId, now);
  const own = new Date(booking.starts_at).getTime();
  const list = await availability({
    shopId: booking.shop_id, barberId: booking.barber_id, serviceId: booking.service_id, from, days, now, ignoreBookingId: booking.id,
  }).catch(orCallShop);
  // Its own time isn't a new time to move to.
  return list.map((d) => ({ ...d, times: d.times.filter((t) => new Date(t.starts_at).getTime() !== own) }));
}

async function manageCancel(token, bookingId, { now = new Date() } = {}) {
  await withChangeable(token, bookingId, now, (tx, booking) =>
    setStatus(booking.id, 'cancelled', 'online', { reason: 'cancelled by client from link', tx }));
  notify.kick();
  return manageView(token);
}

/** Moves a booking to another free time with the same barber at the same shop. */
async function manageMove(token, bookingId, startsAt, { now = new Date() } = {}) {
  const start = toDate(startsAt, 'New time');
  await withChangeable(token, bookingId, now, async (tx, booking) => {
    if (new Date(booking.starts_at).getTime() === start.getTime()) throw invalid('That is already the time of this booking');
    const free = await freeStarts({
      barberId: booking.barber_id, shopId: booking.shop_id, serviceId: booking.service_id,
      date: londonParts(start).date, now, ignoreBookingId: booking.id, tx,
    }).catch(orCallShop);
    if (!free.some((s) => s.startsAt.getTime() === start.getTime())) throw taken();
    await moveBooking(booking.id, { startsAt: start }, 'online', { tx });
  });
  notify.kick();
  return manageView(token);
}

module.exports = {
  listShops, listBarbers, listServices, availability, createHold, removeHold, checkout,
  manageView, manageTimes, manageCancel, manageMove, HOLD_MINS, MAX_ITEMS,
};
