// `flop-mcp claim` (SPEC.md, the claim diagram). On a network whose faucet grants a claim signed by the receiving
// key (testnet's agent lane), the connector's own key claims FLOP for itself, keeps 0.5 FLOP for its network fees and
// passes the rest to the owner's wallet: a brand-new owner wallet holds nothing, not even the fee to grant a limit.
// SDK-free: cli.js wires src/flop-node.js in as `chain` and `faucet`, so tests drive every edge with stand-ins.
// Rules: never a second claim inside the faucet's 24 h, never re-send anything, judge a grant and a transfer from the
// chain only, and record each request in claim.json (flushed) BEFORE it is sent.
import { readFileSync } from 'node:fs';
import { decodeAddress, encodeAddress } from '@polkadot/util-crypto';
import { APP, DIRECT } from './shared/config.js';
import { formatFlop } from './shared/units.js';
import { SS58_PREFIX, writePrivateFile } from './home.js';

export const CLAIM = Object.freeze({
  /** The faucet's window: one grant per key (and, seen on 26 Nov 2026, per internet address) per rolling 24 h. */
  windowMs: APP.quickGrantCooldownMs,
  /** How long one run waits for an unclear claim to show on chain (a queued testnet grant took ~13 min, 26 Nov). */
  grantWaitMs: 20 * 60_000,
  /** How long one run waits for a transfer's era to pass at finality before reading its blocks. */
  eraWaitMs: 5 * 60_000,
  pollMs: 10_000,
  /** A grant counts as arrived when the key's balance rose by this much (the agent app's rule). */
  arrivedPlanck: APP.minUsablePlanck,
  /** Kept on the key for its own network fees: what the owner sends it on devnet. */
  keepPlanck: DIRECT.feeFloatPlanck,
  /** A smaller transfer is not worth its own fee (the agent app's sweep floor). */
  minForwardPlanck: DIRECT.sweepMinPlanck,
});

const CLAIM_STATUSES = new Set(['sending', 'unavailable', 'refused', 'unknown', 'granted']);
const FORWARD_STATUSES = new Set(['prepared', 'unknown', 'landed', 'failed', 'not_landed']);
/** A transfer whose outcome is still open: nothing new is signed until the chain has settled it. */
const OPEN_FORWARD = new Set(['prepared', 'unknown']);
const DIGITS = /^[0-9]+$/;
/** A time this program could have written (a millisecond clock reading): anything else could not be shown as a date. */
const TIME = (/** @type {unknown} */ ms) => Number.isSafeInteger(ms) && /** @type {number} */ (ms) >= Date.UTC(2024, 0, 1) && /** @type {number} */ (ms) <= Date.UTC(2100, 0, 1);
/**
 * Flop's faucet answers 503 `faucet_busy` when its queue is too long: "The faucet has more grants queued than it can
 * send within this request's wait; nothing was reserved. Retry later" (27 Nov 2026 18:31 UTC, 3,000 grants queued). Not
 * an unknown outcome: the faucet says no grant exists (unlike 503 `grant_pending` on 26 Nov, "Grant queued while
 * signing is held", which DID land 13 minutes later), and its per-wallet 24 h cap would refuse a second grant anyway.
 * Recorded as refused, tried again after this long; holding it for 24 h as "unknown" held every busy day's claim.
 */
export const BUSY_RETRY_MS = 30 * 60_000;
/** The faucet's own words that nothing was reserved for a claim. */
const NOTHING_RESERVED = new Set(['faucet_busy']);

/** Longest wait a faucet's Retry-After may set: the SDK takes any string of digits, and a lie would hold claims for ever. */
const MAX_RETRY_SECONDS = 7 * 86_400;

/**
 * @typedef {{ status: 'sending'|'unavailable'|'refused'|'unknown'|'granted', at: number, nonce: string, beforePlanck: string,
 *   httpStatus?: number, reason?: string, message?: string, retryAt?: number, grantedPlanck?: string, grantedAt?: number }} ClaimEntry
 * @typedef {{ status: 'prepared'|'unknown'|'landed'|'failed'|'not_landed', at: number, to: string, amountPlanck: string,
 *   txHash: string, eraBirth: string, eraPeriod: string, block?: string, message?: string }} ForwardEntry
 * @typedef {{ version: 1, claim?: ClaimEntry, forward?: ForwardEntry }} ClaimRecord
 */

export class ClaimRecordError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'ClaimRecordError';
    this.code = 'CLAIM_RECORD';
  }
}

/** A reason code the faucet sent (ip_cooldown); free text never passes as one. */
const REASON_CODE = /^[a-z0-9_.-]{1,48}$/i;

/** @param {any} claim */
function claimWellFormed(claim) {
  return claim && typeof claim === 'object' && CLAIM_STATUSES.has(claim.status) && TIME(claim.at)
    && typeof claim.nonce === 'string' && DIGITS.test(claim.beforePlanck ?? '')
    && (claim.retryAt === undefined || TIME(claim.retryAt)) && (claim.grantedAt === undefined || TIME(claim.grantedAt))
    && (claim.grantedPlanck === undefined || DIGITS.test(claim.grantedPlanck))
    // status shows these to Claude: the reason as a code only, the HTTP status as a status number (claim.js records nothing
    // else there; an edited file must not put free text in front of Claude)
    && (claim.reason === undefined || (typeof claim.reason === 'string' && REASON_CODE.test(claim.reason)))
    && (claim.httpStatus === undefined || HTTP_STATUS(claim.httpStatus));
}

/** An HTTP status as a server can send one. @param {unknown} status */
const HTTP_STATUS = (status) => Number.isInteger(status) && /** @type {number} */ (status) >= 100 && /** @type {number} */ (status) <= 599;

/** A Flop address in the one form the connector writes (the owner as init saved it). @param {unknown} address */
function ss58(address) {
  try {
    return typeof address === 'string' && encodeAddress(decodeAddress(address), SS58_PREFIX) === address;
  } catch {
    return false;
  }
}

/** @param {any} forward */
function forwardWellFormed(forward) {
  return forward && typeof forward === 'object' && FORWARD_STATUSES.has(forward.status) && TIME(forward.at)
    && ss58(forward.to) && /^0x[0-9a-f]{64}$/.test(forward.txHash ?? '')
    && [forward.amountPlanck, forward.eraBirth, forward.eraPeriod].every((v) => DIGITS.test(v ?? ''))
    && (forward.block === undefined || DIGITS.test(forward.block));
}

/**
 * claim.json: the last claim and the last transfer to the owner. A missing file is a record with neither; a damaged
 * one stops the run (fail closed): reading it as "never claimed" could send a second claim, or a second transfer
 * while one is still open.
 * @param {string} file @returns {ClaimRecord}
 */
export function readClaimRecord(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (/** @type {any} */ (error).code === 'ENOENT') return { version: 1 };
    throw error;
  }
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    record = undefined;
  }
  if (!record || typeof record !== 'object' || record.version !== 1
    || (record.claim !== undefined && !claimWellFormed(record.claim))
    || (record.forward !== undefined && !forwardWellFormed(record.forward))) {
    throw new ClaimRecordError(`${file} is damaged. It records this key's last faucet claim and transfer; check them on Flop's explorer, then delete the file to start over.`);
  }
  return record;
}

/** @param {string} file @param {ClaimRecord} record */
const writeClaimRecord = (file, record) => writePrivateFile(file, `${JSON.stringify(record, null, 2)}\n`);

/** A time as people read it here: "2026-11-27 19:31 UTC". @param {number} ms */
/**
 * A claim record as the decision reads it: one recorded "unknown" although the faucet said nothing was reserved
 * (written before BUSY_RETRY_MS existed) is the refusal it was, retried 30 minutes later. Everything that works out when
 * the faucet can be asked next uses this same reading (proof run, 28 Nov 03:45 UTC: the daily run saved +24 h from the
 * raw record while the decision had already asked the faucet again).
 * @template {{ status: string, at: number, reason?: string } | undefined} T @param {T} claim @returns {T}
 */
export function decidedClaim(claim) {
  return claim && claim.status === 'unknown' && NOTHING_RESERVED.has(claim.reason ?? '')
    ? /** @type {T} */ ({ ...claim, status: 'refused', retryAt: claim.at + BUSY_RETRY_MS })
    : claim;
}

/**
 * When the faucet may be asked next for this claim record (read the way the decision reads it, decidedClaim): a refusal's
 * retry time; at once for a claim that never reached the faucet; otherwise 24 h after the claim (a grant, or a claim
 * still unknown: it is never re-sent). Undefined with no record.
 * @param {{ status: string, at: number, retryAt?: number, reason?: string } | undefined} claim @returns {number | undefined}
 */
export function nextClaimAt(claim) {
  const c = decidedClaim(claim);
  if (!c) return undefined;
  if (c.status === 'refused') return /** @type {any} */ (c).retryAt;
  if (c.status === 'unavailable') return c.at;
  return c.at + CLAIM.windowMs;
}

export const utc = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** Text from outside (the faucet, an RPC node) for a terminal: printable characters only, one line, short. @param {unknown} text */
const clean = (text) => String(text ?? '').replace(/[^\x20-\x7E]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);

/** @param {unknown} error */
const brief = (error) => clean(/** @type {any} */ (error)?.message ?? error);

/** A reason code the faucet sent, or nothing. @param {unknown} reason */
const reasonCode = (reason) => (typeof reason === 'string' && REASON_CODE.test(reason) ? reason : undefined);

/**
 * @typedef {{
 *   freeBalance(address: string): Promise<bigint>,
 *   finalizedNumber(): Promise<bigint>,
 *   findExtrinsic(txHash: string, fromBlock: bigint, toBlock: bigint): Promise<null | { block: bigint, success: boolean }>,
 *   transferFee(to: string, amountPlanck: bigint): Promise<bigint>,
 *   prepareTransfer(to: string, amountPlanck: bigint): Promise<{ txHash: string, eraBirth: bigint, eraPeriod: bigint,
 *     send(): Promise<{ outcome: 'ok'|'failed'|'unknown', txHash?: string, message?: string }> }>,
 *   lock(): Promise<() => Promise<void>>,
 * }} ClaimChain  freeBalance: at the finalized head (Flop: a grant is spendable once it is in a finalized block);
 *   lock: the payer lock (throws code JOURNAL_LOCKED when a Claude session holds it), returning its release
 * @typedef {{ ready(): Promise<{ open: boolean, status: string }>,
 *   claim(nonce: string): Promise<{ status: 'refused'|'unavailable'|'unknown', httpStatus?: number, reason?: string,
 *   retryAfterSeconds?: number, txHash?: string, error?: string }> }} ClaimFaucet
 *   ready: the faucet's /limits (open, and serving the agent claim); claim: what grants-core.js signedClaimOutcome returns
 */

/**
 * Settle a transfer whose outcome is open: once the finalized head is past its era, read every block of the era for
 * its hash (SPEC.md SETTLE_LAST_FORWARD). "open" when the era has not passed within the wait or the chain cannot be read.
 * @param {ForwardEntry} forward @param {{ chain: ClaimChain, clock: { now(): number, sleep(ms: number): Promise<unknown> } }} deps
 * @returns {Promise<{ status: 'landed'|'failed'|'not_landed'|'open', block?: string, message?: string }>}
 */
async function settleForward(forward, { chain, clock }) {
  const birth = BigInt(forward.eraBirth);
  const eraEnd = birth + BigInt(forward.eraPeriod);
  const deadline = clock.now() + CLAIM.eraWaitMs;
  for (;;) {
    let finalized;
    try {
      finalized = await chain.finalizedNumber();
    } catch {
      finalized = undefined; // a failed read never decides; the wait goes on
    }
    if (finalized !== undefined && finalized > eraEnd) break;
    if (clock.now() >= deadline) return { status: 'open' };
    await clock.sleep(CLAIM.pollMs);
  }
  let found;
  try {
    found = await chain.findExtrinsic(forward.txHash, birth, eraEnd);
  } catch (error) {
    return { status: 'open', message: brief(error) };
  }
  if (!found) return { status: 'not_landed' };
  return { status: found.success ? 'landed' : 'failed', block: String(found.block) };
}

/**
 * @typedef {'granted_now'|'granted_earlier'|'held'|'not_arrived'|'refused'|'refused_earlier'|'not_sent'|'unreadable'|'damaged'} ClaimOutcome
 *   what this run's claim step came to: granted_now (seen arriving now), granted_earlier (a grant under 24 h old),
 *   held (an unclear claim under 24 h old: only the balance is read, the claim is never re-sent), not_arrived (an
 *   unclear claim still not on chain after the wait), refused (the faucet refused it now), refused_earlier (its retry
 *   time is still ahead), not_sent (the faucet's /limits did not say open, or the SDK refused before posting),
 *   unreadable (the chain could not be read before claiming), damaged (claim.json could not be read)
 */

/**
 * Run `flop-mcp claim` once (SPEC.md, the claim diagram), or tryflop's claim for its own wallet (`own`: SPEC.md
 * "tryflop daily"): the same CLAIM_DECISION, CLAIMING and WAIT_FOR_GRANT, and no transfer at all, since the wallet that
 * claims is the wallet that pays (never move FLOP between wallets).
 * @param {{ network: { name: string, faucet: string, quickGrant: { flop: number, signed: boolean } }, keyAddress: string,
 *   owner: string, recordFile: string, chain: ClaimChain, faucet: ClaimFaucet, yes: boolean,
 *   clock: { now(): number, sleep(ms: number): Promise<unknown> }, confirm: (question: string) => Promise<boolean>,
 *   say: (line: string) => void, own?: boolean, onResult?: (result: { outcome: ClaimOutcome, claim?: ClaimEntry }) => void }} deps
 *   own: keyAddress is tryflop's wallet (owner is the same address); onResult: told what the claim step came to
 * @returns {Promise<number>} exit code: 0 when the key holds a grant and its FLOP reached the wallet, nothing was left to
 *   send, or the user chose to keep it on the key for now (own: when the wallet holds a grant under 24 h old); 1 otherwise
 */
export async function runClaimFlow({ network, keyAddress, owner, recordFile, chain, faucet, yes, clock, confirm, say, own = false, onResult = () => {} }) {
  if (own && owner !== keyAddress) throw new Error('tryflop claims for its own wallet: the owner must be the wallet');
  const it = own ? 'this wallet' : 'this key';
  const It = own ? 'This wallet' : 'This key';
  /** @type {ClaimRecord} */
  let record;
  try {
    record = readClaimRecord(recordFile);
  } catch (error) {
    say(brief(error));
    onResult({ outcome: 'damaged' });
    return 1;
  }
  const save = () => writeClaimRecord(recordFile, record);
  const describe = (/** @type {ForwardEntry} */ f) => ({
    landed: `It landed in block ${f.block}: ${formatFlop(BigInt(f.amountPlanck))} FLOP reached your wallet ${f.to}.`,
    failed: `It failed on Flop's chain${f.block ? ` (block ${f.block})` : ''}, so nothing moved. Run claim again to send a new one.`,
    not_landed: 'It never reached Flop\'s chain (its window has passed), so nothing moved. Run claim again to send a new one.',
  })[/** @type {'landed'|'failed'|'not_landed'} */ (f.status)];

  // SETTLE_LAST_FORWARD: a transfer an earlier run left open is settled before anything new is signed. (Never on the
  // wallet route: it never sends one.)
  if (!own && record.forward && OPEN_FORWARD.has(record.forward.status)) {
    say(`Checking the transfer to your wallet that an earlier run sent (transaction ${record.forward.txHash})…`);
    const settled = await settleForward(record.forward, { chain, clock });
    if (settled.status === 'open') {
      say('It is still being confirmed on Flop\'s chain. Nothing new was sent; run claim again in a few minutes to finish.');
      return 1;
    }
    record.forward = { ...record.forward, status: settled.status, ...(settled.block ? { block: settled.block } : {}) };
    save();
    say(describe(record.forward));
  }

  // CLAIM_DECISION, then CLAIMING.
  const last = decidedClaim(record.claim);
  const now = clock.now();
  const recent = last !== undefined && now - last.at < CLAIM.windowMs;
  let claimOk = false;
  let wait = false;
  /** @type {ClaimOutcome} */
  let outcome;
  if (recent && last.status === 'granted') {
    claimOk = true;
    outcome = 'granted_earlier';
    say(`${It} already got its ${network.name} FLOP at ${utc(last.grantedAt ?? last.at)}; Flop's faucet gives one claim a day, so the next is possible from ${utc(last.at + CLAIM.windowMs)}.`);
  } else if (recent && (last.status === 'unknown' || last.status === 'sending')) {
    wait = true;
    outcome = 'held';
    say(`The claim sent at ${utc(last.at)} is not confirmed yet. It is never sent again (the faucet would refuse it, or pay twice); checking ${it}'s balance on Flop's chain instead…`);
  } else if (last?.status === 'refused' && last.retryAt !== undefined && now < last.retryAt) {
    outcome = 'refused_earlier';
    say(`Flop's faucet refused the last claim at ${utc(last.at)} (${last.reason ?? `HTTP ${last.httpStatus ?? '?'}`}) and asked to wait until ${utc(last.retryAt)}, so nothing was sent now.`);
  } else {
    const sent = await claimOnce();
    outcome = sent === 'unknown' ? 'held' : sent;
    if (sent === 'unreadable') {
      onResult({ outcome, claim: record.claim });
      return 1;
    }
    wait = sent === 'unknown';
  }

  // WAIT_FOR_GRANT: the chain decides; a failed read never ends the wait early.
  if (wait) {
    const claim = /** @type {ClaimEntry} */ (record.claim);
    const before = BigInt(claim.beforePlanck);
    const deadline = clock.now() + CLAIM.grantWaitMs;
    const started = clock.now();
    let shownMinute = 0;
    let arrived;
    for (;;) {
      try {
        const balance = await chain.freeBalance(keyAddress);
        if (balance - before >= CLAIM.arrivedPlanck) {
          arrived = balance;
          break;
        }
      } catch {
        // the next read decides
      }
      if (clock.now() >= deadline) break;
      await clock.sleep(CLAIM.pollMs);
      const minute = Math.floor((clock.now() - started) / 60_000);
      if (minute > shownMinute) {
        shownMinute = minute;
        say(`  still waiting (${minute} min)…`);
      }
    }
    if (arrived === undefined) {
      say(`The FLOP has not arrived yet. The claim was not sent again; run claim later to check (until ${utc(claim.at + CLAIM.windowMs)} it only reads ${it}'s balance).`);
      onResult({ outcome: 'not_arrived', claim: record.claim });
      return 1;
    }
    record.claim = { ...claim, status: 'granted', grantedPlanck: String(arrived - before), grantedAt: clock.now() };
    save();
    claimOk = true;
    outcome = 'granted_now';
    say(`Granted: Flop's chain shows ${formatFlop(arrived - before)} FLOP more on ${it} (it holds ${formatFlop(arrived)} FLOP).`);
  }
  onResult({ outcome, claim: record.claim });
  // The wallet route ends here: the wallet that claimed is the wallet that pays, so nothing is ever sent on.
  if (own) return claimOk ? 0 : 1;

  const nextStep = `Next: give this connector a spending limit from your wallet, for compute only (ComputeChannel), for example 5 FLOP for 7 days, to its key ${keyAddress}. Then use it in Claude Code; "flop-mcp status --network ${network.name}" shows where things stand.`;
  const forwardOk = await forwardSurplus();
  // The spending limit comes next only once the wallet holds the FLOP (sent now, or nothing was left to send).
  if (claimOk && forwardOk === 'done') say(nextStep);
  return claimOk && (forwardOk === 'done' || forwardOk === 'declined') ? 0 : 1;

  /**
   * CLAIMING: one claim, recorded (flushed) before it is sent, never sent again.
   * @returns {Promise<'not_sent'|'unreadable'|'refused'|'unknown'>} unreadable: the chain could not be read first
   */
  async function claimOnce() {
    // Flop's own procedure (flop.network/llms.txt, "Get Testnet FLOP"): /limits must show the faucet open before a
    // claim is signed. A faucet low on FLOP refuses every grant, with a 503 that reads as "unknown" and would hold
    // this key's claims for a day.
    let state;
    try {
      state = await faucet.ready();
    } catch (error) {
      state = { open: false, status: `unreadable: ${brief(error)}` };
    }
    if (!state.open) {
      say(`Flop's ${network.name} faucet is not serving grants right now (its status: ${clean(state.status)}), so nothing was sent. Try again later.`);
      return 'not_sent';
    }
    let before;
    try {
      before = await chain.freeBalance(keyAddress);
    } catch (error) {
      say(`Flop's chain could not be read (${brief(error)}), so nothing was sent. Try again later.`);
      return 'unreadable';
    }
    const nonce = String(clock.now());
    record.claim = { status: 'sending', at: clock.now(), nonce, beforePlanck: String(before) };
    save();
    say(`Asking Flop's ${network.name} faucet for ${network.quickGrant.flop} FLOP for ${own ? 'this wallet' : 'this connector\'s key'} ${keyAddress}…`);
    let answer;
    try {
      answer = await faucet.claim(nonce);
    } catch (error) {
      answer = { status: /** @type {const} */ ('unknown'), error: brief(error) }; // it may have left: never assume it did not
    }
    const code = reasonCode(answer.reason);
    const message = answer.error ? clean(answer.error) : undefined;
    // Only what readClaimRecord accepts back: a record a real run wrote must never read as damaged.
    const facts = { ...(HTTP_STATUS(answer.httpStatus) ? { httpStatus: answer.httpStatus } : {}), ...(code ? { reason: code } : {}), ...(message ? { message } : {}) };
    if (answer.status === 'unavailable') {
      record.claim = { ...record.claim, status: 'unavailable', ...facts };
      save();
      say(`The claim was not sent${message ? ` (${message})` : ''}. Nothing was sent; try again later.`);
      return 'not_sent';
    }
    if (answer.status === 'refused') {
      const seconds = answer.retryAfterSeconds;
      const retryAt = Number.isFinite(seconds) && /** @type {number} */ (seconds) >= 0 && /** @type {number} */ (seconds) <= MAX_RETRY_SECONDS
        ? record.claim.at + Math.ceil(/** @type {number} */ (seconds)) * 1000 : undefined;
      record.claim = { ...record.claim, status: 'refused', ...facts, ...(retryAt !== undefined ? { retryAt } : {}) };
      save();
      say(`Flop's faucet refused the claim (${code ?? 'no reason code'}, HTTP ${answer.httpStatus ?? '?'}${message ? `: ${message}` : ''}).`);
      say(retryAt !== undefined
        ? `Try again after ${utc(retryAt)}.`
        : 'It did not say when to try again; it grants one claim per key, and in practice one per internet address, every 24 hours.');
      return 'refused';
    }
    if (NOTHING_RESERVED.has(code ?? '')) {
      record.claim = { ...record.claim, status: 'refused', ...facts, retryAt: record.claim.at + BUSY_RETRY_MS };
      save();
      say(`Flop's faucet is busy: it has more grants queued than it can send, and says nothing was reserved for this claim. Nothing more was sent; it can be asked again after ${utc(record.claim.retryAt)}.`);
      return 'refused';
    }
    record.claim = { ...record.claim, status: 'unknown', ...facts };
    save();
    say(`Flop's faucet answered${answer.httpStatus ? ` (HTTP ${answer.httpStatus})` : ' nothing clear'}, but only Flop's chain can confirm a grant. The claim is never sent again; waiting up to ${CLAIM.grantWaitMs / 60_000} minutes for the FLOP to arrive (the faucet queues grants)…`);
    return 'unknown';
  }

  /**
   * FORWARD_DECISION and FORWARDING: what is above the key's fee money goes to the owner, once agreed.
   * @returns {Promise<'done'|'declined'|'problem'>}  declined: the user said no, so the FLOP is still on the key
   */
  async function forwardSurplus() {
    let balance;
    let fee;
    try {
      balance = await chain.freeBalance(keyAddress);
      fee = balance > CLAIM.keepPlanck ? await chain.transferFee(owner, balance - CLAIM.keepPlanck) : 0n;
    } catch (error) {
      say(`Flop's chain could not be read (${brief(error)}), so nothing was sent to your wallet. Run claim again later.`);
      return 'problem';
    }
    const agreed = balance - CLAIM.keepPlanck - fee;
    if (agreed < CLAIM.minForwardPlanck) {
      say(`This key holds ${formatFlop(balance)} FLOP and keeps up to ${formatFlop(CLAIM.keepPlanck)} FLOP of it for its network fees, so there is nothing to send to your wallet.`);
      return 'done';
    }
    if (!yes) {
      const ok = await confirm(`This key keeps ${formatFlop(CLAIM.keepPlanck)} FLOP for its network fees. Send the other ${formatFlop(agreed)} FLOP to your wallet ${owner} (the owner saved by init)? [y/N] `);
      if (!ok) {
        say('Nothing was sent. To send it later, run claim again (add --yes to skip this question). Your wallet needs that FLOP before it can give this connector a spending limit.');
        return 'declined';
      }
    }
    let release;
    try {
      release = await chain.lock();
    } catch (error) {
      say(/** @type {any} */ (error)?.code === 'JOURNAL_LOCKED'
        ? 'A Claude session is paying with this key right now, so nothing was sent to your wallet. Run claim again once it has finished.'
        : `The payer lock could not be taken (${brief(error)}), so nothing was sent to your wallet.`);
      return 'problem';
    }
    let sent;
    try {
      let amount;
      try {
        // Read again under the lock: a Claude session may have paid fees meanwhile. Never more than agreed.
        const now = await chain.freeBalance(keyAddress) - CLAIM.keepPlanck - fee;
        amount = now < agreed ? now : agreed;
      } catch (error) {
        say(`Flop's chain could not be read (${brief(error)}), so nothing was sent to your wallet.`);
        return 'problem';
      }
      if (amount < CLAIM.minForwardPlanck) {
        say('This key holds no more than its fee money now, so there is nothing to send to your wallet.');
        return 'done';
      }
      let prepared;
      try {
        prepared = await chain.prepareTransfer(owner, amount);
      } catch (error) {
        say(`The transfer could not be signed (${brief(error)}), so nothing was sent. Run claim again in a minute.`);
        return 'problem';
      }
      record.forward = {
        status: 'prepared', at: clock.now(), to: owner, amountPlanck: String(amount), txHash: prepared.txHash,
        eraBirth: String(prepared.eraBirth), eraPeriod: String(prepared.eraPeriod),
      };
      save();
      try {
        sent = await prepared.send();
      } catch (error) {
        sent = { outcome: /** @type {const} */ ('unknown'), message: brief(error) };
      }
    } finally {
      await release();
    }
    const forward = /** @type {ForwardEntry} */ (record.forward);
    if (sent.outcome === 'ok') {
      record.forward = { ...forward, status: 'landed' };
      save();
      say(`Sent ${formatFlop(BigInt(forward.amountPlanck))} FLOP to your wallet ${owner} (transaction ${forward.txHash}); this key keeps about ${formatFlop(CLAIM.keepPlanck)} FLOP for its network fees.`);
      return 'done';
    }
    if (sent.outcome === 'failed') {
      record.forward = { ...forward, status: 'failed', ...(sent.message ? { message: clean(sent.message) } : {}) };
      save();
      say(`The transfer to your wallet failed, so nothing moved${sent.message ? ` (${clean(sent.message)})` : ''}. Run claim again to try once more.`);
      return 'problem';
    }
    record.forward = { ...forward, status: 'unknown', ...(sent.message ? { message: clean(sent.message) } : {}) };
    save();
    say('The transfer was sent, but its outcome is not confirmed yet: checking Flop\'s chain (it is never sent twice)…');
    const settled = await settleForward(record.forward, { chain, clock });
    if (settled.status === 'open') {
      say('It is still being confirmed on Flop\'s chain. Nothing new was sent; run claim again in a few minutes to finish.');
      return 'problem';
    }
    record.forward = { ...record.forward, status: settled.status, ...(settled.block ? { block: settled.block } : {}) };
    save();
    say(describe(record.forward));
    return settled.status === 'landed' ? 'done' : 'problem';
  }
}
