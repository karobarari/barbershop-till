const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { checkSql, checkDir } = require('../scripts/check-migrations');

const rules = (sql) => checkSql(sql).map((p) => p.rule);

test('adding tables, columns and indexes passes', () => {
  assert.deepEqual(rules(`
    CREATE EXTENSION IF NOT EXISTS btree_gist;
    CREATE TABLE IF NOT EXISTS clients (
      id SERIAL PRIMARY KEY,
      mobile TEXT UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE services ADD COLUMN IF NOT EXISTS duration_mins INT NOT NULL DEFAULT 30;
    ALTER TABLE till_entries ADD COLUMN IF NOT EXISTS booking_id INT;
    CREATE INDEX IF NOT EXISTS bookings_start_idx ON bookings (starts_at);
    INSERT INTO barber_shops (barber_id, shop_id) SELECT id, shop_id FROM barbers ON CONFLICT DO NOTHING;
  `), []);
});

test('each forbidden change fails', () => {
  assert.deepEqual(rules('DROP TABLE till_entries;'), ['DROP']);
  assert.deepEqual(rules('ALTER TABLE shops RENAME COLUMN name TO title;'), ['RENAME']);
  assert.deepEqual(rules('TRUNCATE till_entries;'), ['TRUNCATE']);
  assert.deepEqual(rules('DELETE FROM services WHERE id = 3;'), ['DELETE']);
  assert.deepEqual(rules("UPDATE shops SET name = 'Hale' WHERE id = 2;"), ['UPDATE']);
  assert.deepEqual(rules('ALTER TABLE till_entries ALTER COLUMN price_pence TYPE BIGINT;'), ['ALTER COLUMN ... TYPE']);
  assert.deepEqual(rules('ALTER TABLE till_entries ALTER price_pence SET DATA TYPE BIGINT;'), ['ALTER COLUMN ... TYPE']);
  assert.deepEqual(rules('ALTER TABLE till_entries ALTER COLUMN service_id SET NOT NULL;'), ['SET NOT NULL']);
  assert.deepEqual(rules("INSERT INTO settings (key, value) VALUES ('a', '1') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;"), ['UPDATE']);
});

test('case and line breaks make no difference', () => {
  assert.deepEqual(rules('drop\n  table\n  bookings;'), ['DROP']);
  assert.deepEqual(rules('alter table t\n  alter column c\n  type text;'), ['ALTER COLUMN ... TYPE']);
});

test('the reported line is where the problem is', () => {
  const [p] = checkSql('CREATE TABLE a (id INT);\n\nUPDATE shops\n  SET name = 1;');
  assert.equal(p.line, 3);
});

test('a line ending in "-- allowed: <reason>" lets the statement through', () => {
  assert.deepEqual(rules(
    'ALTER TABLE till_entries DROP CONSTRAINT IF EXISTS till_entries_payment_method_check; -- allowed: unchanged from the original db.js schema',
  ), []);
  assert.deepEqual(rules(
    "UPDATE shops SET name = 'Bramhall'\n  WHERE id = 1 AND name = 'Shop 1'; -- allowed: rename default shop name",
  ), []);
});

test('the allowed comment only covers its own statement', () => {
  assert.deepEqual(rules(
    "UPDATE shops SET name = 'Bramhall' WHERE id = 1; -- allowed: rename\nUPDATE shops SET name = 'Hale' WHERE id = 2;",
  ), ['UPDATE']);
});

test('an allowed comment with no reason does not count', () => {
  assert.deepEqual(rules('DROP TABLE x; -- allowed:'), ['DROP']);
});

test('comments are ignored', () => {
  assert.deepEqual(rules(`
    -- Rename shops 1 and 2? No: never DROP or DELETE anything here.
    /* UPDATE and TRUNCATE are not allowed.
       /* nested: DROP */ still a comment */
    CREATE TABLE notes (id SERIAL PRIMARY KEY);
  `), []);
});

test('quoted text is ignored', () => {
  assert.deepEqual(rules("INSERT INTO services (name) VALUES ('Drop-in update'), ('It''s DELETE day'), (E'a\\'DROP');"), []);
});

test('foreign key ON DELETE / ON UPDATE actions pass', () => {
  assert.deepEqual(rules(`
    CREATE TABLE booking_events (
      id SERIAL PRIMARY KEY,
      booking_id INT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE ON UPDATE NO ACTION,
      client_id INT REFERENCES clients(id)
        ON DELETE SET NULL
    );
  `), []);
});

test('trigger events and row locks pass, but a trigger body that updates fails', () => {
  assert.deepEqual(rules('CREATE TRIGGER t BEFORE UPDATE OR DELETE ON bookings FOR EACH ROW EXECUTE FUNCTION f();'), []);
  assert.deepEqual(rules('CREATE TRIGGER t AFTER INSERT OR UPDATE OF status, starts_at ON bookings FOR EACH ROW EXECUTE FUNCTION f();'), []);
  assert.deepEqual(rules('SELECT id FROM bookings FOR UPDATE;'), []);
  assert.deepEqual(rules(`
    DO $$
    BEGIN
      UPDATE services SET active = false;
    END
    $$;
  `), ['UPDATE']);
  assert.deepEqual(rules(`
    CREATE FUNCTION f() RETURNS trigger AS $body$
    BEGIN
      NEW.updated_at := now(); -- no change to other rows
      RETURN NEW;
    END
    $body$ LANGUAGE plpgsql;
  `), []);
});

test("the till's current schema passes once its DROP CONSTRAINT line is marked", () => {
  const dbjs = fs.readFileSync(path.join(__dirname, '..', 'db.js'), 'utf8');
  const schema = /const SCHEMA = `([\s\S]*?)`;/.exec(dbjs)[1];
  assert.deepEqual(rules(schema), ['DROP']);
  const marked = schema.replace(
    /(ALTER TABLE till_entries DROP CONSTRAINT IF EXISTS till_entries_payment_method_check;)/,
    '$1 -- allowed: unchanged from the original db.js schema',
  );
  assert.deepEqual(rules(marked), []);
});

test('checkDir reads every .sql file and a missing folder passes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrations-'));
  try {
    assert.deepEqual(checkDir(path.join(dir, 'nope')), { files: 0, problems: [] });
    fs.writeFileSync(path.join(dir, '001_ok.sql'), 'CREATE TABLE a (id INT);');
    fs.writeFileSync(path.join(dir, '002_bad.sql'), 'CREATE TABLE b (id INT);\nDROP TABLE a;');
    fs.writeFileSync(path.join(dir, 'README.txt'), 'DROP everything');
    const { files, problems } = checkDir(dir);
    assert.equal(files, 2);
    assert.deepEqual(problems.map((p) => [p.file, p.line, p.rule]), [['002_bad.sql', 2, 'DROP']]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the command exits with an error when a migration fails', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrations-'));
  const script = path.join(__dirname, '..', 'scripts', 'check-migrations.js');
  try {
    fs.writeFileSync(path.join(dir, '001_ok.sql'), 'CREATE TABLE a (id INT);');
    assert.match(execFileSync(process.execPath, [script, dir], { encoding: 'utf8' }), /passed \(1 file\)/);
    fs.writeFileSync(path.join(dir, '002_bad.sql'), 'DROP TABLE a;');
    assert.throws(() => execFileSync(process.execPath, [script, dir], { stdio: 'pipe' }), (e) => e.status === 1 && /002_bad\.sql:1\s+DROP/.test(e.stderr));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
