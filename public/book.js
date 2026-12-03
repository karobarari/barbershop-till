// Customer booking page (/book, /book/bramhall, /book/hale), calling /api/public.
// Steps: 1 shop and barber, 2 service, 3 time, 4 basket and details, 5 booked.
// Choosing a time holds it for 10 minutes (POST /holds); checkout books the
// whole basket or nothing.

const MAX_BASKET = 5;
const DAYS_AHEAD = 14;
const DETAILS_KEY = 'fm_details'; // name, mobile, email remembered on this phone after booking
const BASKET_KEY = 'fm_basket'; // the basket survives a page refresh

const B = {
  step: 1, shops: [], shop: null, barbers: [], barber: null, services: [], service: null,
  days: [], date: null, basket: [], basketId: null, done: [], manageToken: null, busy: false, remembered: false, shopRequest: 0,
  details: { name: '', mobile: '', email: '', notes: '', mkt: false },
};

// ---------- helpers ----------
const londonToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
const dayDate = (k) => new Date(`${k}T12:00:00Z`);
const fmtDay = (k, opts) => dayDate(k).toLocaleDateString('en-GB', { ...opts, timeZone: 'UTC' });
const longDay = (k) => fmtDay(k, { weekday: 'long', day: 'numeric', month: 'long' });
function shortDay(k) {
  const today = londonToday();
  if (k === today) return 'Today';
  const tomorrow = new Date(dayDate(today).getTime() + 86400000).toISOString().slice(0, 10);
  if (k === tomorrow) return 'Tomorrow';
  return fmtDay(k, { weekday: 'short', day: 'numeric', month: 'short' });
}
const dur = (m) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)} hr${m % 60 ? ` ${m % 60} min` : ''}`);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const basketTotal = () => B.basket.reduce((a, i) => a + i.price_pence, 0);
const shopName = (id) => (B.shops.find((s) => s.id === id) || {}).name || '';

class ApiError extends Error {
  constructor(message, status, data) { super(message); this.status = status; this.data = data || {}; }
}
async function api(path, opts = {}) {
  let res;
  try {
    res = await fetch(`/api/public${path}`, {
      method: opts.method || 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
  } catch (e) {
    throw new ApiError("We can't reach FadeMasters right now. Check your connection and try again.", 0);
  }
  let data = {};
  try { data = await res.json(); } catch (e) { /* not JSON */ }
  if (!res.ok) throw new ApiError(data.error || 'Something went wrong. Please try again.', res.status, data);
  return data;
}

function saveBasket() {
  try { sessionStorage.setItem(BASKET_KEY, JSON.stringify({ basketId: B.basketId, basket: B.basket })); } catch (e) { /* private mode */ }
}
function loadSaved() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(BASKET_KEY) || 'null');
    if (saved && Array.isArray(saved.basket)) { B.basketId = saved.basketId; B.basket = saved.basket; }
  } catch (e) { /* ignore */ }
  try {
    const d = JSON.parse(localStorage.getItem(DETAILS_KEY) || 'null');
    if (d && d.name && d.mobile) {
      Object.assign(B.details, { name: d.name, mobile: d.mobile, email: d.email || '' });
      B.remembered = true;
    }
  } catch (e) { /* ignore */ }
}

function go(step) {
  B.step = step;
  render();
  window.scrollTo(0, 0);
}

// ---------- loading ----------
// Only the latest shop tap counts, and nothing changes unless both lists load.
async function loadShop(shopId) {
  const mine = ++B.shopRequest;
  const [barbers, services] = await Promise.all([api(`/barbers?shop=${shopId}`), api(`/services?shop=${shopId}`)]);
  if (mine !== B.shopRequest) return false;
  Object.assign(B, { shop: shopId, barbers, services });
  return true;
}

async function loadTimes() {
  const q = new URLSearchParams({ shop: B.shop, barber: B.barber, service: B.service.id, from: londonToday(), days: DAYS_AHEAD });
  B.days = await api(`/availability?${q}`);
  const open = B.days.filter((d) => d.times.length);
  if (!B.date || !open.some((d) => d.date === B.date)) B.date = open.length ? open[0].date : null;
}

// ---------- rendering ----------
function render() {
  const step = B.step;
  $('#book-progress').innerHTML = [1, 2, 3, 4].map((i) => `<span class="${i <= Math.min(step, 4) ? 'done' : ''}"></span>`).join('');
  $('#book-back').classList.toggle('invisible', step === 5 || (step === 1 && !B.basket.length));
  $('#book-body').innerHTML = ({ 1: viewBarbers, 2: viewServices, 3: viewTimes, 4: viewBasket, 5: viewDone })[step]();
  renderBar();
}

function viewBarbers() {
  const more = B.basket.length > 0;
  return `<h2 class="step-title">${more ? 'Add another booking' : 'Book a cut'}</h2>
    <p class="step-sub">${more ? 'For you or someone else. Pick a shop, then a barber.' : 'Pick a shop, then a barber.'}</p>
    <div class="chips" style="margin:16px 0 18px">${B.shops.map((s) => `<button type="button" class="chip ${s.id === B.shop ? 'selected' : ''}" data-act="shop" data-id="${s.id}" aria-pressed="${s.id === B.shop}">${esc(s.name)}</button>`).join('')}</div>
    <div class="list">
      ${B.barbers.length ? `<button type="button" class="row-card" data-act="barber" data-id="any"><span class="avatar any" aria-hidden="true">&#9733;</span><span class="grow"><span class="name">Any barber</span><span class="sub">Whoever is free</span></span><span class="chev" aria-hidden="true">&#8250;</span></button>` : ''}
      ${B.barbers.map((b) => `<button type="button" class="row-card" data-act="barber" data-id="${b.id}"><span class="avatar" aria-hidden="true">${esc(b.name[0])}</span><span class="grow"><span class="name">${esc(b.name)}</span></span><span class="chev" aria-hidden="true">&#8250;</span></button>`).join('')
      || '<p class="muted">No barbers are taking online bookings here yet. Please call the shop.</p>'}
    </div>`;
}

function viewServices() {
  const who = B.barber === 'any' ? 'any barber' : (B.barbers.find((b) => b.id === B.barber) || {}).name;
  return `<h2 class="step-title">Choose a service</h2><p class="step-sub">With ${esc(who)} at ${esc(shopName(B.shop))}</p>
    <div class="list" style="margin-top:16px">${B.services.map((s) => `<button type="button" class="row-card" data-act="service" data-id="${s.id}"><span class="grow"><span class="name">${esc(s.name)}</span><span class="sub">${dur(s.duration_mins)}</span></span><span class="price num">${money(s.price_pence)}</span></button>`).join('')
    || '<p class="muted">Nothing can be booked online here yet. Please call the shop.</p>'}</div>`;
}

function viewTimes() {
  const s = B.service;
  const head = `<h2 class="step-title">Pick a time</h2><p class="step-sub">${esc(s.name)} &middot; ${dur(s.duration_mins)}</p>`;
  if (!B.date) {
    return `${head}<div class="notice" style="margin-top:16px">No free times in the next two weeks${B.barber === 'any' ? '' : ' with this barber'}.
      ${B.barber === 'any' ? 'Please call the shop.' : 'Try <b>Any barber</b> or someone else.'}</div>
      <button type="button" class="btn" data-act="back">Choose again</button>`;
  }
  const day = B.days.find((d) => d.date === B.date);
  const mins = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  const groups = [['Morning', 0, 720], ['Afternoon', 720, 1020], ['Evening', 1020, 1440]];
  return `${head}
    <div class="days" style="margin-top:16px">${B.days.map((d) => `<button type="button" class="day ${d.date === B.date ? 'selected' : ''}" data-act="date" data-k="${d.date}" ${d.times.length ? '' : 'disabled'} aria-label="${esc(longDay(d.date))}${d.times.length ? '' : ', fully booked'}">
        <div class="dn">${d.date === londonToday() ? 'Today' : fmtDay(d.date, { weekday: 'short' })}</div><div class="dd">${dayDate(d.date).getUTCDate()}</div><div class="dn">${fmtDay(d.date, { month: 'short' })}</div></button>`).join('')}</div>
    <div class="section-title" style="margin-top:10px">${esc(longDay(B.date))}</div>
    ${groups.map(([n, a, z]) => {
      const g = day.times.filter((t) => mins(t.time) >= a && mins(t.time) < z);
      return g.length ? `<div class="slot-group"><h3>${n}</h3><div class="slots">${g.map((t) => `<button type="button" class="slot num" data-act="time" data-at="${esc(t.starts_at)}" data-t="${esc(t.time)}" ${B.busy ? 'disabled' : ''}>${esc(t.time)}</button>`).join('')}</div></div>` : '';
    }).join('')}`;
}

function viewBasket() {
  if (!B.basket.length) return viewBarbers();
  const d = B.details;
  const remembered = B.remembered && d.name;
  return `<h2 class="step-title">Your basket</h2><p class="step-sub">${plural(B.basket.length, 'booking')} &middot; ${money(basketTotal())}, pay in the shop</p>
    <div class="list" style="margin-top:16px">${B.basket.map((it, i) => `<div class="panel basket-item">
        <div class="bi-top"><div><b>${esc(shortDay(it.date))}, ${esc(it.time)}</b>
          <div class="muted small">${esc(it.service_name)} &middot; ${dur(it.duration_mins)} &middot; ${esc(it.barber_name)}${it.any ? ' (any barber)' : ''} &middot; ${esc(shopName(it.shop_id))}</div></div>
          <div class="bi-right"><span class="num" style="font-weight:700">${money(it.price_pence)}</span>
            <button type="button" class="icon-btn" data-act="remove" data-i="${i}" aria-label="Remove ${esc(it.time)} booking">&#10005;</button></div></div>
        <label class="who"><span class="muted small">Who's it for?</span><input data-who="${i}" placeholder="You" maxlength="100" value="${esc(it.who || '')}"></label>
      </div>`).join('')}</div>
    ${B.basket.length < MAX_BASKET ? '<button type="button" class="btn add-more" data-act="more">+ Add another booking</button>' : `<p class="muted small">Up to ${MAX_BASKET} bookings at a time.</p>`}
    <p class="muted small">We're holding ${B.basket.length === 1 ? 'this time' : 'these times'} for you for 10 minutes.</p>
    <div class="section-title">Your details</div>
    ${remembered ? `<div class="notice good">Welcome back, ${esc(d.name.split(' ')[0])}. We've filled in your details from last time. <button type="button" class="link-btn" data-act="forget">Not you?</button></div>` : ''}
    <form id="details" novalidate>
      <div class="field"><label for="f-name">Name</label><input id="f-name" autocomplete="name" maxlength="100" value="${esc(d.name)}"></div>
      <div class="field"><label for="f-mobile">Mobile</label><input id="f-mobile" type="tel" inputmode="tel" autocomplete="tel" placeholder="07700 900123" value="${esc(d.mobile)}"></div>
      <div class="field"><label for="f-email">Email (optional)</label><input id="f-email" type="email" autocomplete="email" maxlength="200" value="${esc(d.email)}"></div>
      <div class="field"><label for="f-notes">Anything your barber should know? (optional)</label><textarea id="f-notes" rows="2" maxlength="500">${esc(d.notes)}</textarea></div>
      <label class="check"><input type="checkbox" id="f-mkt" ${d.mkt ? 'checked' : ''}> Text me about offers now and then (optional)</label>
      <div class="hp" aria-hidden="true"><label>Leave this empty <input id="f-website" tabindex="-1" autocomplete="off"></label></div>
    </form>
    <p class="muted small">We'll text you a confirmation, and a reminder before each booking.</p>
    <p class="privacy"><b>Your details.</b> We keep your name, mobile and email (if you give it) to manage your bookings and send confirmations and reminders. We don't share them with anyone. If you're new, we only text you offers if you tick the box; if you've booked with us before, ask in the shop to change that. This phone remembers your details for next time; tap "Not you?" to forget them. To see or delete what we hold about you, ask in the shop.</p>`;
}

function viewDone() {
  const live = B.done.filter((x) => x.status !== 'cancelled');
  const first = (B.details.name || '').split(' ')[0];
  return `<div class="done-tick" aria-hidden="true">&#10003;</div>
    <h2 class="step-title">You're booked in</h2>
    <p class="step-sub">${plural(live.length, 'booking')}. See you soon${first ? `, ${esc(first)}` : ''}.</p>
    <div class="list" style="margin-top:16px">${B.done.map((bk) => `<div class="panel basket-item">
        <div class="bi-top"><div><b>${esc(longDay(bk.date))}, ${esc(bk.time)}</b>
          <div class="muted small">${esc(bk.service_name)} &middot; ${esc(bk.barber_name)} &middot; ${esc(bk.shop_name)}${bk.for_name ? ` &middot; for ${esc(bk.for_name)}` : ''}</div></div>
          <span class="num" style="font-weight:700">${money(bk.price_pence)}</span></div></div>`).join('')}</div>
    <p class="muted" style="margin-top:14px">We'll text you a link to change or cancel. You can also save this one:</p>
    <div class="stack-btns">
      <a class="btn primary" href="/b/${encodeURIComponent(B.manageToken)}" style="text-decoration:none;text-align:center;justify-content:center;display:flex;align-items:center">Change or cancel</a>
      <button type="button" class="btn" data-act="again">Book again</button>
    </div>`;
}

function renderBar() {
  const bar = $('#book-bar');
  const n = B.basket.length;
  const s = B.step === 3 && B.service;
  if (B.step === 5 || (!n && !s)) { bar.classList.add('hidden'); return; }
  bar.classList.remove('hidden');
  if (B.step === 4) {
    $('#bar-sum').innerHTML = `<b>${plural(n, 'booking')}</b><span class="muted num">${money(basketTotal())} total</span>`;
    $('#bar-right').innerHTML = `<button type="button" class="btn primary" data-act="confirm" ${B.busy ? 'disabled' : ''}>${B.busy ? 'Booking…' : `Confirm ${n > 1 ? 'all' : 'booking'}`}</button>`;
    return;
  }
  const who = B.barber === 'any' ? 'Any barber' : (B.barbers.find((b) => b.id === B.barber) || {}).name || '';
  $('#bar-sum').innerHTML = s
    ? `<b>${esc(s.name)} &middot; <span class="num">${money(s.price_pence)}</span></b><span class="muted">${esc(who)}${n ? ` &middot; ${plural(n, 'booking')} in basket` : ''}</span>`
    : `<b>Basket</b><span class="muted num">${plural(n, 'booking')} &middot; ${money(basketTotal())}</span>`;
  $('#bar-right').innerHTML = n ? `<button type="button" class="btn" data-act="basket">View basket (${n})</button>` : '';
}

// ---------- actions ----------
function readForm() {
  document.querySelectorAll('[data-who]').forEach((el) => { const it = B.basket[Number(el.dataset.who)]; if (it) it.who = el.value; });
  if (!$('#details')) return;
  Object.assign(B.details, {
    name: $('#f-name').value, mobile: $('#f-mobile').value, email: $('#f-email').value,
    notes: $('#f-notes').value, mkt: $('#f-mkt').checked,
  });
  saveBasket();
}

async function chooseTime(startsAt, time) {
  if (B.basket.length >= MAX_BASKET) { toast(`Up to ${MAX_BASKET} bookings at a time`, true); return; }
  B.busy = true;
  render();
  try {
    const h = await api('/holds', { method: 'POST', body: { shop_id: B.shop, barber_id: B.barber, service_id: B.service.id, starts_at: startsAt, basket_id: B.basketId } });
    B.basketId = h.basket_id;
    const barber = B.barbers.find((b) => b.id === h.barber_id) || {};
    B.basket.push({
      hold_id: h.hold_id, shop_id: B.shop, barber_id: h.barber_id, barber_name: barber.name || '', any: B.barber === 'any',
      service_name: B.service.name, duration_mins: B.service.duration_mins, price_pence: B.service.price_pence,
      starts_at: h.starts_at, date: B.date, time, who: '',
    });
    B.basket.sort((a, b) => a.starts_at.localeCompare(b.starts_at));
    saveBasket();
    B.busy = false;
    toast('Added to basket');
    go(4);
  } catch (e) {
    B.busy = false;
    toast(e.status === 409 ? 'Sorry, that time has just gone. Please pick another.' : e.message, true);
    if (e.status === 409) await loadTimes().catch(() => {});
    render();
  }
}

async function removeItem(i) {
  readForm();
  const it = B.basket[i];
  if (!it) return;
  B.basket.splice(i, 1);
  saveBasket();
  render();
  api(`/holds/${it.hold_id}?basket=${encodeURIComponent(B.basketId)}`, { method: 'DELETE' }).catch(() => { /* it runs out anyway */ });
}

async function confirmBooking() {
  readForm();
  const d = B.details;
  if (!d.name.trim()) { toast('Please enter your name', true); $('#f-name').focus(); return; }
  if (!d.mobile.trim()) { toast('Please enter your mobile number', true); $('#f-mobile').focus(); return; }
  B.busy = true;
  renderBar();
  try {
    const r = await api('/checkout', { method: 'POST', body: {
      basket_id: B.basketId, name: d.name, mobile: d.mobile, email: d.email, notes: d.notes, marketing_opt_in: d.mkt,
      website: $('#f-website').value, items: B.basket.map((it) => ({ hold_id: it.hold_id, for_name: (it.who || '').trim() })),
    } });
    B.done = r.bookings;
    B.manageToken = r.manage_token;
    try { localStorage.setItem(DETAILS_KEY, JSON.stringify({ name: d.name.trim(), mobile: d.mobile.trim(), email: d.email.trim() })); } catch (e) { /* ignore */ }
    B.remembered = true;
    B.basket = [];
    B.basketId = null;
    try { sessionStorage.removeItem(BASKET_KEY); } catch (e) { /* ignore */ }
    B.busy = false;
    go(5);
  } catch (e) {
    B.busy = false;
    if (e.status === 409 && Array.isArray(e.data.failed)) {
      const gone = B.basket.filter((it) => e.data.failed.includes(it.hold_id));
      B.basket = B.basket.filter((it) => !e.data.failed.includes(it.hold_id));
      saveBasket();
      const when = gone.map((it) => `${shortDay(it.date)} ${it.time}`).join(', ');
      toast(`${when || 'One of your times'} just went, so nothing has been booked yet. Please pick another time${gone.length > 1 ? 's' : ''}.`, true);
      go(B.basket.length ? 4 : 1);
    } else {
      toast(e.message, true);
      render();
    }
  }
}

document.addEventListener('click', async (ev) => {
  const el = ev.target.closest('[data-act]');
  if (!el || el.disabled) return;
  const act = el.dataset.act;
  try {
    if (act === 'shop') {
      if (await loadShop(Number(el.dataset.id))) render();
    } else if (act === 'barber') {
      B.barber = el.dataset.id === 'any' ? 'any' : Number(el.dataset.id);
      B.service = null;
      go(2);
    } else if (act === 'service') {
      const chosen = B.services.find((s) => s.id === Number(el.dataset.id));
      $('#book-body').innerHTML = '<p class="loading">Finding free times…</p>';
      const before = { service: B.service, date: B.date, days: B.days };
      Object.assign(B, { service: chosen, date: null });
      try {
        await loadTimes();
      } catch (e) {
        Object.assign(B, before); // stay on the services step with a connection message
        throw e;
      }
      go(3);
    } else if (act === 'date') {
      B.date = el.dataset.k;
      render();
    } else if (act === 'time') {
      await chooseTime(el.dataset.at, el.dataset.t);
    } else if (act === 'back') {
      readForm();
      // From the basket, back means "add another"; from the start, back to the basket.
      go(B.step === 1 ? 4 : B.step === 4 ? 1 : B.step - 1);
    } else if (act === 'basket') {
      go(4);
    } else if (act === 'more') {
      readForm();
      go(1);
    } else if (act === 'remove') {
      await removeItem(Number(el.dataset.i));
    } else if (act === 'confirm') {
      await confirmBooking();
    } else if (act === 'forget') {
      readForm();
      try { localStorage.removeItem(DETAILS_KEY); } catch (e) { /* ignore */ }
      Object.assign(B.details, { name: '', mobile: '', email: '' });
      B.remembered = false;
      render();
    } else if (act === 'again') {
      B.done = [];
      B.service = null;
      go(1);
    }
  } catch (e) {
    toast(e.message, true);
    render();
  }
});

// ---------- start ----------
async function start() {
  loadSaved();
  try {
    B.shops = await api('/shops');
    // /book/hale or /book/bramhall picks that shop.
    const slug = decodeURIComponent(location.pathname.split('/')[2] || '').toLowerCase();
    const chosen = B.shops.find((s) => s.name.toLowerCase() === slug) || B.shops[0];
    if (!chosen) throw new ApiError('Online booking is not open yet. Please call the shop.', 0);
    await loadShop(chosen.id);
    go(B.basket.length ? 4 : 1);
  } catch (e) {
    $('#book-body').innerHTML = `<div class="notice bad">${esc(e.message)}</div><button type="button" class="btn" onclick="location.reload()">Try again</button>`;
  }
}

start();
