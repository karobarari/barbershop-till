// Which copy of the app this is: the live till ("production", the default) or the
// staging test copy. Staging holds a copy of the live database, so it has real
// client numbers: it must look different and must never message real clients.

const APP_ENVS = ['production', 'staging'];

// Turns a mobile number or email into one standard form so they can be compared.
// UK mobiles become +44...; emails are lower-cased.
function normaliseRecipient(value) {
  const s = String(value ?? '').trim();
  if (!s) return '';
  if (s.includes('@')) return s.toLowerCase();
  let n = s.replace(/[\s\-().]/g, '');
  if (n.startsWith('00')) n = '+' + n.slice(2);
  else if (n.startsWith('0')) n = '+44' + n.slice(1);
  else if (n.startsWith('44')) n = '+' + n;
  // "+44 (0)7700 900123" has a 0 that isn't dialled after the country code.
  if (n.startsWith('+440')) n = '+44' + n.slice(4);
  return n;
}

function loadEnv(env = process.env) {
  const appEnv = String(env.APP_ENV || 'production').trim().toLowerCase();
  if (!APP_ENVS.includes(appEnv)) {
    throw new Error(`APP_ENV must be "production" or "staging" (it is "${env.APP_ENV}").`);
  }
  // Staging that forgot APP_ENV would act as the live till and message real clients
  // from its copy of the live database, so refuse to start if it looks like staging.
  if (appEnv !== 'staging') {
    if (env.STAGING_ALLOWED_RECIPIENTS) {
      throw new Error('STAGING_ALLOWED_RECIPIENTS is set but APP_ENV is not "staging". Set APP_ENV=staging on the staging service.');
    }
    if (/staging/i.test(env.RENDER_SERVICE_NAME || '')) {
      throw new Error(`This looks like the staging service ("${env.RENDER_SERVICE_NAME}") but APP_ENV is not "staging". Set APP_ENV=staging.`);
    }
  }
  const allowed = String(env.STAGING_ALLOWED_RECIPIENTS || '')
    .split(',').map(normaliseRecipient).filter(Boolean);
  return { appEnv, isStaging: appEnv === 'staging', allowedRecipients: new Set(allowed) };
}

// The local-development defaults in server.js. Never acceptable in production.
const DEV_DEFAULTS = {
  ADMIN_PASSWORD: 'admin123',
  TILL_PASSWORD: 'till123',
  SESSION_SECRET: 'local-dev-secret-change-me',
};

// In production (NODE_ENV=production) the app must not start with a missing
// database or default passwords. Returns a list of problems (empty = fine).
function productionConfigProblems(env = process.env) {
  if (env.NODE_ENV !== 'production') return [];
  const problems = [];
  if (!String(env.DATABASE_URL || '').trim()) {
    problems.push('DATABASE_URL is not set (the live app must use Postgres, not the local PGlite database).');
  }
  for (const [key, devValue] of Object.entries(DEV_DEFAULTS)) {
    const value = String(env[key] || '').trim();
    if (!value) problems.push(`${key} is not set.`);
    else if (value === devValue) problems.push(`${key} is still the local-development default.`);
  }
  return problems;
}

// Every piece of code that sends a text or email must call this first and skip
// (log instead) when it returns false. On the live till everything is allowed;
// on staging only the numbers and emails in STAGING_ALLOWED_RECIPIENTS are.
function canSendTo(config, recipient) {
  if (!config.isStaging) return true;
  const r = normaliseRecipient(recipient);
  return r !== '' && config.allowedRecipients.has(r);
}

const BANNER_TEXT = 'STAGING: test copy, not the live system';

// Served as /env.js on every page. Empty on the live till; on staging it adds a
// fixed orange banner and marks the tab title.
function envScript(config) {
  if (!config.isStaging) return '// live\n';
  return `(function () {
  var css = 'body.staging{padding-top:32px}body.staging .topbar{top:32px}body.staging .overlay{top:32px}' +
    '#staging-banner{position:fixed;top:0;left:0;right:0;height:32px;z-index:1000;display:flex;align-items:center;' +
    'justify-content:center;background:#f97316;color:#fff;font:700 14px/1 Inter,-apple-system,sans-serif;letter-spacing:.02em;}' +
    '@media print{body.staging{padding-top:0}#staging-banner{position:static}}';
  var style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);
  var bar = document.createElement('div');
  bar.id = 'staging-banner';
  bar.setAttribute('role', 'status');
  bar.textContent = ${JSON.stringify(BANNER_TEXT)};
  document.body.prepend(bar);
  document.body.classList.add('staging');
  // Pages change their own title (e.g. "Till · Bramhall"), so keep the prefix on it.
  var PREFIX = 'STAGING · ';
  function mark() { if (document.title.indexOf(PREFIX) !== 0) document.title = PREFIX + document.title; }
  mark();
  new MutationObserver(mark).observe(document.head, { childList: true, subtree: true, characterData: true });
})();
`;
}

module.exports = { APP_ENVS, BANNER_TEXT, DEV_DEFAULTS, loadEnv, productionConfigProblems, canSendTo, normaliseRecipient, envScript };
