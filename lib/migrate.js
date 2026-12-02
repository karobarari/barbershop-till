// Runs the numbered SQL files in migrations/ that haven't been applied yet, in order.
// Each file runs inside its own transaction together with its row in
// schema_migrations, so a file is either fully applied and recorded, or not at all.
// An advisory lock stops two copies of the app starting at once from both running
// the same file.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'migrations');
const FILE_NAME = /^\d{3}_[a-z0-9_]+\.sql$/;
const LOCK_ID = 727465001; // any fixed number, used only for this lock

// Line endings are normalised so a Windows checkout (CRLF) and Render (LF) agree.
const checksum = (sql) => crypto.createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');

function listMigrations(dir = MIGRATIONS_DIR) {
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const bad = files.filter((f) => !FILE_NAME.test(f));
  if (bad.length) throw new Error(`Migration file names must look like 002_bookings.sql: ${bad.join(', ')}`);
  const seen = new Map();
  for (const f of files) {
    const n = f.slice(0, 3);
    if (seen.has(n)) throw new Error(`Two migrations share the number ${n}: ${seen.get(n)} and ${f}`);
    seen.set(n, f);
  }
  return files.map((name) => {
    const sql = fs.readFileSync(path.join(dir, name), 'utf8');
    return { name, sql, checksum: checksum(sql) };
  });
}

// db: { transaction(fn) } where fn gets tx: { exec(sql), query(text, params) -> rows }.
// Returns the names of the files applied in this run.
async function migrate(db, { dir = MIGRATIONS_DIR, log = console } = {}) {
  const files = listMigrations(dir);

  await db.transaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(${LOCK_ID})`);
    await tx.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  });

  const applied = [];
  for (const file of files) {
    await db.transaction(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(${LOCK_ID})`);
      const [done] = await tx.query('SELECT checksum FROM schema_migrations WHERE name = $1', [file.name]);
      if (done) {
        if (done.checksum !== file.checksum) {
          log.warn(`WARNING: migrations/${file.name} has changed since it was applied. Old migrations must never be edited; put the change in a new file.`);
        }
        return;
      }
      try {
        await tx.exec(file.sql);
      } catch (e) {
        e.message = `Migration ${file.name} failed, nothing from it was applied: ${e.message}`;
        throw e;
      }
      await tx.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [file.name, file.checksum]);
      applied.push(file.name);
    });
  }
  if (applied.length) log.log(`Applied migrations: ${applied.join(', ')}`);
  return applied;
}

// Adapters so migrate() works the same on Postgres (pg Pool) and PGlite.
function pgAdapter(pool) {
  return {
    async transaction(fn) {
      const c = await pool.connect();
      let broken;
      try {
        await c.query('BEGIN');
        const result = await fn({ exec: (sql) => c.query(sql), query: async (t, p) => (await c.query(t, p)).rows });
        await c.query('COMMIT');
        return result;
      } catch (e) {
        // If even ROLLBACK fails the connection is dead: don't put it back in the pool.
        await c.query('ROLLBACK').catch((rollbackError) => { broken = rollbackError; });
        throw e;
      } finally {
        c.release(broken);
      }
    },
  };
}

function pgliteAdapter(pglite) {
  return {
    transaction: (fn) => pglite.transaction((tx) => fn({ exec: (sql) => tx.exec(sql), query: async (t, p) => (await tx.query(t, p)).rows })),
  };
}

module.exports = { migrate, listMigrations, checksum, pgAdapter, pgliteAdapter, MIGRATIONS_DIR };
