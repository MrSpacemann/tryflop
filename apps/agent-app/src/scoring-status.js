// GET /status.json: has Flop's testnet started scoring? Reads Flop's official status page, its testnet page
// and the testnet chain (finalized block, runtime), decides with src/scoring-core.js, and keeps the answer
// for 10 minutes (1 minute when the official page did not answer), so Flop's sites and node are asked a few times an
// hour at most. Shared by the Node server (server.mjs) and Cloudflare (functions/status.json.js).
//
// The answer's shape is a contract with every agent that reads it; change it only together with them:
//   { network: "testnet", scoring: "not-started"|"announced"|"on"|"unknown", activationBlock: number|null,
//     finalizedBlock: number|null, runtime: number|null, sources: [{ url, checkedAt, excerpt }], checkedAt }
// "unknown" means a source could not be read or its wording changed; readers treat it as "not-started".
import { readBodyLimited } from './body-limit.js';
import { rpcBatch } from './chain-http.js';
import { NETWORKS } from './config.js';
import { SECURITY_HEADERS } from './headers.js';
import { ANNOUNCEMENT, decideScoring, readOfficialPage, readTestnetPage, readingExcerpt } from './scoring-core.js';

/** Flop's own pages, and nothing else: a third-party site never decides. */
export const STATUS_PAGES = Object.freeze({
  official: 'https://flop.finance/official/',
  testnet: 'https://flop.finance/testnet/',
});

/**
 * freshMs: how long an answer is kept when the official page answered; failedMs: when it did not (so
 * a recovery shows within a minute). timeoutMs: per request, body included. maxBytes: a page larger than
 * this is not read (the official page is ~14 KB, the testnet page ~44 KB on 27 Nov 2026).
 */
/** @type {Readonly<{ freshMs: number, failedMs: number, timeoutMs: number, maxBytes: number }>} */
export const STATUS_TIMING = Object.freeze({ freshMs: 10 * 60_000, failedMs: 60_000, timeoutMs: 10_000, maxBytes: 1_000_000 });

/** An error in one line, with the cause Node's fetch hides behind "fetch failed" (ENOTFOUND, ECONNRESET…). @param {any} err */
const why = (err) => `${err?.message ?? err}${err?.cause ? ` (${err.cause.code ?? err.cause.message ?? err.cause})` : ''}`;

/** How long readers may keep an answer themselves. */
const CLIENT_MAX_AGE_S = 60;

/**
 * `work(signal)`, given up after `ms` (the signal aborts the fetch and its body read).
 * @template T @param {(signal: AbortSignal) => Promise<T>} work @param {number} ms @param {string} what
 * @returns {Promise<T>}
 */
async function withTimeout(work, ms, what) {
  const abort = new AbortController();
  // Not unref'd: a caller waiting on this must not see Node exit under it (the timer is cleared at the end).
  const timer = setTimeout(() => abort.abort(new Error(`${what} did not answer within ${ms} ms`)), ms);
  try {
    return await Promise.race([
      work(abort.signal),
      new Promise((_resolve, reject) => { abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true }); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One of Flop's pages as HTML, or why not. A redirect counts as no answer: the page moved, and following it
 * could leave Flop's site.
 * @param {string} url @param {typeof fetch} fetchImpl @param {typeof STATUS_TIMING} timing
 * @returns {Promise<{ ok: true, html: string } | { ok: false, reason: string }>}
 */
export async function fetchPage(url, fetchImpl, timing) {
  try {
    return await withTimeout(async (signal) => {
      const res = await fetchImpl(url, { redirect: 'manual', signal, headers: { accept: 'text/html', 'user-agent': 'tryflop-status/1 (+https://tryflop.com/status.json)' } });
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => {});
        return { ok: false, reason: `HTTP ${res.status}` };
      }
      const type = res.headers.get('content-type') ?? '';
      if (!/^text\/html\b/i.test(type)) {
        await res.body?.cancel().catch(() => {});
        return { ok: false, reason: `not an HTML page (${type || 'no content-type'})` };
      }
      let bytes;
      try {
        bytes = await readBodyLimited(/** @type {Request} */ (/** @type {unknown} */ (res)), timing.maxBytes);
      } catch (error) {
        if (error?.status === 413) return { ok: false, reason: `larger than ${timing.maxBytes} bytes` };
        throw error;
      }
      return { ok: true, html: new TextDecoder().decode(bytes) };
    }, timing.timeoutMs, url);
  } catch (error) {
    return { ok: false, reason: why(error) };
  }
}

/**
 * The chain's finalized block and the runtime it runs. Two requests (the header needs the finalized hash);
 * both check the genesis, so another chain behind the address is an error, never a number.
 * @param {{ rpcHttp: string, genesis: string }} network @param {typeof fetch} fetchImpl @param {number} timeoutMs
 * @returns {Promise<import('./scoring-core.js').ChainReading>}
 */
export async function readChain(network, fetchImpl, timeoutMs) {
  try {
    const [head] = await rpcBatch(network, [['chain_getFinalizedHead', []]], fetchImpl, timeoutMs);
    if (typeof head !== 'string' || !/^0x[0-9a-f]{64}$/i.test(head)) throw new Error('chain_getFinalizedHead answered no block hash');
    const [header, version] = await rpcBatch(network, [['chain_getHeader', [head]], ['state_getRuntimeVersion', [head]]], fetchImpl, timeoutMs);
    // Null: this request reached a node that does not have that block yet (the address fronts several nodes).
    if (!header || typeof header.number !== 'string' || !/^0x[0-9a-f]{1,13}$/i.test(header.number)) throw new Error('chain_getHeader answered no block number for the finalized head');
    const finalizedBlock = Number(header.number);
    const runtime = version?.specVersion;
    if (!Number.isSafeInteger(finalizedBlock) || !Number.isSafeInteger(runtime)) throw new Error('unexpected block number or runtime version');
    return { ok: true, finalizedBlock, runtime };
  } catch (error) {
    return { ok: false, reason: why(error) };
  }
}

/**
 * @typedef {{ url: string, checkedAt: string, excerpt: string }} Source
 * @typedef {{ network: 'testnet', scoring: import('./scoring-core.js').Scoring, activationBlock: number|null,
 *   finalizedBlock: number|null, runtime: number|null, sources: Source[], checkedAt: string }} StatusBody
 */

/**
 * Read every source once and decide.
 * @param {{ fetchImpl?: typeof fetch, network?: import('./config.js').NetworkConfig, now?: () => number, timing?: Partial<typeof STATUS_TIMING>, announcement?: Readonly<import('./scoring-core.js').Announcement>|null }} [o]
 * @returns {Promise<{ body: StatusBody, complete: boolean }>}  complete: the official page answered
 */
export async function readScoringStatus({ fetchImpl = fetch, network = NETWORKS.testnet, now = Date.now, timing = {}, announcement = ANNOUNCEMENT } = {}) {
  const t = { ...STATUS_TIMING, ...timing };
  const at = () => new Date(now()).toISOString();
  const page = (url) => fetchPage(url, fetchImpl, t).then((answer) => ({ answer, checkedAt: at() }));
  const [official, testnet, chain] = await Promise.all([
    page(STATUS_PAGES.official),
    page(STATUS_PAGES.testnet),
    readChain(network, fetchImpl, t.timeoutMs).then((reading) => ({ reading, checkedAt: at() })),
  ]);
  /** @param {{ ok: true, html: string } | { ok: false, reason: string }} a @param {(html: string) => import('./scoring-core.js').PageReading} read */
  const reading = (a, read) => (a.ok ? read(a.html) : /** @type {import('./scoring-core.js').PageReading} */ ({ kind: 'unreachable', reason: 'reason' in a ? a.reason : '' }));
  const officialReading = reading(official.answer, readOfficialPage);
  const testnetReading = reading(testnet.answer, readTestnetPage);
  const { scoring, activationBlock } = decideScoring({ official: officialReading, testnet: testnetReading, chain: chain.reading }, announcement);
  const c = chain.reading;
  return {
    // Kept 10 minutes once the official page answered (it decides); a minute only while it does not, so a
    // testnet page or node that keeps failing does not make every copy re-read everything each minute.
    complete: official.answer.ok,
    body: {
      network: /** @type {'testnet'} */ (network.name),
      scoring,
      activationBlock,
      finalizedBlock: 'finalizedBlock' in c ? c.finalizedBlock : null,
      runtime: 'runtime' in c ? c.runtime : null,
      sources: [
        { url: STATUS_PAGES.official, checkedAt: official.checkedAt, excerpt: readingExcerpt(officialReading) },
        { url: STATUS_PAGES.testnet, checkedAt: testnet.checkedAt, excerpt: readingExcerpt(testnetReading) },
        { url: network.rpcHttp, checkedAt: chain.checkedAt, excerpt: 'finalizedBlock' in c ? `finalized block ${c.finalizedBlock}, runtime ${c.runtime}` : `unreachable: ${'reason' in c ? c.reason : ''}` },
      ],
      checkedAt: at(),
    },
  };
}

/**
 * Where the last answer is kept between requests.
 * @typedef {{ get: () => Promise<StatusBody|null>, put: (body: StatusBody, ttlMs: number) => Promise<void> }} StatusCache
 */

/** In memory (the Node server; on Cloudflare, one isolate's copy in front of the Cache API). @param {() => number} [now] @returns {StatusCache} */
export function memoryStatusCache(now = Date.now) {
  /** @type {{ body: StatusBody, until: number } | null} */
  let kept = null;
  return {
    get: async () => (kept && now() < kept.until ? kept.body : null),
    put: async (body, ttlMs) => { kept = { body, until: now() + ttlMs }; },
  };
}

const json = (status, body, cacheControl) => new Response(JSON.stringify(body), {
  status,
  headers: { ...SECURITY_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': cacheControl },
});

/**
 * An answer for a request that arrives while another request of this server copy is reading the sources
 * and nothing was kept yet: "unknown" (which readers treat as not started), never a guess.
 * @param {import('./config.js').NetworkConfig} network @param {string} iso
 * @returns {StatusBody}
 */
function notReadYet(network, iso) {
  const excerpt = 'not read yet: another request is reading it now; ask again in a minute';
  return {
    network: /** @type {'testnet'} */ (network.name), scoring: 'unknown', activationBlock: null, finalizedBlock: null, runtime: null,
    sources: [STATUS_PAGES.official, STATUS_PAGES.testnet, network.rpcHttp].map((url) => ({ url, checkedAt: iso, excerpt })),
    checkedAt: iso,
  };
}

/**
 * The /status.json handler. One read of the sources at a time per server copy (Cloudflare isolate): a
 * request that finds the kept answer expired while another request is reading gets the last answer (or,
 * before the first, "unknown"), so a burst of requests never becomes a burst of requests to Flop. Only a
 * time is shared between requests, never a promise (on Cloudflare a promise begun for one request must not
 * be awaited by another).
 * @param {{ cache: StatusCache, fetchImpl?: typeof fetch, network?: import('./config.js').NetworkConfig, now?: () => number,
 *   timing?: Partial<typeof STATUS_TIMING>, log?: (message: string, error?: unknown) => void,
 *   announcement?: Readonly<import('./scoring-core.js').Announcement>|null }} deps
 * @returns {(request: Request) => Promise<Response>}
 */
export function createStatusEndpoint({ cache, fetchImpl = fetch, network = NETWORKS.testnet, now = Date.now, timing = {}, log = console.error, announcement = ANNOUNCEMENT }) {
  const t = { ...STATUS_TIMING, ...timing };
  /** When this copy's running read started (null: none). A read lasts at most two timeouts (pages and node in parallel, node twice). */
  let readingSince = null;
  /** @type {StatusBody|null} the last answer this copy read or found, kept past its expiry for the case above */
  let last = null;
  const reading = () => readingSince !== null && now() - readingSince < 2 * t.timeoutMs + 5_000;
  return async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return json(405, { error: 'method_not_allowed' }, 'no-store');
    let body = null;
    try { body = await cache.get(); } catch (error) { log('status.json: reading the kept answer failed', error); }
    let cacheControl = `public, max-age=${CLIENT_MAX_AGE_S}`;
    if (body) {
      last = body;
    } else if (reading()) {
      body = last ?? notReadYet(network, new Date(now()).toISOString());
      cacheControl = 'no-store';
    } else {
      const started = now();
      readingSince = started;
      try {
        const fresh = await readScoringStatus({ fetchImpl, network, now, timing: t, announcement });
        body = fresh.body;
        last = body;
        try { await cache.put(body, fresh.complete ? t.freshMs : t.failedMs); } catch (error) { log('status.json: keeping the answer failed', error); }
      } finally {
        if (readingSince === started) readingSince = null;
      }
    }
    const response = json(200, body, cacheControl);
    return request.method === 'HEAD' ? new Response(null, { status: 200, headers: response.headers }) : response;
  };
}
