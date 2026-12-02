// A small in-memory rate limiter: at most `max` requests per client in each
// `windowMs`. One app instance, so memory is enough; it resets on restart.

// The key for a client's address. IPv6 users usually control a whole /64, so
// they're counted by that; IPv4 (and IPv4 written as IPv6) by the full address.
function clientKey(ip) {
  const s = String(ip || '').trim().toLowerCase();
  if (!s) return 'unknown';
  const v4 = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (v4) return v4[1];
  if (!s.includes(':')) return s;
  const [head, tail = ''] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = s.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return `${groups.slice(0, 4).map((g) => (g || '0').replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

function rateLimit({ windowMs = 60000, max, now = () => Date.now() }) {
  const hits = new Map();
  let lastSweep = 0;
  return (req, res, next) => {
    const t = now();
    if (t - lastSweep > windowMs) {
      for (const [key, h] of hits) if (h.reset <= t) hits.delete(key);
      lastSweep = t;
    }
    const key = clientKey(req.ip);
    let h = hits.get(key);
    if (!h || h.reset <= t) {
      h = { count: 0, reset: t + windowMs };
      hits.set(key, h);
    }
    h.count += 1;
    if (h.count > max) {
      res.set('Retry-After', String(Math.ceil((h.reset - t) / 1000)));
      return res.status(429).json({ error: 'Too many requests. Please wait a minute and try again.' });
    }
    next();
  };
}

module.exports = { rateLimit, clientKey };
