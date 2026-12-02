// Opens a PGlite database (local development and tests) with the extensions the
// migrations need. btree_gist (for the no-double-booking rule) has to be loaded
// when PGlite starts; on real Postgres, CREATE EXTENSION is enough.
async function openPglite(dir) {
  const { PGlite } = await import('@electric-sql/pglite');
  const { btree_gist } = await import('@electric-sql/pglite/contrib/btree_gist');
  const db = new PGlite(dir, { extensions: { btree_gist } });
  await db.waitReady;
  return db;
}

module.exports = { openPglite };
