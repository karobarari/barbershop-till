// Database layer: real Postgres when DATABASE_URL is set (production),
// otherwise an embedded Postgres (PGlite) stored in ./data for local use.
// The schema lives in migrations/ (see lib/migrate.js); seed() fills in starting data.
const path = require('path');
const { migrate, pgAdapter, pgliteAdapter } = require('./lib/migrate');
const { openPglite } = require('./lib/pglite');

let client;
let adapter;
let isPg = false;

// setup: false only connects (no migrations or seed data), for jobs like the
// notifications cron that must not change the database's layout.
async function init({ setup = true } = {}) {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    isPg = true;
    client = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
      // Give up on getting a connection after 5s instead of queueing forever.
      connectionTimeoutMillis: 5000,
    });
    // A dropped idle connection (database restart) must not crash the app.
    client.on('error', (e) => console.error('Postgres pool error:', e.message));
    adapter = pgAdapter(client);
  } else {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('DATABASE_URL is not set. The live app must use Postgres, not the local PGlite database.');
    }
    const dir = process.env.PGLITE_DIR || path.join(__dirname, 'data', 'pglite');
    require('fs').mkdirSync(dir, { recursive: true });
    client = await openPglite(dir);
    adapter = pgliteAdapter(client);
  }
  if (!setup) return;
  await migrate(adapter);
  await seed();
}

async function close() {
  if (!client) return;
  const c = client;
  client = undefined;
  adapter = undefined;
  await (isPg ? c.end() : c.close());
}

// Runs fn(tx) in one transaction: everything in it is saved together or not at
// all. tx has query(text, params) -> rows and exec(sql).
function transaction(fn) {
  if (!adapter) throw new Error('Database not started');
  return adapter.transaction(fn);
}

// For the health check: SELECT 1 that gives up after timeoutMs. On Postgres the
// query itself is cancelled client-side, so slow checks don't pile up in the pool.
async function ping(timeoutMs) {
  if (!client) throw new Error('Database not started');
  if (isPg) await client.query({ text: 'SELECT 1', query_timeout: timeoutMs });
  else await client.query('SELECT 1');
}

async function query(text, params = []) {
  const res = await client.query(text, params);
  return res.rows;
}

// Current price list. Hair Wax is also its own service button; the wax add-on price matches it.
const PRICE_LIST = [
  ['Haircut', 2300],
  ['Skin/Taper Fade', 2600],
  ['Haircut and Wash', 2700],
  ['Hair Re-style', 3000],
  ['Haircut and Beard Trim', 3900],
  ['Threading and Waxing', 1000],
  ['Beard Trim / Shave', 1500],
  ['Beard Colour', 2500],
  ['Facial Treatment', 3000],
  ['Hair Colour', 2500],
  ['Highlights', 8000],
  ['Hair Perm', 12000],
  ['Premium Package', 6500],
  ['Hair Wax', 1200],
];
const WAX_PRICE_PENCE = 1200;
const PRICE_LIST_VERSION = '4';

async function seed() {
  const shops = await query('SELECT id FROM shops');
  if (!shops.length) {
    await query(`INSERT INTO shops (name, sort) VALUES ('Bramhall', 1) RETURNING id`);
    await query(`INSERT INTO shops (name, sort) VALUES ('Hale', 2) RETURNING id`);
  }
  await applyPriceList();
  // Cash left in each till overnight, added to the End of day drawer figure.
  await query(`INSERT INTO settings (key, value) VALUES ('cash_float_pence', '2000') ON CONFLICT (key) DO NOTHING`);
}

// Brings the services up to the current price-list version. A brand-new database
// gets the full list; an existing one gets only the small step changes, so prices
// edited in Admin are left alone. Old services are hidden, never deleted, since
// past till entries point at them.
async function applyPriceList() {
  const [done] = await query(`SELECT value FROM settings WHERE key='price_list_version'`);
  const current = done ? Number(done.value) : 0;
  if (current >= Number(PRICE_LIST_VERSION)) return;
  const shops = await query('SELECT id FROM shops');
  if (current >= 2) {
    if (current < 3) {
      // v3: add the Hair Wax button at the end.
      for (const { id } of shops) {
        const [have] = await query(`SELECT id FROM services WHERE shop_id=$1 AND active AND lower(name)='hair wax'`, [id]);
        if (have) continue;
        const [{ next }] = await query('SELECT COALESCE(MAX(sort), -1) + 1 AS next FROM services WHERE shop_id=$1 AND active', [id]);
        await query('INSERT INTO services (shop_id, name, price_pence, sort, bookable_online) VALUES ($1,$2,$3,$4,FALSE)', [id, 'Hair Wax', 1200, next]);
      }
    }
    if (current < 4) {
      // v4: Trim & Tan is no longer offered.
      await query(`UPDATE services SET active=FALSE WHERE lower(name) LIKE 'trim & tan%'`);
    }
  } else {
    await query('UPDATE services SET active=FALSE');
    for (const { id } of shops) {
      let i = 0;
      for (const [name, price] of PRICE_LIST) {
        // Hair Wax is sold at the till, not booked.
        await query('INSERT INTO services (shop_id, name, price_pence, sort, bookable_online) VALUES ($1,$2,$3,$4,$5)', [id, name, price, i++, name !== 'Hair Wax']);
      }
    }
    await query(`INSERT INTO settings (key, value) VALUES ('wax_price_pence', $1)
                 ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [String(WAX_PRICE_PENCE)]);
  }
  await query(`INSERT INTO settings (key, value) VALUES ('price_list_version', $1)
               ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [PRICE_LIST_VERSION]);
}

module.exports = { init, query, transaction, ping, close, get isPg() { return isPg; } };
