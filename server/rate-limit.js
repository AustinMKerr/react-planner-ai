'use strict';

/*
 * Minimal in-memory sliding-window limiter.
 *
 * Deliberately dependency-free and deliberately per-instance: if the service is
 * scaled beyond one instance the limit is per-instance, not global. This is a
 * speed bump against casual quota burning, not an access control. See the
 * README for the budget-alert recommendation.
 */

const WINDOW_MS = 60 * 1000;
const MAX_KEYS = 5000;

function createRateLimiter(options) {
  const opts = options || {};
  const limit = () => Number(opts.limit || process.env.AI_RATE_LIMIT_PER_MIN || 20);
  const hits = new Map();

  function sweep(now) {
    for (const [key, stamps] of hits) {
      const fresh = stamps.filter(t => now - t < WINDOW_MS);
      if (fresh.length) hits.set(key, fresh);
      else hits.delete(key);
    }
  }

  return function rateLimit(req, res, next) {
    const now = Date.now();
    const max = limit();
    if (max <= 0) return next();

    // Bound memory even under a spray of distinct source addresses.
    if (hits.size > MAX_KEYS) sweep(now);

    const key = req.ip || 'unknown';
    const stamps = (hits.get(key) || []).filter(t => now - t < WINDOW_MS);

    if (stamps.length >= max) {
      const retryAfter = Math.ceil((WINDOW_MS - (now - stamps[0])) / 1000);
      res.set('Retry-After', String(Math.max(retryAfter, 1)));
      return res.status(429).json({
        error: {
          code: 'rate_limited',
          message: `Too many AI requests. Try again in ${Math.max(retryAfter, 1)}s.`
        }
      });
    }

    stamps.push(now);
    hits.set(key, stamps);
    next();
  };
}

module.exports = { createRateLimiter };
