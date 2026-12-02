const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { migrate, listMigrations, checksum, pgliteAdapter, MIGRATIONS_DIR } = require('../lib/migrate');
const { freshPglite, migrationsDir, removeDir, quietLog } = require('./helpers');

const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
const tables = async (db) => (await rows(db, `SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY 1`)).map((r) => r.table_name);

test('a fresh database gets the till schema from 001_till.sql', async () => {
  const t = await freshPglite();
  try {
    const log = quietLog();
    assert.deepEqual(await migrate(pgliteAdapter(t.db), { log }), ['001_till.sql']);
    assert.deepEqual(await tables(t.db), ['barbers', 'schema_migrations', 'services', 'settings', 'shops', 'till_entries']);
    const [m] = await rows(t.db, 'SELECT name, checksum FROM schema_migrations');
    assert.equal(m.name, '001_till.sql');
    assert.equal(m.checksum, checksum(fs.readFileSync(path.join(MIGRATIONS_DIR, '001_till.sql'), 'utf8')));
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
    assert.equal((await rows(t.db, 'SELECT * FROM schema_migrations')).length, 1);
  } finally {
    await t.close();
  }
});

test('the live database (tables already there, no schema_migrations) keeps all its data', async () => {
  const t = await freshPglite();
  try {
    // Set it up the way the live till is today: schema applied directly, with real rows.
    await t.db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, '001_till.sql'), 'utf8'));
    await t.db.exec(`
      INSERT INTO shops (name, sort) VALUES ('Shop 1', 1), ('Shop 2', 2);
      INSERT INTO barbers (name, shop_id, commission_rate) VALUES ('Joe', 1, 0.5), ('Ali', 2, 0.4);
      INSERT INTO services (shop_id, name, price_pence) VALUES (1, 'Haircut', 2300), (2, 'Fade', 2600);
      INSERT INTO settings (key, value) VALUES ('wax_price_pence', '1200'), ('cash_float_pence', '2000');
      INSERT INTO till_entries (shop_id, barber_id, service_id, service_name, price_pence, tip_pence, payment_method, voided, created_at)
        VALUES (1, 1, 1, 'Haircut', 2300, 200, 'card', false, '2026-12-01 10:00Z'),
               (2, 2, 2, 'Fade', 2600, 0, 'fresha', true, '2026-12-01 11:00Z');
    `);
    const snapshot = async () => ({
      shops: await rows(t.db, 'SELECT * FROM shops ORDER BY id'),
      barbers: await rows(t.db, 'SELECT * FROM barbers ORDER BY id'),
      services: await rows(t.db, 'SELECT * FROM services ORDER BY id'),
      settings: await rows(t.db, 'SELECT * FROM settings ORDER BY key'),
      entries: await rows(t.db, 'SELECT * FROM till_entries ORDER BY id'),
    });
    const before = await snapshot();
    assert.deepEqual(await migrate(pgliteAdapter(t.db), { log: quietLog() }), ['001_till.sql']);
    assert.deepEqual(await snapshot(), before);
    // New entries still get the next id.
    const [{ id }] = await rows(t.db, `INSERT INTO till_entries (shop_id, barber_id, service_name, price_pence, payment_method) VALUES (1, 1, 'Haircut', 2300, 'cash') RETURNING id`);
    assert.equal(id, 3);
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
