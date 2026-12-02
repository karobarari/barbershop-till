const test = require('node:test');
const assert = require('node:assert/strict');
const { loadEnv, canSendTo, normaliseRecipient, envScript, BANNER_TEXT } = require('../lib/env');

test('APP_ENV defaults to production, so the live till is unchanged', () => {
  const env = loadEnv({});
  assert.equal(env.appEnv, 'production');
  assert.equal(env.isStaging, false);
});

test('APP_ENV accepts production and staging in any case', () => {
  assert.equal(loadEnv({ APP_ENV: 'staging' }).isStaging, true);
  assert.equal(loadEnv({ APP_ENV: ' Staging ' }).isStaging, true);
  assert.equal(loadEnv({ APP_ENV: 'PRODUCTION' }).isStaging, false);
});

test('an unknown APP_ENV stops the app instead of guessing', () => {
  assert.throws(() => loadEnv({ APP_ENV: 'stage' }), /APP_ENV must be "production" or "staging"/);
});

test('mobiles and emails are compared in one standard form', () => {
  assert.equal(normaliseRecipient('07700 900123'), '+447700900123');
  assert.equal(normaliseRecipient('+44 (0)7700-900123'), '+447700900123');
  assert.equal(normaliseRecipient('+44 7700 900123'), '+447700900123');
  assert.equal(normaliseRecipient('447700900123'), '+447700900123');
  assert.equal(normaliseRecipient('00447700900123'), '+447700900123');
  assert.equal(normaliseRecipient(' Me@Example.com '), 'me@example.com');
  assert.equal(normaliseRecipient(''), '');
  assert.equal(normaliseRecipient(null), '');
});

test('a staging service that forgot APP_ENV refuses to start', () => {
  assert.throws(() => loadEnv({ STAGING_ALLOWED_RECIPIENTS: '07700900123' }), /APP_ENV is not "staging"/);
  assert.throws(() => loadEnv({ RENDER_SERVICE_NAME: 'barbershop-staging' }), /looks like the staging service/);
  assert.equal(loadEnv({ RENDER_SERVICE_NAME: 'barbershop-till' }).isStaging, false);
  assert.equal(loadEnv({ APP_ENV: 'staging', RENDER_SERVICE_NAME: 'barbershop-staging', STAGING_ALLOWED_RECIPIENTS: 'a@b.c' }).isStaging, true);
});

test('the live till may message anyone', () => {
  const env = loadEnv({});
  assert.equal(canSendTo(env, '07700900999'), true);
  assert.equal(canSendTo(env, 'client@example.com'), true);
});

test('staging only messages the allowed recipients', () => {
  const env = loadEnv({ APP_ENV: 'staging', STAGING_ALLOWED_RECIPIENTS: '07700 900123, Me@Example.com,' });
  assert.equal(canSendTo(env, '+447700900123'), true);
  assert.equal(canSendTo(env, '07700900123'), true);
  assert.equal(canSendTo(env, 'me@example.com'), true);
  assert.equal(canSendTo(env, '07700900999'), false);
  assert.equal(canSendTo(env, 'client@example.com'), false);
  assert.equal(canSendTo(env, ''), false);
  assert.equal(canSendTo(env, undefined), false);
});

test('staging with no allowed recipients messages nobody', () => {
  const env = loadEnv({ APP_ENV: 'staging' });
  assert.equal(canSendTo(env, '07700900123'), false);
  assert.equal(canSendTo(env, 'me@example.com'), false);
});

test('the page script shows the banner on staging only', () => {
  const live = envScript(loadEnv({}));
  assert.doesNotMatch(live, /STAGING/);
  const staging = envScript(loadEnv({ APP_ENV: 'staging' }));
  assert.ok(staging.includes(JSON.stringify(BANNER_TEXT)));
  assert.match(staging, /position:fixed/);
  assert.match(staging, /#f97316/);
  new Function(staging); // valid JavaScript
});
