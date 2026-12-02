// A small in-memory rate limiter: at most `max` requests per IP address in each
// `windowMs`. One app instance, so memory is enough; it resets on restart.
function rateLimit({ windowMs = 60000, max, now = () => Date.now() }) {
  const hits = new Map();
  let lastSweep = 0;
  return (req, res, next) => {
    const t = now();
    if (t - lastSweep > windowMs) {
      for (const [key, h] of hits) if (h.reset <= t) hits.delete(key);
      lastSweep = t;
    }
    const key = req.ip || 'unknown';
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

module.exports = { rateLimit };
