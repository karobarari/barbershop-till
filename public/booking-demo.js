// Booking demo: customer booking page + front-desk diary, running on sample data in the browser.
// Nothing is saved. The data shapes match the planned tables (shops, barbers, services, clients,
// bookings), so each screen can later be pointed at real /api routes in server.js.
{
const SLOT = 15;   // minutes per diary row and between bookable start times
const PX = 22;     // pixels per diary row
const NOTICE = 30; // minimum minutes' notice for online bookings

// ---------- Sample data ----------
const SHOPS = [
  { id: 1, name: 'Bramhall' },
  { id: 2, name: 'Hale' },
];
// off = weekdays not worked (0 = Sunday)
const BARBERS = [
  { id: 1, name: 'Caro', shop: 1, off: [0] },
  { id: 2, name: 'Oscar', shop: 1, off: [1] },
  { id: 3, name: 'Joe', shop: 1, off: [3] },
  { id: 4, name: 'Fadi', shop: 2, off: [0] },
  { id: 5, name: 'Delmen', shop: 2, off: [2] },
  { id: 6, name: 'Hussain', shop: 2, off: [4] },
];
// Prices are the till's current list; durations are placeholders until the Fresha export is in.
const SERVICES = [
  { id: 1, name: 'Haircut', mins: 30, price: 2300 },
  { id: 2, name: 'Skin/Taper Fade', mins: 45, price: 2600 },
  { id: 3, name: 'Haircut and Wash', mins: 45, price: 2700 },
  { id: 4, name: 'Hair Re-style', mins: 45, price: 3000 },
  { id: 5, name: 'Haircut and Beard Trim', mins: 60, price: 3900 },
  { id: 6, name: 'Beard Trim / Shave', mins: 30, price: 1500 },
  { id: 7, name: 'Threading and Waxing', mins: 15, price: 1000 },
  { id: 8, name: 'Beard Colour', mins: 30, price: 2500 },
  { id: 9, name: 'Hair Colour', mins: 60, price: 2500 },
  { id: 10, name: 'Facial Treatment', mins: 30, price: 3000 },
  { id: 11, name: 'Highlights', mins: 120, price: 8000 },
  { id: 12, name: 'Hair Perm', mins: 120, price: 12000 },
  { id: 13, name: 'Premium Package', mins: 90, price: 6500 },
];
const HOURS = (dow) => (dow === 0 ? [600, 960] : [540, 1140]); // Sun 10:00–16:00, other days 09:00–19:00
const FIRST = ['Daniel', 'Adam', 'Ryan', 'Mo', 'Liam', 'Kian', 'Sam', 'Arash', 'Tom', 'Bilal', 'Jordan', 'Reza', 'Callum', 'Yusuf', 'Ethan', 'Omar', 'Luke', 'Dara'];
const LAST = ['Price', 'Khan', 'Walsh', 'Ahmadi', 'Hughes', 'Patel', 'Doyle', 'Rahimi', 'Evans', 'Shah', 'Murphy', 'Ali'];
const NOTES = ['Usually a 0.5 skin fade, keep the top long', 'Sensitive skin, no alcohol after the shave', 'Likes a hard part on the left', '', '', '', ''];
const CLIENTS = FIRST.map((f, i) => ({
  id: i + 1,
  name: `${f} ${LAST[i % LAST.length]}`,
  mobile: '+447700900' + String(101 + i),
  email: i % 3 ? '' : `${f.toLowerCase()}@example.com`,
  notes: NOTES[i % NOTES.length],
}));

// ---------- Helpers ----------
const pad = (n) => String(n).padStart(2, '0');
const keyOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fromKey = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (k, n) => { const d = fromKey(k); d.setDate(d.getDate() + n); return keyOf(d); };
const TODAY = keyOf(new Date());
const nowMin = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); };
const hm = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const longDay = (k) => fromKey(k).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
const smsDay = (k) => k === TODAY ? 'today' : k === addDays(TODAY, 1) ? 'tomorrow' : 'on ' + fromKey(k).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
const shortDay = (k) => k === TODAY ? 'Today' : k === addDays(TODAY, 1) ? 'Tomorrow' : fromKey(k).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
const dur = (m) => m < 60 ? `${m} min` : `${Math.floor(m / 60)} hr${m % 60 ? ` ${m % 60} min` : ''}`;
const svc = (id) => SERVICES.find((s) => s.id === id);
const barber = (id) => BARBERS.find((b) => b.id === id);
const client = (id) => CLIENTS.find((c) => c.id === id);
const shop = (id) => SHOPS.find((s) => s.id === id);
const shopBarbers = (s) => BARBERS.filter((b) => b.shop === s);
const works = (b, k) => !b.off.includes(fromKey(k).getDay());
const hoursOf = (k) => HOURS(fromKey(k).getDay());
const showMobile = (m) => '0' + m.slice(3, 7) + ' ' + m.slice(7);
const normMobile = (v) => {
  let d = String(v || '').replace(/[^\d+]/g, '');
  if (d.startsWith('+44')) d = '0' + d.slice(3);
  else if (d.startsWith('44') && d.length === 12) d = '0' + d.slice(2);
  return /^07\d{9}$/.test(d) ? '+44' + d.slice(1) : null;
};
const roundUp = (m) => Math.ceil(m / SLOT) * SLOT;
function rng(seed) {
  let s = 0;
  for (const c of seed) s = (s * 31 + c.charCodeAt(0)) | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- Bookings (sample diary for yesterday to two weeks ahead) ----------
let bookings = [];
let nextId = 1;
const POPULAR = [2, 2, 2, 1, 1, 5, 5, 3, 6, 4, 13, 7, 10];
(function seed() {
  for (let i = -1; i < 14; i++) {
    const k = addDays(TODAY, i);
    const r = rng(k);
    const [open, close] = hoursOf(k);
    const busy = i <= 0 ? 0.62 : i < 3 ? 0.45 : Math.max(0.12, 0.4 - i * 0.02);
    for (const b of BARBERS) {
      if (!works(b, k)) continue;
      let t = open;
      while (t < close) {
        if (r() < busy) {
          const s = svc(POPULAR[Math.floor(r() * POPULAR.length)]);
          if (t + s.mins <= close) {
            const c = CLIENTS[Math.floor(r() * CLIENTS.length)];
            const roll = r();
            bookings.push({ id: nextId++, shop: b.shop, barber: b.id, date: k, start: t, mins: s.mins, service: s.id, price: s.price, client: c.id, channel: roll < 0.7 ? 'online' : roll < 0.88 ? 'phone' : 'walkin', status: 'booked', notes: '' });
            t += s.mins;
            continue;
          }
        }
        t += r() < 0.5 ? 15 : 30;
      }
    }
  }
  const n = nowMin();
  for (const bk of bookings) {
    const past = bk.date < TODAY || (bk.date === TODAY && bk.start + bk.mins <= n);
    if (past) bk.status = rng('ns' + bk.id)() < 0.06 ? 'noshow' : 'completed';
    else if (bk.date === TODAY && bk.start <= n) bk.status = 'arrived';
  }
})();

const holds = (b) => b.status !== 'cancelled' && b.status !== 'noshow';
// The real build does this check in Postgres with an exclusion constraint.
function clash(barberId, k, start, mins, ignoreId, extra = []) {
  return bookings.concat(extra).some((b) => b.barber === barberId && b.date === k && holds(b) && b.id !== ignoreId && start < b.start + b.mins && b.start < start + mins);
}
// Items already in the customer's basket hold their slots while they keep shopping.
const basketHolds = () => B.basket.map((i) => ({ id: 'basket' + i.key, barber: i.barber, date: i.date, start: i.time, mins: svc(i.service).mins, status: 'booked' }));
// Start times a client can book online: inside hours, with notice, no overlap.
function freeStarts(barberId, k, mins, ignoreId) {
  const b = barber(barberId);
  if (!works(b, k) || k < TODAY) return [];
  const [o, c] = hoursOf(k);
  const earliest = k === TODAY ? nowMin() + NOTICE : 0;
  const out = [];
  for (let t = o; t + mins <= c; t += SLOT) if (t >= earliest && !clash(barberId, k, t, mins, ignoreId, basketHolds())) out.push(t);
  return out;
}
// Front desk can book any free time inside opening hours, including earlier today.
function deskStarts(barberId, k, mins, ignoreId) {
  const b = barber(barberId);
  if (!works(b, k)) return [];
  const [o, c] = hoursOf(k);
  const out = [];
  for (let t = o; t + mins <= c; t += SLOT) if (!clash(barberId, k, t, mins, ignoreId)) out.push(t);
  return out;
}
const dayCount = (barberId, k) => bookings.filter((b) => b.barber === barberId && b.date === k && holds(b)).length;
const token = () => Math.random().toString(36).slice(2, 6).toUpperCase();

// ---------- View switching ----------
function show(view) {
  document.querySelectorAll('[data-view]').forEach((b) => b.classList.toggle('on', b.dataset.view === view));
  $('#view-book').classList.toggle('hidden', view !== 'book');
  $('#view-desk').classList.toggle('hidden', view !== 'desk');
  closeSheet();
  if (view === 'desk') renderDesk(true); else renderBook();
  try { if (location.hash !== '#' + view) history.replaceState(null, '', '#' + view); } catch (e) { /* sandboxed frame */ }
  window.scrollTo(0, 0);
}

// =====================================================================
// Customer booking (with a basket: several bookings, one checkout)
// =====================================================================
const MAX_BASKET = 5;
const B = { step: 1, shop: 1, barber: null, service: null, date: null, basket: [], name: '', mobile: '', email: '', notes: '', mkt: false, clientId: null, done: [], rebook: null };
let basketKey = 1;
const basketTotal = () => B.basket.reduce((a, i) => a + svc(i.service).price, 0);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

function startsFor(choice, k, mins) {
  if (choice === 'any') {
    const set = new Set();
    for (const b of shopBarbers(B.shop)) freeStarts(b.id, k, mins).forEach((t) => set.add(t));
    return [...set].sort((a, b) => a - b);
  }
  return freeStarts(choice, k, mins, B.rebook);
}
function nextFree(choice) {
  for (let i = 0; i < 14; i++) {
    const k = addDays(TODAY, i);
    const s = startsFor(choice, k, 30);
    if (s.length) return `${shortDay(k)} ${hm(s[0])}`;
  }
  return 'Fully booked for 2 weeks';
}
// "Any barber" goes to the least-booked barber free at that time.
function pickBarber(choice, k, t, mins) {
  if (choice !== 'any') return freeStarts(choice, k, mins).includes(t) ? choice : null;
  const cands = shopBarbers(B.shop).filter((b) => freeStarts(b.id, k, mins).includes(t));
  cands.sort((a, b) => dayCount(a.id, k) - dayCount(b.id, k));
  return cands.length ? cands[0].id : null;
}

function renderBook() {
  const step = B.step;
  $('#book-progress').innerHTML = [1, 2, 3, 4].map((i) => `<span class="${i <= Math.min(step, 4) ? 'done' : ''}"></span>`).join('');
  $('#book-back').classList.toggle('invisible', step === 5 || (step === 1 && !B.basket.length));
  let h = '';

  if (step === 1) {
    const more = B.basket.length > 0;
    h = `<h2 class="step-title">${more ? 'Add another booking' : 'Book a cut'}</h2><p class="step-sub">${more ? 'For you or someone else. Pick a shop, then a barber.' : 'Pick a shop, then a barber.'}</p>
      <div class="chips" style="margin:16px 0 18px">${SHOPS.map((s) => `<button type="button" class="chip ${s.id === B.shop ? 'selected' : ''}" data-act="b-shop" data-id="${s.id}">${esc(s.name)}</button>`).join('')}</div>
      <div class="list">
        <button type="button" class="row-card" data-act="b-barber" data-id="any"><span class="avatar any">&#9733;</span><span class="grow"><span class="name">Any barber</span><span class="sub">First free: ${esc(nextFree('any'))}</span></span><span class="chev">&#8250;</span></button>
        ${shopBarbers(B.shop).map((b) => `<button type="button" class="row-card" data-act="b-barber" data-id="${b.id}"><span class="avatar">${esc(b.name[0])}</span><span class="grow"><span class="name">${esc(b.name)}</span><span class="sub">Next free: ${esc(nextFree(b.id))}</span></span><span class="chev">&#8250;</span></button>`).join('')}
      </div>`;
  }

  if (step === 2) {
    const who = B.barber === 'any' ? 'any barber' : barber(B.barber).name;
    h = `<h2 class="step-title">Choose a service</h2><p class="step-sub">With ${esc(who)} at ${esc(shop(B.shop).name)}</p>
      <div class="list" style="margin-top:16px">${SERVICES.map((s) => `<button type="button" class="row-card" data-act="b-service" data-id="${s.id}"><span class="grow"><span class="name">${esc(s.name)}</span><span class="sub">${dur(s.mins)}</span></span><span class="price num">${money(s.price)}</span></button>`).join('')}</div>`;
  }

  if (step === 3) {
    const s = svc(B.service);
    const days = Array.from({ length: 14 }, (_, i) => addDays(TODAY, i));
    const open = days.filter((k) => startsFor(B.barber, k, s.mins).length);
    if (!B.date || !open.includes(B.date)) B.date = open[0] || TODAY;
    const starts = startsFor(B.barber, B.date, s.mins);
    const groups = [['Morning', 0, 720], ['Afternoon', 720, 1020], ['Evening', 1020, 1440]];
    h = `<h2 class="step-title">${B.rebook ? 'Pick a new time' : 'Pick a time'}</h2><p class="step-sub">${esc(s.name)} &middot; ${dur(s.mins)}</p>
      <div class="days" style="margin-top:16px">${days.map((k) => {
        const d = fromKey(k);
        return `<button type="button" class="day ${k === B.date ? 'selected' : ''}" data-act="b-date" data-k="${k}" ${open.includes(k) ? '' : 'disabled'}><div class="dn">${k === TODAY ? 'Today' : d.toLocaleDateString('en-GB', { weekday: 'short' })}</div><div class="dd">${d.getDate()}</div><div class="dn">${d.toLocaleDateString('en-GB', { month: 'short' })}</div></button>`;
      }).join('')}</div>
      <div class="section-title" style="margin-top:10px">${longDay(B.date)}</div>
      ${starts.length ? groups.map(([n, a, z]) => {
        const g = starts.filter((t) => t >= a && t < z);
        return g.length ? `<div class="slot-group"><h3>${n}</h3><div class="slots">${g.map((t) => `<button type="button" class="slot num" data-act="b-time" data-t="${t}">${hm(t)}</button>`).join('')}</div></div>` : '';
      }).join('') : '<p class="muted">No free times in the next two weeks. Try another barber.</p>'}`;
  }

  if (step === 4) {
    const c = B.clientId && client(B.clientId);
    h = `<h2 class="step-title">Your basket</h2><p class="step-sub">${plural(B.basket.length, 'booking')} &middot; ${money(basketTotal())}, pay in the shop</p>
      <div class="list" style="margin-top:16px">${B.basket.map((it, i) => {
        const s = svc(it.service);
        return `<div class="panel basket-item">
          <div class="bi-top"><div><b>${esc(shortDay(it.date))}, ${hm(it.time)}</b><div class="muted small">${esc(s.name)} &middot; ${dur(s.mins)} &middot; ${esc(barber(it.barber).name)}${it.any ? ' (any barber)' : ''} &middot; ${esc(shop(it.shop).name)}</div></div>
          <div class="bi-right"><span class="num" style="font-weight:700">${money(s.price)}</span><button type="button" class="icon-btn sm" data-act="b-remove" data-id="${it.key}" aria-label="Remove">&#10005;</button></div></div>
          <label class="who"><span class="muted small">Who's it for?</span><input data-who="${i}" placeholder="You" value="${esc(it.who)}"></label>
        </div>`;
      }).join('')}</div>
      ${B.basket.length < MAX_BASKET ? '<button type="button" class="btn add-more" data-act="b-more">+ Add another booking</button>' : `<p class="muted small">Up to ${MAX_BASKET} bookings at a time.</p>`}
      <div class="section-title">Your details</div>
      <div id="welcome">${c ? welcome(c) : ''}</div>
      <form id="details" novalidate>
        <div class="field"><label for="f-mobile">Mobile</label><input id="f-mobile" type="tel" inputmode="tel" autocomplete="tel" placeholder="07700 900123" value="${esc(B.mobile)}"></div>
        <div class="field"><label for="f-name">Name</label><input id="f-name" autocomplete="name" value="${esc(B.name)}"></div>
        <div class="field"><label for="f-email">Email (optional)</label><input id="f-email" type="email" autocomplete="email" value="${esc(B.email)}"></div>
        <div class="field"><label for="f-notes">Anything your barber should know? (optional)</label><textarea id="f-notes" rows="2">${esc(B.notes)}</textarea></div>
        <label class="check"><input type="checkbox" id="f-mkt" ${B.mkt ? 'checked' : ''}> Text me about offers now and then (optional)</label>
      </form>
      <p class="muted small">We'll text one confirmation for everything, and a reminder the day before each booking. Demo tip: enter 07700 900101 to see a returning client.</p>`;
  }

  if (step === 5) {
    const live = B.done.filter((x) => x.status !== 'cancelled');
    const c = client(B.done[0].client);
    h = `<div class="done-tick">${live.length ? '&#10003;' : '&#8211;'}</div>
      <h2 class="step-title">${live.length ? `You're booked in` : 'All cancelled'}</h2>
      <p class="step-sub">${live.length ? `${plural(live.length, 'booking')}. See you soon, ${esc(c.name.split(' ')[0])}.` : 'The slots are free again.'}</p>
      <div class="list" style="margin-top:16px">${B.done.map((bk) => {
        const s = svc(bk.service), gone = bk.status === 'cancelled';
        return `<div class="panel basket-item ${gone ? 'gone' : ''}">
          <div class="bi-top"><div><b>${esc(longDay(bk.date))}, ${hm(bk.start)}</b>${gone ? ' <span class="tag void">Cancelled</span>' : ''}
            <div class="muted small">${esc(s.name)} &middot; ${esc(barber(bk.barber).name)} &middot; ${esc(shop(bk.shop).name)}${bk.forName ? ` &middot; for ${esc(bk.forName)}` : ''}</div></div>
            <span class="num" style="font-weight:700">${money(bk.price)}</span></div>
          ${gone ? '' : `<div class="row2" style="margin-top:10px"><button type="button" class="btn small" data-act="b-change" data-id="${bk.id}">Change time</button><button type="button" class="btn small danger" data-act="b-cancel" data-id="${bk.id}">Cancel</button></div>`}
        </div>`;
      }).join('')}</div>
      ${live.length ? `<div class="section-title">The text they receive</div>
      <div class="sms">FadeMasters: You're booked in.<br>${live.map((bk) => `&bull; ${esc(shortDay(bk.date))} ${hm(bk.start)}, ${esc(svc(bk.service).name)} with ${esc(barber(bk.barber).name)}${bk.forName ? ` for ${esc(bk.forName)}` : ''}`).join('<br>')}<br>To change or cancel: <u>link/${live[0].token}</u></div>` : ''}
      <div class="stack-btns">
        ${live.length ? '<button type="button" class="btn primary" data-act="b-todesk">See it in the front-desk diary</button>' : ''}
        <button type="button" class="btn" data-act="b-again">Book again</button>
      </div>`;
  }

  $('#book-body').innerHTML = h;
  renderBar();
}

const welcome = (c) => `<div class="notice good"><b>Welcome back, ${esc(c.name.split(' ')[0])}.</b> We've filled in your details.</div>`;

function renderBar() {
  const bar = $('#book-bar');
  const n = B.basket.length;
  const s = B.step >= 2 && B.step <= 3 && B.service && svc(B.service);
  if (B.step === 5 || B.rebook || (!n && !s)) { bar.classList.add('hidden'); return; }
  bar.classList.remove('hidden');
  if (B.step === 4) {
    $('#bar-sum').innerHTML = `<b>${plural(n, 'booking')}</b><span class="muted num">${money(basketTotal())} total</span>`;
    $('#bar-right').innerHTML = `<button type="button" class="btn primary" data-act="b-confirm">Confirm ${n > 1 ? 'all' : 'booking'}</button>`;
    return;
  }
  const who = B.barber === 'any' ? 'Any barber' : B.barber ? barber(B.barber).name : '';
  $('#bar-sum').innerHTML = s
    ? `<b>${esc(s.name)} &middot; <span class="num">${money(s.price)}</span></b><span class="muted">${esc(who)}${n ? ` &middot; ${plural(n, 'booking')} in basket` : ''}</span>`
    : `<b>Basket</b><span class="muted num">${plural(n, 'booking')} &middot; ${money(basketTotal())}</span>`;
  $('#bar-right').innerHTML = n ? `<button type="button" class="btn" data-act="b-basket">View basket (${n})</button>` : '';
}

function readForm() {
  document.querySelectorAll('[data-who]').forEach((el) => { const it = B.basket[Number(el.dataset.who)]; if (it) it.who = el.value; });
  if (!$('#details')) return;
  B.mobile = $('#f-mobile').value;
  B.name = $('#f-name').value;
  B.email = $('#f-email').value;
  B.notes = $('#f-notes').value;
  B.mkt = $('#f-mkt').checked;
}

function onMobileInput() {
  const m = normMobile($('#f-mobile').value);
  const c = m && CLIENTS.find((x) => x.mobile === m);
  if (c && B.clientId !== c.id) {
    B.clientId = c.id;
    $('#f-name').value = c.name;
    $('#f-email').value = c.email;
    $('#welcome').innerHTML = welcome(c);
  } else if (!c && B.clientId) {
    B.clientId = null;
    $('#welcome').innerHTML = '';
  }
}

function addToBasket(t) {
  const s = svc(B.service);
  const bid = pickBarber(B.barber, B.date, t, s.mins);
  if (!bid) { toast('Sorry, that time has just gone. Pick another.', true); renderBook(); return; }
  B.basket.push({ key: basketKey++, shop: B.shop, barber: bid, any: B.barber === 'any', service: s.id, date: B.date, time: t, who: '' });
  B.basket.sort((a, b) => a.date.localeCompare(b.date) || a.time - b.time);
  toast('Added to basket');
  B.step = 4;
  renderBook();
  window.scrollTo(0, 0);
}

function confirmBooking() {
  readForm();
  const m = normMobile(B.mobile);
  if (!m) { toast('Enter a UK mobile number, like 07700 900123', true); $('#f-mobile').focus(); return; }
  if (!B.name.trim()) { toast('Enter your name', true); $('#f-name').focus(); return; }
  // Re-check every item against the live diary; anything taken meanwhile is dropped and flagged.
  const gone = B.basket.filter((it) => clash(it.barber, it.date, it.time, svc(it.service).mins));
  if (gone.length) {
    B.basket = B.basket.filter((it) => !gone.includes(it));
    toast(`${gone.map((it) => `${shortDay(it.date)} ${hm(it.time)}`).join(', ')} just went. Pick another time for ${gone.length === 1 ? 'it' : 'them'}.`, true);
    B.step = B.basket.length ? 4 : 1;
    renderBook();
    return;
  }
  let c = CLIENTS.find((x) => x.mobile === m);
  if (!c) {
    c = { id: CLIENTS.length + 1, name: B.name.trim(), mobile: m, email: B.email.trim(), notes: '' };
    CLIENTS.push(c);
  }
  const tok = token();
  B.done = B.basket.map((it) => {
    const s = svc(it.service);
    const forName = it.who.trim() && it.who.trim().toLowerCase() !== c.name.toLowerCase() ? it.who.trim() : '';
    const bk = { id: nextId++, shop: it.shop, barber: it.barber, date: it.date, start: it.time, mins: s.mins, service: s.id, price: s.price, client: c.id, forName, channel: 'online', status: 'booked', notes: B.notes.trim(), token: tok };
    bookings.push(bk);
    return bk;
  });
  B.done.sort((a, b) => a.date.localeCompare(b.date) || a.start - b.start);
  B.basket = [];
  B.step = 5;
  renderBook();
  window.scrollTo(0, 0);
}

function rebookTo(t) {
  const bk = bookings.find((x) => x.id === B.rebook);
  if (clash(bk.barber, B.date, t, bk.mins, bk.id)) { toast('Sorry, that time has just gone. Pick another.', true); renderBook(); return; }
  bk.date = B.date;
  bk.start = t;
  B.rebook = null;
  B.step = 5;
  toast('Booking moved, new text sent');
  renderBook();
}

function resetBook() {
  Object.assign(B, { step: 1, barber: null, service: null, date: null, basket: [], name: '', mobile: '', email: '', notes: '', mkt: false, clientId: null, done: [], rebook: null });
  renderBook();
}

// =====================================================================
// Front desk
// =====================================================================
const D = { shop: 1, date: TODAY, flash: null, open: null };
let N = null; // new-booking form state
let T = null; // till state

function renderDesk(scroll) {
  const [o, c] = hoursOf(D.date);
  const H = ((c - o) / SLOT) * PX;
  const day = bookings.filter((b) => b.shop === D.shop && b.date === D.date && b.status !== 'cancelled');
  $('#desk-shops').innerHTML = SHOPS.map((s) => `<button type="button" class="chip ${s.id === D.shop ? 'selected' : ''}" data-act="d-shop" data-id="${s.id}">${esc(s.name)}</button>`).join('');
  $('#desk-date').textContent = shortDay(D.date);
  $('#desk-title').textContent = `${shop(D.shop).name} · ${longDay(D.date)}`;
  const cnt = (st) => day.filter((b) => b.status === st).length;
  const expected = day.filter((b) => b.status !== 'noshow').reduce((a, b) => a + b.price, 0);
  $('#desk-stats').innerHTML = `
    <span class="pill"><i class="dot-booked"></i>${cnt('booked')} to come</span>
    <span class="pill"><i class="dot-arrived"></i>${cnt('arrived')} in the chair</span>
    <span class="pill"><i class="dot-completed"></i>${cnt('completed')} done</span>
    <span class="pill"><i class="dot-noshow"></i>${cnt('noshow')} no-show</span>
    <span class="pill num">${money(expected)} booked</span>`;

  const n = nowMin();
  const showNow = D.date === TODAY && n >= o && n <= c;
  const nowTop = ((n - o) / SLOT) * PX;
  let html = `<div class="tcol"><div class="colhead"></div><div class="grid-body" style="height:${H}px">`;
  for (let t = o; t < c; t += 60) html += `<span class="tlabel" style="top:${((t - o) / SLOT) * PX}px">${hm(t)}</span>`;
  html += '</div></div>';
  for (const b of shopBarbers(D.shop)) {
    const off = !works(b, D.date);
    html += `<div class="bcol"><div class="colhead"><span class="avatar sm">${esc(b.name[0])}</span>${esc(b.name)}${off ? ' <span class="tag void">Off</span>' : ''}</div>
      <div class="grid-body" data-barber="${b.id}" style="height:${H}px">`;
    if (off) html += `<div class="closed" style="top:0;height:${H}px"></div>`;
    if (showNow) html += `<div class="nowline" style="top:${nowTop}px"></div>`;
    for (const bk of day.filter((x) => x.barber === b.id)) {
      const top = ((bk.start - o) / SLOT) * PX;
      const h = (bk.mins / SLOT) * PX - 3;
      const label = { online: 'Online', phone: 'Phone', walkin: 'Walk-in' }[bk.channel];
      const nm = bk.forName || client(bk.client).name;
      html += `<button type="button" class="appt ${bk.status} ${D.flash === bk.id ? 'flash' : ''}" data-act="d-open" data-id="${bk.id}" style="top:${top + 1}px;height:${h}px" aria-label="${esc(nm)}, ${hm(bk.start)}">
        <span class="t">${hm(bk.start)}–${hm(bk.start + bk.mins)}${h > 60 ? ` · ${label}` : ''}</span>
        ${h > 25 ? `<span class="c">${esc(nm)}</span>` : ''}
        ${h > 45 ? `<span class="s">${esc(svc(bk.service).name)}</span>` : ''}</button>`;
    }
    html += '</div></div>';
  }
  $('#diary').innerHTML = html;

  if (scroll) {
    const wrap = $('#diary-wrap');
    const f = D.flash && bookings.find((x) => x.id === D.flash);
    const target = f ? f.start : showNow ? n : o + 60;
    wrap.scrollTop = Math.max(0, ((target - o) / SLOT) * PX - 120);
  }
  if (D.flash) setTimeout(() => { D.flash = null; }, 2600);
}

function openSheet(html) {
  $('#sheet').innerHTML = html;
  $('#overlay').classList.remove('hidden');
}
function closeSheet() {
  $('#overlay').classList.add('hidden');
  D.open = null;
  N = null;
  T = null;
}

const statusTag = (s) => ({ booked: '<span class="tag st-booked">Booked</span>', arrived: '<span class="tag st-arrived">In the chair</span>', completed: '<span class="tag st-completed">Done</span>', noshow: '<span class="tag st-noshow">No-show</span>', cancelled: '<span class="tag void">Cancelled</span>' })[s];
const head = (title) => `<div class="sheet-head"><h2>${title}</h2><button type="button" class="icon-btn" data-act="close" aria-label="Close">&#10005;</button></div>`;

function openBooking(id) {
  const bk = bookings.find((x) => x.id === id);
  D.open = id;
  const c = client(bk.client), s = svc(bk.service), b = barber(bk.barber);
  const visits = bookings.filter((x) => x.client === c.id && x.status === 'completed').length;
  const missed = bookings.filter((x) => x.client === c.id && x.status === 'noshow').length;
  const chan = { online: 'Booked online', phone: 'Phone booking', walkin: 'Walk-in' }[bk.channel];
  let actions = '';
  if (bk.status === 'booked') {
    actions = `<button type="button" class="btn primary big" data-act="d-arrive">Client has arrived</button>
      <button type="button" class="btn" data-act="d-move">Move</button>
      <div class="row2"><button type="button" class="btn" data-act="d-noshow">No-show</button><button type="button" class="btn danger" data-act="d-cancel">Cancel</button></div>`;
  } else if (bk.status === 'arrived') {
    actions = `<button type="button" class="btn primary big" data-act="d-till">Open in till</button>
      <button type="button" class="btn" data-act="d-undo">Undo arrival</button>`;
  } else if (bk.status === 'completed') {
    const paid = bk.paid ? `: ${money(bk.price + bk.paid.tip)} by ${bk.paid.pay}` : '';
    actions = `<div class="notice good">Logged in the till${paid}.</div>`;
  } else if (bk.status === 'noshow') {
    actions = `<div class="notice bad">Marked as a no-show. It counts against the client's record.</div>
      <button type="button" class="btn" data-act="d-undo">Undo no-show</button>`;
  }
  openSheet(`${head(esc(bk.forName || c.name))}
    ${bk.forName ? `<p class="muted" style="margin:0">Booked by ${esc(c.name)}</p>` : ''}
    <div>${statusTag(bk.status)} <span class="tag ch">${chan}</span></div>
    <dl class="kv">
      <dt>Time</dt><dd>${esc(shortDay(bk.date))}, ${hm(bk.start)}–${hm(bk.start + bk.mins)}</dd>
      <dt>Barber</dt><dd>${esc(b.name)}</dd>
      <dt>Service</dt><dd>${esc(s.name)} &middot; ${dur(bk.mins)}</dd>
      <dt>Price</dt><dd class="num">${money(bk.price)}</dd>
      <dt>Mobile</dt><dd class="num">${showMobile(c.mobile)}</dd>
      ${c.email ? `<dt>Email</dt><dd>${esc(c.email)}</dd>` : ''}
      <dt>History</dt><dd>${visits} visit${visits === 1 ? '' : 's'}${missed ? `, ${missed} no-show${missed === 1 ? '' : 's'}` : ''}</dd>
    </dl>
    ${bk.notes || c.notes ? `<div class="notice"><b>Notes:</b> ${esc(bk.notes || c.notes)}</div>` : ''}
    <div class="actions-col">${actions}</div>`);
}

function openMove(id) {
  const bk = bookings.find((x) => x.id === id);
  N = { move: id, barber: bk.barber, service: bk.service, start: bk.start };
  openSheet(`${head('Move booking')}
    <p class="muted" style="margin:0">${esc(client(bk.client).name)} &middot; ${esc(svc(bk.service).name)}</p>
    <div class="field"><label for="n-barber">Barber</label><select id="n-barber">${barberOptions(bk.barber)}</select></div>
    <div class="field"><label for="n-time">Time</label><select id="n-time"></select></div>
    <div class="actions-col"><button type="button" class="btn primary big" data-act="m-save">Save and text the client</button><button type="button" class="btn" data-act="d-back">Back</button></div>`);
  fillTimes();
}

const barberOptions = (sel) => shopBarbers(D.shop).filter((b) => works(b, D.date)).map((b) => `<option value="${b.id}" ${b.id === sel ? 'selected' : ''}>${esc(b.name)}</option>`).join('');

function fillTimes() {
  const el = $('#n-time');
  if (!el) return;
  const mins = svc(N.service).mins;
  const starts = deskStarts(N.barber, D.date, mins, N.move);
  if (!starts.includes(N.start)) N.start = starts.find((t) => t >= N.start) ?? (N.channel === 'walkin' ? null : starts[0]) ?? null;
  if (N.channel === 'walkin' && D.date === TODAY) starts.splice(0, starts.length, ...starts.filter((t) => t >= roundUp(nowMin()) - SLOT));
  el.innerHTML = starts.length
    ? starts.map((t) => `<option value="${t}" ${t === N.start ? 'selected' : ''}>${hm(t)}–${hm(t + mins)}</option>`).join('')
    : '<option value="">No free time for this service</option>';
}

function openNew(opts) {
  N = { client: null, isNew: false, q: '', name: '', mobile: '', service: 2, ...opts };
  renderNew();
}
function renderNew() {
  const walk = N.channel === 'walkin';
  const c = N.client && client(N.client);
  let who;
  if (c) who = `<div class="picked"><div><b>${esc(c.name)}</b><div class="muted small num">${showMobile(c.mobile)}</div></div><button type="button" class="btn small" data-act="n-clear">Change</button></div>`;
  else if (N.isNew) who = `<input id="n-name" placeholder="Name" value="${esc(N.name)}"><input id="n-mobile" type="tel" inputmode="tel" placeholder="Mobile, 07..." value="${esc(N.mobile)}" style="margin-top:8px"><button type="button" class="btn small" data-act="n-search" style="margin-top:8px;justify-self:start">Search existing clients</button>`;
  else who = `<input id="n-q" placeholder="Search name or mobile" value="${esc(N.q)}" autocomplete="off"><div id="n-matches"></div><button type="button" class="btn small" data-act="n-newclient" style="margin-top:8px;justify-self:start">+ New client</button>`;
  openSheet(`${head(walk ? 'Walk-in' : 'New booking')}
    <div class="chips"><button type="button" class="chip ${!walk ? 'selected' : ''}" data-act="n-chan" data-c="phone">Phone</button><button type="button" class="chip ${walk ? 'selected' : ''}" data-act="n-chan" data-c="walkin">Walk-in</button></div>
    <div class="field"><label for="n-q">Client${walk ? ' (optional for walk-ins)' : ''}</label>${who}</div>
    <div class="field"><label for="n-service">Service</label><select id="n-service">${SERVICES.map((s) => `<option value="${s.id}" ${s.id === N.service ? 'selected' : ''}>${esc(s.name)} · ${dur(s.mins)} · ${money(s.price)}</option>`).join('')}</select></div>
    <div class="field"><label for="n-barber">Barber</label><select id="n-barber">${barberOptions(N.barber)}</select></div>
    <div class="field"><label for="n-time">Time, ${esc(shortDay(D.date))}</label><select id="n-time"></select></div>
    <div class="actions-col"><button type="button" class="btn primary big" data-act="n-save">Save booking</button></div>`);
  fillTimes();
  renderMatches();
}
function renderMatches() {
  const el = $('#n-matches');
  if (!el) return;
  const q = N.q.trim().toLowerCase();
  const digits = q.replace(/\D/g, '');
  if (q.length < 2) { el.innerHTML = ''; return; }
  const hits = CLIENTS.filter((c) => c.name.toLowerCase().includes(q) || (digits.length >= 3 && showMobile(c.mobile).replace(/\D/g, '').includes(digits))).slice(0, 5);
  el.innerHTML = hits.length
    ? hits.map((c) => `<button type="button" class="match" data-act="n-pick" data-id="${c.id}"><b>${esc(c.name)}</b> <span class="muted num">${showMobile(c.mobile)}</span></button>`).join('')
    : '<p class="muted small" style="margin:6px 0 0">No match. Add them as a new client.</p>';
}

function saveNew() {
  if (N.start == null) return toast('No free time for that barber and service', true);
  let cid = N.client;
  if (!cid && N.isNew) {
    N.name = $('#n-name').value; N.mobile = $('#n-mobile').value;
    const m = normMobile(N.mobile);
    if (!N.name.trim()) return toast('Enter the client\'s name', true);
    if (!m) return toast('Enter a UK mobile, like 07700 900123', true);
    const existing = CLIENTS.find((c) => c.mobile === m);
    if (existing) cid = existing.id;
    else { cid = CLIENTS.length + 1; CLIENTS.push({ id: cid, name: N.name.trim(), mobile: m, email: '', notes: '' }); }
  }
  if (!cid && N.channel === 'walkin') {
    cid = CLIENTS.length + 1;
    CLIENTS.push({ id: cid, name: 'Walk-in', mobile: '+447000000000', email: '', notes: '' });
  }
  if (!cid) return toast('Pick a client or add a new one', true);
  const s = svc(N.service);
  if (clash(N.barber, D.date, N.start, s.mins)) return toast(`${barber(N.barber).name} already has a booking then`, true);
  const walkNow = N.channel === 'walkin' && D.date === TODAY && N.start <= nowMin() + SLOT;
  const bk = { id: nextId++, shop: D.shop, barber: N.barber, date: D.date, start: N.start, mins: s.mins, service: s.id, price: s.price, client: cid, channel: N.channel, status: walkNow ? 'arrived' : 'booked', notes: '', token: token() };
  bookings.push(bk);
  toast(`Booked ${client(cid).name} with ${barber(N.barber).name} at ${hm(N.start)}`);
  closeSheet();
  D.flash = bk.id;
  renderDesk(true);
}

function openTill(id) {
  const bk = bookings.find((x) => x.id === id);
  D.open = id;
  T = { tip: 0, pay: null };
  openSheet(`${head('Till: log cut')}
    <p class="muted" style="margin:0">Opened from the booking. Barber, service and price are filled in.</p>
    <dl class="kv"><dt>Barber</dt><dd>${esc(barber(bk.barber).name)}</dd><dt>Client</dt><dd>${esc(client(bk.client).name)}</dd><dt>Service</dt><dd>${esc(svc(bk.service).name)}</dd><dt>Price</dt><dd class="num">${money(bk.price)}</dd></dl>
    <div class="section-title">Tip</div>
    <div class="chips">${[0, 200, 300, 500, 1000].map((t) => `<button type="button" class="chip num ${t === 0 ? 'selected' : ''}" data-act="t-tip" data-v="${t}">${t ? money(t).replace('.00', '') : 'None'}</button>`).join('')}</div>
    <div class="section-title">Paid by</div>
    <div class="pay"><button type="button" data-act="t-pay" data-p="card">Card</button><button type="button" data-act="t-pay" data-p="cash">Cash</button></div>
    <div class="total-bar"><div><div class="muted small">Total to take</div><div class="big num" id="t-total">${money(bk.price)}</div></div><button type="button" class="btn primary big" data-act="t-log">Log cut</button></div>`);
}

function setDate(k) {
  D.date = k;
  renderDesk(true);
}

// ---------- Events ----------
document.addEventListener('click', (e) => {
  const v = e.target.closest('[data-view]');
  if (v) return show(v.dataset.view);
  const el = e.target.closest('[data-act]');
  if (!el) {
    if (e.target.id === 'overlay') return closeSheet();
    const gb = e.target.closest('.grid-body[data-barber]');
    if (gb) {
      const b = barber(Number(gb.dataset.barber));
      if (!works(b, D.date)) return toast(`${b.name} is off this day`, true);
      const [o] = hoursOf(D.date);
      const t = o + Math.floor((e.clientY - gb.getBoundingClientRect().top) / PX) * SLOT;
      openNew({ barber: b.id, start: t, channel: 'phone' });
    }
    return;
  }
  const act = el.dataset.act;
  const id = Number(el.dataset.id);
  const bk = D.open && bookings.find((x) => x.id === D.open);
  switch (act) {
    // customer
    case 'b-shop': B.shop = id; renderBook(); break;
    case 'b-barber': B.barber = el.dataset.id === 'any' ? 'any' : id; B.step = 2; renderBook(); window.scrollTo(0, 0); break;
    case 'b-service': B.service = id; B.date = null; B.step = 3; renderBook(); window.scrollTo(0, 0); break;
    case 'b-date': B.date = el.dataset.k; renderBook(); break;
    case 'b-time': {
      const t = Number(el.dataset.t);
      if (B.rebook) return rebookTo(t);
      addToBasket(t); break;
    }
    case 'b-back':
      readForm();
      if (B.rebook) { B.rebook = null; B.step = 5; }
      else if (B.step === 1 && B.basket.length) B.step = 4;
      else if (B.step === 4) B.step = 1;
      else B.step = Math.max(1, B.step - 1);
      renderBook(); break;
    case 'b-basket': B.step = 4; renderBook(); window.scrollTo(0, 0); break;
    case 'b-more': readForm(); B.barber = null; B.service = null; B.date = null; B.step = 1; renderBook(); window.scrollTo(0, 0); break;
    case 'b-remove':
      readForm();
      B.basket = B.basket.filter((it) => it.key !== id);
      if (!B.basket.length) B.step = 1;
      renderBook(); break;
    case 'b-confirm': confirmBooking(); break;
    case 'b-todesk': {
      const f = B.done.find((x) => x.status !== 'cancelled');
      D.shop = f.shop; D.date = f.date; D.flash = f.id; show('desk'); break;
    }
    case 'b-change': {
      const d = bookings.find((x) => x.id === id);
      Object.assign(B, { rebook: d.id, shop: d.shop, barber: d.barber, service: d.service, date: d.date, step: 3 });
      renderBook(); window.scrollTo(0, 0); break;
    }
    case 'b-cancel': bookings.find((x) => x.id === id).status = 'cancelled'; toast('Booking cancelled'); renderBook(); break;
    case 'b-again': resetBook(); break;
    // front desk
    case 'd-shop': D.shop = id; renderDesk(true); break;
    case 'd-prev': setDate(addDays(D.date, -1)); break;
    case 'd-next': setDate(addDays(D.date, 1)); break;
    case 'd-today': setDate(TODAY); break;
    case 'd-new': case 'd-walkin': {
      const walk = act === 'd-walkin';
      if (walk && D.date !== TODAY) setDate(TODAY);
      const [o, c] = hoursOf(D.date);
      const start = D.date === TODAY ? Math.min(Math.max(o, roundUp(nowMin())), c - SLOT) : o;
      const working = shopBarbers(D.shop).filter((b) => works(b, D.date));
      if (!working.length) return toast('Nobody is working this day', true);
      if (!walk) { openNew({ barber: (working.find((b) => !clash(b.id, D.date, start, 30)) || working[0]).id, start, channel: 'phone' }); break; }
      // Walk-in: the barber who can start soonest from now.
      let best = null;
      for (const b of working) {
        const t = deskStarts(b.id, D.date, svc(2).mins).find((x) => x >= start);
        if (t != null && (!best || t < best.t)) best = { b, t };
      }
      if (!best) return toast('Nobody is free for the rest of today', true);
      openNew({ barber: best.b.id, start: best.t, channel: 'walkin' });
      break;
    }
    case 'd-open': openBooking(id); break;
    case 'd-arrive': bk.status = 'arrived'; renderDesk(); openBooking(bk.id); break;
    case 'd-undo': bk.status = 'booked'; renderDesk(); openBooking(bk.id); break;
    case 'd-noshow': bk.status = 'noshow'; toast('Marked as a no-show'); renderDesk(); openBooking(bk.id); break;
    case 'd-cancel': bk.status = 'cancelled'; toast('Cancelled, client texted'); closeSheet(); renderDesk(); break;
    case 'd-move': openMove(bk.id); break;
    case 'd-back': openBooking(bk.id); break;
    case 'd-till': openTill(bk.id); break;
    case 'close': closeSheet(); break;
    // move
    case 'm-save': {
      const m = bookings.find((x) => x.id === N.move);
      if (N.start == null) return toast('No free time for that barber', true);
      if (clash(N.barber, D.date, N.start, m.mins, m.id)) return toast(`${barber(N.barber).name} already has a booking then`, true);
      m.barber = N.barber; m.start = N.start;
      toast(`Moved to ${hm(m.start)} with ${barber(m.barber).name}, client texted`);
      D.flash = m.id; closeSheet(); renderDesk(true); break;
    }
    // new booking
    case 'n-chan': N.channel = el.dataset.c; renderNew(); break;
    case 'n-pick': N.client = id; renderNew(); break;
    case 'n-clear': N.client = null; N.q = ''; renderNew(); break;
    case 'n-newclient': N.isNew = true; renderNew(); break;
    case 'n-search': N.isNew = false; renderNew(); break;
    case 'n-save': saveNew(); break;
    // till
    case 't-tip':
      T.tip = Number(el.dataset.v);
      el.parentElement.querySelectorAll('.chip').forEach((c) => c.classList.toggle('selected', c === el));
      $('#t-total').textContent = money(bk.price + T.tip); break;
    case 't-pay':
      T.pay = el.dataset.p;
      el.parentElement.querySelectorAll('button').forEach((b) => { b.className = b === el ? 'sel-' + T.pay : ''; }); break;
    case 't-log':
      if (!T.pay) return toast('Choose card or cash', true);
      bk.status = 'completed'; bk.paid = { tip: T.tip, pay: T.pay };
      toast(`Logged ${money(bk.price + T.tip)} for ${barber(bk.barber).name}`);
      closeSheet(); renderDesk(); break;
  }
});

document.addEventListener('input', (e) => {
  if (e.target.id === 'f-mobile') onMobileInput();
  if (e.target.dataset && e.target.dataset.who !== undefined) { const it = B.basket[Number(e.target.dataset.who)]; if (it) it.who = e.target.value; }
  if (e.target.id === 'n-q' && N) { N.q = e.target.value; renderMatches(); }
  if (e.target.id === 'n-name' && N) N.name = e.target.value;
  if (e.target.id === 'n-mobile' && N) N.mobile = e.target.value;
});
document.addEventListener('change', (e) => {
  if (!N) return;
  if (e.target.id === 'n-service') { N.service = Number(e.target.value); fillTimes(); }
  if (e.target.id === 'n-barber') { N.barber = Number(e.target.value); fillTimes(); }
  if (e.target.id === 'n-time') N.start = Number(e.target.value);
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });
document.addEventListener('submit', (e) => e.preventDefault());
window.addEventListener('hashchange', () => show(location.hash === '#desk' ? 'desk' : 'book'));

show(location.hash === '#desk' ? 'desk' : 'book');
}

