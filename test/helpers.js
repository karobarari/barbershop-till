// Shared test helpers. Every database here is a fresh PGlite in a temp folder,
// so tests never touch real data.

// Tests send notifications themselves (lib/notify.js sendDue), not in the background.
process.env.NOTIFY_SEND_NOW = 'off';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openPglite } = require('../lib/pglite');

function tempDir(prefix = 'till-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

async function freshPglite(dir = tempDir()) {
  const db = await openPglite(path.join(dir, 'db'));
  return { db, dir, close: async () => { await db.close(); removeDir(dir); } };
}

// Writes migration files into a new temp folder: { '001_a.sql': 'CREATE ...' }.
function migrationsDir(files) {
  const dir = tempDir('migrations-');
  for (const [name, sql] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), sql);
  return dir;
}

const quietLog = () => {
  const lines = [];
  return { lines, log: (m) => lines.push(m), warn: (m) => lines.push(m) };
};

module.exports = { tempDir, removeDir, freshPglite, migrationsDir, quietLog };
