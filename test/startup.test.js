const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { productionConfigProblems } = require('../lib/env');
const { tempDir, removeDir } = require('./helpers');

const SERVER = path.join(__dirname, '..', 'server.js');
const SAFE = { NODE_ENV: 'production', DATABASE_URL: 'postgres://x/y', ADMIN_PASSWORD: 'owner-pw', TILL_PASSWORD: 'till-pw', SESSION_SECRET: 'a-long-random-string' };

// Only the variables given, plus what Node needs to run.
function cleanEnv(extra) {
  const keep = ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE'];
  const env = {};
  for (const k of keep) if (process.env[k]) env[k] = process.env[k];
  return { ...env, ...extra };
}

const runServer = (env) => spawnSync(process.execPath, [SERVER], { env: cleanEnv(env), encoding: 'utf8', timeout: 20000 });

test('outside production nothing is required', () => {
  assert.deepEqual(productionConfigProblems({}), []);
  assert.deepEqual(productionConfigProblems({ NODE_ENV: 'development' }), []);
});

test('production with everything set is fine', () => {
  assert.deepEqual(productionConfigProblems(SAFE), []);
});

test('production lists every missing setting', () => {
  const problems = productionConfigProblems({ NODE_ENV: 'production' });
  assert.equal(problems.length, 4);
  for (const key of ['DATABASE_URL', 'ADMIN_PASSWORD', 'TILL_PASSWORD', 'SESSION_SECRET']) {
    assert.ok(problems.some((p) => p.startsWith(key)), key);
  }
  assert.deepEqual(productionConfigProblems({ ...SAFE, DATABASE_URL: '  ' }).length, 1);
});

test('production refuses the local-development default passwords', () => {
  const problems = productionConfigProblems({ ...SAFE, ADMIN_PASSWORD: 'admin123', TILL_PASSWORD: 'till123', SESSION_SECRET: 'local-dev-secret-change-me' });
  assert.deepEqual(problems, [
    'ADMIN_PASSWORD is still the local-development default.',
    'TILL_PASSWORD is still the local-development default.',
    'SESSION_SECRET is still the local-development default.',
  ]);
});

test('the app exits with a clear message in production without DATABASE_URL', () => {
  const { DATABASE_URL, ...rest } = SAFE;
  const r = runServer(rest);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /NODE_ENV is production but the settings are not safe/);
  assert.match(r.stderr, /DATABASE_URL is not set/);
  assert.doesNotMatch(r.stdout, /running on/);
});

test('the app exits in production with no passwords set', () => {
  const r = runServer({ NODE_ENV: 'production', DATABASE_URL: 'postgres://x/y' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ADMIN_PASSWORD is not set/);
  assert.match(r.stderr, /TILL_PASSWORD is not set/);
  assert.match(r.stderr, /SESSION_SECRET is not set/);
});

test('the app starts locally with PGlite and no settings, and /api/health is ok', async () => {
  const dir = tempDir();
  const child = spawn(process.execPath, [SERVER], { env: cleanEnv({ PORT: '0', PGLITE_DIR: path.join(dir, 'db') }) });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  try {
    const deadline = Date.now() + 60000;
    while (!/running on/.test(out)) {
      if (Date.now() > deadline || child.exitCode !== null) assert.fail(`server didn't start:\n${out}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.match(out, /Applied migrations: 001_till\.sql/);
    const port = /localhost:(\d+)/.exec(out)[1]; // PORT=0: the system picks a free port
    assert.match(out, /local PGlite, APP_ENV=production\)/); // APP_ENV defaults to production
    const res = await fetch(`http://localhost:${port}/api/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  } finally {
    child.kill();
    await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r)));
    removeDir(dir);
  }
});
