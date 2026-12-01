// The home page's status pill reads the default network's latest block straight from its HTTPS RPC (never
// through this site's own API, whose every call is a billed function call). It asks only while it is
// active (the hero seen, the tab visible), every 8 s; on a failure it waits 8, 16, 32, then 60 s. The
// highest block seen wins, because the RPC address fronts more than one node and one may lag behind. The
// number counts as fresh for 30 s after the last good answer; the pill shows it only while it is.

export const ASK_EVERY_MS = 8000;
export const TIMEOUT_MS = 6000;
export const FRESH_MS = 30000;
export const BACKOFF_MS = Object.freeze([8000, 16000, 32000, 60000]);

/**
 * A block number from a chain_getHeader answer, or null when the answer is not one.
 * @param {unknown} json
 * @returns {number | null}
 */
export function parseHead(json) {
  const number = /** @type {any} */ (json)?.result?.number;
  if (typeof number !== 'string' || !/^0x[0-9a-f]+$/i.test(number)) return null;
  const n = Number.parseInt(number.slice(2), 16);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * @typedef {{ block: number | null, fresh: boolean }} HeadView
 * @param {{ url: string, fetchImpl: typeof fetch, setTimer: (fn: () => void, ms: number) => any, clearTimer: (id: any) => void,
 *   now: () => number, onChange: (view: HeadView, change: { newer: boolean }) => void }} deps
 */
export function createChainHead({ url, fetchImpl, setTimer, clearTimer, now, onChange }) {
  let active = false;
  /** @type {number | null} */
  let block = null;
  /** @type {number | null} */
  let lastGoodAt = null;
  let failures = 0;
  /** Each request carries the generation it was sent in; turning off starts a new one, so late answers are dropped. */
  let generation = 0;
  /** @type {AbortController | null} */
  let inFlight = null;
  /** @type {any} */
  let askTimer = null;
  /** @type {any} */
  let staleTimer = null;

  const view = () => ({ block, fresh: lastGoodAt !== null && now() - lastGoodAt < FRESH_MS });
  const stop = (/** @type {any} */ id) => { if (id !== null) clearTimer(id); return null; };

  const scheduleAsk = (/** @type {number} */ ms) => {
    askTimer = stop(askTimer);
    askTimer = setTimer(() => { askTimer = null; ask(); }, ms);
  };
  const scheduleStale = () => {
    staleTimer = stop(staleTimer);
    if (lastGoodAt === null) return;
    staleTimer = setTimer(() => {
      staleTimer = null;
      if (active && !view().fresh) onChange(view(), { newer: false });
    }, Math.max(0, lastGoodAt + FRESH_MS - now()));
  };

  const ask = () => {
    const mine = generation;
    const controller = new AbortController();
    inFlight = controller;
    const timeout = setTimer(() => controller.abort(), TIMEOUT_MS);
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'chain_getHeader', params: [] });
    fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const n = parseHead(await res.json());
        if (n === null) throw new Error('not a block header');
        return n;
      })
      .then((n) => {
        if (mine !== generation) return;
        const newer = block === null || n > block;
        block = block === null ? n : Math.max(block, n);
        lastGoodAt = now();
        failures = 0;
        onChange(view(), { newer });
        scheduleStale();
        scheduleAsk(ASK_EVERY_MS);
      }, () => {
        if (mine !== generation) return;
        failures += 1;
        scheduleAsk(BACKOFF_MS[Math.min(failures, BACKOFF_MS.length) - 1]);
      })
      .finally(() => {
        clearTimer(timeout);
        if (inFlight === controller) inFlight = null;
      });
  };

  return {
    /** @param {boolean} on */
    setActive(on) {
      if (on === active) return;
      active = on;
      if (!on) {
        generation += 1;
        inFlight?.abort();
        inFlight = null;
        askTimer = stop(askTimer);
        staleTimer = stop(staleTimer);
        return;
      }
      if (lastGoodAt !== null && !view().fresh) onChange(view(), { newer: false });
      scheduleStale();
      const since = lastGoodAt === null ? Infinity : now() - lastGoodAt;
      if (since >= ASK_EVERY_MS) ask();
      else scheduleAsk(ASK_EVERY_MS - since);
    },
    view,
  };
}
