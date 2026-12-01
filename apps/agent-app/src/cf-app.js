// Cloudflare Pages Functions wiring (functions/api/*, functions/relay/*, functions/status.json.js). One API and one relay per
// isolate (an isolate serves one deployment, so its bindings never change): the stats list in the D1
// binding DB, Flop's chain read over HTTPS (src/chain-http.js). Rate limits and the "one stats read
// at a time" rule hold per isolate; Cloudflare runs many, so treat them as best effort.
import { createApi } from './api-core.js';
import { sessionExistsHttp, sessionInfosHttp } from './chain-http.js';
import { NETWORKS } from './config.js';
import { SECURITY_HEADERS } from './headers.js';
import { createRelay } from './relay-fetch.js';
import { createStatusEndpoint, memoryStatusCache } from './scoring-status.js';
import { createRegistry } from './stats-core.js';
import { d1StatsCache, d1Store } from './stats-d1.js';

/** Miners the relay may reach: every live network's allowlist. */
const RELAY_MINERS = Object.values(NETWORKS).filter((n) => n.status === 'live').flatMap((n) => n.miners);

/** @type {ReturnType<typeof createApi>|null} */ let api = null;
/** @type {ReturnType<typeof createRelay>|null} */ let relay = null;
/** @type {ReturnType<typeof createStatusEndpoint>|null} */ let status = null;

/**
 * The parts of Cloudflare's own EventContext used here.
 * @typedef {Pick<import('@cloudflare/workers-types').EventContext<{ DB?: import('@cloudflare/workers-types').D1Database }, string, unknown>, 'request' | 'env' | 'waitUntil'>} PagesContext
 */

/**
 * Cloudflare's Request is the standard fetch Request; its type package and TypeScript's DOM library
 * just describe it differently (the DOM one lists browser-only fields such as `mode`).
 * @param {PagesContext['request']} request @returns {Request}
 */
const standard = (request) => /** @type {Request} */ (/** @type {unknown} */ (request));

/** @param {PagesContext} context */
const requestContext = (context) => ({
  // Set by Cloudflare on every request; a client cannot forge it.
  ip: context.request.headers.get('cf-connecting-ip') ?? 'unknown',
  waitUntil: (work) => context.waitUntil(work),
});

const failure = (error) => {
  console.error('agent app function failed:', error);
  return new Response(JSON.stringify({ error: 'internal' }), { status: 500, headers: { ...SECURITY_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
};

/** @param {PagesContext} context @param {'register'|'stats'} route */
export async function handleApi(context, route) {
  try {
    if (!api) {
      const db = context.env.DB;
      if (!db) throw new Error('the D1 binding DB is missing (wrangler.toml [[d1_databases]])');
      api = createApi({
        registry: createRegistry(d1Store(db)),
        statsCache: d1StatsCache(db),
        chain: { exists: (network, owner, delegate) => sessionExistsHttp(network, owner, delegate), infos: (network, pairs) => sessionInfosHttp(network, pairs) },
      });
    }
    return await api[route](standard(context.request), requestContext(context));
  } catch (error) {
    return failure(error);
  }
}

/** @param {PagesContext} context */
export async function handleRelay(context) {
  try {
    relay ??= createRelay({ miners: RELAY_MINERS });
    return await relay(standard(context.request), requestContext(context));
  } catch (error) {
    return failure(error);
  }
}

/**
 * Where /status.json's answer is kept: this isolate's copy first, then Cloudflare's Cache API (shared by the
 * isolates of one data centre; it stores nothing on a *.pages.dev address, where the isolate's copy alone
 * holds). The key is an address no route serves.
 * @param {any} [edge]  Cloudflare's caches.default (a stand-in in tests)
 * @returns {import('./scoring-status.js').StatusCache}
 */
export function layeredStatusCache(edge = /** @type {any} */ (globalThis).caches?.default) {
  const memory = memoryStatusCache();
  // One fixed key, whichever address (tryflop.com or the project's pages.dev one) the isolate first served.
  const key = STATUS_CACHE_KEY;
  return {
    async get() {
      const kept = await memory.get();
      if (kept || !edge) return kept;
      const hit = await edge.match(key);
      return hit ? hit.json() : null;
    },
    async put(body, ttlMs) {
      await memory.put(body, ttlMs);
      await edge?.put(key, new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${Math.round(ttlMs / 1000)}` } }));
    },
  };
}

// Bump the version whenever the ANSWER's meaning changes (a corrected block, a new rule): the Cache API
// keeps an entry by this key and does not always honour a short max-age, so a stale answer can outlive the
// code that produced it. v2 carries the corrected voucher block, 448,897 (30 Nov 2026).
export const STATUS_CACHE_KEY = 'https://tryflop.com/__cache/status.json/v2';

/** @param {PagesContext} context */
export async function handleStatus(context) {
  try {
    status ??= createStatusEndpoint({ cache: layeredStatusCache() });
    return await status(standard(context.request));
  } catch (error) {
    return failure(error);
  }
}
