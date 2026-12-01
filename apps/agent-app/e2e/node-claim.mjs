// Testnet's agent claim sent from Node (`drive.mjs live testnet --claim-from-node`), in its own file so the
// decisions it takes on each faucet answer — send the same body again, keep watching the chain, or stop — run in
// unit tests against a stand-in faucet and chain (test/node-claim.test.js). Nothing here reads a key from disk:
// the caller passes the keypair it made in memory.
import { u8aToHex, u8aWrapBytes } from '@polkadot/util';

/**
 * The faucet's own words that it has no room for any claim right now (its whole rolling 24 h cap, not this
 * client or wallet), so nothing was reserved: ask again at its retry time. `faucet_busy` is the 503 seen on 27–28
 * Nov 2026; `daily_cap_reached` is its /limits status for a spent cap (28 Nov), its claim answer not yet seen.
 */
export const FAUCET_FULL = new Set(['faucet_busy', 'daily_cap_reached']);

/** Longest the faucet's Retry-After may hold the next send back (a lie must not stall the run), and the shortest
 * (a Retry-After of 1 s must not make a run hammer the faucet). */
const MAX_RETRY_MS = 300_000;
const MIN_RETRY_MS = 30_000;
/** Once a send may have queued the grant, the chain is watched at least this long after the FIRST such send, past
 * `waitMs` if need be: giving up strands a queued grant in a wallet whose words die with the process (26 Nov 2026,
 * run 2). A queued grant took 13 minutes then; with the cap spent (28 Nov) it waits until the cap frees room. Later
 * re-sends never move it, and nothing is re-sent after `waitMs`: a faucet failing for hours (503 low_balance all of
 * 26 Nov) must not hold the run open for ever. */
export const QUEUED_WATCH_MS = 3 * 3600_000;
/** After only FAUCET_FULL answers ("nothing was reserved"), a refusal is trusted only after this long a look at the
 * chain, in case one of those sends was queued after all. */
export const FULL_REFUSAL_WATCH_MS = 15 * 60_000;

/**
 * Testnet's agent claim sent from Node rather than from the page, until its grant is on chain: the same
 * request the app's SDK sends (claimTestnetAgentFunds: GET /chain must be this network, then POST
 * {address, nonce, signature} to /v1/testnet/agent-claims), signed exactly as src/flop.js claimSignedGrant
 * signs it (sr25519 over the <Bytes>-wrapped text "flop-faucet-agent/v1|<genesis>|<address>|<nonce>"). Node
 * sees the faucet's own answers, which a page cannot when the faucet's CORS fails (26 Nov 2026: its preflight
 * answered 404). The claim is signed ONCE. When the faucet says to retry later (26 Nov 2026, after holding the
 * request 120 s: 503 "grant_pending", "Grant queued while signing is held; retry the original request later")
 * or its answer is lost, the identical body is sent again — the faucet's and the SDK's rule ("repeat the same
 * address, nonce and signature, never a new one"), which cannot grant twice — while the chain is watched.
 * A `faucet_busy` (28 Nov 2026, HTTP 503: "The faucet has more grants queued than it can send within this
 * request's wait; nothing was reserved. Retry later", while its rolling 24 h cap was spent) or another FAUCET_FULL
 * answer reserved nothing, so the body is sent again at the retry time without counting as a grant that may be on
 * its way: a refusal after it (another client on this internet address got the day's grant meanwhile) ends the
 * wait instead of holding it open (after a 15-minute look at the chain). Nothing is signed or sent until the
 * faucet's /limits says it is open (Flop's own steps); that wait counts against `waitMs` too. But once any send may
 * have queued the grant (accepted, a 5xx other than FAUCET_FULL, or no answer), the chain is watched until
 * QUEUED_WATCH_MS after the first such send, however little of `waitMs` is left; re-sends stop at `waitMs`.
 * @param {{ name: string, faucet: string, genesis: string }} net
 * @param {{ address: string, sign: (message: Uint8Array) => Uint8Array }} pair
 * @param {number} waitMs  how long to wait for the faucet to open and take the claim, and to send it again (a
 *   possibly queued grant is watched longer: until QUEUED_WATCH_MS after the first send that may have queued it)
 * @param {{ fetch?: typeof fetch, now?: () => number, sleep?: (ms: number) => Promise<void>, log: (...a: any[]) => void,
 *   waitFree: (address: string, ms: number) => Promise<bigint|null>, freeRetrying: (address: string) => Promise<bigint> }} io
 *   `waitFree`: watch the chain until the address holds FLOP or `ms` pass, returning the last read (null if it
 *   failed); `freeRetrying`: one read, asked again while the node refuses (throws when it never answers).
 * @returns {Promise<bigint|null>} the wallet's balance once the grant landed; 0n if a read at the end shows none
 *   (the log says whether anything may have been queued); -1n if the faucet refused the claim itself (a bad signature or body) before anything could be queued;
 *   -3n if it refused for a limit or cooldown (HTTP 429: nothing about this app); -2n if nothing was sent (the
 *   faucet's /chain could not be read, or /limits never said open); null if no read at the deadline succeeded
 */
export async function nodeSignedClaimUntilGranted(net, pair, waitMs, io) {
  const request = io.fetch ?? fetch;
  const now = io.now ?? Date.now;
  const sleep = io.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const { log, waitFree, freeRetrying } = io;
  let chain;
  try {
    const response = await request(`${net.faucet}/chain`, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    chain = await response.json();
  } catch (error) {
    log(`the faucet's /chain could not be read (${String(/** @type {any} */ (error)?.message ?? error).slice(0, 120)}); no claim sent`);
    return -2n;
  }
  if (chain.network !== net.name || String(chain.genesisHash).toLowerCase() !== net.genesis) throw new Error(`the faucet serves ${JSON.stringify(chain).slice(0, 160)}, not ${net.name}`);
  const deadline = now() + waitMs;
  // Flop's own steps (flop.network/llms.txt, "Get Testnet FLOP"): sign only once /limits says the faucet is open.
  // While its rolling 24 h cap is spent (28 Nov 2026: `daily_cap_reached` for hours) a claim can only be turned away.
  for (let lastSaid = ''; ;) {
    let said = 'unreadable';
    try {
      const response = await request(`${net.faucet}/limits`, { signal: AbortSignal.timeout(30_000) });
      if (response.ok) said = String((await response.json())?.faucet?.status ?? 'no status');
    } catch { /* unreadable: look again */ }
    if (said === 'open') break;
    if (now() >= deadline) { log(`the faucet's /limits never said open (last: ${said}); no claim sent`); return -2n; }
    if (said !== lastSaid) log(`the faucet's /limits says ${said}: the claim waits until it is open`);
    lastSaid = said;
    await sleep(60_000);
  }
  const nonce = String(now());
  const text = ['flop-faucet-agent/v1', net.genesis, pair.address, nonce].join('|');
  const body = JSON.stringify({ address: pair.address, nonce, signature: u8aToHex(pair.sign(u8aWrapBytes(new TextEncoder().encode(text)))) });
  /** Whether an earlier send may have queued the grant (accepted, queued, or no answer seen). */
  let mayBeQueued = false;
  /** Watch the chain at least until then, whatever `waitMs` says: set once, by the first send that may have queued. */
  let watchUntil = 0;
  /** Whether the faucet has said it has no room (FAUCET_FULL) to an earlier send. */
  let sawFull = false;
  const maybeQueued = () => { if (!mayBeQueued) watchUntil = now() + QUEUED_WATCH_MS; mayBeQueued = true; };
  const end = () => Math.max(deadline, watchUntil);
  /** Whether to send again at the faucet's retry time: only while its answer leaves the outcome open. */
  let sending = true;
  for (let sent = 1; ; sent += 1) {
    let retryAfterMs = 60_000;
    // The first send always goes once /limits said open (it may have said so a minute past the deadline: review R2).
    if (sending && sent > 1 && now() >= deadline) {
      sending = false; // the claim's time is over: only the chain is watched now, while a grant may be queued
      if (mayBeQueued) log('the claim wait is over: nothing more is sent; watching the chain for a grant that may be queued');
    }
    if (sending) {
      const started = now();
      try {
        const response = await request(`${net.faucet}/v1/testnet/agent-claims`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body, redirect: 'error', signal: AbortSignal.timeout(180_000),
        });
        const answer = await response.text();
        log(`faucet answer to claim send ${sent} (same nonce): HTTP ${response.status} after ${now() - started} ms: ${answer.slice(0, 300)}`);
        let reason = null;
        try { reason = JSON.parse(answer)?.reason ?? null; } catch { /* not JSON */ }
        const after = Number(response.headers.get('retry-after'));
        if (Number.isFinite(after) && after > 0) retryAfterMs = Math.min(Math.max(after * 1000, MIN_RETRY_MS), MAX_RETRY_MS);
        if (response.ok) {
          maybeQueued();
          sending = false; // accepted: nothing to repeat, the chain decides
        } else if (FAUCET_FULL.has(reason)) {
          // No room at the faucet for anyone: nothing reserved, so the same body goes again at its retry time.
          sawFull = true;
        } else if (response.status >= 400 && response.status < 500 && response.status !== 408) {
          // The faucet's own refusal (bad signature, a cooldown, a limit). Before anything may have been queued,
          // that ends it (one look at the chain first). After a queued send, a re-send can be refused BECAUSE of
          // that grant (26 Nov: 429 ip_cooldown six minutes after a queued one), so only the sending stops.
          if (!mayBeQueued) {
            // One look at the chain, or a longer one if an earlier send got a "no room" answer it took on trust.
            const free = await waitFree(pair.address, sawFull ? FULL_REFUSAL_WATCH_MS : 0);
            return free !== null && free > 0n ? free : response.status === 429 ? -3n : -1n;
          }
          sending = false;
        } else {
          // 5xx, or 408 (unknown to the SDK too, faucet.js postFunding): queued or lost, so ask again later.
          maybeQueued();
        }
      } catch (error) {
        maybeQueued();
        log(`claim send ${sent} (same nonce): no answer after ${now() - started} ms (${String(/** @type {any} */ (error)?.cause?.code ?? /** @type {any} */ (error)?.name ?? error)})`);
      }
    }
    // The chain decides. Watch it until the faucet's retry time (then send the same body again), or, once
    // there is nothing left to send, until the end (the deadline, or later while a grant may be queued).
    const remaining = Math.max(0, end() - now());
    const free = await waitFree(pair.address, sending ? Math.min(retryAfterMs, remaining) : remaining);
    if (free !== null && free > 0n) return free;
    if (now() >= end()) {
      log(mayBeQueued ? 'a send may have queued the grant, but it never reached the chain in the watch' : 'no send was taken by the faucet (it only said it had no room)');
      if (free !== null) return free; // the last read, just now
      // The last read failed: ask once more, with retries, before saying anything.
      try {
        return await freeRetrying(pair.address);
      } catch {
        return null;
      }
    }
  }
}
