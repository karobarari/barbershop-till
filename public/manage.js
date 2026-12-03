// The client's link (/b/:token): see the bookings made together, change the
// time of one (same barber and shop) or cancel it. Calls /api/public/manage.

const token = decodeURIComponent(location.pathname.split('/')[2] || '');
const M = { bookings: [], moving: null, days: [], date: null, busy: false, error: null };

const londonToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
const dayDate = (k) => new Date(`${k}T12:00:00Z`);
const fmtDay = (k, opts) => dayDate(k).toLocaleDateString('en-GB', { ...opts, timeZone: 'UTC' });
const longDay = (k) => fmtDay(k, { weekday: 'long', day: 'numeric', month: 'long' });

async function api(path, opts = {}) {
  let res;
  try {
    res = await fetch(`/api/public/manage/${encodeURIComponent(token)}${path}`, {
      method: opts.method || 'GET', headers: { 'Content-Type': 'application/json' }, body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
  } catch (e) {
    throw Object.assign(new Error("We can't reach FadeMasters right now. Check your connection and try again."), { status: 0 });
  }
  let data = {};
  try { data = await res.json(); } catch (e) { /* not JSON */ }
  if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong. Please try again.'), { status: res.status, code: data.code });
  return data;
}

const canChange = (b) => b.status === 'booked' && new Date(b.starts_at) > new Date();
const statusTag = (b) => (b.status === 'cancelled' ? ' <span class="tag void">Cancelled</span>'
  : b.status === 'booked' && !canChange(b) ? ' <span class="tag">Started</span>'
    : b.status !== 'booked' ? ` <span class="tag">${b.status === 'completed' ? 'Done' : b.status === 'noshow' ? 'Missed' : 'Arrived'}</span>` : '');

function render() {
  const body = $('#manage-body');
  if (M.error) {
    body.innerHTML = `<div class="notice bad">${esc(M.error)}</div><a class="btn" href="/book" style="text-decoration:none">Book a cut</a>`;
    return;
  }
  if (M.moving) return renderMove();
  const live = M.bookings.filter((b) => b.status !== 'cancelled');
  body.innerHTML = `<h2 class="step-title">${live.length ? 'Your booking' + (M.bookings.length > 1 ? 's' : '') : 'All cancelled'}</h2>
    <p class="step-sub">${live.length ? 'Change the time or cancel below.' : 'Nothing is booked from this link now.'}</p>
    <div class="list" style="margin-top:16px">${M.bookings.map((b) => `<div class="panel basket-item ${b.status === 'cancelled' ? 'gone' : ''}">
        <div class="bi-top"><div><b>${esc(longDay(b.date))}, ${esc(b.time)}</b>${statusTag(b)}
          <div class="muted small">${esc(b.service_name)} &middot; ${esc(b.barber_name)} &middot; ${esc(b.shop_name)}${b.for_name ? ` &middot; for ${esc(b.for_name)}` : ''}</div></div>
          <span class="num" style="font-weight:700">${money(b.price_pence)}</span></div>
        ${canChange(b) ? `<div class="row2" style="margin-top:10px">
          <button type="button" class="btn" data-act="move" data-id="${b.id}" ${M.busy ? 'disabled' : ''}>Change time</button>
          <button type="button" class="btn danger" data-act="cancel" data-id="${b.id}" ${M.busy ? 'disabled' : ''}>Cancel</button></div>` : ''}
      </div>`).join('')}</div>
    <div class="stack-btns"><a class="btn" href="/book" style="text-decoration:none;text-align:center;justify-content:center;display:flex;align-items:center">Book another</a></div>
    <p class="privacy">Keep this link private: anyone with it can change these bookings. To change the barber or the service, please call the shop.</p>`;
}

function renderMove() {
  const b = M.moving;
  const head = `<h2 class="step-title">Pick a new time</h2>
    <p class="step-sub">${esc(b.service_name)} with ${esc(b.barber_name)} at ${esc(b.shop_name)}. Now: ${esc(longDay(b.date))}, ${esc(b.time)}.</p>`;
  const back = '<div class="stack-btns"><button type="button" class="btn" data-act="keep">Keep my current time</button></div>';
  if (!M.date) {
    $('#manage-body').innerHTML = `${head}<div class="notice" style="margin-top:16px">No other free times in the next two weeks. Please call the shop.</div>${back}`;
    return;
  }
  const day = M.days.find((d) => d.date === M.date);
  $('#manage-body').innerHTML = `${head}
    <div class="days" style="margin-top:16px">${M.days.map((d) => `<button type="button" class="day ${d.date === M.date ? 'selected' : ''}" data-act="date" data-k="${d.date}" ${d.times.length ? '' : 'disabled'} aria-label="${esc(longDay(d.date))}">
      <div class="dn">${d.date === londonToday() ? 'Today' : fmtDay(d.date, { weekday: 'short' })}</div><div class="dd">${dayDate(d.date).getUTCDate()}</div><div class="dn">${fmtDay(d.date, { month: 'short' })}</div></button>`).join('')}</div>
    <div class="section-title" style="margin-top:10px">${esc(longDay(M.date))}</div>
    <div class="slots">${day.times.map((t) => `<button type="button" class="slot num" data-act="time" data-at="${esc(t.starts_at)}" ${M.busy ? 'disabled' : ''}>${esc(t.time)}</button>`).join('')}</div>
    ${back}`;
}

async function startMove(id) {
  M.moving = M.bookings.find((b) => b.id === id);
  $('#manage-body').innerHTML = '<p class="loading">Finding free times…</p>';
  M.days = await api(`/times?${new URLSearchParams({ booking: id, from: londonToday(), days: 14 })}`);
  const open = M.days.filter((d) => d.times.length);
  M.date = open.some((d) => d.date === M.moving.date) ? M.moving.date : (open[0] || {}).date || null;
  render();
}

document.addEventListener('click', async (ev) => {
  const el = ev.target.closest('[data-act]');
  if (!el || el.disabled) return;
  const act = el.dataset.act;
  try {
    if (act === 'move') {
      await startMove(Number(el.dataset.id));
    } else if (act === 'date') {
      M.date = el.dataset.k;
      render();
    } else if (act === 'keep') {
      M.moving = null;
      render();
    } else if (act === 'time') {
      M.busy = true;
      render();
      const r = await api('', { method: 'POST', body: { action: 'move', booking_id: M.moving.id, starts_at: el.dataset.at } });
      M.bookings = r.bookings;
      M.moving = null;
      M.busy = false;
      toast('Booking moved');
      render();
    } else if (act === 'cancel') {
      const b = M.bookings.find((x) => x.id === Number(el.dataset.id));
      if (!confirm(`Cancel ${longDay(b.date)} at ${b.time}?`)) return;
      M.busy = true;
      render();
      const r = await api('', { method: 'POST', body: { action: 'cancel', booking_id: b.id } });
      M.bookings = r.bookings;
      M.busy = false;
      toast('Booking cancelled');
      render();
    }
  } catch (e) {
    M.busy = false;
    // Only "that time has gone" means pick again; anything else (cancelled or
    // marked arrived by the shop meanwhile) goes back to the list.
    if (e.code === 'SLOT_TAKEN' && M.moving) {
      toast('Sorry, that time has just gone. Please pick another.', true);
      try { await startMove(M.moving.id); return; } catch (e2) { M.moving = null; }
    }
    toast(e.message, true);
    // Something changed (e.g. the shop marked it arrived): show the latest.
    try { M.bookings = (await api('')).bookings; M.moving = null; } catch (e2) { /* keep what we have */ }
    render();
  }
});

async function start() {
  try {
    M.bookings = (await api('')).bookings;
  } catch (e) {
    M.error = e.status === 404 ? "We couldn't find that booking. Please check the link in your text." : e.message;
  }
  render();
}

start();
