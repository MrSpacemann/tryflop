// Has Flop's testnet scoring started? (SPEC.md "tryflop daily", SCORING.) Try Flop's site publishes what it found
// (https://tryflop.com/status.json: { network, scoring: "not-started"|"announced"|"on"|"unknown", activationBlock,
// finalizedBlock, runtime, sources: [{ url, checkedAt, excerpt }], checkedAt }; live since 27 Nov 2026, captured in
// test/fixtures/status/), and this computer checks the one fact that matters on the chain itself: is
// our own finalized head at or past the announced activation block? Anything unreadable, malformed or unconfirmed
// counts as not started, the cheaper mode. Node built-ins only (fetch): no third-party code.

export const STATUS_URL = 'https://tryflop.com/status.json';
const STATES = new Set(['not-started', 'announced', 'on', 'unknown']);
const MAX_BYTES = 65_536;

/**
 * @typedef {{ scoring: 'not-started'|'announced'|'on'|'unknown', activationBlock: number | null, finalizedBlock: number | null,
 *   sources: string[], checkedAt: string }} ScoringStatus  sources: the pages it read (their URLs only)
 * @typedef {{ mode: 'ON'|'NOT_STARTED', state: 'not-started'|'announced'|'on'|'unknown', activationBlock: number | null,
 *   why: string }} ScoringMode
 */

/** @param {unknown} n */
const blockNumber = (n) => (Number.isSafeInteger(n) && /** @type {number} */ (n) > 0 ? /** @type {number} */ (n) : null);

/**
 * The status file as published, every field checked; null for anything else (fail toward "not started").
 * @param {unknown} json @returns {ScoringStatus | null}
 */
export function parseScoringStatus(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const j = /** @type {any} */ (json);
  if (!STATES.has(j.scoring)) return null;
  if (j.activationBlock !== null && j.activationBlock !== undefined && blockNumber(j.activationBlock) === null) return null;
  const sources = (Array.isArray(j.sources) ? j.sources : []).map((s) => (typeof s === 'string' ? s : s?.url))
    .filter((s) => typeof s === 'string' && /^https:\/\/[^\s]{1,300}$/.test(s)).slice(0, 10);
  const checkedAt = typeof j.checkedAt === 'string' && !Number.isNaN(Date.parse(j.checkedAt)) ? j.checkedAt.slice(0, 40) : '';
  return { scoring: j.scoring, activationBlock: blockNumber(j.activationBlock), finalizedBlock: blockNumber(j.finalizedBlock), sources, checkedAt };
}

/**
 * The daily run's mode. ON only when the site says scoring is on (or announced), names an activation block, and OUR
 * finalized head has reached it: a wrong or stale site can at most keep the cheaper mode, never start spending early
 * on a block that has not come.
 * @param {ScoringStatus | null} status @param {bigint | number | null} ourFinalized  null when the chain could not be read
 * @returns {ScoringMode}
 */
export function scoringMode(status, ourFinalized) {
  if (!status) return { mode: 'NOT_STARTED', state: 'unknown', activationBlock: null, why: 'Try Flop\'s scoring status could not be read; treated as not started.' };
  const { scoring, activationBlock } = status;
  if (scoring === 'not-started') return { mode: 'NOT_STARTED', state: scoring, activationBlock, why: 'Flop has not announced when testnet activity starts to count.' };
  if (scoring === 'unknown') return { mode: 'NOT_STARTED', state: 'unknown', activationBlock, why: 'Try Flop could not read Flop\'s status pages just now; treated as not started.' };
  if (activationBlock === null) return { mode: 'NOT_STARTED', state: scoring, activationBlock, why: 'Flop\'s start block is not known yet, so it cannot be checked on the chain.' };
  if (ourFinalized === null || ourFinalized === undefined) return { mode: 'NOT_STARTED', state: scoring, activationBlock, why: 'Flop\'s chain could not be read to check the start block.' };
  if (BigInt(ourFinalized) < BigInt(activationBlock)) {
    return { mode: 'NOT_STARTED', state: 'announced', activationBlock, why: `Flop announced scoring from block ${activationBlock}; the chain is at ${ourFinalized}.` };
  }
  return { mode: 'ON', state: 'on', activationBlock, why: `Flop's scoring started at block ${activationBlock} (checked on the chain).` };
}

/**
 * Read the status file (≤ 10 s, ≤ 64 KB, no redirects). Throws on any failure; the caller treats that as unknown.
 * @param {string} [url] @param {typeof fetch} [fetchImpl] @returns {Promise<unknown>}
 */
export async function fetchScoringStatus(url = STATUS_URL, fetchImpl = fetch) {
  const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json' } });
  if (response.status !== 200) throw new Error(`${url} answered HTTP ${response.status}`);
  const text = await response.text();
  if (text.length > MAX_BYTES) throw new Error(`${url} is too large`);
  return JSON.parse(text);
}
