// Loads public/admin.js with a stand-in page (no browser) to catch mistakes a
// syntax check can't, like a function defined inside another by accident.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');

// Every element is a stand-in that accepts anything and records listeners.
function fakePage() {
  const listeners = [];
  const element = (selector) => new Proxy({}, {
    get(target, key) {
      if (key === 'addEventListener') return (type) => listeners.push(`${selector} ${type}`);
      if (key === 'classList') return { add() {}, remove() {}, toggle() {}, contains: () => false };
      if (key === 'querySelectorAll') return () => [];
      if (key === 'querySelector' || key === 'closest') return () => null;
      if (key === 'dataset') return {};
      if (key in target) return target[key];
      return '';
    },
    set(target, key, value) { target[key] = value; return true; },
  });
  const document = {
    querySelector: (s) => element(s),
    querySelectorAll: () => [],
    createElement: () => element('new'),
    body: { appendChild() {} },
  };
  const context = vm.createContext({
    document, console, setInterval: () => 0, setTimeout: () => 0, clearTimeout() {}, URLSearchParams, confirm: () => false,
    fetch: async () => { throw new Error('no network in this test'); },
  });
  return { context, listeners };
}

test('admin.js loads, and every tab\'s loader is defined at the top level', () => {
  const { context, listeners } = fakePage();
  vm.runInContext(read('common.js'), context);
  vm.runInContext(read('admin.js'), context);
  for (const fn of ['openTab', 'loadDay', 'loadHistory', 'loadBarbers', 'loadRota', 'loadServices', 'loadSettings', 'showBarber', 'showHours', 'showTimeOff']) {
    assert.equal(vm.runInContext(`typeof ${fn}`, context), 'function', fn);
  }
  // Each form's handler is attached once, when the page loads (not at login).
  for (const sel of ['#login-form submit', '#booking-form submit', '#works-form submit', '#rota-save click', '#off-form submit', '#off-rows click', '#free-form submit']) {
    assert.equal(listeners.filter((l) => l === sel).length, 1, sel);
  }
});

test('every element admin.js looks up by id is on the admin page', () => {
  const html = read('admin.html');
  const ids = new Set([...read('admin.js').matchAll(/\$\('#([a-z0-9-]+)'/g)].map((m) => m[1]));
  for (const id of ids) assert.ok(html.includes(`id="${id}"`), `#${id} missing from admin.html`);
});
