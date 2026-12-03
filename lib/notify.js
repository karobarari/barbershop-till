// Texts and emails to clients: confirmation, reminder, moved, cancelled.
//
// Booking changes queue rows in the notifications table inside their own
// transaction (queue* functions), so a message exists only if the change does.
// sendDue() sends what's due: scripts/send-notifications.js runs it every 5
// minutes (Render cron), and the app runs it straight after a booking change
// (kick) so confirmations don't wait. Each message is built when it's sent, from
// the booking as it is then, and skipped if it no longer applies (e.g. a
// reminder for a cancelled booking).
//
// Providers (environment variables, see README):
//   SMS:   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_FROM or TWILIO_MESSAGING_SERVICE_SID
//   Email: RESEND_API_KEY, EMAIL_FROM
// With no keys, messages are only logged. On staging, anyone not in
// STAGING_ALLOWED_RECIPIENTS is only logged (canSendTo in lib/env.js).
// No marketing messages are sent from here.

const db = require('../db');
const { loadEnv, canSendTo } = require('./env');

const MAX_ATTEMPTS = 4; // the first try and up to 3 retries
const RETRY_MINS = 5;
const CLAIM_MINS = 10; // a claim older than this is from a sender that died (each send times out after 15s)
const MINUTE = 60000;
const TZ = 'Europe/London';

// ---------- queueing (call inside the booking change's transaction) ----------

async function contactFor(q, bookingId) {
  const [c] = await q.query(
    `SELECT c.mobile, c.email FROM bookings b JOIN clients c ON c.id = b.client_id WHERE b.id = $1`, [bookingId]);
  return c || null;
}

// One row per channel the client can be reached on.
async function queue(q, { bookingId, checkoutId = null, kind, sendAt }) {
  const c = await contactFor(q, bookingId);
  if (!c) return 0;
  let n = 0;
  for (const [channel, to] of [['sms', c.mobile], ['email', c.email]]) {
    if (!to) continue;
    await q.query(
      'INSERT INTO notifications (booking_id, checkout_id, kind, channel, send_at) VALUES ($1, $2, $3, $4, $5)',
      [bookingId, checkoutId, kind, channel, sendAt]);
    n++;
  }
  return n;
}

async function reminderHours(q) {
  const [row] = await q.query(`SELECT value FROM settings WHERE key = 'reminder_hours'`);
  return row && /^\s*\d+\s*$/.test(row.value) && Number(row.value) > 0 ? Number(row.value) : 24;
}

// Pending messages of these kinds for a booking won't be sent.
// Pending messages of these kinds for a booking won't be sent. This includes
// one being sent right now: if that send fails it isn't tried again.
const skipPending = (q, bookingId, kinds, why) => q.query(
  `UPDATE notifications SET status = 'skipped', error = $3
   WHERE booking_id = $1 AND status = 'pending' AND kind = ANY($2::text[])`,
  [bookingId, kinds, why]);

/** A reminder before the booking (setting reminder_hours, default 24); none if it's booked closer than that. */
/** After reminder_hours changes: reminders not yet sent move to the new time (or now, if that has passed). */
async function rescheduleReminders(q, { now = new Date() } = {}) {
  const hours = await reminderHours(q);
  await q.query(
    `UPDATE notifications n SET send_at = GREATEST(b.starts_at - $1 * interval '1 hour', $2::timestamptz)
     FROM bookings b WHERE b.id = n.booking_id AND n.kind = 'reminder' AND n.status = 'pending' AND n.claimed_at IS NULL`,
    [hours, now]);
}

async function queueReminder(q, booking, { now = new Date() } = {}) {
  if (!booking.client_id || booking.status !== 'booked') return 0;
  const sendAt = new Date(new Date(booking.starts_at).getTime() - (await reminderHours(q)) * 60 * MINUTE);
  if (sendAt <= now) return 0;
  return queue(q, { bookingId: booking.id, kind: 'reminder', sendAt });
}

/** One confirmation for everything booked in a checkout. */
async function queueCheckout(q, checkoutId, { now = new Date() } = {}) {
  const [first] = await q.query('SELECT id FROM bookings WHERE checkout_id = $1 ORDER BY starts_at, id LIMIT 1', [checkoutId]);
  if (!first) return 0;
  return queue(q, { bookingId: first.id, checkoutId, kind: 'confirmation', sendAt: now });
}

/** A booking moved: tell the client, and replace its reminder. */
async function queueMoved(q, booking, { now = new Date() } = {}) {
  if (!booking.client_id) return 0;
  await skipPending(q, booking.id, ['reminder', 'moved'], 'booking moved again');
  await queueReminder(q, booking, { now });
  return queue(q, { bookingId: booking.id, kind: 'moved', sendAt: now });
}

/** A booking cancelled: tell the client, and drop its reminder. */
async function queueCancelled(q, booking, { now = new Date() } = {}) {
  if (!booking.client_id) return 0;
  await skipPending(q, booking.id, ['reminder', 'moved'], 'booking cancelled');
  return queue(q, { bookingId: booking.id, kind: 'cancelled', sendAt: now });
}

// ---------- the messages ----------

function baseUrl(env = process.env) {
  return String(env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || 'http://localhost:3000').replace(/\/+$/, '');
}
const when = (d) => {
  const t = new Date(d);
  const day = t.toLocaleDateString('en-GB', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short' });
  const time = t.toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return `${day} at ${time}`;
};
const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
const what = (b) => `${b.service_name} with ${b.barber_name} at FadeMasters ${b.shop_name}${b.for_name && !same(b.for_name, b.client_name) ? ` (for ${b.for_name})` : ''}`;

const BOOKING_SELECT = `
  SELECT b.id, b.status, b.starts_at, b.for_name, b.manage_token, b.checkout_id, b.client_id,
         s.name AS shop_name, br.name AS barber_name, sv.name AS service_name, c.name AS client_name, c.mobile, c.email
  FROM bookings b JOIN shops s ON s.id = b.shop_id JOIN barbers br ON br.id = b.barber_id
  JOIN services sv ON sv.id = b.service_id LEFT JOIN clients c ON c.id = b.client_id`;

/**
 * The text for a queued message, from the booking(s) as they are now.
 * Returns { subject, text } or { skip: reason }.
 */
async function build(q, n, { env = process.env, now = new Date() } = {}) {
  const link = (token) => `${baseUrl(env)}/b/${token}`;
  if (n.kind === 'confirmation') {
    const list = n.checkout_id
      ? await q.query(`${BOOKING_SELECT} WHERE b.checkout_id = $1 AND b.status = 'booked' ORDER BY b.starts_at, b.id`, [n.checkout_id])
      : await q.query(`${BOOKING_SELECT} WHERE b.id = $1 AND b.status = 'booked'`, [n.booking_id]);
    if (!list.length) return { skip: 'nothing booked any more' };
    const lines = list.map((b) => `- ${when(b.starts_at)}: ${what(b)}`);
    return {
      subject: 'Your FadeMasters booking',
      text: `FadeMasters: you're booked in.\n${lines.join('\n')}\nPay in the shop. To change or cancel: ${link(list[0].manage_token)}`,
    };
  }
  const [b] = await q.query(`${BOOKING_SELECT} WHERE b.id = $1`, [n.booking_id]);
  if (!b) return { skip: 'booking not found' };
  if (n.kind === 'reminder') {
    if (b.status !== 'booked') return { skip: `booking is ${b.status}` };
    if (new Date(b.starts_at) <= now) return { skip: 'booking has started' };
    return {
      subject: 'Reminder: your FadeMasters booking',
      text: `FadeMasters reminder: ${what(b)}, ${when(b.starts_at)}. To change or cancel: ${link(b.manage_token)}`,
    };
  }
  if (n.kind === 'moved') {
    if (b.status !== 'booked') return { skip: `booking is ${b.status}` };
    return {
      subject: 'Your FadeMasters booking has moved',
      text: `FadeMasters: your booking is now ${when(b.starts_at)}: ${what(b)}. To change or cancel: ${link(b.manage_token)}`,
    };
  }
  if (n.kind === 'cancelled') {
    if (b.status !== 'cancelled') return { skip: `booking is ${b.status}` };
    return {
      subject: 'Your FadeMasters booking is cancelled',
      text: `FadeMasters: your booking on ${when(b.starts_at)} (${what(b)}) is cancelled. Your bookings: ${link(b.manage_token)}`,
    };
  }
  return { skip: `unknown kind ${n.kind}` };
}

// ---------- providers ----------

async function failIfNotOk(res, who) {
  if (res.ok) return;
  let detail = '';
  try { detail = (await res.text()).slice(0, 300); } catch (e) { /* ignore */ }
  throw new Error(`${who} said ${res.status}: ${detail}`);
}

/** Senders from the environment: { sms, email }, each async (to, { subject, text }) or null if not set up. */
function providersFromEnv(env = process.env, fetchFn = (...a) => fetch(...a)) {
  let sms = null;
  if (env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && (env.TWILIO_FROM || env.TWILIO_MESSAGING_SERVICE_SID)) {
    sms = async (to, { text }) => {
      const form = new URLSearchParams({ To: to, Body: text });
      if (env.TWILIO_MESSAGING_SERVICE_SID) form.set('MessagingServiceSid', env.TWILIO_MESSAGING_SERVICE_SID);
      else form.set('From', env.TWILIO_FROM);
      const res = await fetchFn(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(env.TWILIO_ACCOUNT_SID)}/Messages.json`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
        signal: AbortSignal.timeout(15000),
      });
      await failIfNotOk(res, 'Twilio');
    };
  }
  let email = null;
  if (env.RESEND_API_KEY && env.EMAIL_FROM) {
    email = async (to, { subject, text }) => {
      const res = await fetchFn('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: env.EMAIL_FROM, to: [to], subject, text }),
        signal: AbortSignal.timeout(15000),
      });
      await failIfNotOk(res, 'Resend');
    };
  }
  return { sms, email };
}

// ---------- sending ----------

/**
 * Sends every message that's due. Safe to run from several places at once:
 * each message is claimed before it's sent. Failures are tried again after
 * 5, then 10 minutes, and marked failed after 3 tries.
 * Returns counts { sent, skipped, retrying, failed }.
 */
async function sendDue({ now = new Date(), providers = providersFromEnv(), config = loadEnv(), env = process.env, log = console, limit = 50 } = {}) {
  // Every message links to the client's page, so it needs the site's real
  // address whenever it's running against a real database (live or staging).
  if ((env.NODE_ENV === 'production' || env.DATABASE_URL) && !env.PUBLIC_URL && !env.RENDER_EXTERNAL_URL) {
    throw new Error('PUBLIC_URL is not set, so the links in texts would be wrong. Set it to the site address, e.g. https://barbershop-till.onrender.com');
  }
  const counts = { sent: 0, skipped: 0, retrying: 0, failed: 0 };
  // Only touches a row still pending (a move or cancel may have skipped it meanwhile).
  const finish = (n, status, fields = {}) => db.query(
    `UPDATE notifications SET status = $2, claimed_at = NULL, error = $3, recipient = COALESCE($4, recipient), message = COALESCE($5, message),
       sent_at = CASE WHEN $2 = 'sent' THEN $6::timestamptz ELSE sent_at END, send_at = COALESCE($7, send_at)
     WHERE id = $1 AND status = 'pending'`,
    [n.id, status, fields.error ?? null, fields.recipient ?? null, fields.message ?? null, now, fields.sendAt ?? null]);

  // One at a time: claim a message, send it, record it. A claim only has to last
  // one send, so a slow provider can't make another sender take it over.
  for (let i = 0; i < limit; i++) {
    const [n] = await db.query(
      `UPDATE notifications SET claimed_at = $1, attempts = attempts + 1
       WHERE id = (SELECT id FROM notifications
                   WHERE status = 'pending' AND send_at <= $1
                     AND (claimed_at IS NULL OR claimed_at < $1::timestamptz - $2 * interval '1 minute')
                   ORDER BY send_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
       RETURNING *`,
      [now, CLAIM_MINS]);
    if (!n) break;

    let recipient = null;
    let msg = null;
    let sendFn = null;
    try {
      const contact = await contactFor(db, n.booking_id);
      recipient = contact && (n.channel === 'sms' ? contact.mobile : contact.email);
      if (!recipient) { await finish(n, 'skipped', { error: `client has no ${n.channel === 'sms' ? 'mobile' : 'email'}` }); counts.skipped++; continue; }
      msg = await build(db, n, { env, now });
      if (msg.skip) { await finish(n, 'skipped', { error: msg.skip, recipient }); counts.skipped++; continue; }
      sendFn = providers[n.channel];
      const allowed = canSendTo(config, recipient);
      if (!allowed || !sendFn) {
        const why = !allowed ? 'staging: not in STAGING_ALLOWED_RECIPIENTS, logged only' : `no ${n.channel} provider set up, logged only`;
        log.log(`[${n.channel} to ${recipient}] ${msg.text.replace(/\n/g, ' | ')} (${why})`);
        await finish(n, 'skipped', { error: why, recipient, message: msg.text });
        counts.skipped++;
        continue;
      }
    } catch (e) {
      // Couldn't even prepare it (database trouble): leave it pending for the next run.
      await finish(n, 'pending', { error: String(e && e.message || e).slice(0, 500), sendAt: new Date(now.getTime() + RETRY_MINS * MINUTE) }).catch(() => {});
      throw e;
    }

    try {
      await sendFn(recipient, msg);
    } catch (e) {
      const error = String(e && e.message || e).slice(0, 500);
      if (n.attempts >= MAX_ATTEMPTS) {
        log.error(`Notification ${n.id} failed after ${n.attempts} tries: ${error}`);
        await finish(n, 'failed', { error, recipient, message: msg.text });
        counts.failed++;
      } else {
        await finish(n, 'pending', { error, recipient, message: msg.text, sendAt: new Date(now.getTime() + RETRY_MINS * n.attempts * MINUTE) });
        counts.retrying++;
      }
      continue;
    }
    // Sent: record it, trying a few times. It must never be treated as a failed
    // send (that would text the client again).
    for (let tries = 1; ; tries++) {
      try { await finish(n, 'sent', { recipient, message: msg.text }); break; } catch (e) {
        if (tries >= 3) { log.error(`Notification ${n.id} was sent but couldn't be recorded: ${e.message}`); throw e; }
        await new Promise((r) => setTimeout(r, 500 * tries));
      }
    }
    counts.sent++;
  }
  return counts;
}

// Straight after a booking change, send what's due in the background, so a
// confirmation doesn't wait for the 5-minute cron. Off when NOTIFY_SEND_NOW=off (tests).
let running = null;
let again = false;
function kick() {
  if (process.env.NOTIFY_SEND_NOW === 'off') return;
  if (running) { again = true; return; }
  running = new Promise((r) => setImmediate(r))
    .then(() => sendDue())
    .catch((e) => console.error('Sending notifications failed:', e.message))
    .finally(() => { running = null; if (again) { again = false; kick(); } });
}

module.exports = {
  queueReminder, queueCheckout, queueMoved, queueCancelled, rescheduleReminders, sendDue, build, providersFromEnv, baseUrl, kick, MAX_ATTEMPTS,
};
