const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { migrate, listMigrations, checksum, pgliteAdapter, MIGRATIONS_DIR } = require('../lib/migrate');
const { freshPglite, migrationsDir, removeDir, quietLog } = require('./helpers');

const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
const tables = async (db) => (await rows(db, `SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY 1`)).map((r) => r.table_name);

const ALL_MIGRATIONS = ['001_till.sql', '002_bookings.sql', '003_time_off_cancel.sql', '004_hold_details.sql', '005_notification_sending.sql'];
const TILL_TABLES = ['barbers', 'services', 'settings', 'shops', 'till_entries'];
const BOOKING_TABLES = ['barber_shops', 'booking_events', 'bookings', 'clients', 'holds', 'notifications', 'time_off', 'working_hours'];

test('a fresh database gets the till and booking tables', async () => {
  const t = await freshPglite();
  try {
    assert.deepEqual(await migrate(pgliteAdapter(t.db), { log: quietLog() }), ALL_MIGRATIONS);
    assert.deepEqual(await tables(t.db), [...TILL_TABLES, ...BOOKING_TABLES, 'schema_migrations'].sort());
    const applied = await rows(t.db, 'SELECT name, checksum FROM schema_migrations ORDER BY name');
    assert.deepEqual(applied.map((m) => m.name), ALL_MIGRATIONS);
    assert.equal(applied[0].checksum, checksum(fs.readFileSync(path.join(MIGRATIONS_DIR, '001_till.sql'), 'utf8')));
    // The payment-method rule is in place.
    await rows(t.db, `INSERT INTO shops (name) VALUES ('Shop 1')`);
    await rows(t.db, `INSERT INTO barbers (name, shop_id) VALUES ('Joe', 1)`);
    await assert.rejects(rows(t.db, `INSERT INTO till_entries (shop_id, barber_id, service_name, price_pence, payment_method) VALUES (1, 1, 'Cut', 2300, 'cheque')`));
  } finally {
    await t.close();
  }
});

test('running again applies nothing', async () => {
  const t = await freshPglite();
  try {
    await migrate(pgliteAdapter(t.db), { log: quietLog() });
    assert.deepEqual(await migrate(pgliteAdapter(t.db), { log: quietLog() }), []);
    assert.equal((await rows(t.db, 'SELECT * FROM schema_migrations')).length, ALL_MIGRATIONS.length);
  } finally {
    await t.close();
  }
});

// The live till today: the schema applied directly (no schema_migrations), real rows.
async function liveStyleDatabase(t, { shop2Name = 'Shop 2' } = {}) {
  await t.db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, '001_till.sql'), 'utf8'));
  await t.db.query(`INSERT INTO shops (name, sort) VALUES ('Shop 1', 1), ($1, 2)`, [shop2Name]);
  await t.db.exec(`
    INSERT INTO barbers (name, shop_id, commission_rate) VALUES ('Joe', 1, 0.5), ('Ali', 2, 0.4), ('Old', 1, 0.5);
    UPDATE barbers SET active = false WHERE name = 'Old';
    INSERT INTO services (shop_id, name, price_pence, sort) VALUES (1, 'Haircut', 2300, 0), (2, 'Fade', 2600, 0), (1, 'Hair Wax', 1200, 1), (2, 'Hair Wax', 1200, 1);
    INSERT INTO settings (key, value) VALUES ('wax_price_pence', '1200'), ('cash_float_pence', '2000');
    INSERT INTO till_entries (shop_id, barber_id, service_id, service_name, price_pence, tip_pence, payment_method, voided, created_at)
      VALUES (1, 1, 1, 'Haircut', 2300, 200, 'card', false, '2026-12-01 10:00Z'),
             (2, 2, 2, 'Fade', 2600, 0, 'fresha', true, '2026-12-01 11:00Z');
  `);
}

// The till's original columns only, so new booking columns don't count as a change.
const tillSnapshot = async (db) => ({
  shops: await rows(db, 'SELECT id, sort, created_at FROM shops ORDER BY id'),
  barbers: await rows(db, 'SELECT id, name, shop_id, commission_rate, active, sort, created_at FROM barbers ORDER BY id'),
  services: await rows(db, 'SELECT id, shop_id, name, price_pence, active, sort FROM services ORDER BY id'),
  settings: await rows(db, 'SELECT * FROM settings ORDER BY key'),
  entries: await rows(db, `SELECT id, shop_id, barber_id, service_id, service_name, price_pence, tip_pence, wax_qty, wax_pence,
                           payment_method, commission_rate, voided, voided_at, created_at FROM till_entries ORDER BY id`),
});

test('the live database keeps all its till data through both migrations', async () => {
  const t = await freshPglite();
  try {
    await liveStyleDatabase(t);
    const before = await tillSnapshot(t.db);
    assert.deepEqual(await migrate(pgliteAdapter(t.db), { log: quietLog() }), ALL_MIGRATIONS);
    assert.deepEqual(await tillSnapshot(t.db), before);
    // New till entries still get the next id, without a booking.
    const [entry] = await rows(t.db, `INSERT INTO till_entries (shop_id, barber_id, service_name, price_pence, payment_method) VALUES (1, 1, 'Haircut', 2300, 'cash') RETURNING id, booking_id`);
    assert.deepEqual(entry, { id: 3, booking_id: null });
    assert.deepEqual((await rows(t.db, 'SELECT booking_id FROM till_entries')).map((r) => r.booking_id), [null, null, null]);
  } finally {
    await t.close();
  }
});

test('002 renames the default shops, sets up services and fills barber_shops', async () => {
  const t = await freshPglite();
  try {
    await liveStyleDatabase(t);
    await migrate(pgliteAdapter(t.db), { log: quietLog() });
    assert.deepEqual((await rows(t.db, 'SELECT name FROM shops ORDER BY id')).map((s) => s.name), ['Bramhall', 'Hale']);
    const services = await rows(t.db, 'SELECT name, duration_mins, buffer_mins, bookable_online FROM services ORDER BY id');
    assert.deepEqual(services, [
      { name: 'Haircut', duration_mins: 30, buffer_mins: 0, bookable_online: true },
      { name: 'Fade', duration_mins: 30, buffer_mins: 0, bookable_online: true },
      { name: 'Hair Wax', duration_mins: 30, buffer_mins: 0, bookable_online: false },
      { name: 'Hair Wax', duration_mins: 30, buffer_mins: 0, bookable_online: false },
    ]);
    assert.deepEqual(await rows(t.db, 'SELECT barber_id, shop_id FROM barber_shops ORDER BY barber_id'),
      [{ barber_id: 1, shop_id: 1 }, { barber_id: 2, shop_id: 2 }, { barber_id: 3, shop_id: 1 }]);
  } finally {
    await t.close();
  }
});

test('002 leaves a shop name the owners already changed', async () => {
  const t = await freshPglite();
  try {
    await liveStyleDatabase(t, { shop2Name: 'Hale Village' });
    await migrate(pgliteAdapter(t.db), { log: quietLog() });
    assert.deepEqual((await rows(t.db, 'SELECT name FROM shops ORDER BY id')).map((s) => s.name), ['Bramhall', 'Hale Village']);
  } finally {
    await t.close();
  }
});

test('the booking tables refuse bad data', async () => {
  const t = await freshPglite();
  try {
    await migrate(pgliteAdapter(t.db), { log: quietLog() });
    await t.db.exec(`INSERT INTO shops (name) VALUES ('Bramhall'); INSERT INTO barbers (name, shop_id) VALUES ('Joe', 1);`);
    const bad = (sql) => assert.rejects(t.db.query(sql), sql);
    await bad(`INSERT INTO clients (name, mobile) VALUES ('A', '07700900123')`); // must be +44
    await t.db.query(`INSERT INTO clients (name, mobile) VALUES ('A', '+447700900123')`);
    await bad(`INSERT INTO clients (name, mobile) VALUES ('B', '+447700900123')`); // unique
    await t.db.query(`INSERT INTO clients (name) VALUES ('No phone'), ('Also no phone')`); // mobile is optional
    await bad(`INSERT INTO working_hours (barber_id, shop_id, weekday, start_min, end_min) VALUES (1, 1, 7, 540, 1080)`);
    await bad(`INSERT INTO working_hours (barber_id, shop_id, weekday, start_min, end_min) VALUES (1, 1, 1, 1080, 540)`);
    await t.db.query(`INSERT INTO working_hours (barber_id, shop_id, weekday, start_min, end_min) VALUES (1, 1, 1, 540, 1080)`);
    await bad(`INSERT INTO time_off (barber_id, starts_at, ends_at) VALUES (1, '2027-01-05 12:00Z', '2027-01-05 09:00Z')`);
    await bad(`INSERT INTO notifications (kind, channel, send_at) VALUES ('reminder', 'pigeon', now())`);
    await t.db.query(`INSERT INTO services (shop_id, name, price_pence) VALUES (1, 'Haircut', 2300)`);
    await bad(`UPDATE services SET duration_mins = 0`);
    await bad(`UPDATE services SET buffer_mins = -5`);
  } finally {
    await t.close();
  }
});

test('new migrations run in number order, after the ones already applied', async () => {
  const t = await freshPglite();
  const dir = migrationsDir({
    '001_a.sql': 'CREATE TABLE a (id INT);',
    '002_b.sql': 'CREATE TABLE b (id INT);',
  });
  try {
    assert.deepEqual(await migrate(pgliteAdapter(t.db), { dir, log: quietLog() }), ['001_a.sql', '002_b.sql']);
    fs.writeFileSync(path.join(dir, '010_d.sql'), 'CREATE TABLE d (id INT);');
    fs.writeFileSync(path.join(dir, '003_c.sql'), 'CREATE TABLE c (a_id INT);');
    assert.deepEqual(await migrate(pgliteAdapter(t.db), { dir, log: quietLog() }), ['003_c.sql', '010_d.sql']);
    assert.deepEqual((await rows(t.db, 'SELECT name FROM schema_migrations ORDER BY applied_at, name')).map((r) => r.name),
      ['001_a.sql', '002_b.sql', '003_c.sql', '010_d.sql']);
  } finally {
    await t.close();
    removeDir(dir);
  }
});

test('a failing migration leaves nothing behind and stops the run', async () => {
  const t = await freshPglite();
  const dir = migrationsDir({
    '001_ok.sql': 'CREATE TABLE ok (id INT);',
    '002_bad.sql': 'CREATE TABLE half (id INT);\nINSERT INTO half VALUES (1);\nSELECT * FROM no_such_table;',
    '003_later.sql': 'CREATE TABLE later (id INT);',
  });
  try {
    await assert.rejects(migrate(pgliteAdapter(t.db), { dir, log: quietLog() }), /Migration 002_bad\.sql failed, nothing from it was applied/);
    assert.deepEqual(await tables(t.db), ['ok', 'schema_migrations']);
    assert.deepEqual((await rows(t.db, 'SELECT name FROM schema_migrations')).map((r) => r.name), ['001_ok.sql']);
    // Fixing the file lets the next start carry on.
    fs.writeFileSync(path.join(dir, '002_bad.sql'), 'CREATE TABLE half (id INT);');
    assert.deepEqual(await migrate(pgliteAdapter(t.db), { dir, log: quietLog() }), ['002_bad.sql', '003_later.sql']);
  } finally {
    await t.close();
    removeDir(dir);
  }
});

test('editing an applied migration gives a warning, and is not re-run', async () => {
  const t = await freshPglite();
  const dir = migrationsDir({ '001_a.sql': 'CREATE TABLE a (\n  id INT\n);\n' });
  try {
    await migrate(pgliteAdapter(t.db), { dir, log: quietLog() });
    // Only line endings differ: same checksum, no warning (Windows vs Render checkouts).
    fs.writeFileSync(path.join(dir, '001_a.sql'), 'CREATE TABLE a (\r\n  id INT\r\n);\r\n');
    const crlf = quietLog();
    await migrate(pgliteAdapter(t.db), { dir, log: crlf });
    assert.deepEqual(crlf.lines, []);
    fs.writeFileSync(path.join(dir, '001_a.sql'), 'CREATE TABLE a (id INT, extra INT);');
    const edited = quietLog();
    assert.deepEqual(await migrate(pgliteAdapter(t.db), { dir, log: edited }), []);
    assert.match(edited.lines.join('\n'), /001_a\.sql has changed since it was applied/);
    const cols = await rows(t.db, `SELECT column_name FROM information_schema.columns WHERE table_name='a'`);
    assert.deepEqual(cols.map((c) => c.column_name), ['id']);
  } finally {
    await t.close();
    removeDir(dir);
  }
});

test('badly named or duplicate-numbered files are refused', () => {
  const bad = migrationsDir({ '001_ok.sql': '', '2_bookings.sql': '' });
  const dup = migrationsDir({ '002_a.sql': '', '002_b.sql': '' });
  try {
    assert.throws(() => listMigrations(bad), /must look like 002_bookings\.sql: 2_bookings\.sql/);
    assert.throws(() => listMigrations(dup), /share the number 002/);
    assert.deepEqual(listMigrations(path.join(bad, 'missing')), []);
  } finally {
    removeDir(bad);
    removeDir(dup);
  }
});

test('the real migrations folder is valid and passes the add-only check', () => {
  const { checkDir } = require('../scripts/check-migrations');
  assert.ok(listMigrations().length >= 1);
  assert.deepEqual(checkDir(MIGRATIONS_DIR).problems, []);
});
