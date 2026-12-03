// /api/public: the routes the booking pages call. No login. Each IP gets a
// limited number of requests per minute (lib/rate-limit.js).
const express = require('express');
const pub = require('./public-booking');
const { rateLimit, clientKey } = require('./rate-limit');

const STATUS = { INVALID: 400, NOT_FOUND: 404, SLOT_TAKEN: 409, BAD_STATUS: 409, BUSY: 409 };

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.name === 'BookingError') {
    const body = { error: e.message, code: e.code };
    if (e.details && e.details.failed) body.failed = e.details.failed;
    return res.status(STATUS[e.code] || 400).json(body);
  }
  console.error(e);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

// Bad JSON or a body that's too big, as plain JSON for the pages (express.json's
// own errors are HTML). Use as the app's last error handler.
function jsonErrors(err, req, res, next) {
  if (res.headersSent) return next(err);
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Something went wrong. Please try again.' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'That was too much to send. Please try again.' });
  console.error(err);
  res.status(err.status || 500).json({ error: 'Something went wrong. Please try again.' });
}

/**
 * limits: requests per IP per minute, { read, write }.
 * showClientIp: adds GET /whoami (staging only) to check which address the
 * rate limits see behind Render's proxy.
 */
function publicRouter({ limits = {}, showClientIp = false } = {}) {
  const r = express.Router();
  const read = rateLimit({ max: limits.read ?? 120 });
  const write = rateLimit({ max: limits.write ?? 20 });
  r.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  if (showClientIp) {
    r.get('/whoami', read, (req, res) => res.json({ ip: req.ip, key: clientKey(req.ip), ips: req.ips, forwarded_for: req.get('x-forwarded-for') || null }));
  }

  r.get('/shops', read, wrap(async (req, res) => res.json(await pub.listShops())));
  r.get('/barbers', read, wrap(async (req, res) => res.json(await pub.listBarbers(req.query.shop))));
  r.get('/services', read, wrap(async (req, res) => res.json(await pub.listServices(req.query.shop))));

  // ?shop=1&barber=3 (or barber=any)&service=5&from=2027-01-05&days=7
  r.get('/availability', read, wrap(async (req, res) => {
    const q = req.query;
    res.json(await pub.availability({ shopId: q.shop, barberId: q.barber, serviceId: q.service, from: q.from, days: q.days ?? 7 }));
  }));

  r.post('/holds', write, wrap(async (req, res) => {
    const b = req.body || {};
    res.json(await pub.createHold({ shopId: b.shop_id, barberId: b.barber_id, serviceId: b.service_id, startsAt: b.starts_at, basketId: b.basket_id, clientKey: clientKey(req.ip) }));
  }));

  r.delete('/holds/:id', write, wrap(async (req, res) => {
    await pub.removeHold(req.params.id, req.query.basket);
    res.json({ ok: true });
  }));

  r.post('/checkout', write, wrap(async (req, res) => res.json(await pub.checkout(req.body))));

  // Free times to move one of this link's bookings to: ?booking=&from=&days=
  r.get('/manage/:token/times', read, wrap(async (req, res) => {
    res.json(await pub.manageTimes(req.params.token, req.query.booking, { from: req.query.from, days: req.query.days ?? 14 }));
  }));

  r.get('/manage/:token', read, wrap(async (req, res) => res.json({ bookings: await pub.manageView(req.params.token) })));

  // { action: 'cancel', booking_id } or { action: 'move', booking_id, starts_at }
  r.post('/manage/:token', write, wrap(async (req, res) => {
    const b = req.body || {};
    let bookings;
    if (b.action === 'cancel') bookings = await pub.manageCancel(req.params.token, b.booking_id);
    else if (b.action === 'move') bookings = await pub.manageMove(req.params.token, b.booking_id, b.starts_at);
    else return res.status(400).json({ error: 'action must be cancel or move' });
    res.json({ bookings });
  }));

  return r;
}

module.exports = { publicRouter, jsonErrors };
