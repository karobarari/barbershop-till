const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { tempDir, removeDir } = require('./helpers');

const dir = tempDir();
process.env.PGLITE_DIR = path.join(dir, 'db');
const db = require('../db');
const { createBooking, moveBooking, setStatus } = require('../lib/bookings');
const pub = require('../lib/public-booking');
const notify = require('../lib/notify');
const { loadEnv } = require('../lib/env');
const { londonParts, addDays, londonTime } = require('../lib/availability');

const LIVE = loadEnv({ APP_ENV: 'production' });
const ENV = { PUBLIC_URL: 'https://book.example.com/' };
const quiet = { log() {}, error() {} };

// A fake provider: records what it would send; can be told to fail.
function fakeProviders({ failTimes = 0 } = {}) {
  const sent = [];
  let fails = failTimes;
  const make = (channel) => async (to, msg) => {
    if (fails > 0) { fails--; throw new Error('provider down'); }
    sent.push({ channel, to, ...msg });
  };
  return { sent, providers: { sms: make('sms'), email: make('email') } };
}
const send = (over = {}) => notify.sendDue({ config: LIVE, env: ENV, log: quiet, ...over });

let joe; let cut; let client;
const day = addDays(londonParts(new Date()).date, 7);
const at = (hhmm, d = day) => londonTime(d, Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)));

test.before(async () => {
  await db.init();
  [{ id: joe }] = await db.query(`INSERT INTO barbers (name, shop_id) VALUES ('Joe', 1) RETURNING id`);
  await db.query('INSERT INTO barber_shops (barber_id, shop_id) VALUES ($1, 1)', [joe]);
  for (let wd = 0; wd < 7; wd++) await db.query('INSERT INTO working_hours (barber_id, shop_id, weekday, start_min, end_min) VALUES ($1, 1, $2, 540, 1140)', [joe, wd]);
  [cut] = await db.query(`SELECT * FROM services WHERE shop_id = 1 AND name = 'Haircut'`);
  [client] = await db.query(`INSERT INTO clients (name, mobile, email) VALUES ('Sam Smith', '+447700900123', 'sam@example.com') RETURNING *`);
});
test.after(async () => {
  await db.close();
  removeDir(dir);
});

async function clear() {
  for (const sql of ['DELETE FROM notifications', 'DELETE FROM booking_events', 'DELETE FROM holds', 'DELETE FROM bookings', "DELETE FROM settings WHERE key = 'reminder_hours'"]) await db.query(sql);
}
const rows = () => db.query('SELECT * FROM notifications ORDER BY id');
const book = (startsAt, over = {}) => createBooking({ shopId: 1, barberId: joe, serviceId: cut.id, startsAt, clientId: client.id, channel: 'phone', createdBy: 'desk', ...over });

async function checkoutTwo() {
  const h1 = await pub.createHold({ shopId: 1, barberId: joe, serviceId: cut.id, startsAt: at('10:00') });
  const h2 = await pub.createHold({ shopId: 1, barberId: joe, serviceId: cut.id, startsAt: at('11:00'), basketId: h1.basket_id });
  return pub.checkout({
    basket_id: h1.basket_id, name: 'Sam Smith', mobile: '07700 900123',
    items: [{ hold_id: h1.hold_id }, { hold_id: h2.hold_id, for_name: 'Junior' }],
  });
}

test('a checkout queues one confirmation (text and email) and a reminder per booking', async () => {
  await clear();
  const done = await checkoutTwo();
  const list = await rows();
  const kinds = list.map((n) => `${n.kind}:${n.channel}`).sort();
  assert.deepEqual(kinds, ['confirmation:email', 'confirmation:sms', 'reminder:email', 'reminder:email', 'reminder:sms', 'reminder:sms']);
  const reminders = list.filter((n) => n.kind === 'reminder' && n.channel === 'sms');
  assert.deepEqual(reminders.map((n) => new Date(n.send_at).getTime()).sort(), [at('10:00') - 24 * 3600000, at('11:00') - 24 * 3600000]);
  assert.ok(list.filter((n) => n.kind === 'confirmation').every((n) => n.checkout_id === done.checkout_id));
});

test('the confirmation lists every booking with the link, and is sent once', async () => {
  await clear();
  const done = await checkoutTwo();
  const { sent, providers } = fakeProviders();
  const c = await send({ providers });
  assert.deepEqual(c, { sent: 2, skipped: 0, retrying: 0, failed: 0 }); // reminders aren't due yet
  const sms = sent.find((m) => m.channel === 'sms');
  assert.equal(sms.to, '+447700900123');
  assert.match(sms.text, /^FadeMasters: you're booked in\./);
  assert.match(sms.text, /10:00: Haircut with Joe at FadeMasters Bramhall\n/);
  assert.match(sms.text, /11:00: Haircut with Joe at FadeMasters Bramhall \(for Junior\)/);
  assert.ok(sms.text.includes(`https://book.example.com/b/${done.manage_token}`));
  assert.doesNotMatch(sms.text, /offer|discount|deal/i);
  const email = sent.find((m) => m.channel === 'email');
  assert.equal(email.to, 'sam@example.com');
  assert.equal(email.subject, 'Your FadeMasters booking');
  const stored = (await rows()).filter((n) => n.kind === 'confirmation');
  assert.ok(stored.every((n) => n.status === 'sent' && n.sent_at && n.recipient && n.message));
  assert.deepEqual(await send({ providers }), { sent: 0, skipped: 0, retrying: 0, failed: 0 });
  assert.equal(sent.length, 2);
});

test('reminders go 24 hours before, not before then', async () => {
  await clear();
  const b = await book(at('10:00'));
  const { sent, providers } = fakeProviders();
  await send({ providers, now: new Date(at('10:00') - 25 * 3600000) });
  assert.equal(sent.length, 0);
  await send({ providers, now: new Date(at('10:00') - 24 * 3600000 + 1000) });
  assert.equal(sent.length, 2);
  assert.match(sent[0].text, /^FadeMasters reminder: Haircut with Joe at FadeMasters Bramhall, \w{3} \d+ \w{3} at 10:00\. To change or cancel: https:\/\/book\.example\.com\/b\//);
  assert.ok(sent[0].text.includes(b.manage_token));
});

test('no reminder when booked less than 24 hours ahead; the setting changes the hours', async () => {
  await clear();
  await book(new Date(Date.now() + 3 * 3600000 - (Date.now() % 900000) + 900000));
  assert.equal((await rows()).length, 0);
  await db.query(`INSERT INTO settings (key, value) VALUES ('reminder_hours', '2')`);
  await book(at('12:00'));
  const [r] = await rows();
  assert.equal(new Date(r.send_at).getTime(), at('12:00') - 2 * 3600000);
});

test('a move sends a "moved" message and replaces the reminder', async () => {
  await clear();
  const b = await book(at('10:00'));
  await moveBooking(b.id, { startsAt: at('15:00') }, 'desk');
  const list = await rows();
  const old = list.filter((n) => n.kind === 'reminder' && new Date(n.send_at).getTime() === at('10:00') - 24 * 3600000);
  assert.ok(old.length === 2 && old.every((n) => n.status === 'skipped'));
  assert.equal(list.filter((n) => n.kind === 'reminder' && n.status === 'pending' && new Date(n.send_at).getTime() === at('15:00') - 24 * 3600000).length, 2);
  const { sent, providers } = fakeProviders();
  await send({ providers });
  const moved = sent.find((m) => m.channel === 'sms');
  assert.match(moved.text, /^FadeMasters: your booking is now \w{3} \d+ \w{3} at 15:00: Haircut with Joe/);
  assert.equal(sent.find((m) => m.channel === 'email').subject, 'Your FadeMasters booking has moved');
});

test('a cancel sends a "cancelled" message and drops the reminder', async () => {
  await clear();
  const b = await book(at('10:00'));
  await setStatus(b.id, 'cancelled', 'online');
  const list = await rows();
  assert.ok(list.filter((n) => n.kind === 'reminder').every((n) => n.status === 'skipped'));
  const { sent, providers } = fakeProviders();
  await send({ providers });
  assert.equal(sent.length, 2);
  assert.match(sent[0].text, /^FadeMasters: your booking on .* at 10:00 \(Haircut with Joe at FadeMasters Bramhall\) is cancelled\. Your bookings: https:/);
  // A no-show sends nothing.
  await clear();
  const c = await book(at('11:00'));
  await db.query(`UPDATE bookings SET status = 'arrived' WHERE id = $1`, [c.id]);
  await setStatus(c.id, 'noshow', 'desk');
  assert.equal((await rows()).filter((n) => n.kind !== 'reminder').length, 0);
});

test('messages are built when sent: a reminder for a booking changed by hand is skipped', async () => {
  await clear();
  const b = await book(at('10:00'));
  await db.query(`UPDATE bookings SET status = 'arrived' WHERE id = $1`, [b.id]);
  const { sent, providers } = fakeProviders();
  const c = await send({ providers, now: new Date(at('10:00') - 3600000) });
  assert.equal(sent.length, 0);
  assert.equal(c.skipped, 2);
  assert.ok((await rows()).every((n) => n.status === 'skipped' && /arrived/.test(n.error)));
});

test('failures are retried 3 times after the first try, then marked failed', async () => {
  await clear();
  const b = await book(at('10:00'));
  await setStatus(b.id, 'cancelled', 'desk'); // 2 messages due now
  const { sent, providers } = fakeProviders({ failTimes: 100 });
  let now = new Date();
  let c = await send({ providers, now });
  assert.deepEqual(c, { sent: 0, skipped: 0, retrying: 2, failed: 0 });
  let [n] = (await rows()).filter((x) => x.kind === 'cancelled');
  assert.equal(n.status, 'pending');
  assert.equal(n.attempts, 1);
  assert.match(n.error, /provider down/);
  assert.equal(new Date(n.send_at).getTime(), now.getTime() + 5 * 60000);
  assert.deepEqual(await send({ providers, now }), { sent: 0, skipped: 0, retrying: 0, failed: 0 }); // not due yet
  now = new Date(now.getTime() + 5 * 60000);
  c = await send({ providers, now });
  assert.equal(c.retrying, 2);
  now = new Date(now.getTime() + 10 * 60000);
  c = await send({ providers, now });
  assert.equal(c.retrying, 2);
  now = new Date(now.getTime() + 15 * 60000);
  c = await send({ providers, now });
  assert.equal(c.failed, 2);
  [n] = (await rows()).filter((x) => x.kind === 'cancelled');
  assert.deepEqual([n.status, n.attempts], ['failed', 4]); // the first try and 3 retries
  assert.equal(sent.length, 0);
  // A provider that recovers in time sends it.
  await clear();
  const b2 = await book(at('11:00'));
  await setStatus(b2.id, 'cancelled', 'desk');
  const flaky = fakeProviders({ failTimes: 1 });
  const t0 = new Date();
  await send({ providers: flaky.providers, now: t0 });
  await send({ providers: flaky.providers, now: new Date(t0.getTime() + 5 * 60000) });
  assert.equal(flaky.sent.length, 2);
});

test('two senders at once never send the same message twice', async () => {
  await clear();
  await checkoutTwo();
  const { sent, providers } = fakeProviders();
  const [a, b] = await Promise.all([send({ providers }), send({ providers })]);
  assert.equal(a.sent + b.sent, 2);
  assert.equal(sent.length, 2);
});

test('staging only sends to the allowed list; everyone else is logged', async () => {
  await clear();
  const b = await book(at('10:00'));
  await setStatus(b.id, 'cancelled', 'desk');
  const lines = [];
  const staging = loadEnv({ APP_ENV: 'staging', STAGING_ALLOWED_RECIPIENTS: 'sam@example.com' });
  const { sent, providers } = fakeProviders();
  const c = await send({ providers, config: staging, log: { log: (m) => lines.push(m), error() {} } });
  assert.deepEqual(sent.map((m) => m.to), ['sam@example.com']);
  assert.equal(c.sent, 1);
  assert.equal(c.skipped, 1);
  assert.match(lines.join('\n'), /\[sms to \+447700900123\] FadeMasters: your booking .* \(staging: not in STAGING_ALLOWED_RECIPIENTS, logged only\)/);
  const sms = (await rows()).find((n) => n.channel === 'sms' && n.kind === 'cancelled');
  assert.equal(sms.status, 'skipped');
  assert.ok(sms.message, 'the text is kept so it can be checked');
});

test('with no provider keys, messages are logged and not sent', async () => {
  await clear();
  const b = await book(at('10:00'));
  await setStatus(b.id, 'cancelled', 'desk');
  const lines = [];
  const c = await send({ providers: notify.providersFromEnv({}), log: { log: (m) => lines.push(m), error() {} } });
  assert.equal(c.skipped, 2);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /no sms provider set up, logged only/);
});

test('clients without an email only get texts; bookings without a client get nothing', async () => {
  await clear();
  const [noEmail] = await db.query(`INSERT INTO clients (name, mobile) VALUES ('Text Only', '+447700900456') RETURNING id`);
  await book(at('10:00'), { clientId: noEmail.id });
  await book(at('11:00'), { clientId: null, channel: 'walkin' });
  const list = await rows();
  assert.deepEqual(list.map((n) => n.channel), ['sms']);
});

test('production refuses to send without the site address for links', async () => {
  await assert.rejects(send({ env: { NODE_ENV: 'production' }, providers: {} }), /PUBLIC_URL/);
  assert.equal(notify.baseUrl({ RENDER_EXTERNAL_URL: 'https://x.onrender.com/' }), 'https://x.onrender.com');
});

test('the Twilio and Resend senders call their APIs with the right details', async () => {
  const calls = [];
  const fetchFn = async (url, opts) => { calls.push({ url, opts }); return { ok: true, text: async () => '' }; };
  const p = notify.providersFromEnv({
    TWILIO_ACCOUNT_SID: 'AC123', TWILIO_AUTH_TOKEN: 'secret', TWILIO_FROM: 'FadeMaster', RESEND_API_KEY: 're_1', EMAIL_FROM: 'FadeMasters <hello@example.com>',
  }, fetchFn);
  await p.sms('+447700900123', { text: 'Hello' });
  await p.email('sam@example.com', { subject: 'Hi', text: 'Hello' });
  assert.equal(calls[0].url, 'https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json');
  assert.equal(calls[0].opts.headers.Authorization, `Basic ${Buffer.from('AC123:secret').toString('base64')}`);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(calls[0].opts.body)), { To: '+447700900123', Body: 'Hello', From: 'FadeMaster' });
  assert.equal(calls[1].url, 'https://api.resend.com/emails');
  assert.deepEqual(JSON.parse(calls[1].opts.body), { from: 'FadeMasters <hello@example.com>', to: ['sam@example.com'], subject: 'Hi', text: 'Hello' });
  const bad = notify.providersFromEnv({ RESEND_API_KEY: 'x', EMAIL_FROM: 'y' }, async () => ({ ok: false, status: 422, text: async () => 'bad from' }));
  await assert.rejects(bad.email('a@b.c', { subject: 's', text: 't' }), /Resend said 422: bad from/);
  assert.deepEqual(notify.providersFromEnv({}), { sms: null, email: null });
});

// ---------- review fixes ----------

test('a reminder being sent when the booking moves is not tried again if that send fails', async () => {
  await clear();
  const b = await book(at('10:00'));
  const due = new Date(at('10:00') - 23 * 3600000);
  let moved = false;
  const providers = {
    sms: async () => {
      if (!moved) { moved = true; await moveBooking(b.id, { startsAt: at('15:00') }, 'online'); }
      throw new Error('timed out');
    },
    email: async () => { throw new Error('timed out'); },
  };
  await send({ providers, now: due });
  const old = (await rows()).filter((n) => n.kind === 'reminder' && new Date(n.send_at).getTime() === at('10:00') - 24 * 3600000);
  assert.ok(old.length && old.every((n) => n.status === 'skipped'), JSON.stringify(old.map((n) => n.status)));
});

test('a message the provider accepted is never sent again, even if recording it fails once', async () => {
  await clear();
  const b = await book(at('10:00'));
  await setStatus(b.id, 'cancelled', 'desk');
  const { sent, providers } = fakeProviders();
  const realQuery = db.query;
  let broke = false;
  db.query = async (sql, params) => {
    if (!broke && /SET status = \$2/.test(sql) && params[1] === 'sent') { broke = true; throw new Error('connection lost'); }
    return realQuery(sql, params);
  };
  try {
    await send({ providers });
  } finally {
    db.query = realQuery;
  }
  assert.equal(sent.length, 2);
  const cancelled = (await rows()).filter((n) => n.kind === 'cancelled');
  assert.ok(cancelled.every((n) => n.status === 'sent'));
  assert.deepEqual(await send({ providers }), { sent: 0, skipped: 0, retrying: 0, failed: 0 });
});

test('changing the reminder hours moves reminders not yet sent', async () => {
  await clear();
  await book(at('10:00'));
  await db.query(`INSERT INTO settings (key, value) VALUES ('reminder_hours', '2')`);
  await notify.rescheduleReminders(db);
  const r = (await rows()).filter((n) => n.kind === 'reminder');
  assert.ok(r.every((n) => new Date(n.send_at).getTime() === at('10:00') - 2 * 3600000));
});

test('"(for ...)" only when the booking is for someone else', async () => {
  await clear();
  await book(at('10:00'), { forName: 'sam smith' });
  await book(at('11:00'), { forName: 'Junior' });
  const { sent, providers } = fakeProviders();
  await send({ providers, now: new Date(at('10:00') - 2 * 3600000) });
  const texts = sent.filter((m) => m.channel === 'sms').map((m) => m.text);
  assert.ok(texts.some((x) => /10:00/.test(x) && !/\(for/.test(x)));
  assert.ok(texts.some((x) => /\(for Junior\)/.test(x)));
});

test('against a real database, sending needs the site address', async () => {
  await assert.rejects(send({ env: { DATABASE_URL: 'postgres://x' }, providers: {} }), /PUBLIC_URL/);
});
