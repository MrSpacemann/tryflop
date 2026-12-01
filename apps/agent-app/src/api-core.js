// The public stats API (/api/register, /api/stats), shared by the Node server (server.mjs) and the
// Cloudflare Pages Functions (functions/api/*): a fetch-style Request in, a Response out. Where the
// list is kept, how the chain is read, the clock and background work are passed in, so both servers
// run exactly this logic. It never receives a key or seed: only public addresses and a signature
// made by the capped session key.
import { DEFAULT_NETWORK, NETWORKS } from './config.js';
import { sessionStorageKey } from './chain-http.js';
import { SECURITY_HEADERS } from './headers.js';
import { readBodyLimited } from './body-limit.js';
import { createRateLimiter } from './rate-limit.js';
import { checkRegistration, computeStats, statsBody } from './stats-core.js';

const MAX_BODY = 2048;
const TIMED_OUT = Symbol('timed out');

/**
 * How fresh the stats must be. A copy younger than ttlMs is served as it is; up to staleMs old it is
 * served at once while a fresh read runs in the background; older (or none), the request waits up to
 * waitMs for a fresh read, then falls back to the old copy (its updatedAt shows its age).
 * readDeadlineMs: a read is given up after this long, and a running read older than this is never
 * reused. On Cloudflare, work handed to waitUntil is cut 30 s after the answer and then never settles,
 * so without it one cut-off read would block every later read in that isolate.
 * retryMs: a full read (every row of the list, which D1 bills) starts at most this often per network,
 * in all isolates together, whether the last one worked, failed or is still running. Without it a
 * failing chain made every visit read the whole list again (review of e6330ca, 24 Nov: 10 requests,
 * 10 full reads; ~2,500 visits at 2,000 rows use up the free plan's 5M rows a day).
 */
/** @type {Readonly<{ ttlMs: number, staleMs: number, waitMs: number, readDeadlineMs: number, retryMs: number }>} */
export const STATS_TIMING = Object.freeze({ ttlMs: 60_000, staleMs: 5 * 60_000, waitMs: 8_000, readDeadlineMs: 25_000, retryMs: 60_000 });

/** A read was not started: another one started less than retryMs ago. */
class ReadRecentlyStarted extends Error {
  constructor() { super('a stats read started less than a minute ago'); }
}

/**
 * @typedef {{ at: number, body: any }} StatsEntry
 * @typedef {{
 *   read: (network: string) => Promise<StatsEntry|null>,
 *   write: (network: string, entry: StatsEntry) => Promise<void>,
 *   claim: (network: string, at: number, gapMs: number) => Promise<boolean>,
 * }} StatsCache
 *   write must keep the newer entry when an older read finishes later. claim records that a read
 *   starts at `at` and answers true, or answers false (recording nothing) when one started less than
 *   gapMs before; it must be atomic across isolates.
 * @typedef {{ found: boolean, active?: boolean, spentPlanck?: string }} SessionInfo
 * @typedef {{
 *   exists: (network: import('./config.js').NetworkConfig, owner: string, delegate: string) => Promise<boolean>,
 *   infos: (network: import('./config.js').NetworkConfig, pairs: import('./stats-core.js').Registration[]) => Promise<SessionInfo[]>,
 * }} ChainReader
 * @typedef {{ ip: string, waitUntil: (work: Promise<unknown>) => void }} RequestContext
 *   waitUntil: keep background work alive after the answer (Cloudflare's context.waitUntil)
 */

/** In-memory StatsCache (the Node server; tests). @returns {StatsCache} */
export function memoryStatsCache() {
  const entries = new Map();
  /** @type {Map<string, number>} when each network's last read started */
  const started = new Map();
  return {
    read: async (network) => entries.get(network) ?? null,
    async write(network, entry) {
      const old = entries.get(network);
      if (!old || entry.at > old.at) entries.set(network, entry);
    },
    async claim(network, at, gapMs) {
      const last = started.get(network);
      if (last !== undefined && !(last <= at - gapMs)) return false;
      started.set(network, at);
      return true;
    },
  };
}

/**
 * `work`, or a rejection once `ms` have passed (the work itself goes on; nothing is cancelled). The
 * timer does not keep a Node process alive (unref; Cloudflare's timers have no unref).
 * @template T @param {Promise<T>} work @param {number} ms @returns {Promise<T>}
 */
function withDeadline(work, ms) {
  let timer;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`stats read took longer than ${ms} ms`)), ms);
    /** @type {any} */ (timer).unref?.();
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

const json = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { ...SECURITY_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});

/**
 * @param {{
 *   registry: ReturnType<typeof import('./stats-core.js').createRegistry>,
 *   statsCache: StatsCache,
 *   chain: ChainReader,
 *   networks?: Readonly<Record<string, import('./config.js').NetworkConfig>>,
 *   defaultNetwork?: string,
 *   now?: () => number,
 *   log?: (message: string, error?: unknown) => void,
 *   statsTiming?: Partial<typeof STATS_TIMING>,
 * }} deps
 */
export function createApi({ registry, statsCache, chain, networks = NETWORKS, defaultNetwork = DEFAULT_NETWORK, now = Date.now, log = console.error, statsTiming = {} }) {
  const timing = { ...STATS_TIMING, ...statsTiming };
  const registerLimited = createRateLimiter({ limit: 20, windowMs: 60_000, now });
  /** Networks Flop has opened, by name; anything else is refused. */
  const live = (name) => (typeof name === 'string' && Object.hasOwn(networks, name) && networks[name].status === 'live' ? networks[name] : null);

  /** @type {Map<string, { work: Promise<any>, startedAt: number }>} one stats read at a time per network (per process / isolate) */
  const reading = new Map();
  /**
   * Read every registered pair of a network from the chain and store the answer.
   * @param {import('./config.js').NetworkConfig} network
   */
  function refresh(network) {
    const running = reading.get(network.name);
    // A read past its deadline may never settle (cut off by Cloudflare): judged by its start, since its
    // own deadline timer may have been cut off with it.
    if (running && now() - running.startedAt < timing.readDeadlineMs) return running.work;
    const at = now();
    const work = withDeadline((async () => {
      // Inside the shared work, so requests at the same time in this isolate still share one read.
      if (!(await statsCache.claim(network.name, at, timing.retryMs))) throw new ReadRecentlyStarted();
      const rows = await registry.list(network.name);
      const infos = await chain.infos(network, rows);
      const info = new Map(rows.map((r, i) => [`${r.owner}|${r.delegate}`, infos[i]]));
      const body = statsBody(network, computeStats(rows, info, at));
      await statsCache.write(network.name, { at, body });
      return body;
    })(), timing.readDeadlineMs);
    const entry = { work, startedAt: at };
    reading.set(network.name, entry);
    work.finally(() => { if (reading.get(network.name) === entry) reading.delete(network.name); }).catch(() => {});
    return work;
  }
  /** @param {RequestContext} ctx @param {import('./config.js').NetworkConfig} network */
  /** @param {string} name @param {unknown} error */
  const readFailed = (name, error) => { if (!(error instanceof ReadRecentlyStarted)) log(`stats read failed (${name})`, error); };
  const refreshInBackground = (ctx, network) => ctx.waitUntil(refresh(network).catch((error) => readFailed(network.name, error)));

  return {
    /** POST /api/register {owner, delegate, signature, network?} @param {Request} request @param {RequestContext} ctx */
    async register(request, ctx) {
      if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' });
      if (registerLimited(ctx.ip)) return json(429, { error: 'rate_limited' });
      let body;
      try {
        body = JSON.parse(new TextDecoder().decode(await readBodyLimited(request, MAX_BODY)));
      } catch (error) {
        return error?.status === 413 ? json(413, { error: 'too_large' }) : json(400, { error: 'bad_json' });
      }
      // v1 clients sent no network: devnet was the only one. Not the default network: that is testnet since
      // 27 Nov 2026, and a v1 sign-up must still be checked against devnet's chain.
      const network = live(body?.network ?? 'devnet');
      if (!network) return json(400, { error: 'BAD_INPUT' });
      // Cheapest first: the input and signature (no I/O), then "already listed" (one indexed row), then
      // the chain. A junk or replayed request never counts the list or asks the chain, and a sign-up
      // starts no stats read (each lists every row): D1 bills rows read, and the free plan stops every
      // query at 5M a day (review of the audit branch, 24 Nov).
      const checked = checkRegistration(body, network.genesis);
      if (!checked.ok) return json(400, { error: checked.reason });
      if (await registry.has(network.name, body.owner, body.delegate)) return json(200, { ok: true, new: false });
      let exists;
      try {
        exists = await chain.exists(network, body.owner, body.delegate);
      } catch (error) {
        log(`session lookup failed (${network.name})`, error);
        return json(503, { error: 'chain_unavailable' });
      }
      if (!exists) return json(400, { error: 'NO_SESSION' });
      // The cap is checked inside add(), only for a registration proven real: one count (max(rowid) on
      // D1, one row read) per new registration (automated review, 24 Nov).
      const result = await registry.add({ owner: body.owner, delegate: body.delegate, registeredAt: now(), network: network.name, key: sessionStorageKey(body.owner, body.delegate) });
      if (result === 'owner_full') return json(400, { error: 'TOO_MANY_SESSIONS' });
      if (result === 'full') return json(503, { error: 'registry_full' });
      return json(200, { ok: true, new: result === 'added' });
    },

    /** GET /api/stats?network= @param {Request} request @param {RequestContext} ctx */
    async stats(request, ctx) {
      if (request.method !== 'GET') return json(405, { error: 'method_not_allowed' });
      const network = live(new URL(request.url).searchParams.get('network') ?? defaultNetwork);
      if (!network) return json(400, { error: 'unknown_network' });
      let cached = null;
      try { cached = await statsCache.read(network.name); } catch (error) { log('stats cache read failed', error); }
      const age = cached ? now() - cached.at : Infinity;
      if (age < timing.ttlMs) return json(200, cached.body);
      if (age < timing.staleMs) {
        refreshInBackground(ctx, network);
        return json(200, cached.body);
      }
      // No copy, or one minutes old: wait a little for a fresh read rather than show old numbers. The
      // read is handed to waitUntil at once: a visitor who leaves must not cancel it, and if we stop
      // waiting it goes on, its answer there for the next visitor. While a read that started less than
      // a minute ago (in any isolate) has left no answer, none starts: the old copy, or 503.
      const work = refresh(network);
      ctx.waitUntil(work.catch(() => {}));
      let timer;
      const outcome = await Promise.race([
        work.catch((error) => { readFailed(network.name, error); return null; }),
        new Promise((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), timing.waitMs); }),
      ]);
      clearTimeout(timer);
      if (outcome && outcome !== TIMED_OUT) return json(200, outcome);
      if (cached) return json(200, cached.body);
      return json(503, { error: 'chain_unavailable' });
    },
  };
}
