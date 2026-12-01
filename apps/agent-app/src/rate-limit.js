// Fixed-window rate limits kept in memory: one Node process, or one Cloudflare isolate (best effort
// there: Cloudflare runs many isolates, each with its own counts).

/**
 * @param {{ limit: number, windowMs: number, now?: () => number, maxKeys?: number }} opts
 *   maxKeys: how many addresses are remembered at once (the oldest is forgotten first)
 * @returns {(key: string) => boolean} true when this hit is over the limit
 */
export function createRateLimiter({ limit, windowMs, now = Date.now, maxKeys = 10_000 }) {
  /** @type {Map<string, { start: number, n: number }>} */
  const hits = new Map();
  return (key) => {
    const t = now();
    const h = hits.get(key);
    if (h && t - h.start <= windowMs) {
      h.n += 1;
      return h.n > limit;
    }
    hits.delete(key);
    if (hits.size >= maxKeys) {
      for (const [k, old] of hits) if (t - old.start > windowMs) hits.delete(k);
      while (hits.size >= maxKeys) hits.delete(hits.keys().next().value);
    }
    hits.set(key, { start: t, n: 1 });
    return false;
  };
}
