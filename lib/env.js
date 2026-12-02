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
  return n;
}

function loadEnv(env = process.env) {
  const appEnv = String(env.APP_ENV || 'production').trim().toLowerCase();
  if (!APP_ENVS.includes(appEnv)) {
    throw new Error(`APP_ENV must be "production" or "staging" (it is "${env.APP_ENV}").`);
  }
  const allowed = String(env.STAGING_ALLOWED_RECIPIENTS || '')
    .split(',').map(normaliseRecipient).filter(Boolean);
  return { appEnv, isStaging: appEnv === 'staging', allowedRecipients: new Set(allowed) };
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
  var css = 'body.staging{padding-top:32px}body.staging .topbar{top:32px}' +
    '#staging-banner{position:fixed;top:0;left:0;right:0;height:32px;z-index:1000;display:flex;align-items:center;' +
    'justify-content:center;background:#f97316;color:#fff;font:700 14px/1 Inter,-apple-system,sans-serif;letter-spacing:.02em;}';
  var style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);
  var bar = document.createElement('div');
  bar.id = 'staging-banner';
  bar.setAttribute('role', 'status');
  bar.textContent = ${JSON.stringify(BANNER_TEXT)};
  document.body.prepend(bar);
  document.body.classList.add('staging');
  document.title = 'STAGING · ' + document.title;
})();
`;
}

module.exports = { APP_ENVS, BANNER_TEXT, loadEnv, canSendTo, normaliseRecipient, envScript };
