// Giving an AI agent a spending limit: every decision that can be made without a network, a wallet,
// a browser or the clock. Pure functions only: the machine (src/machine.js) calls them, the effect
// runner does the signing, and the tests in test/agents-core.test.js pin every rule below. (The owner's
// own send rules, sendSucceeded and settleSend, live in grants-core.js, which the connector copies byte
// for byte: keep this module out of it.)
//
// The chain, not this app, is what actually enforces an agent's limit: Flop's `flopSessionKeys`
// pallet takes a lifetime cap, a per-transaction limit, a daily cap, a duration and a pallet
// allowlist, and reverts anything above them. Everything here exists to stop the user from signing
// something that cannot work, and to say plainly what a grant means.
//
// Facts read from the devnet runtime's own metadata on 24 Nov 2026:
//   maxSessionsPerOwner = 10, maxSessionDuration = 864000 blocks, block time 1 s,
//   sessionEpochLength = 86400 blocks (so a "day" in the daily cap is 24 h).
import { formatFlop, toPlanck } from './units.js';
import { decodeAddress, encodeAddress } from '@polkadot/util-crypto';

/** Flop addresses are SS58 with prefix 42 (the app's wallets and the connector's key alike). */
export const SS58 = 42;

/**
 * What the form offers before the user touches anything: the connector's own reference grant
 * (apps/flop-mcp/e2e/live-owner.mjs).
 */
export const AGENT_DEFAULTS = Object.freeze({ cap: '5', perTx: '2', daily: '5', days: 7 });

/** What the address form needs to judge one pasted address. */
/** @typedef {{owner: string, ownDelegates?: string[], activeAddresses?: string[]}} AddressRules */
/** What the four numbers are judged against: the wallet, the fee constants, and the chain's own caps. */
/** @typedef {{balancePlanck?: string|null, feeReservePlanck: bigint, feeFloatPlanck: bigint,
 *   minCapPlanck?: bigint, maxDays?: number, sessionCount?: number, maxSessions?: number}} LimitRules */

/** One row as the chain reports it (`getSession`/`listSessions`, decoded by the SDK). */
/** @typedef {{delegate: string, spendingCap: bigint, perTxLimit: bigint, dailyCap: bigint,
 *   epochSpent: bigint, epochStart?: number, spent: bigint, expiresAt: number, active: boolean,
 *   allowedPallets: string[]}} ChainSession */

/** What this screen remembers about a grant it made itself. */
/** @typedef {{delegate: string, status: string, fee?: {status: string, eraOver?: boolean}, addedAt?: number,
 *   capPlanck?: string, perTxPlanck?: string, dailyPlanck?: string, days?: number,
 *   revoking?: boolean, eraOver?: boolean}} StoredGrant */

/** The address as the app stores and compares it, or null when it is not an address at all. */
export function normaliseAddress(input) {
  const text = String(input ?? '').trim();
  if (!text) return null;
  // `decodeAddress` also accepts a bare 0x-hex public key (and pads a short one), which is not an
  // address anyone can be handed: '0x1234' would become a real-looking account. Only the SS58
  // form is an address; hex is refused here rather than silently accepted.
  if (/^0x/i.test(text)) return null;
  try {
    return encodeAddress(decodeAddress(text), SS58);
  } catch {
    return null;
  }
}

/**
 * Is this something this wallet may give a limit to?
 * @param {string} input  what the user pasted
 * @param {AddressRules} ctx
 * @returns {{ok: boolean, address?: string, code?: string}}
 */
export function validateAddress(input, ctx) {
  if (!String(input ?? '').trim()) return { ok: false, code: 'EMPTY' };
  const address = normaliseAddress(input);
  if (!address) return { ok: false, code: 'BAD_ADDRESS' };
  const owner = normaliseAddress(ctx.owner);
  if (owner && address === owner) return { ok: false, code: 'SAME_AS_OWNER' };
  const mine = (ctx.ownDelegates ?? []).map(normaliseAddress).filter(Boolean);
  if (mine.includes(address)) return { ok: false, code: 'SAME_AS_APP_KEY' };
  // A session this wallet already has for that address: Flop refuses a second one for the same
  // pair while it is live (`flopSessionKeys.SessionAlreadyExists`), and its cap cannot be changed.
  const taken = (ctx.activeAddresses ?? []).map(normaliseAddress).filter(Boolean);
  if (taken.includes(address)) return { ok: false, code: 'ALREADY_HAS_LIMIT' };
  return { ok: true, address };
}

/**
 * A pasted amount of FLOP as planck, or null when it is not one. Accepts "5", "0.5", " 1,5 " is
 * refused on purpose: a comma is a typo waiting to become a 15.
 * @param {unknown} text
 * @returns {bigint|null}
 */
export function parseFlop(text) {
  const value = String(text ?? '').trim();
  if (!/^\d+(\.\d+)?$/.test(value)) return null;
  try {
    return toPlanck(value);
  } catch {
    return null;
  }
}

/**
 * The four numbers the form asks for, checked against each other, the wallet and the chain's own
 * rules. Returns the planck values to sign with, or the first thing wrong with them.
 * @param {{cap: string, perTx: string, daily: string, days: number|string}} input
 * @param {LimitRules} ctx
 * @returns {{ok: boolean, capPlanck?: string, perTxPlanck?: string, dailyPlanck?: string, days?: number, code?: string}}
 */
export function validateLimits(input, ctx) {
  const cap = parseFlop(input.cap);
  const perTx = parseFlop(input.perTx);
  const daily = parseFlop(input.daily);
  const days = Number(input.days);
  if (cap == null || perTx == null || daily == null) return { ok: false, code: 'NOT_A_NUMBER' };
  if (!Number.isInteger(days) || !(days > 0)) return { ok: false, code: 'NOT_A_NUMBER' };
  if (cap <= 0n || perTx <= 0n || daily <= 0n) return { ok: false, code: 'NOT_A_NUMBER' };
  if ((ctx.sessionCount ?? 0) >= (ctx.maxSessions ?? 10)) return { ok: false, code: 'TOO_MANY_SESSIONS' };
  if (perTx > cap) return { ok: false, code: 'PER_TX_OVER_CAP' };
  if (daily < perTx) return { ok: false, code: 'DAILY_UNDER_PER_TX' };
  // The same floor as the app's own setup: a limit below one payment's most can never buy anything.
  if (ctx.minCapPlanck != null && cap < ctx.minCapPlanck) return { ok: false, code: 'CAP_TOO_LOW' };
  if (ctx.maxDays != null && days > ctx.maxDays) return { ok: false, code: 'DAYS_OUT_OF_RANGE' };
  if (ctx.balancePlanck == null) return { ok: false, code: 'BALANCE_UNKNOWN' };
  // The same rule the app's own setup uses: the whole cap must be covered by the balance after the
  // FLOP kept for the owner's own fees and the fee money this grant sends.
  const ceiling = BigInt(ctx.balancePlanck) - ctx.feeReservePlanck - ctx.feeFloatPlanck;
  if (cap > (ceiling > 0n ? ceiling : 0n)) return { ok: false, code: 'CAP_TOO_HIGH' };
  return { ok: true, capPlanck: String(cap), perTxPlanck: String(perTx), dailyPlanck: String(daily), days };
}

/**
 * One allowed-pallet entry as text. The SDK's `listSessions` hands back the chain's bytes as a hex
 * string (`0x436f6d707574654368616e6e656c`), not `ComputeChannel`, so comparing them text-to-text made
 * every correct limit look like it could pay for more than AI answers (review of cfc52c9, 24 Nov).
 * @param {unknown} entry
 * @returns {string}
 */
export function palletName(entry) {
  const text = typeof entry === 'string' ? entry : String(entry ?? '');
  if (!/^0x([0-9a-fA-F]{2})*$/.test(text)) return text;
  const bytes = (text.slice(2).match(/../g) ?? []).map((h) => parseInt(h, 16));
  try {
    return new TextDecoder().decode(Uint8Array.from(bytes));
  } catch {
    return text;
  }
}

/**
 * How many whole days of the limit are left, from the chain's own block time. `null` when unknown;
 * never a made-up number, and the screen says "about".
 * @param {{expiresAt: number, bestBlock?: number|null, blockMs?: number|null}} s
 * @returns {number|null}
 */
export function daysLeft(s) {
  if (!s || !s.expiresAt || s.bestBlock == null || !s.blockMs) return null;
  const blocks = s.expiresAt - s.bestBlock;
  if (blocks <= 0) return 0;
  return blocks * s.blockMs / 86_400_000;
}

/**
 * What is left of a limit's daily cap at `block`. The chain clears `epochSpent` only when the session
 * next pays, so once its day (`epochLengthBlocks` from `epochStartBlock`) is over the row still holds
 * the old day's spend: taking that as today's said "0 left today" for a limit that may spend its whole
 * cap now (review, 26 Nov). An unknown day length or start counts as a fresh day: the chain enforces
 * the real cap either way. The same rule as the connector's own `dailyLeftPlanck`.
 * @param {{dailyPlanck: bigint, epochSpentPlanck: bigint, epochStartBlock?: number|null,
 *   epochLengthBlocks?: number|null, block?: number|null}} input
 * @returns {bigint}
 */
export function dailyLeftPlanck({ dailyPlanck, epochSpentPlanck, epochStartBlock, epochLengthBlocks, block }) {
  if (!(Number(epochLengthBlocks) > 0) || !(Number(epochStartBlock) > 0) || block == null
    || block >= Number(epochStartBlock) + Number(epochLengthBlocks)) return dailyPlanck;
  return dailyPlanck > epochSpentPlanck ? dailyPlanck - epochSpentPlanck : 0n;
}

/**
 * A row as the screen shows it: what the agent can still spend, and whether it could actually pay
 * the network fee for it (a limit with no fee money looks fine and buys nothing).
 * @param {{session: ChainSession|null, stored?: StoredGrant|null, feePlanck?: bigint|null,
 *   feeMinPlanck: bigint, bestBlock?: number|null, blockMs?: number|null, epochLengthBlocks?: number|null,
 *   own?: boolean}} input
 */
export function agentRow({ session, stored, feePlanck, feeMinPlanck, bestBlock, blockMs, epochLengthBlocks, own = false }) {
  // The chain's stored `active` flag is NOT the whole answer: a session past its end block still
  // reads `active: true` (measured on devnet 24 Nov 09:28, block 4,517,038 against an end of
  // 4,517,032), because nothing rewrites the row when the clock passes it. The app's own session
  // lookup already combines the two; so does this one, or the screen would offer to turn off a
  // limit that is already gone and call it live.
  const expired = Boolean(session) && bestBlock != null && session.expiresAt <= bestBlock;
  const active = Boolean(session?.active) && !expired;
  // What this device saved never overrides the chain: a limit known to have landed (its fee step was
  // under way) whose row is over IS over, with no fee money offered (review, 26 Nov). A limit still
  // being written keeps "waiting": the row the chain shows for that address may be an older one.
  const pending = stored && ['preparing', 'submitted', 'unknown'].includes(stored.status) ? 'limit'
    : stored?.status === 'fee' && !(session && !active) ? 'fee'
      : null;
  const expiresAt = session?.expiresAt ?? null;
  const left = session ? session.spendingCap - session.spent : null;
  const dayLeft = session ? dailyLeftPlanck({
    dailyPlanck: session.dailyCap, epochSpentPlanck: session.epochSpent, epochStartBlock: session.epochStart,
    epochLengthBlocks, block: bestBlock,
  }) : null;
  return {
    address: normaliseAddress(session?.delegate ?? stored?.delegate) ?? String(session?.delegate ?? stored?.delegate ?? ''),
    grantedHere: Boolean(stored),
    pending,
    active,
    // A stored grant whose session the chain does not have yet is still being written.
    status: pending ? 'pending' : active ? 'active' : 'ended',
    /** Its turn-off is on its way: the card says "Turning off…" and offers no second one. */
    revoking: Boolean(stored?.revoking),
    /** The chain still holds this record (its `active` flag), even when its time is up. The chain's
     *  cap of 10 counts those, so the card must still be able to turn one off. */
    chainActive: Boolean(session?.active),
    /** One of this app's own spending keys (an earlier one, or the current one once over), not an AI
     *  agent: shown only while the chain still counts it towards the cap of 10, so that place can be freed. */
    own: Boolean(own),
    capPlanck: session ? String(session.spendingCap) : stored?.capPlanck ?? null,
    perTxPlanck: session ? String(session.perTxLimit) : stored?.perTxPlanck ?? null,
    dailyPlanck: session ? String(session.dailyCap) : stored?.dailyPlanck ?? null,
    spentPlanck: session ? String(session.spent) : null,
    capLeftPlanck: left != null && left > 0n ? String(left) : '0',
    dayLeftPlanck: dayLeft != null ? String(dayLeft) : '0',
    expiresAtBlock: expiresAt,
    daysLeft: active ? daysLeft({ expiresAt, bestBlock, blockMs }) : null,
    feePlanck: feePlanck == null ? null : String(feePlanck),
    // A limit the agent cannot pay a network fee with buys nothing, whatever is left of it.
    feeLow: feePlanck != null && feePlanck < feeMinPlanck,
    computeOnly: session ? session.allowedPallets.length === 1 && session.allowedPallets[0] === 'ComputeChannel' : null,
    addedAt: stored?.addedAt ?? null,
  };
}

/**
 * The whole list, newest first, from the chain plus what this screen remembers. Sessions this app
 * knows nothing about (another browser) are shown too, plainly labelled: they can still be turned off
 * from here, and hiding them would make the screen lie about the wallet.
 *
 * This app's OWN keys are not agents, but the chain counts their rows towards its cap of 10 too. One
 * that still holds a place is shown (flagged `own`) so that place can be freed; hiding it left a
 * wallet saying "turn one off first" with nothing on screen to turn off (review of f8e6ec9, 24 Nov).
 * The key the app is still spending with (`currentKey`) is the exception: while its row is not past
 * its end block it is not listed at all, so nothing here can turn the app's own spending off (its own
 * Revoke does that, and sweeps its fee money back; review, 26 Nov). With no block height read, the row
 * cannot be shown to be over, so it stays out.
 * @param {{sessions: ChainSession[], grants: StoredGrant[], fees?: Record<string, bigint>,
 *   ownAddresses?: string[], currentKey?: string|null, feeMinPlanck: bigint, bestBlock?: number|null,
 *   blockMs?: number|null, epochLengthBlocks?: number|null}} input
 */
export function agentRows({ sessions, grants, fees = {}, ownAddresses = [], currentKey = null, feeMinPlanck, bestBlock, blockMs, epochLengthBlocks }) {
  const own = new Set(ownAddresses.map(normaliseAddress).filter(Boolean));
  const current = normaliseAddress(currentKey);
  const byDelegate = new Map();
  for (const s of sessions) {
    const key = normaliseAddress(s.delegate) ?? s.delegate;
    // An own key the chain no longer counts needs no place freed, so it stays out entirely.
    if (own.has(key) && !s.active) continue;
    if (key === current && !(bestBlock != null && s.expiresAt <= bestBlock)) continue;
    byDelegate.set(key, s);
  }
  const rows = [];
  const seen = new Set();
  for (const g of grants) {
    const key = normaliseAddress(g.delegate) ?? g.delegate;
    if (own.has(key) || seen.has(key)) continue;
    seen.add(key);
    const session = byDelegate.get(key) ?? null;
    // A limit the chain refused, that never reached it, is not a limit: listing it as one that has
    // "ended" would be untrue, and the form's own "already has a limit" check reads these rows.
    if (!session && g.status === 'failed') continue;
    rows.push(agentRow({ session, stored: g, feePlanck: fees[key], feeMinPlanck, bestBlock, blockMs, epochLengthBlocks }));
  }
  for (const [key, s] of byDelegate) {
    if (seen.has(key)) continue;
    rows.push(agentRow({ session: s, stored: null, feePlanck: fees[key], feeMinPlanck, bestBlock, blockMs, epochLengthBlocks, own: own.has(key) }));
  }
  // Live limits first, then the ones still being written, then the ended ones; newest first inside.
  const rank = { active: 0, pending: 1, ended: 2 };
  return rows.sort((a, b) => (rank[a.status] - rank[b.status]) || ((b.addedAt ?? 0) - (a.addedAt ?? 0)));
}

/**
 * What the wallet has already promised, for the confirm screen's last fact: the caps of every limit
 * this wallet has signed, plus the fee money already sent, so a second grant does not come as a
 * surprise. Caps are permissions, not money moved; only the fee money has actually left.
 * @param {{rows: ReturnType<typeof agentRows>, appCapPlanck?: string|null, appFeeSent?: boolean, feeFloatPlanck: bigint}} input
 */
export function promised({ rows, appCapPlanck, appFeeSent = false, feeFloatPlanck }) {
  let caps = 0n;
  for (const r of rows) if (r.active && r.capPlanck) caps += BigInt(r.capPlanck) - BigInt(r.spentPlanck ?? '0');
  if (appCapPlanck) caps += BigInt(appCapPlanck);
  const feeSends = rows.filter((r) => r.feePlanck != null).length + (appFeeSent ? 1 : 0);
  return { capsPlanck: String(caps), feesPlanck: String(feeFloatPlanck * BigInt(feeSends)) };
}

/**
 * Who stopped a send that failed, so the screen can say what really happened (review, 26 Nov), and only
 * when that is KNOWN:
 *  - 'chain': it ran in a block and failed (the SDK's FinalizedTransactionError, or the SDK watcher's
 *    plain Error carrying @polkadot/api's decoded module error "pallet.Error: …" / "Tx failed: …");
 *  - 'node': Flop's network turned it away before any block (a pool refusal, "1010 …");
 *  - 'before': it is known to stop before sending: the SDK's own "… pallet not found" / "… method
 *    not found" (callTx), or this app's "this chain has no flopSessionKeys.…";
 *  - 'unknown': anything else. Never "nothing was sent" by default: the SDK throws some errors only
 *    AFTER inclusion (CircuitBreakerTrippedError), so an unrecognised one waits for the chain.
 * @param {unknown} error
 * @returns {'chain'|'node'|'before'|'unknown'}
 */
export function failedBy(error) {
  const e = /** @type {any} */ (error ?? {});
  const message = String(e.message ?? '');
  if (e.code === 'TRANSACTION_FINALIZED_FAILED') return 'chain';
  // Only the watcher's plain Error (no code of its own) carries the decoded module error this way.
  if (e.code == null && e.name === 'Error' && /^[A-Za-z]+\.[A-Za-z]+: |^Tx failed: /.test(message)) return 'chain';
  if (e.code === 'TRANSACTION_UNCONFIRMED' || (e.code == null && /\b1010\b|Invalid Transaction|Inability to pay/i.test(message))) return 'node';
  if (e.code == null && /^.+ (pallet|method) not found$|^this chain has no flopSessionKeys\.\w+, so nothing was signed$/.test(message)) return 'before';
  return 'unknown';
}

/** The amount as the screen shows it, with its unit. Thin wrapper so callers never format by hand. */
export const showFlop = (planck) => `${formatFlop(BigInt(planck ?? '0'))} FLOP`;

/**
 * May the owner's key sign anything right now? Every transaction this wallet sends is signed by the
 * same account and therefore shares one nonce, so only one may be in flight at a time: preparing a
 * second while the first is unsent would either be dropped ("already imported") or silently replace
 * it. Before agents' limits, the app only knew about its own fee transfer, which is why setting up
 * blocks Revoke; giving an agent a limit adds more owner transactions, so the question moves here and
 * every signing control asks it.
 *
 * An agent's transaction whose outcome is unknown stops holding it once its era is over at finality
 * (`eraOver`): it can never land after that (review, 26 Nov).
 *
 * Returns null when the key is free, or the code of whatever is holding it.
 * @param {{session?: any, revoking?: boolean, agents?: {grants?: StoredGrant[]}}} ctx
 * @returns {null|'SETUP_LIMIT'|'SETUP_FEE'|'REVOKE'|'AGENT_LIMIT'|'AGENT_FEE'|'AGENT_REVOKE'}
 */
export function ownerBusy(ctx) {
  const fee = ctx?.session?.fee?.status;
  if (ctx?.session && ['preparing', 'sent', 'unknown'].includes(fee)) return 'SETUP_FEE';
  if (ctx?.session && ['submitted', 'unknown'].includes(ctx.session.status)) return 'SETUP_LIMIT';
  if (ctx?.revoking) return 'REVOKE';
  const grants = ctx?.agents?.grants ?? [];
  if (grants.some((g) => g.revoking)) return 'AGENT_REVOKE';
  if (grants.some((g) => ['preparing', 'sent', 'unknown'].includes(g.fee?.status) && !g.fee?.eraOver)) return 'AGENT_FEE';
  if (grants.some((g) => ['preparing', 'submitted', 'unknown'].includes(g.status) && !g.eraOver)) return 'AGENT_LIMIT';
  return null;
}
