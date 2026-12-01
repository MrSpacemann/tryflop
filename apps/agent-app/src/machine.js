// The app's state machine: a pure function of (context, event, now) → (next context, effects).
// It mirrors the diagram in SPEC.md ("User flow (state machine)"); if the two disagree, the
// diagram wins and this file is wrong. It never touches the network, the SDK, storage or the
// clock: the effect runner (src/effects.js) does that and feeds results back as events.
// v1.1 (23 Nov 2026): the user's wallet pays miners through the capped session key
// (OPENING → SPENDING → SETTLING); Flop's gateway path is retired.
import { AGENT, APP, DIRECT, MAX_BATCH_SECONDS, NETWORK } from './config.js';
import { ownerBusy, validateAddress, validateLimits } from './agents-core.js';

export const STATES = Object.freeze([
  'LANDING', 'CREATE_WALLET', 'BACKUP', 'RESTORE_WALLET', 'VERIFY_HUMAN', 'CLAIM_FAUCET',
  'FAUCET_REFUSED', 'FAUCET_UNAVAILABLE', 'WAIT_FOR_BALANCE', 'FAUCET_UNCONFIRMED', 'FUNDED',
  'GRANT_SESSION', 'READY', 'OPENING', 'SPENDING', 'SETTLING', 'MINER_UNAVAILABLE', 'PAUSED',
  'CHAIN_PENDING', 'NEEDS_FEES', 'DONE_THIS_WEEK', 'AGENTS',
]);

// direct.runOrphans: channels a batch of this automatic run left unsettled and still unsettled (said wherever the
// run ends); a channel the miner settles late, or that is refunded or found closed, leaves the list.
// direct.afterCheck: where CHAIN_PENDING leads once the chain answers (a batch that ended for lack of fee money).
/**
 * @typedef {{ id: string, kind: string, title: string, prompt: string,
 *   status: 'queued'|'running'|'done'|'failed'|'unknown', attempts: number, requestId?: string,
 *   answer?: string, error?: string, channelId?: string, gn?: string, createdAt: number, doneAt?: number,
 *   finishReason?: string }} Task  (finishReason: the miner's signed receipt says why the answer ended: 'stop', or
 *   'length' when it hit max_tokens and was cut off)
 * @typedef {{ status: 'none'|'preparing'|'sent'|'unknown'|'done', txHash?: string, eraBirth?: number, eraPeriod?: number,
 *   amountPlanck: string, at: number, beforePlanck?: string, eraOver?: boolean, checks?: number }} FeeMoney
 * @typedef {{ version: 1, state: string, wallet: null|{address: string, keystore: object},
 *   backup: null|{downloaded: boolean, checkOk: boolean, checkPositions: number[]},
 *   balance: null|{planck: string, at: number},
 *   faucet: { attempt: null|{id: string, at: number, status: string, balanceBefore: string|null,
 *     prevNextClaimAt: number|null, reason?: string, httpStatus?: number, txHash?: string, error?: string},
 *     nextClaimAt: number|null, waitTarget: string|null, routeBaseline?: string|null, routeBaselineAt?: number|null },
 *   session: null|{delegate: string, seed: string, status: 'submitted'|'unknown'|'failed'|'active'|'revoked',
 *     capPlanck: string, perTxPlanck: string, dailyPlanck: string, submittedAt: number, txHash?: string, expiresAtBlock?: number,
 *     listOnStats?: boolean, registered?: boolean, fee?: FeeMoney, spentPlanck?: string, swept?: boolean},
 *   retiredKeys?: Array<{delegate: string, seed: string}>, ownKeys?: string[],
 *   direct: { miner: string|null, after: string|null, stopping: boolean, continue: boolean, batchStartedAt: number|null,
 *     holdUntil?: number|null, turns?: number, refused?: number, lastSettle: null|{channels: string[], orphaned: string[], at: number}, blocked?: {code: string, message?: string},
 *     runOrphans?: string[], afterCheck?: {state: 'NEEDS_FEES', error: {code: string, message?: string}} },
 *   tasks: Task[], spend: {failures: number, batches?: number, wait?: string, refundWait?: string, passedOver?: string[], overLimit?: string[]}, revoking?: boolean,
 *   agents: {view: 'list'|'form'|'confirm'|'signing'|'result', from: string|null,
 *     draft: null|{delegate: string, capPlanck: string, perTxPlanck: string, dailyPlanck: string, days: number},
 *     grants: Array<{delegate: string, status: 'preparing'|'submitted'|'unknown'|'fee'|'active'|'failed'|'ended'|'off',
 *       txHash?: string, eraBirth?: number, eraPeriod?: number, eraOver?: boolean, checks?: number,
 *       fee?: FeeMoney, capPlanck?: string, perTxPlanck?: string, dailyPlanck?: string,
 *       days?: number, addedAt?: number, revoking?: boolean, revokeNote?: string,
 *       revoke?: {txHash?: string, eraBirth?: number, eraPeriod?: number, plainAt?: number, plainBlock?: number}}>,
 *     rows: null|Array<any>, sessionCount: null|number, maxDays: null|number, at: null|number},
 *   error: null|{code: string, message?: string, about?: string}, notice: null|string }} Ctx
 * @typedef {{ type: string, [key: string]: any }} Event
 * @typedef {{ type: string, [key: string]: any }} Effect
 */

const freshDirect = () => ({ miner: null, after: null, stopping: false, continue: false, batchStartedAt: null, holdUntil: null, turns: 0, refused: 0, lastSettle: null });
/**
 * No agent screen open, nothing granted: the shape every context starts with.
 * @returns {NonNullable<Ctx['agents']>}
 */
const freshAgents = () => ({ view: /** @type {const} */ ('list'), from: null, draft: null, grants: [], rows: null, sessionCount: null, maxDays: null, at: null });

/** @returns {Ctx} */
export function initialContext() {
  return {
    version: 1,
    state: 'LANDING',
    wallet: null,
    backup: null,
    balance: null,
    faucet: { attempt: null, nextClaimAt: null, waitTarget: null, routeBaseline: null, routeBaselineAt: null },
    session: null,
    /** Session keys replaced by a newer session whose leftover fee money is not back yet. */
    retiredKeys: [],
    /** Every spending key this app ever made, so its own old limits are never shown as AI agents. */
    ownKeys: [],
    direct: freshDirect(),
    tasks: [],
    spend: { failures: 0, batches: 0 },
    revoking: false,
    /** Limits given to outside AI agents: the chain's rows, plus what is still in flight. */
    agents: freshAgents(),
    error: null,
    notice: null,
  };
}

const PERSIST = { type: 'PERSIST' };
const LOCK_KEY = { type: 'LOCK_KEY' };
const big = (s) => BigInt(s ?? '0');

/** Start a change: deep copy, clear the last error/notice, optionally move to a new state. */
function step(ctx, state = ctx.state) {
  const next = structuredClone(ctx);
  next.state = state;
  next.error = null;
  next.notice = null;
  return next;
}
const out = (ctx, effects = []) => ({ ctx, effects });
const fail = (ctx, code, message, effects = []) => {
  const next = structuredClone(ctx);
  next.error = { code, ...(message ? { message } : {}) };
  return out(next, effects);
};

// ── Guards ─────────────────────────────────────────────────────────────────────────────────
function quickGrantAllowed(ctx, now) {
  if (ctx.faucet.attempt?.status === 'pending') return false;
  return ctx.faucet.nextClaimAt == null || now >= ctx.faucet.nextClaimAt;
}
/** The balance saved before a trip to the faucet page, while that trip lasts (the faucet's 24 h per-wallet wait). */
const tripBaseline = (ctx, now) => {
  const { routeBaseline: base, routeBaselineAt: at } = ctx.faucet;
  return base != null && at != null && now - at < APP.quickGrantCooldownMs ? base : null;
};
const usable = (ctx) => ctx.balance != null && big(ctx.balance.planck) >= APP.minUsablePlanck;

/** The least balance that can set a new limit: one batch's most, the session key's fee money and the FLOP
 * kept for the owner's own fees (the sums SIGN_SESSION checks; ui.js words its screens from the same). */
export const SETUP_MIN_PLANCK = DIRECT.maxChannelPlanck + DIRECT.feeFloatPlanck + APP.feeReservePlanck;

/**
 * Where the FLOP leads once it is here: FUNDED, unless FUNDED would only say "set up spending" (a miner can
 * be paid, no limit is active or on its way, and the balance covers a new one): then GRANT_SESSION at once.
 * FUNDED stays for what it can tell: too little FLOP, a limit already set or used up, no miner to pay.
 */
function funded(next) {
  const s = next.session;
  const noLimit = !s || s.status === 'revoked' || s.status === 'failed';
  const enough = next.balance != null && big(next.balance.planck) >= SETUP_MIN_PLANCK;
  next.state = CAN_PAY_A_MINER && noLimit && enough ? 'GRANT_SESSION' : 'FUNDED';
  return next;
}

/**
 * The event a page load takes from its address: the home page's "Start for free" opens /app#start,
 * and a first visit (no wallet, on the app's start page) goes straight to "Make your wallet".
 * @param {Ctx} ctx @param {string} hash
 * @returns {Event|null}
 */
export const startFromLink = (ctx, hash) => (hash === '#start' && ctx.state === 'LANDING' && !ctx.wallet ? { type: 'START' } : null);
const firstQueued = (ctx) => ctx.tasks.find((t) => t.status === 'queued');
/** The receipt's finish reason, kept on the task when the miner's signed receipt names one (a plain word only). */
const finishOf = (e) => (typeof e.finishReason === 'string' && /^[a-z_]{1,24}$/.test(e.finishReason) ? { finishReason: e.finishReason } : {});
const findTask = (ctx, id) => ctx.tasks.find((t) => t.id === id);
const running = (ctx) => ctx.tasks.find((t) => t.status === 'running');
/** A result naming another session key is for something this device no longer holds. */
const mine = (ctx, e) => Boolean(ctx.session) && e.delegate === ctx.session.delegate;

// ── Agents: limits given to outside AI programs (SPEC "AI agents") ─────────────────────────
/** The states from which the agent screen may be opened: resting, with a wallet, never mid-batch. */
export const AGENT_HOSTS = new Set(['READY', 'GRANT_SESSION', 'PAUSED', 'DONE_THIS_WEEK', 'NEEDS_FEES', 'CHAIN_PENDING',
  'FUNDED', 'VERIFY_HUMAN', 'FAUCET_REFUSED', 'FAUCET_UNAVAILABLE', 'FAUCET_UNCONFIRMED']);
/**
 * May the agent screen open now? From a resting screen with a wallet, never while this app's own
 * setup or revoke holds the wallet's key (those results are handled by the setup states only), and
 * only on a network this build can read (`readable` not false): every step there is a chain read or
 * write (review, 26 Nov). The footer link and OPEN_AGENTS both ask this one rule.
 * @param {any} ctx
 * @param {{name: string, readable?: boolean}} [network]  the network table entry (a stand-in in tests)
 */
export function agentsOpenable(ctx, network = NETWORK) {
  if (network.readable === false) return false;
  if (!ctx?.wallet || !AGENT_HOSTS.has(ctx.state)) return false;
  const busy = ownerBusy(ctx);
  return busy !== 'SETUP_LIMIT' && busy !== 'SETUP_FEE' && busy !== 'REVOKE';
}
/** The NEWEST grant for a delegate: an earlier attempt's leftovers must never shadow the live one. */
const agentGrant = (ctx, delegate) => {
  const grants = ctx.agents?.grants ?? [];
  for (let i = grants.length - 1; i >= 0; i -= 1) if (grants[i].delegate === delegate) return grants[i];
  return null;
};
/**
 * The saved record for an agent, made from the chain's own row when this browser never made one: a
 * limit given from another browser, or one that outlived "Forget this device" and a restore. Without
 * it the card's own buttons returned silently, did nothing, and left the key unlocked (review of
 * 4192147, 24 Nov).
 */
function ensureAgentGrant(ctx, delegate, now) {
  const existing = agentGrant(ctx, delegate);
  if (existing) return existing;
  const row = (ctx.agents?.rows ?? []).find((r) => r.address === delegate);
  if (!row) return null;
  const made = {
    delegate, addedAt: now,
    status: row.status === 'active' ? 'active' : 'ended',
    ...(row.capPlanck ? { capPlanck: row.capPlanck } : {}),
    ...(row.perTxPlanck ? { perTxPlanck: row.perTxPlanck } : {}),
    ...(row.dailyPlanck ? { dailyPlanck: row.dailyPlanck } : {}),
  };
  ctx.agents.grants.push(made);
  return made;
}

/**
 * This app's own spending key while the app still uses it: never an agent, so never turned off from
 * the agent screen (the app's own Revoke does that, and sweeps its fee money back). Once the chain's
 * row for it is over, the list shows it as this app's own, and its place in the cap of 10 can be freed.
 */
const appKeyInUse = (ctx, delegate) => Boolean(ctx.session) && ctx.session.delegate === delegate
  && ctx.session.status !== 'revoked'
  && !(ctx.agents?.rows ?? []).some((r) => r.address === delegate && r.own && r.status === 'ended');

/** The fee step, marked "preparing" so nothing else signs while it is on its way (as the app's own does). */
function preparingAgentFees(grant) {
  grant.fee = { amountPlanck: String(DIRECT.feeFloatPlanck), ...(grant.fee ?? {}), status: 'preparing' };
  return { type: 'PREPARE_AGENT_FEES', delegate: grant.delegate };
}
/**
 * An owner transaction that is NOT this screen's own: an agent's limit, its fee money, its revoke, or
 * the app session's revoke. Those share the wallet's nonce, so they block any other signing. Each
 * track's own in-flight states are handled by its own path and are not in here.
 */
const signedByOther = (code) => code === 'AGENT_LIMIT' || code === 'AGENT_FEE' || code === 'AGENT_REVOKE' || code === 'REVOKE';
/**
 * An agent's owner transaction whose outcome is unknown and whose era is over at finality can never
 * land, so it no longer holds the wallet's key; but whether it landed is not established, so it is
 * never re-sent by itself. It is looked at this many more times (every 20 s), then at the next page
 * load: a wait always has an end (review, 26 Nov).
 */
const LATE_CHECKS = 6;
/**
 * How many blocks after the best block saved before it was sent a turn-off sent the SDK's own way (no
 * saved era) may still land: @polkadot/api's own mortal era for it (300 s of blocks + 5, rounded up to
 * a power of two: at most 512 blocks at devnet's 1 s blocks), plus 64 for a node that lags. Counted in
 * the chain's blocks, never on this device's clock: that way is taken exactly when the clock may be
 * wrong (review, 26 Nov, round 3).
 */
const PLAIN_REVOKE_BLOCKS = 512 + 64;
/**
 * The only wait this device's clock decides: when the chain cannot be read (or a turn-off was saved
 * without its block), after this long the flag clears and the card says it could not be checked.
 * Generous on purpose: nothing can be signed while the chain cannot be read anyway.
 */
const PLAIN_REVOKE_UNREADABLE_MS = 60 * 60_000;
/** Mark an unknown transaction's era as over and count one more look; true while another look is due. */
function lateCheck(record) {
  record.eraOver = true;
  record.checks = (record.checks ?? 0) + 1;
  return record.checks < LATE_CHECKS;
}

/** The agent screen is on this agent's own confirm, signing or result view. */
const showsAgent = (next, delegate) => next.state === 'AGENTS' && next.agents.view !== 'list' && next.agents.draft?.delegate === delegate;
/**
 * A copy for a result about the agent `delegate`. On that agent's own view it starts clean, as step()
 * does. Anywhere else it clears only that agent's own earlier message: another screen's notice and
 * error, and a message about something else, stay (a "channel not settled" notice must outlive a
 * background fee check, and a late check of one agent must not wipe another's; review, 26 Nov).
 */
function agentStep(ctx, delegate) {
  const next = structuredClone(ctx);
  if (showsAgent(next, delegate)) {
    next.error = null;
    next.notice = null;
  } else if (next.error?.about === delegate) next.error = null;
  return next;
}
/**
 * A result's message, marked as being about its agent: shown where no other message is, and never on
 * another agent's confirm, signing or result view.
 */
function say(next, error, delegate) {
  if (next.error != null) return;
  if (next.state === 'AGENTS' && next.agents.view !== 'list' && !showsAgent(next, delegate)) return;
  next.error = { ...error, about: delegate };
}
/**
 * LOCK_KEY from a result, unless another owner transaction still holds the key: a background result
 * (a late check) can arrive while another signature is under way, and locking then made that one fail
 * with "the wallet locked" (review, 26 Nov).
 */
const lockIfFree = (next) => (ownerBusy(next) ? [] : [LOCK_KEY]);

/**
 * A turn-off's final "still on" answer: kept on the agent's record, so its card in the list says it
 * until the next action on that card. A message box can be showing something else, or the user can be
 * on another agent's screen, and the answer must not be lost (review, 26 Nov, round 3). The message
 * box says it too, except on the list, where the card already does.
 */
function turnOffStillOn(next, delegate, code) {
  agentGrant(next, delegate).revokeNote = code;
  if (!(next.state === 'AGENTS' && next.agents.view === 'list')) say(next, { code }, delegate);
}

/** The chain has the agent's limit off: the card says so, and its leftover fee money is the agent's. */
function revokeLanded(next, delegate) {
  const g = agentGrant(next, delegate);
  g.revoking = false;
  g.status = 'off';
  delete g.revoke;
  delete g.fee; // what it holds is the agent's to send back
  // The turn-off's fee left the wallet: the header's balance is read again.
  return out(next, [PERSIST, ...lockIfFree(next), { type: 'READ_AGENT_SESSIONS' }, { type: 'READ_BALANCE' }]);
}

/**
 * Back to "check what it can do" after a refusal, so the numbers can be changed and signed again: only
 * from this agent's own signing view, never from another agent's.
 */
const backToConfirm = (next, delegate) => { if (next.agents.view === 'signing' && showsAgent(next, delegate)) next.agents.view = 'confirm'; };
/** Off this agent's signing view to `view` (its result, or the list), when that is what the screen shows. */
const leaveSigning = (next, delegate, view) => { if (next.agents.view === 'signing' && showsAgent(next, delegate)) next.agents.view = view; };
/** The agent's fee money is on its address: the limit works. */
function agentFeeLanded(next, grant, fee) {
  grant.fee = { ...fee, status: 'done' };
  grant.status = 'active';
  leaveSigning(next, grant.delegate, 'result');
  // The fee money (and the network fees) left the wallet: the header's balance is read again.
  return out(next, [PERSIST, ...lockIfFree(next), { type: 'READ_AGENT_SESSIONS' }, { type: 'READ_BALANCE' }]);
}

// ── Shared steps ───────────────────────────────────────────────────────────────────────────
/**
 * The faucet takes this network's claim from a web page (config.js `browserClaim`). Where it does not, a
 * claim sent from here could never arrive, so the machine starts none: QUICK_GRANT and RETRY do nothing,
 * and the screen shows the route through the faucet's own page instead.
 */
const IN_APP_CLAIM = NETWORK.quickGrant.browserClaim;

/** The claim itself, where IN_APP_CLAIM allows one (exported so tests can run it on any network). */
export function startClaim(ctx, now) {
  if (!quickGrantAllowed(ctx, now)) return out(ctx);
  const next = step(ctx, 'CLAIM_FAUCET');
  const id = `faucet-${now}`;
  next.faucet.attempt = { id, at: now, status: 'pending', balanceBefore: null, prevNextClaimAt: ctx.faucet.nextClaimAt };
  next.faucet.nextClaimAt = now + APP.quickGrantCooldownMs;
  return out(next, [PERSIST, { type: 'CLAIM_FAUCET', attemptId: id }]);
}

function waitForBalance(next, targetPlanck) {
  next.state = 'WAIT_FOR_BALANCE';
  next.faucet.waitTarget = String(targetPlanck);
  return out(next, [PERSIST, { type: 'WAIT_FOR_BALANCE', targetPlanck: String(targetPlanck) }]);
}

/** A chain lookup's facts about a session: its end block and the limits the chain enforces. */
const chainFields = (e) => ({
  ...(e.expiresAtBlock ? { expiresAtBlock: e.expiresAtBlock } : {}),
  ...(e.capPlanck ? { capPlanck: e.capPlanck, perTxPlanck: e.perTxPlanck, dailyPlanck: e.dailyPlanck } : {}),
});

/** The saved key's session exists on-chain but is over: treat it like a revoke (fresh key next time). */
function sessionEnded(next) {
  next.session.status = 'revoked';
  next.error = { code: 'SESSION_ENDED' };
  return out(next, [PERSIST, LOCK_KEY, ...owedSweeps(next)]);
}

/**
 * Leftover fee money still owed back to the owner (SPEC "Leftover fee money"): the current key once
 * it is revoked or ended, and every replaced key until its sweep lands. Retried at every page load
 * and after every refund; sweeping twice is harmless.
 */
function owedSweeps(ctx) {
  const delegates = (ctx.retiredKeys ?? []).map((k) => k.delegate);
  if (ctx.session?.status === 'revoked' && !ctx.session.swept) delegates.unshift(ctx.session.delegate);
  return delegates.map((delegate) => ({ type: 'SWEEP_FEES', delegate }));
}

/** Public stats: only for an active session whose owner did not opt out, and only until it worked. */
const registerIfListed = (ctx) => (ctx.session?.status === 'active' && ctx.session.listOnStats !== false && !ctx.session.registered ? [{ type: 'REGISTER_STATS' }] : []);

/** The session key's fee money (SPEC GRANT_SESSION step 2): sign it, or reconcile one already sent. */
function feeStep(next) {
  const fee = next.session.fee;
  if (fee?.status === 'sent' || fee?.status === 'unknown') return out(next, [{ type: 'RECONCILE_FEES' }]);
  return out(next, [preparingFees(next)]);
}

/**
 * PREPARE_FEES, with the fee money marked "preparing": from now until the chain settles it, it is in
 * flight, so no Revoke is signed meanwhile (two owner transactions at once would share a nonce;
 * automated review, 24 Nov). A reload turns it back to "none": nothing was saved, so nothing was sent.
 */
function preparingFees(next) {
  next.session.fee = { amountPlanck: String(DIRECT.feeFloatPlanck), ...(next.session.fee ?? {}), status: 'preparing' };
  return { type: 'PREPARE_FEES' };
}

/**
 * The bounded waits (1, 2, 5, 5, 5 min) after no allowlisted miner could take a batch; a 6th in a
 * row pauses. Each wait carries its own tag: a timer left over from a wait that "Stop" cut short
 * is ignored when it fires. In the tap's last batch no wait starts: it could only end in READY
 * (review of e6330ca, 24 Nov: "Trying again" for up to 5 minutes, then nothing was tried).
 */
function backoff(next, now, effects = []) {
  // Every wait starts a new round of miners: one passed over before the wait is tried again after it.
  delete next.spend.passedOver;
  delete next.spend.overLimit;
  next.spend.failures += 1;
  if (next.spend.failures > APP.backoffSeconds.length) {
    next.state = 'PAUSED';
    return out(next, [PERSIST, ...effects, { type: 'HEALTH_CHECK' }]);
  }
  if ((next.spend.batches ?? 1) >= APP.maxBatchesPerTap) {
    next.state = 'READY';
    next.error = null; // a stale head's reason says "we keep checking": nothing does now
    // The run ends on the tap limit here too, so a channel it left unsettled must be said now: a new
    // tap clears the run's list, and the next chance to say it never comes. An existing notice keeps
    // its place, exactly as in the SETTLED path.
    sayRunOrphans(next);
    next.notice = next.notice ?? 'TAP_LIMIT';
    return out(next, [PERSIST, ...effects]);
  }
  next.state = 'MINER_UNAVAILABLE';
  next.spend.wait = `wait-${now}`;
  const at = now + APP.backoffSeconds[next.spend.failures - 1] * 1000;
  return out(next, [PERSIST, ...effects, { type: 'SCHEDULE', at, event: { type: 'BACKOFF_ELAPSED', tag: next.spend.wait } }]);
}

/**
 * NEXT MINER (SPEC): this batch's miner refused before anything was bought, so it sits out the rest of
 * the round. True when another allowlisted miner is left to try at once; false when every one has sat
 * out (the round then ends in the counted waits).
 */
function passOver(next, minerId) {
  const passed = new Set([...(next.spend.passedOver ?? []), minerId]);
  next.spend.passedOver = [...passed];
  return NETWORK.miners.some((m) => !passed.has(m.id));
}

/** OPENING again for the same tap, keeping what the run must still say (no new batch is counted). */
function reopen(next) {
  next.state = 'OPENING';
  const runOrphans = next.direct?.runOrphans ?? [];
  next.direct = { ...freshDirect(), lastSettle: next.direct?.lastSettle ?? null, ...(runOrphans.length ? { runOrphans } : {}) };
  return out(next, [PERSIST, { type: 'OPEN_DIRECT' }]);
}

/** The run's own unsettled channels (`direct.runOrphans`): stored only while there is one. */
function setRunOrphans(next, ids) {
  if (ids.length) next.direct.runOrphans = ids;
  else delete next.direct.runOrphans;
}

/** Where a run ends with one of its own channels still unsettled, say so ("its escrow comes back"). */
function sayRunOrphans(next) {
  if ((next.direct?.runOrphans ?? []).length) next.notice = next.notice ?? 'CHANNEL_NOT_SETTLED';
  return next;
}

/** One refund timer at a time: a new one replaces the last (its tick carries the tag). */
function refundTimer(next, at, now) {
  next.spend.refundWait = `refund-${now}`;
  return { type: 'SCHEDULE', at, event: { type: 'REFUND_TICK', tag: next.spend.refundWait } };
}

/** End the batch: the miner settles the channel cooperatively; `after` is where SETTLED leads. */
function settle(next, after, { continueAfter = false } = {}) {
  next.state = 'SETTLING';
  next.direct.holdUntil = null;
  next.direct.after = after;
  next.direct.continue = continueAfter;
  return out(next, [PERSIST, { type: 'CLOSE_DIRECT' }]);
}

/**
 * The next queued task as a turn, unless the batch must end: "Stop", or the batch has run
 * MAX_BATCH_SECONDS (the miner needs the rest of the channel's window to settle). With nothing queued
 * the channel is held open until then, so a follow-up rides it instead of buying a new one.
 */
function runNextTurn(next, now) {
  const t = firstQueued(next);
  // The batch's limits: 330 s (the miner needs the rest of the window to settle) or the channel's turn
  // limit (one channel per batch). Every batch, the first included, counts toward the per-tap limit (6)
  // (review of the merge, 24 Nov).
  const started = next.direct.batchStartedAt;
  const timeUp = started != null && now - started >= MAX_BATCH_SECONDS * 1000;
  const turnsUp = (next.direct.turns ?? 0) >= DIRECT.maxTurns;
  if (!t) {
    // Only a batch that is answering holds: one whose queue is empty as its payment opens closes at once.
    if (next.state !== 'SPENDING' || next.direct.stopping || timeUp || turnsUp || started == null) return settle(next, 'READY');
    // Held open: a channel costs about the same for one answer or several (two settled devnet channels
    // paid the miner 85% of the escrow each), so a task added before the batch's 330 s are up runs in it.
    next.direct.holdUntil = started + MAX_BATCH_SECONDS * 1000;
    return out(next, [PERSIST, { type: 'SCHEDULE', at: next.direct.holdUntil, event: { type: 'HOLD_ENDED', tag: started } }]);
  }
  if (next.direct.stopping) return settle(next, 'READY');
  if (timeUp || turnsUp) {
    return next.direct.refused ? settle(next, 'MINER_UNAVAILABLE') : settle(next, 'READY', { continueAfter: true });
  }
  next.direct.holdUntil = null;
  next.state = 'SPENDING';
  t.status = 'running';
  t.attempts += 1;
  t.requestId = `${t.id}-${t.attempts}`;
  return out(next, [PERSIST, { type: 'RUN_TURN', taskId: t.id, requestId: t.requestId }]);
}

/** Record a task result; returns the copied ctx and the task, or null if unknown. */
function recordTask(ctx, event, apply) {
  const next = step(ctx);
  const t = findTask(next, event.taskId);
  if (!t) return null;
  apply(t);
  return next;
}

/** Where a payment refused before anything was sent leads (after settling any open channel). */
/** This network lists a miner the app can pay (testnet listed none on 26 Nov 2026). */
const CAN_PAY_A_MINER = NETWORK.readable && NETWORK.miners.length > 0;
const AFTER_BLOCKED = Object.freeze({
  fees: 'NEEDS_FEES', session_ended: 'GRANT_SESSION', budget: 'DONE_THIS_WEEK', limits: 'READY',
  // A stale head refuses while signing (nothing sent) and devnet's finality stalls for tens of
  // seconds about one sample in five: wait and retry like a busy miner, keeping the reason on screen.
  frozen: 'CHAIN_PENDING', locked: 'CHAIN_PENDING', network: 'PAUSED', stale_head: 'MINER_UNAVAILABLE', refused: 'PAUSED',
});
const ERROR_OF = Object.freeze({
  fees: 'NEEDS_FEES', session_ended: 'SESSION_ENDED', budget: 'BUDGET_USED', limits: 'LIMITS',
  frozen: 'PAYMENT_UNRESOLVED', locked: 'PAYMENT_UNRESOLVED', network: 'NETWORK_DOWN', stale_head: 'STALE_HEAD', refused: 'CHAIN_REFUSED',
});

/** Enter `state` from a finished (or never-opened) batch, with its follow-up effects. */
function enter(next, state, now, error) {
  next.state = state;
  if (error) next.error = error;
  switch (state) {
    case 'GRANT_SESSION':
      // The session ended or was revoked on-chain: a fresh key next time, and its fee money back. The
      // balance is read again: the new limit is checked against it.
      if (next.session) next.session.status = 'revoked';
      return out(next, [PERSIST, ...owedSweeps(next), { type: 'READ_BALANCE' }]);
    case 'PAUSED':
      return out(next, [PERSIST, { type: 'HEALTH_CHECK' }]);
    case 'CHAIN_PENDING':
      return out(next, [PERSIST, { type: 'RECOVER_JOURNAL' }]);
    case 'MINER_UNAVAILABLE':
      next.error = error ?? null; // a stale head keeps its reason; "no miner" has none
      // "Stop" was pressed during the turn that ended here: it ends the batch, never a wait that
      // would open a new paid batch (automated review, 23 Nov).
      if (next.direct?.stopping) {
        next.state = 'READY';
        next.error = null; // its reason says "we keep checking", and nothing retries after Stop
        return out(next, [PERSIST]);
      }
      return backoff(next, now);
    default:
      return out(next, [PERSIST]);
  }
}

// ── Fee money (shared by GRANT_SESSION and NEEDS_FEES) ─────────────────────────────────────
/** The fee money is on the session key: READY, or, for a key revoked meanwhile, straight back. */
function feeLanded(next, fee) {
  next.session.fee = { ...fee, status: 'done' };
  if (next.session.status !== 'active') return out(next, [PERSIST, LOCK_KEY, ...owedSweeps(next)]);
  next.state = 'READY';
  return out(next, [PERSIST, LOCK_KEY]);
}

const FEE = {
  FEE_PREPARED: (ctx, e, now) => {
    if (!mine(ctx, e)) return out(ctx);
    const next = step(ctx);
    next.session.fee = { status: 'sent', txHash: e.txHash, eraBirth: e.eraBirth, eraPeriod: e.eraPeriod, amountPlanck: String(DIRECT.feeFloatPlanck), at: now };
    // Saved before it is sent: an unknown outcome is then settled by the chain, never re-signed.
    return out(next, [PERSIST, { type: 'SEND_FEES', txHash: e.txHash }]);
  },
  FEE_RESULT: (ctx, e, now) => {
    if (!mine(ctx, e)) return out(ctx);
    const next = step(ctx);
    const fee = next.session.fee ?? { amountPlanck: String(DIRECT.feeFloatPlanck), at: now };
    if (e.outcome === 'ok') return feeLanded(next, fee);
    if (e.outcome === 'unknown') {
      next.session.fee = { ...fee, status: 'unknown' };
      next.error = { code: 'FEE_UNCONFIRMED', ...(e.message ? { message: e.message } : {}) };
      return out(next, [PERSIST, { type: 'RECONCILE_FEES' }]);
    }
    next.session.fee = { amountPlanck: fee.amountPlanck, at: now, status: 'none' };
    next.error = { code: 'FEE_FAILED', ...(e.message ? { message: e.message } : {}) };
    return out(next, [PERSIST, LOCK_KEY]);
  },
  FEE_RECONCILED: (ctx, e, now) => {
    if (!mine(ctx, e)) return out(ctx);
    const next = step(ctx);
    const fee = next.session.fee ?? { amountPlanck: String(DIRECT.feeFloatPlanck), at: now };
    if (big(e.balancePlanck) >= DIRECT.feeMinPlanck) return feeLanded(next, fee);
    if (e.eraPassed) {
      // Past its era at finality with no money arrived: it can never land, so it may be signed again.
      next.session.fee = { amountPlanck: fee.amountPlanck, at: now, status: 'none' };
      next.error = { code: 'FEE_NOT_SENT' };
      return out(next, [PERSIST, LOCK_KEY]);
    }
    next.error = { code: 'FEE_UNCONFIRMED' };
    return out(next, [PERSIST, { type: 'SCHEDULE', at: now + 20_000, event: { type: 'FEE_RECHECK' } }]);
  },
  FEE_RECHECK: (ctx) => (ctx.session?.fee?.status === 'unknown' || ctx.session?.fee?.status === 'sent' ? out(ctx, [{ type: 'RECONCILE_FEES' }]) : out(ctx)),
};

// ── Transitions, by state ──────────────────────────────────────────────────────────────────
/** @type {Record<string, Record<string, (ctx: Ctx, e: Event, now: number) => {ctx: Ctx, effects: Effect[]}>>} */
const ON = {
  LANDING: {
    START: (ctx) => out(step(ctx, 'CREATE_WALLET')),
    HAVE_BACKUP: (ctx) => out(step(ctx, 'RESTORE_WALLET')),
  },

  CREATE_WALLET: {
    WALLET_CREATED: (ctx, e) => {
      const next = step(ctx, 'BACKUP');
      next.wallet = { address: e.address, keystore: e.keystore };
      next.backup = { downloaded: false, checkOk: false, checkPositions: [...e.checkPositions] };
      return out(next, [PERSIST]);
    },
    // No wallet exists yet, so nothing to wipe (a full wipe would also delete kept copies of
    // unreadable saved data, see storage.js). Saved, so a reload doesn't reopen this screen.
    BACK: (ctx) => out(step(ctx, 'LANDING'), [PERSIST]),
  },

  BACKUP: {
    // The phrase is gone from memory: drop the never-funded wallet, as a reload does. No wipe.
    START_OVER: (ctx) => {
      const next = step(ctx, 'CREATE_WALLET');
      Object.assign(next, { wallet: null, backup: null });
      return out(next, [PERSIST]);
    },
    BACKUP_DOWNLOADED: (ctx) => {
      const next = step(ctx);
      next.backup.downloaded = true;
      return out(next, [PERSIST]);
    },
    CHECK_WORDS: (ctx, e) => {
      const next = step(ctx);
      next.backup.checkOk = e.ok === true;
      if (!next.backup.checkOk) next.error = { code: 'CHECK_WORDS_WRONG' };
      return out(next);
    },
    BACKUP_DONE: (ctx) => {
      if (!ctx.backup?.downloaded || !ctx.backup?.checkOk) return out(ctx);
      const next = step(ctx, 'VERIFY_HUMAN');
      next.backup = null;
      return out(next, [PERSIST, { type: 'READ_BALANCE' }]);
    },
  },

  RESTORE_WALLET: {
    RESTORED: (ctx, e) => {
      const next = step(ctx, 'VERIFY_HUMAN');
      next.wallet = { address: e.address, keystore: e.keystore };
      return out(next, [PERSIST, { type: 'READ_BALANCE' }]);
    },
    RESTORE_FAILED: (ctx, e) => fail(ctx, e.reason ?? 'RESTORE_FAILED', e.message),
    BACK: (ctx) => out(step(ctx, 'LANDING')),
  },

  VERIFY_HUMAN: {
    USE_MY_FLOP: (ctx) => {
      if (!usable(ctx)) return out(ctx);
      const next = funded(step(ctx));
      Object.assign(next.faucet, { routeBaseline: null, routeBaselineAt: null }); // going on with the FLOP ends that trip
      return out(next, [PERSIST]);
    },
    QUICK_GRANT: (ctx, _e, now) => (IN_APP_CLAIM ? startClaim(ctx, now) : out(ctx)),
    // The user is leaving for Flop's faucet page: the balance read now is the one before any FLOP they get
    // there. A second visit during the same trip does not raise it, so a balance read after the FLOP landed (a
    // reload, "Back", a sleeping tab) cannot become the "before". The trip ends when the FLOP is seen arriving,
    // when the user goes on with it, or after the faucet's own 24 h per-wallet wait (a later visit is a new trip
    // even if the last one's FLOP landed unseen). The screen's notice and error stay as they are.
    FAUCET_PAGE_OPENED: (ctx, _e, now) => {
      // Only the faucet-page route uses it; where the app claims in-app, "I've claimed it" works as it always did.
      if (IN_APP_CLAIM) return out(ctx);
      const kept = tripBaseline(ctx, now) != null;
      if (kept || (ctx.balance == null && ctx.faucet.routeBaseline == null)) return out(ctx);
      const next = structuredClone(ctx);
      Object.assign(next.faucet, ctx.balance == null
        ? { routeBaseline: null, routeBaselineAt: null }
        : { routeBaseline: String(ctx.balance.planck), routeBaselineAt: now });
      return out(next, [PERSIST]);
    },
    // "I've claimed it" (in-app claim networks): 1 FLOP more than the last read, as always.
    // "I've sent it" (the faucet-page route): 1 FLOP more than the balance before this trip when the app saw
    // the trip start (the lower of it and the last read). When it did not (the link opened elsewhere, on
    // another device, or over 24 h ago), the last read may already hold the FLOP, so the app does not guess a
    // rise: any usable FLOP counts, and the next screen shows the balance as read.
    VERIFIED_CLAIMED: (ctx, _e, now) => {
      const last = ctx.balance == null ? null : big(ctx.balance.planck);
      if (IN_APP_CLAIM) return waitForBalance(step(ctx), (last ?? 0n) + APP.minUsablePlanck);
      const base = tripBaseline(ctx, now);
      if (base == null) return waitForBalance(step(ctx), APP.minUsablePlanck);
      const before = last != null && last < big(base) ? last : big(base);
      return waitForBalance(step(ctx), before + APP.minUsablePlanck);
    },
  },

  CLAIM_FAUCET: {
    FAUCET_BASELINE: (ctx, e) => {
      if (e.attemptId !== ctx.faucet.attempt?.id) return out(ctx); // an attempt forgotten meanwhile
      const next = step(ctx);
      next.faucet.attempt.balanceBefore = String(e.planck);
      return out(next, [PERSIST]);
    },
    FAUCET_RESULT: (ctx, e, now) => {
      if (e.attemptId !== ctx.faucet.attempt?.id) return out(ctx);
      const next = step(ctx);
      const attempt = next.faucet.attempt;
      Object.assign(attempt, {
        status: e.status,
        ...(e.reason ? { reason: e.reason } : {}),
        ...(e.httpStatus ? { httpStatus: e.httpStatus } : {}),
        ...(e.txHash ? { txHash: e.txHash } : {}),
        ...(e.error ? { error: e.error } : {}),
      });
      // A signed claim (testnet) unlocked the wallet key for it: whatever the faucet said, the key is
      // done (a retry asks for the passphrase again). Elsewhere nothing is unlocked here and this is a no-op.
      if (e.status === 'refused') {
        next.state = 'FAUCET_REFUSED';
        if (Number.isFinite(e.retryAfterSeconds)) next.faucet.nextClaimAt = now + e.retryAfterSeconds * 1000;
        return out(next, [PERSIST, LOCK_KEY]);
      }
      if (e.status === 'unavailable') {
        // No request left the browser, so the claim clock goes back to where it was.
        next.state = 'FAUCET_UNAVAILABLE';
        next.faucet.nextClaimAt = attempt.prevNextClaimAt ?? null;
        return out(next, [PERSIST, LOCK_KEY]);
      }
      attempt.status = 'unknown';
      const before = attempt.balanceBefore;
      const waiting = waitForBalance(next, before == null ? APP.minUsablePlanck : big(before) + APP.minUsablePlanck);
      const [persist, ...rest] = waiting.effects; // PERSIST first, as everywhere: then the key
      return out(waiting.ctx, [persist, LOCK_KEY, ...rest]);
    },
  },

  FAUCET_REFUSED: {
    BACK: (ctx) => out(step(ctx, 'VERIFY_HUMAN'), [PERSIST, { type: 'READ_BALANCE' }]),
  },

  FAUCET_UNAVAILABLE: {
    RETRY: (ctx, _e, now) => (IN_APP_CLAIM ? startClaim(ctx, now) : out(ctx)),
    BACK: (ctx) => out(step(ctx, 'VERIFY_HUMAN'), [PERSIST, { type: 'READ_BALANCE' }]),
  },

  WAIT_FOR_BALANCE: {
    BALANCE_ARRIVED: (ctx, e, now) => {
      if (e.address !== ctx.wallet?.address) return out(ctx); // read for a wallet forgotten meanwhile
      const next = step(ctx);
      next.balance = { planck: String(e.planck), at: now };
      funded(next);
      Object.assign(next.faucet, { routeBaseline: null, routeBaselineAt: null }); // that trip to the faucet page is done
      if (next.faucet.attempt?.status === 'unknown') next.faucet.attempt.status = 'arrived';
      return out(next, [PERSIST]);
    },
    BALANCE_TIMEOUT: (ctx, e, now) => {
      if (e.address !== ctx.wallet?.address) return out(ctx);
      const next = step(ctx, 'FAUCET_UNCONFIRMED');
      if (e.planck != null) next.balance = { planck: String(e.planck), at: now };
      return out(next, [PERSIST]);
    },
  },

  FAUCET_UNCONFIRMED: {
    CHECK_AGAIN: (ctx) => waitForBalance(step(ctx), ctx.faucet.waitTarget ?? APP.minUsablePlanck),
    BACK: (ctx) => out(step(ctx, 'VERIFY_HUMAN'), [PERSIST, { type: 'READ_BALANCE' }]),
  },

  FUNDED: {
    // Only where a miner can be paid (the same rule the screen uses to offer the button): a session made
    // where nothing can be bought would only lock up the wallet's FLOP and its fee money.
    SET_UP_SPENDING: (ctx) => (CAN_PAY_A_MINER ? out(step(ctx, 'GRANT_SESSION'), [PERSIST]) : out(ctx)),
    // The way back to the faucet hub, offered on screen only where there is no miner to set a limit for
    // (testnet, 26 Nov 2026): without it a wallet that got its grant there would rest here for good.
    BACK: (ctx) => out(step(ctx, 'VERIFY_HUMAN'), [PERSIST, { type: 'READ_BALANCE' }]),
  },

  GRANT_SESSION: {
    SIGN_SESSION: (ctx, e, now) => {
      const s = ctx.session;
      if (s?.status === 'active') {
        if (ctx.revoking) return out(ctx); // no fee transfer while a revoke is on its way
        // The chain already has our session: only the session key's fee money may be missing.
        if (s.fee?.status === 'done') return out(step(ctx, 'READY'), [PERSIST, LOCK_KEY]);
        const busyFee = ownerBusy(ctx);
        if (signedByOther(busyFee)) return fail(ctx, 'OWNER_BUSY', busyFee, [LOCK_KEY]);
        return feeStep(step(ctx));
      }
      if (s?.status === 'submitted' || s?.status === 'unknown') return out(step(ctx), [{ type: 'RECONCILE_SESSION' }]);
      // One owner transaction at a time, across the whole app: an agent's limit, its fee money or its
      // revoke in flight would share this one's nonce.
      const busy = ownerBusy(ctx);
      if (signedByOther(busy)) return fail(ctx, 'OWNER_BUSY', busy, [LOCK_KEY]);
      const cap = big(e.capPlanck);
      // At least one batch's most: a smaller cap could never pay for a single channel.
      if (cap < DIRECT.maxChannelPlanck) return fail(ctx, 'CAP_TOO_LOW', undefined, [LOCK_KEY]);
      if (ctx.balance == null) return fail(ctx, 'BALANCE_UNKNOWN', undefined, [LOCK_KEY, { type: 'READ_BALANCE' }]);
      // Kept back: 1 FLOP for the owner's own fees, and the fee money the session key needs.
      if (cap > big(ctx.balance.planck) - APP.feeReservePlanck - DIRECT.feeFloatPlanck) return fail(ctx, 'CAP_TOO_HIGH', undefined, [LOCK_KEY]);
      const next = step(ctx);
      // A saved key that never became active (status 'failed') is reused, so one wallet never
      // ends up with two sessions from retries; a fresh key only after revoke, or the first time.
      const key = s?.status === 'failed' ? { delegate: s.delegate, seed: s.seed } : e.newKey;
      // A retired key that still holds fee money is kept until its sweep lands.
      const retiring = s?.status === 'revoked' && !s.swept ? [{ delegate: s.delegate, seed: s.seed }] : [];
      next.retiredKeys = [...(next.retiredKeys ?? []), ...retiring];
      next.ownKeys = [...new Set([...(next.ownKeys ?? []), key.delegate])];
      next.session = {
        delegate: key.delegate,
        seed: key.seed,
        status: 'submitted',
        capPlanck: String(cap),
        perTxPlanck: String(cap < APP.perTxLimitPlanck ? cap : APP.perTxLimitPlanck),
        dailyPlanck: String(cap),
        submittedAt: now,
        listOnStats: e.listOnStats !== false,
      };
      return out(next, [PERSIST, { type: 'SUBMIT_SESSION', ...(s?.status === 'failed' ? { reused: true } : {}) },
        ...retiring.map((k) => ({ type: 'SWEEP_FEES', delegate: k.delegate }))]);
    },
    SESSION_RESULT: (ctx, e) => {
      if (e.delegate !== ctx.session?.delegate) return out(ctx); // for a session no longer held
      const next = step(ctx);
      if (e.outcome === 'ok') {
        Object.assign(next.session, { status: 'active', ...(e.txHash ? { txHash: e.txHash } : {}), ...chainFields(e) });
        // Step 2 while the key is still unlocked: the session key's fee money.
        return out(next, [PERSIST, preparingFees(next), ...registerIfListed(next), { type: 'READ_BALANCE' }]);
      }
      if (e.outcome === 'unknown') {
        next.session.status = 'unknown';
        next.error = { code: 'SESSION_UNCONFIRMED', ...(e.message ? { message: e.message } : {}) };
        return out(next, [PERSIST, { type: 'RECONCILE_SESSION' }]);
      }
      if (e.outcome === 'ended') return sessionEnded(next);
      next.session.status = 'failed';
      next.error = { code: 'SESSION_FAILED', ...(e.message ? { message: e.message } : {}) };
      return out(next, [PERSIST, LOCK_KEY]);
    },
    RECONCILE_RESULT: (ctx, e) => {
      if (e.delegate !== ctx.session?.delegate) return out(ctx);
      const next = step(ctx);
      if (e.found && e.active) {
        Object.assign(next.session, { status: 'active', ...chainFields(e) });
        return out(next, [PERSIST, preparingFees(next), ...registerIfListed(next), { type: 'READ_BALANCE' }]);
      }
      if (e.error) {
        // The lookup itself failed: still unknown, try again later.
        next.error = { code: 'SESSION_UNCONFIRMED', message: e.error };
        return out(next, [PERSIST, LOCK_KEY]);
      }
      if (e.found) return sessionEnded(next); // landed, but already over: a fresh key next time
      next.session.status = 'failed';
      next.error = { code: 'SESSION_NOT_FOUND' };
      return out(next, [PERSIST, LOCK_KEY]);
    },
    ...FEE,
  },

  READY: {
    // "Ask" with nothing waiting: the task and the tap in one step. With tasks already waiting it only queues
    // (the screen then says "Add to the list" and "Run N tasks"). Refused to start: the task stays queued.
    ASK: (ctx, e, now) => {
      const queued = ANY.ADD_TASK(ctx, e);
      if (queued.ctx === ctx || firstQueued(ctx)) return queued;
      const started = ON.READY.USE_MY_FLOP(queued.ctx, e, now);
      return started.ctx === queued.ctx ? queued : started;
    },
    USE_MY_FLOP: (ctx) => {
      // One batch at a time, and no new spending while a revoke is on its way to the chain.
      if (!firstQueued(ctx) || ctx.revoking || running(ctx)) return out(ctx);
      if (ctx.session?.status !== 'active') return fail(step(ctx, 'GRANT_SESSION'), 'SESSION_NEEDED', undefined, [PERSIST]);
      if (ctx.session.fee?.status !== 'done') return fail(step(ctx, 'GRANT_SESSION'), 'FEE_MISSING', undefined, [PERSIST]);
      const next = step(ctx, 'OPENING');
      next.spend.failures = 0; // every tap gets the full 1, 2, 5, 5, 5-minute waits
      next.spend.batches = 1; // and opens at most APP.maxBatchesPerTap batches
      delete next.spend.passedOver; // and starts with every allowlisted miner
      delete next.spend.overLimit;
      next.direct = { ...freshDirect(), lastSettle: ctx.direct?.lastSettle ?? null };
      return out(next, [PERSIST, { type: 'OPEN_DIRECT' }]);
    },
  },

  OPENING: {
    DIRECT_OPENED: (ctx, e, now) => {
      if (!mine(ctx, e)) return out(ctx);
      const next = step(ctx);
      next.direct.miner = e.miner;
      next.direct.batchStartedAt = now;
      return runNextTurn(next, now);
    },
    DIRECT_OPEN_FAILED: (ctx, e, now) => {
      if (!mine(ctx, e)) return out(ctx);
      const next = step(ctx);
      const after = AFTER_BLOCKED[e.kind];
      // The open itself refused the miner it picked (opening buys nothing): the next allowlisted miner
      // is tried at once, unless "Stop" was pressed or every miner has sat out this round.
      if (!after && e.miner && !next.direct.stopping && firstQueued(next) && passOver(next, e.miner)) return reopen(next);
      // No allowlisted miner ready (or something new while opening: it bought nothing): wait and retry,
      // unless "Stop" was pressed meanwhile: no wait that would open a new paid batch. A channel an
      // earlier batch of this run left unsettled stays said.
      const result = !after
        ? (next.direct.stopping ? out(step(next, 'READY'), [PERSIST]) : backoff(next, now))
        : enter(next, after, now, { code: ERROR_OF[e.kind], ...(e.message ? { message: e.message } : {}) });
      sayRunOrphans(result.ctx);
      return result;
    },
    // Nothing is bought while opening (channels open at the first turn): the batch ends when the open lands.
    STOP: (ctx) => {
      if (ctx.direct.stopping) return out(ctx);
      const next = step(ctx);
      next.direct.stopping = true;
      return out(next, [PERSIST]);
    },
  },

  SPENDING: {
    // While the channel is held open (nothing running), a new task runs at once in it.
    ADD_TASK: (ctx, e, now) => {
      const queued = ANY.ADD_TASK(ctx, e);
      if (ctx.direct.holdUntil == null || running(ctx) || queued.ctx === ctx) return queued;
      // The hold's time is up but its timer has not fired (timers pause while a laptop sleeps): running the
      // task now would end the batch on its time limit and open a new channel by itself. It waits for a tap.
      if (now >= ctx.direct.holdUntil) return settle(queued.ctx, 'READY');
      return runNextTurn(queued.ctx, now);
    },
    HOLD_ENDED: (ctx, e) => {
      if (e.tag !== ctx.direct.batchStartedAt || ctx.direct.holdUntil == null || running(ctx)) return out(ctx);
      return settle(step(ctx), 'READY');
    },
    TURN_DONE: (ctx, e, now) => {
      if (!mine(ctx, e)) return out(ctx);
      const next = recordTask(ctx, e, (t) => Object.assign(t, { status: 'done', answer: e.answer, channelId: e.channelId, gn: e.gn, doneAt: now, ...finishOf(e) }));
      if (!next) return out(ctx);
      next.direct.turns = (next.direct.turns ?? 0) + 1;
      // The waits are counted per tap (USE_MY_FLOP starts them over), never reset by an answer (security
      // audit, 24 Nov).
      return runNextTurn(next, now);
    },
    TURN_FAILED: (ctx, e, now) => {
      if (!mine(ctx, e)) return out(ctx);
      // Refused before it was served (not charged), or the channel cannot serve it ("allowance"; escrow
      // left in a channel comes back by the timeout refund). Never answered either way: the task goes
      // back, and the batch ends into the counted waits after settling (security audit, 24 Nov).
      // A miner whose escrow would pass what is left of the limit (refused before signing) is the same
      // case: another miner may cost less. When none is left, the limit counts as used up.
      if (e.kind === 'miner_rejected' || e.kind === 'allowance' || e.kind === 'budget') {
        const next = recordTask(ctx, e, (t) => { t.status = 'queued'; });
        if (!next) return out(ctx);
        // This batch bought nothing (the runner reports `bought: false` only when the purchase hook never
        // passed): its miner sits out the round and the next one is tried once the lock is let go.
        const nothingBought = e.bought === false && (next.direct.turns ?? 0) === 0 && next.direct.miner;
        // The miners that refused this round because their batch passes what is left of the limit.
        if (nothingBought && e.kind === 'budget') next.spend.overLimit = [...new Set([...(next.spend.overLimit ?? []), next.direct.miner])];
        if (nothingBought && !next.direct.stopping && passOver(next, next.direct.miner)) return settle(next, 'NEXT_MINER');
        if (e.kind !== 'budget') return settle(next, 'MINER_UNAVAILABLE');
        // "Used up" only when no listed miner's batch fits; a round with other refusals waits and tries again.
        const usedUp = !nothingBought || NETWORK.miners.every((m) => next.spend.overLimit.includes(m.id));
        if (!usedUp) return settle(next, 'MINER_UNAVAILABLE');
        next.direct.blocked = { code: ERROR_OF.budget, ...(e.message ? { message: e.message } : {}) };
        return settle(next, AFTER_BLOCKED.budget);
      }
      // This one task fails alone, nothing charged: too large for any channel (nothing bought or sent), or
      // the miner refused this question before serving it (turn_refused: the SDK keeps the channel, which
      // serves on, so the batch goes on in it).
      const next = recordTask(ctx, e, (t) => Object.assign(t, { status: 'failed', error: e.message ?? e.kind }));
      if (!next) return out(ctx);
      if (e.kind === 'turn_refused') next.direct.refused = (next.direct.refused ?? 0) + 1;
      return runNextTurn(next, now);
    },
    TURN_UNKNOWN: (ctx, e) => {
      if (!mine(ctx, e)) return out(ctx);
      // Never re-run automatically: it may have been served and paid. This batch ends.
      const next = recordTask(ctx, e, (t) => Object.assign(t, { status: 'unknown', error: e.message ?? 'answer lost in transit', ...(e.partial ? { answer: e.partial } : {}) }));
      return next ? settle(next, 'READY') : out(ctx);
    },
    SPEND_BLOCKED: (ctx, e) => {
      if (!mine(ctx, e)) return out(ctx);
      // Refused before anything was sent for this task: it goes back to the queue.
      const next = step(ctx);
      const t = running(next);
      if (t) t.status = 'queued';
      const after = AFTER_BLOCKED[e.kind] ?? 'PAUSED';
      next.direct.blocked = { code: ERROR_OF[e.kind] ?? 'CHAIN_REFUSED', ...(e.message ? { message: e.message } : {}) };
      return settle(next, after);
    },
    STOP: (ctx) => {
      if (ctx.direct.stopping) return out(ctx);
      const next = step(ctx);
      next.direct.stopping = true;
      return running(next) ? out(next, [PERSIST]) : settle(next, 'READY');
    },
  },

  SETTLING: {
    SETTLED: (ctx, e, now) => {
      if (!mine(ctx, e)) return out(ctx);
      const next = step(ctx);
      // The SDK's report lists every closed channel in the journal, earlier batches' and ones closed
      // as "never opened" too: "settled" names only channels this batch answered in.
      const started = next.direct.batchStartedAt;
      const answered = new Set(started == null ? [] : next.tasks.filter((t) => t.status === 'done' && t.channelId && (t.doneAt ?? 0) >= started).map((t) => t.channelId));
      next.direct.lastSettle = { channels: e.closed.filter((c) => answered.has(c)), orphaned: e.orphaned.map((o) => o.channel), at: now };
      // The balance is read again: escrow and fees left the wallet.
      const extra = [{ type: 'READ_BALANCE' }];
      // A channel left unsettled by this batch, or by an earlier one of the same automatic run (the
      // next batch's open sees that one as old, and its start clears the notice).
      // The run's own unsettled channels: earlier batches' still in the report (one the miner settled late
      // is gone from it), plus this batch's new ones. Kept on every way out (a batch that settles straight
      // into a miner wait goes on to a follow-on one). Older orphans from earlier runs keep only their timer.
      const stillOrphaned = new Set(e.orphaned.map((o) => o.channel));
      // A channel leaves the run's list only when a report says it CLOSED (settled late, refunded, or never
      // opened). A report that names no orphan is not evidence that it settled: when the chain could not be
      // read while closing, CLOSE_DIRECT sends a placeholder with every list empty, and dropping on that
      // wiped an earlier batch's channel while it was still unsettled (review of a69f0f6, 24 Nov).
      const closed = new Set(e.closed ?? []);
      const runOrphans = [...new Set([...(next.direct.runOrphans ?? []).filter((c) => !closed.has(c)), ...(e.orphanedNew ?? [...stillOrphaned])])];
      setRunOrphans(next, runOrphans);
      sayRunOrphans(next);
      if (e.orphaned.length) {
        const soonest = Math.min(...e.orphaned.map((o) => o.endsAt));
        extra.push(refundTimer(next, soonest + 60_000, now));
      }
      const blocked = next.direct.blocked;
      delete next.direct.blocked;
      const notice = next.notice;
      let result;
      if (e.unresolved.length) {
        // A batch that ended because the session key cannot pay a fee: the SDK journaled the refused
        // purchase as unresolved, so the chain is asked first, and the fee reason waits for the answer.
        if (next.direct.after === 'NEEDS_FEES') next.direct.afterCheck = { state: 'NEEDS_FEES', error: blocked ?? { code: 'NEEDS_FEES' } };
        result = enter(next, 'CHAIN_PENDING', now, next.direct.after === 'NEEDS_FEES' ? (blocked ?? { code: 'NEEDS_FEES' }) : undefined);
      } else if (next.direct.after === 'NEXT_MINER') {
        // The batch bought nothing and its miner sits out the round: the next one, at once. "Stop"
        // pressed meanwhile, or a queue emptied, ends the run instead.
        result = next.direct.stopping || !firstQueued(next) ? enter(next, 'READY', now) : reopen(next);
      } else if (next.direct.after === 'READY' && next.direct.continue && firstQueued(next)) {
        if ((next.spend.batches ?? 1) >= APP.maxBatchesPerTap) {
          // This tap opened its last batch: the rest waits for the next tap (review of a28c8d9, 24 Nov).
          next.notice = next.notice ?? 'TAP_LIMIT';
          result = enter(next, 'READY', now);
        } else {
          // The next batch of this tap (counted above).
          next.spend.batches = (next.spend.batches ?? 1) + 1;
          next.state = 'OPENING';
          next.direct = { ...freshDirect(), lastSettle: next.direct.lastSettle, ...(runOrphans.length ? { runOrphans } : {}) };
          result = out(next, [PERSIST, { type: 'OPEN_DIRECT' }]);
        }
      } else {
        result = enter(next, next.direct.after ?? 'READY', now, blocked);
      }
      result.ctx.notice = result.ctx.notice ?? notice;
      result.effects.push(...extra);
      return result;
    },
    // The settle goes on; "Stop" means no next batch opens by itself afterwards.
    STOP: (ctx) => {
      if (ctx.direct.stopping) return out(ctx);
      const next = step(ctx);
      next.direct.stopping = true;
      next.direct.continue = false;
      return out(next, [PERSIST]);
    },
  },

  MINER_UNAVAILABLE: {
    BACKOFF_ELAPSED: (ctx, e) => {
      if (e.tag !== ctx.spend.wait) return out(ctx);
      if (!firstQueued(ctx)) return out(sayRunOrphans(step(ctx, 'READY')), [PERSIST]);
      if ((ctx.spend.batches ?? 1) >= APP.maxBatchesPerTap) {
        // This tap opened its last batch: the rest waits for the next tap. A channel the run left
        // unsettled keeps its own notice: dropping it is the bug the merge must not reintroduce.
        const done = sayRunOrphans(step(ctx, 'READY'));
        done.notice = done.notice ?? 'TAP_LIMIT';
        return out(done, [PERSIST]);
      }
      const next = step(ctx, 'OPENING');
      next.spend.batches = (next.spend.batches ?? 1) + 1;
      // The same run goes on: a channel an earlier batch left unsettled is still said at its end.
      const runOrphans = ctx.direct?.runOrphans ?? [];
      next.direct = { ...freshDirect(), lastSettle: ctx.direct?.lastSettle ?? null, ...(runOrphans.length ? { runOrphans } : {}) };
      return out(next, [PERSIST, { type: 'OPEN_DIRECT' }]);
    },
    STOP: (ctx) => out(sayRunOrphans(step(ctx, 'READY')), [PERSIST]),
  },

  PAUSED: {
    HEALTH_RESULT: (ctx, e, now) => (e.ok
      ? out(sayRunOrphans(step(ctx, 'READY')), [PERSIST])
      : out(ctx, [{ type: 'SCHEDULE', at: now + APP.healthRetryMs, event: { type: 'HEALTH_TICK' } }])),
    HEALTH_TICK: (ctx) => out(ctx, [{ type: 'HEALTH_CHECK' }]),
  },

  CHAIN_PENDING: {
    RECOVERED: (ctx, e, now) => {
      if (!mine(ctx, e)) return out(ctx);
// Nothing pending: channels the miner never settled get their refund asked for at once. A batch
      // that ended on missing fee money (its purchase unconfirmed, so the chain had to settle it first)
      // goes on to NEEDS_FEES, not READY. The two lines of work recorded that differently — `after`
      // (security audit's merge) and `afterCheck` (the run-orphans work) — so either marker counts.
      if (e.unresolved === 0) {
        const after = ctx.direct?.afterCheck;
        const needsFees = after?.state === 'NEEDS_FEES' || ctx.direct?.after === 'NEEDS_FEES';
        const next = step(ctx, needsFees ? 'NEEDS_FEES' : 'READY');
        if (needsFees) next.error = after?.error ?? { code: 'NEEDS_FEES' };
        if (next.direct) {
          delete next.direct.afterCheck;
          // A channel the chain found settled late leaves the run's list here, and only here: the refund
          // pass skips a channel that is already closed, so nothing else would ever drop it and the run
          // would keep saying "not settled" about a channel the miner did settle (review of a69f0f6).
          const closed = new Set(e.closed ?? []);
          if (closed.size) setRunOrphans(next, (next.direct.runOrphans ?? []).filter((c) => !closed.has(c)));
        }
        return out(sayRunOrphans(next), [PERSIST, { type: 'REFUND_ORPHANS' }]);
      }
      return out(ctx, [{ type: 'SCHEDULE', at: now + 30_000, event: { type: 'RECOVER_TICK' } }]);
    },
    RECOVER_TICK: (ctx) => out(ctx, [{ type: 'RECOVER_JOURNAL' }, { type: 'REFUND_ORPHANS' }]),
  },

  NEEDS_FEES: {
    // Not while a revoke is on its way: the sweep after it could miss money still landing.
    // Nor while an agent's transaction is in flight: they would share the owner's nonce.
    TOP_UP_FEES: (ctx) => {
      if (ctx.session?.status !== 'active' || ctx.revoking) return out(ctx);
      const busy = ownerBusy(ctx);
      if (signedByOther(busy)) return fail(ctx, 'OWNER_BUSY', busy, [LOCK_KEY]);
      return feeStep(step(ctx));
    },
    ...FEE,
  },

  DONE_THIS_WEEK: {
    GET_MORE: (ctx) => out(step(ctx, 'VERIFY_HUMAN'), [PERSIST, { type: 'READ_BALANCE' }]),
  },

  AGENTS: {
    /** Open the form, pre-filled with the defaults (the connector's own reference grant). */
    AGENT_NEW: (ctx) => {
      if (!ctx.wallet) return out(ctx);
      const next = step(ctx);
      next.agents.view = 'form';
      next.agents.draft = null;
      return out(next);
    },
    /** Check the pasted address and the four numbers, then show what they mean. Signs nothing. */
    AGENT_SUBMIT: (ctx, e) => {
      if (!ctx.wallet) return out(ctx);
      const a = validateAddress(e.address, {
        owner: ctx.wallet.address,
        // Every key this app made for itself: the current one, one waiting for its sweep, and one already
        // swept (only ownKeys remembers that one; review, 26 Nov).
        ownDelegates: [ctx.session?.delegate, ...(ctx.retiredKeys ?? []).map((k) => k.delegate), ...(ctx.ownKeys ?? [])].filter(Boolean),
        activeAddresses: (ctx.agents.rows ?? []).filter((r) => r.status === 'active').map((r) => r.address),
      });
      if (!a.ok) return fail(ctx, a.code);
      const l = validateLimits(
        { cap: e.cap, perTx: e.perTx, daily: e.daily, days: e.days },
        {
          balancePlanck: ctx.balance?.planck ?? null,
          feeReservePlanck: APP.feeReservePlanck,
          feeFloatPlanck: DIRECT.feeFloatPlanck,
          minCapPlanck: DIRECT.maxChannelPlanck,
          maxDays: ctx.agents.maxDays ?? AGENT.maxSessionDays,
          sessionCount: ctx.agents.sessionCount ?? 0,
          maxSessions: AGENT.maxSessionsPerOwner,
        },
      );
      if (!l.ok) return fail(ctx, l.code, undefined, l.code === 'BALANCE_UNKNOWN' ? [{ type: 'READ_BALANCE' }] : []);
      const next = step(ctx);
      next.agents.draft = {
        delegate: String(a.address), capPlanck: String(l.capPlanck), perTxPlanck: String(l.perTxPlanck),
        dailyPlanck: String(l.dailyPlanck), days: Number(l.days),
      };
      next.agents.view = 'confirm';
      return out(next);
    },
    AGENT_CANCEL: (ctx) => {
      const next = structuredClone(ctx);
      next.error = null;
      next.notice = null;
      next.agents.view = 'list';
      next.agents.draft = null;
      return out(next);
    },
    /**
     * Sign the two owner transactions: the limit, then its fee money. One at a time across the whole
     * app (they share one nonce), and pressing it twice signs once.
     */
    SIGN_AGENT: (ctx, e, now) => {
      const d = ctx.agents.draft;
      if (!d || !ctx.wallet || ctx.agents.view !== 'confirm') return out(ctx);
      // No separate "something is in flight" guard here: ownerBusy says exactly that, and refuses
      // with a message the user can read. A silent early return left the key unlocked (review of
      // cfc52c9, 24 Nov).
      const busy = ownerBusy(ctx);
      if (busy) return fail(ctx, 'OWNER_BUSY', busy, [LOCK_KEY]);
      const next = step(ctx);
      next.agents.view = 'signing';
      // A retry after a refusal replaces that attempt: two entries for one address would send every
      // later result to the older one (found by review, 24 Nov).
      next.agents.grants = next.agents.grants.filter((g) => g.delegate !== d.delegate);
      // 'preparing': in flight from now (nothing else signs), but nothing is sent until its hash and
      // era are saved (AGENT_SESSION_PREPARED); a reload before that drops it.
      next.agents.grants.push({
        delegate: d.delegate, status: 'preparing', capPlanck: d.capPlanck, perTxPlanck: d.perTxPlanck,
        dailyPlanck: d.dailyPlanck, days: d.days, addedAt: now,
      });
      return out(next, [PERSIST, {
        type: 'SUBMIT_AGENT_SESSION', delegate: d.delegate, capPlanck: d.capPlanck,
        perTxPlanck: d.perTxPlanck, dailyPlanck: d.dailyPlanck, days: d.days,
      }]);
    },
    AGENT_DONE: (ctx) => {
      const next = step(ctx);
      next.agents.view = 'list';
      next.agents.draft = null;
      return out(next, [PERSIST, { type: 'READ_AGENT_SESSIONS' }]);
    },
    /** Turn one agent's limit off. One owner signature, so nothing else may be in flight. */
    AGENT_REVOKE: (ctx, e, now) => {
      // Every refusal locks the key the card's panel just unlocked, and says why (review, 26 Nov).
      if (appKeyInUse(ctx, e.delegate)) return fail(ctx, 'SAME_AS_APP_KEY', undefined, [LOCK_KEY]);
      if (agentGrant(ctx, e.delegate)?.revoking) return fail(ctx, 'OWNER_BUSY', 'AGENT_REVOKE', [LOCK_KEY]);
      const busy = ownerBusy(ctx);
      if (busy) return fail(ctx, 'OWNER_BUSY', busy, [LOCK_KEY]);
      const next = step(ctx);
      const g = ensureAgentGrant(next, e.delegate, now);
      if (!g) return fail(ctx, 'AGENT_NO_LIMIT', undefined, [LOCK_KEY]); // no such limit, here or on the chain
      g.revoking = true;
      delete g.revokeNote; // the next action on its card: the last turn-off's answer is old news
      return out(next, [PERSIST, { type: 'REVOKE_AGENT_SESSION', delegate: e.delegate }]);
    },
    /** One more transfer of network fees to an agent whose float has run down. */
    AGENT_TOP_UP: (ctx, e, now) => {
      const known = agentGrant(ctx, e.delegate);
      // The chain decides whether there is a limit here: a saved record that says failed, ended or
      // off can be stale (an unconfirmed limit looked up before it landed, then landed).
      const row = (ctx.agents?.rows ?? []).find((r) => r.address === e.delegate);
      const liveRow = row?.status === 'active';
      // …and the other way round: a limit the chain shows as over gets no more fee money, whatever
      // this device saved (a reload during the fee step leaves 'fee'; review, 26 Nov).
      if (row?.status === 'ended') return fail(ctx, 'AGENT_SESSION_ENDED', undefined, [LOCK_KEY]);
      if (!liveRow && !(known && (known.status === 'active' || known.status === 'fee'))) return fail(ctx, 'AGENT_NO_LIMIT', undefined, [LOCK_KEY]);
      const busy = ownerBusy(ctx);
      if (busy) return fail(ctx, 'OWNER_BUSY', busy, [LOCK_KEY]);
      const next = step(ctx);
      const grant = ensureAgentGrant(next, e.delegate, now);
      if (!grant) return fail(ctx, 'AGENT_NO_LIMIT', undefined, [LOCK_KEY]);
      if (liveRow) grant.status = 'active';
      delete grant.revokeNote; // the next action on its card: the last turn-off's answer is old news
      grant.fee = { status: 'preparing', amountPlanck: String(DIRECT.feeFloatPlanck) };
      // `topUp`: send what was asked for, whatever the agent already holds (review of 4192147).
      return out(next, [PERSIST, { type: 'PREPARE_AGENT_FEES', delegate: e.delegate, topUp: true }]);
    },
    CLOSE_AGENTS: (ctx) => {
      const back = AGENT_HOSTS.has(ctx.agents.from) ? ctx.agents.from : 'READY';
      const next = step(ctx, back);
      next.agents = { ...next.agents, view: 'list', draft: null, from: null };
      // PAUSED and CHAIN_PENDING leave themselves through a scheduled retry. That timer fired while
      // this screen was open, and nothing here handled it, so re-arm their own step or the screen
      // would come back saying it is still checking and never check (review, 24 Nov).
      const rearm = back === 'PAUSED' ? [{ type: 'HEALTH_CHECK' }]
        : back === 'CHAIN_PENDING' ? [{ type: 'RECOVER_JOURNAL' }] : [];
      // Whatever was signed here paid network fees, refused ones included: the screen it goes back to
      // weighs the balance (enough for a limit?), so it is read again rather than shown from before.
      return out(next, [PERSIST, ...rearm, { type: 'READ_BALANCE' }]);
    },
  },
};

/** The owner's fee transfer to the session key is signed but its outcome not known yet. */
export const feeInFlight = (ctx) => ['preparing', 'sent', 'unknown'].includes(ctx.session?.fee?.status);

/** Resting states where "Revoke" is offered (not while a batch runs: "Stop" first). */
const REVOKABLE = new Set(['READY', 'GRANT_SESSION', 'PAUSED', 'DONE_THIS_WEEK', 'NEEDS_FEES', 'CHAIN_PENDING']);

/** Events every state accepts. */
const ANY = {
  // Always acts when asked, even on LANDING: it is also the way out of a frozen screen.
  FORGET_DEVICE: () => out(initialContext(), [{ type: 'WIPE' }]),

  // ── AI agents: the screen, and every result of its two owner transactions ────────────────
  /** Open "Give an AI agent a limit" from a resting screen (never mid-batch: "Stop" first). */
  OPEN_AGENTS: (ctx) => {
    // The setup screens' own results (SESSION_RESULT, FEE_*) are handled by those states only. Coming
    // here while one is in flight would drop them and leave the fee stuck (review of 4192147, 24 Nov).
    if (!agentsOpenable(ctx)) return out(ctx);
    const next = step(ctx, 'AGENTS');
    next.agents = { ...freshAgents(), ...(ctx.agents ?? {}), view: 'list', from: ctx.state };
    return out(next, [PERSIST, { type: 'READ_AGENT_SESSIONS' }]);
  },
  /** The chain's own answer about this wallet's sessions, and what the screen shows. */
  AGENTS_LISTED: (ctx, e, now) => {
    if (!ctx.agents) return out(ctx);
    // A copy, not step(): what the screen is saying (an error, a notice) stays.
    const next = structuredClone(ctx);
    next.agents.rows = e.rows;
    next.agents.sessionCount = e.sessionCount ?? next.agents.sessionCount;
    if (e.maxDays != null) next.agents.maxDays = e.maxDays;
    next.agents.at = now;
    return out(next);
  },
  /** The limit is signed: its hash and era are saved BEFORE it is sent, so the chain can settle it. */
  AGENT_SESSION_PREPARED: (ctx, e) => {
    if (agentGrant(ctx, e.delegate)?.status !== 'preparing') return out(ctx); // nothing to send it for
    const next = agentStep(ctx, e.delegate);
    Object.assign(agentGrant(next, e.delegate), { status: 'submitted', txHash: e.txHash, eraBirth: e.eraBirth, eraPeriod: e.eraPeriod });
    return out(next, [PERSIST, { type: 'SEND_AGENT_SESSION', delegate: e.delegate, txHash: e.txHash }]);
  },
  AGENT_SESSION_RESULT: (ctx, e, now) => {
    const grant = agentGrant(ctx, e.delegate);
    if (!grant) return out(ctx); // for a grant this device no longer holds
    const next = agentStep(ctx, e.delegate);
    const g = agentGrant(next, e.delegate);
    if (e.outcome === 'ok') {
      g.status = 'fee';
      if (e.txHash) g.txHash = e.txHash;
      // Step 2 while the key is still unlocked: the agent's fee money, marked in flight first, so
      // nothing else signs while it is on its way.
      return out(next, [PERSIST, preparingAgentFees(g)]);
    }
    if (e.outcome === 'unknown') {
      g.status = 'unknown';
      say(next, { code: 'AGENT_LIMIT_UNCONFIRMED', ...(e.message ? { message: e.message } : {}) }, e.delegate);
      return out(next, [PERSIST, { type: 'RECONCILE_AGENT_SESSION', delegate: g.delegate }]);
    }
    if (e.outcome === 'ended') {
      g.status = 'ended';
      say(next, { code: 'AGENT_SESSION_ENDED', ...(e.message ? { message: e.message } : {}) }, e.delegate);
      backToConfirm(next, e.delegate);
      return out(next, [PERSIST, ...lockIfFree(next)]);
    }
    g.status = 'failed';
    say(next, { code: e.code ?? 'AGENT_LIMIT_FAILED', ...(e.message ? { message: e.message } : {}) }, e.delegate);
    backToConfirm(next, e.delegate);
    return out(next, [PERSIST, ...lockIfFree(next)]);
  },
  AGENT_RECONCILED: (ctx, e, now) => {
    const grant = agentGrant(ctx, e.delegate);
    // Only an unconfirmed limit is settled here: a late answer must never start its fee step twice.
    if (!grant || !['submitted', 'unknown'].includes(grant.status)) return out(ctx);
    const next = agentStep(ctx, e.delegate);
    const g = agentGrant(next, e.delegate);
    if (e.error) {
      // The lookup failed, not the grant: keep asking until the chain answers, so an unknown grant
      // never holds the wallet's key for the rest of the session. Once its era is known to be over,
      // a failed read is one more of its last few looks.
      say(next, { code: 'AGENT_LIMIT_UNCONFIRMED', message: e.error }, e.delegate);
      const again = !g.eraOver || lateCheck(g);
      return out(next, [PERSIST, ...lockIfFree(next), ...(again ? [{ type: 'SCHEDULE', at: now + 25_000, event: { type: 'AGENT_RECONCILE_TICK', delegate: e.delegate } }] : [])]);
    }
    if (e.found && e.active) {
      g.status = 'fee';
      delete g.eraOver;
      delete g.checks;
      // Another owner transaction in flight (this one no longer held the key): never a second
      // signature at once. The limit waits for its fee money, which the user sends from the list.
      if (ownerBusy(next)) {
        g.fee = { status: 'none', amountPlanck: String(DIRECT.feeFloatPlanck), at: now };
        return out(next, [PERSIST, { type: 'READ_AGENT_SESSIONS' }]);
      }
      return out(next, [PERSIST, preparingAgentFees(g)]);
    }
    // Not live on chain. Only the era and the block settle that: before the era is over at finality
    // it can still land (a node that lags, or still in the pool), and a row that is over may be an
    // older limit for the same address (review, 26 Nov).
    if (e.eraPassed && e.included === false) {
      g.status = 'failed';
      say(next, { code: 'AGENT_NOT_FOUND' }, e.delegate);
      backToConfirm(next, e.delegate);
      return out(next, [PERSIST, ...lockIfFree(next)]);
    }
    if (e.eraPassed && e.included === true && e.found) {
      g.status = 'ended';
      say(next, { code: 'AGENT_SESSION_ENDED' }, e.delegate);
      backToConfirm(next, e.delegate);
      return out(next, [PERSIST, ...lockIfFree(next)]);
    }
    say(next, { code: 'AGENT_LIMIT_UNCONFIRMED' }, e.delegate);
    const tick = { type: 'SCHEDULE', at: now + 20_000, event: { type: 'AGENT_RECONCILE_TICK', delegate: e.delegate } };
    // (An era once seen over stays over: a "not passed" after that is a read that failed.)
    if (!e.eraPassed && !g.eraOver) return out(next, [PERSIST, tick]);
    // Its era is over and the block scan could not settle it: it can never land now, so the key is
    // free again; it stays "not confirmed" and is never signed again by itself.
    return out(next, [PERSIST, ...lockIfFree(next), ...(lateCheck(g) ? [tick] : [])]);
  },
  AGENT_FEE_PREPARED: (ctx, e, now) => {
    const grant = agentGrant(ctx, e.delegate);
    if (!grant) return out(ctx);
    const next = agentStep(ctx, e.delegate);
    const g = agentGrant(next, e.delegate);
    // Saved before it is sent: an unknown outcome is settled by balance and era, never re-signed.
    g.fee = {
      status: 'sent', txHash: e.txHash, eraBirth: e.eraBirth, eraPeriod: e.eraPeriod,
      amountPlanck: String(DIRECT.feeFloatPlanck), at: now,
      ...(e.beforePlanck == null ? {} : { beforePlanck: String(e.beforePlanck) }),
    };
    return out(next, [PERSIST, { type: 'SEND_AGENT_FEES', delegate: g.delegate, txHash: e.txHash }]);
  },
  AGENT_FEE_RESULT: (ctx, e, now) => {
    const grant = agentGrant(ctx, e.delegate);
    if (!grant) return out(ctx);
    const next = agentStep(ctx, e.delegate);
    const g = agentGrant(next, e.delegate);
    const fee = g.fee ?? { amountPlanck: String(DIRECT.feeFloatPlanck), at: now };
    if (e.outcome === 'ok' || e.skipped) return agentFeeLanded(next, g, fee);
    if (e.outcome === 'unknown') {
      g.fee = { ...fee, status: 'unknown' };
      say(next, { code: 'AGENT_FEE_UNCONFIRMED', ...(e.message ? { message: e.message } : {}) }, e.delegate);
      return out(next, [PERSIST, { type: 'RECONCILE_AGENT_FEES', delegate: g.delegate }]);
    }
    // The limit itself is on chain; only its fee money is missing, and that can be sent again.
    g.fee = { amountPlanck: fee.amountPlanck, at: now, status: 'none' };
    g.status = 'active';
    say(next, { code: 'AGENT_FEE_FAILED', ...(e.message ? { message: e.message } : {}) }, e.delegate);
    leaveSigning(next, e.delegate, 'list');
    return out(next, [PERSIST, ...lockIfFree(next), { type: 'READ_AGENT_SESSIONS' }]);
  },
  AGENT_FEE_RECONCILED: (ctx, e, now) => {
    const grant = agentGrant(ctx, e.delegate);
    if (!grant) return out(ctx);
    const next = agentStep(ctx, e.delegate);
    const g = agentGrant(next, e.delegate);
    const fee = g.fee ?? { amountPlanck: String(DIRECT.feeFloatPlanck), at: now };
    // Two kinds of evidence, and they are not equal:
    //  - the transaction in a block (e.included): definitive, either way;
    //  - the balance, which can only ever prove ARRIVAL (it rose). It can never prove absence: an
    //    agent spends what it holds, so a small or zero rise means nothing (security review, 24 Nov).
    const before = fee.beforePlanck == null ? null : big(fee.beforePlanck);
    const rose = before != null
      ? big(e.balancePlanck) >= before + (DIRECT.feeFloatPlanck * 8n) / 10n
      : big(e.balancePlanck) >= DIRECT.feeMinPlanck;
    if (e.included === true || rose) return agentFeeLanded(next, g, fee);
    if (e.eraPassed && e.included === false) {
      // In no block, and past its era: it can never land, so it may be signed again.
      g.fee = { amountPlanck: fee.amountPlanck, at: now, status: 'none' };
      g.status = 'active';
      say(next, { code: 'AGENT_FEE_NOT_SENT' }, e.delegate);
      leaveSigning(next, e.delegate, 'list');
      return out(next, [PERSIST, ...lockIfFree(next), { type: 'READ_AGENT_SESSIONS' }]);
    }
    say(next, { code: 'AGENT_FEE_UNCONFIRMED' }, e.delegate);
    const recheck = { type: 'SCHEDULE', at: now + 20_000, event: { type: 'AGENT_FEE_RECHECK', delegate: g.delegate } };
    // An era once seen over stays over: a "not passed" after that is a read that failed (the runner
    // reports a failed read that way), so it counts as one of the last few looks.
    if (!e.eraPassed && !g.fee?.eraOver) return out(next, [PERSIST, recheck]);
    // Past its era, and the block scan could not settle it (a node that would not give a block): it
    // can never land now, so it no longer holds the wallet's key. Whether it arrived is not
    // established: it stays unconfirmed and is never re-sent by itself (review, 26 Nov).
    return out(next, [PERSIST, ...(g.fee && lateCheck(g.fee) ? [recheck] : [])]);
  },
  /** A lookup that failed is simply asked again: an unconfirmed grant must not block the wallet. */
  AGENT_RECONCILE_TICK: (ctx, e) => (agentGrant(ctx, e.delegate)?.status === 'unknown'
    ? out(ctx, [{ type: 'RECONCILE_AGENT_SESSION', delegate: e.delegate }]) : out(ctx)),
  AGENT_FEE_RECHECK: (ctx, e) => {
    const fee = agentGrant(ctx, e.delegate)?.fee?.status;
    return fee === 'unknown' || fee === 'sent' ? out(ctx, [{ type: 'RECONCILE_AGENT_FEES', delegate: e.delegate }]) : out(ctx);
  },
  /** The turn-off is signed: its hash and era are saved BEFORE it is sent, so the chain can settle it. */
  AGENT_REVOKE_PREPARED: (ctx, e) => {
    const grant = agentGrant(ctx, e.delegate);
    if (!grant?.revoking || grant.revoke) return out(ctx); // not asked for, or already on its way
    const next = agentStep(ctx, e.delegate);
    agentGrant(next, e.delegate).revoke = { txHash: e.txHash, eraBirth: e.eraBirth, eraPeriod: e.eraPeriod };
    return out(next, [PERSIST, { type: 'SEND_AGENT_REVOKE', delegate: e.delegate, txHash: e.txHash }]);
  },
  /**
   * The SDK would not sign the turn-off against a stale finalized head, so it goes the SDK's own way:
   * the time it is sent is saved first (a reload then still waits for it), and it is sent once.
   */
  AGENT_REVOKE_PLAIN: (ctx, e, now) => {
    const grant = agentGrant(ctx, e.delegate);
    if (!grant?.revoking || grant.revoke) return out(ctx); // not asked for, or already on its way
    const next = agentStep(ctx, e.delegate);
    agentGrant(next, e.delegate).revoke = { plainAt: now, ...(e.bestBlock == null ? {} : { plainBlock: e.bestBlock }) };
    return out(next, [PERSIST, { type: 'SEND_AGENT_REVOKE_PLAIN', delegate: e.delegate }]);
  },
  AGENT_REVOKE_RESULT: (ctx, e) => {
    const grant = agentGrant(ctx, e.delegate);
    if (!grant) return out(ctx);
    if (e.ok) return revokeLanded(agentStep(ctx, e.delegate), e.delegate);
    if (e.unknown) {
      // It may still land: "Turning off…" stays and nothing else signs until the chain settles it
      // (SPEC: the flag clears only on a chain-backed result; review, 26 Nov).
      const next = agentStep(ctx, e.delegate);
      say(next, { code: 'AGENT_REVOKE_UNCONFIRMED' }, e.delegate);
      return out(next, [PERSIST, { type: 'RECONCILE_AGENT_REVOKE', delegate: e.delegate }]);
    }
    // Refused for sure: nothing was sent, the pool refused it, or it failed in a finalized block.
    const next = agentStep(ctx, e.delegate);
    const g = agentGrant(next, e.delegate);
    g.revoking = false;
    delete g.revoke;
    // Saying which: the chain refused it, the network turned it away, or nothing was sent and why.
    turnOffStillOn(next, e.delegate, e.code ?? 'AGENT_REVOKE_FAILED');
    return out(next, [PERSIST, ...lockIfFree(next)]);
  },
  AGENT_REVOKE_RECONCILED: (ctx, e, now) => {
    const grant = agentGrant(ctx, e.delegate);
    if (!grant?.revoking || !grant.revoke) return out(ctx);
    const recheck = (ms) => ({ type: 'SCHEDULE', at: now + ms, event: { type: 'AGENT_REVOKE_RECHECK', delegate: e.delegate } });
    // The row is no longer counted, or the turn-off is in a block and succeeded: it is off.
    if (e.off || e.included === true) return revokeLanded(agentStep(ctx, e.delegate), e.delegate);
    // Sent the SDK's own way: no era of its own. The chain's blocks bound the wait; this device's
    // clock only when the chain could not be read (or no block was saved with it).
    if (grant.revoke.plainAt != null) {
      const { plainAt, plainBlock } = grant.revoke;
      const byChain = plainBlock != null && e.bestBlock != null;
      const over = byChain ? e.bestBlock > plainBlock + PLAIN_REVOKE_BLOCKS : now - plainAt >= PLAIN_REVOKE_UNREADABLE_MS;
      if (!over) return out(ctx, [recheck(e.error ? 25_000 : 20_000)]);
      const next = agentStep(ctx, e.delegate);
      const g = agentGrant(next, e.delegate);
      g.revoking = false;
      delete g.revoke;
      turnOffStillOn(next, e.delegate, byChain ? 'AGENT_REVOKE_NOT_CONFIRMED' : 'AGENT_REVOKE_NOT_CHECKED');
      return out(next, [PERSIST, ...lockIfFree(next), { type: 'READ_AGENT_SESSIONS' }]);
    }
    // The lookup failed, not the turn-off: ask again (the era bounds the wait once a read gets through).
    if (e.error) return out(ctx, [recheck(25_000)]);
    if (!e.eraPassed) return out(ctx, [recheck(20_000)]);
    // Its era is over at finality and the row still reads active: it can never land now. The flag
    // clears and the card says it is still on; turning it off again is a new signature.
    const next = agentStep(ctx, e.delegate);
    const g = agentGrant(next, e.delegate);
    g.revoking = false;
    delete g.revoke;
    turnOffStillOn(next, e.delegate, 'AGENT_REVOKE_NOT_SENT');
    return out(next, [PERSIST, ...lockIfFree(next), { type: 'READ_AGENT_SESSIONS' }]);
  },
  AGENT_REVOKE_RECHECK: (ctx, e) => {
    const grant = agentGrant(ctx, e.delegate);
    return grant?.revoking && grant.revoke ? out(ctx, [{ type: 'RECONCILE_AGENT_REVOKE', delegate: e.delegate }]) : out(ctx);
  },

  REVOKE: (ctx) => {
    if (!REVOKABLE.has(ctx.state) || ctx.session?.status !== 'active' || ctx.revoking) return out(ctx);
    // One owner transaction at a time, across the whole app: an agent's grant, its fee money or its
    // revoke would share this transaction's nonce.
    const busy = ownerBusy(ctx);
    if (busy === 'AGENT_LIMIT' || busy === 'AGENT_FEE' || busy === 'AGENT_REVOKE') return fail(ctx, 'OWNER_BUSY', busy, [LOCK_KEY]);
    // Not while the fee transfer to the session key is unconfirmed: the sweep after a revoke would
    // read the key before that money lands and retire it with the money on it.
    if (feeInFlight(ctx)) return out(ctx);
    const next = step(ctx);
    next.revoking = true;
    return out(next, [{ type: 'REVOKE_SESSION' }]);
  },
  REVOKE_RESULT: (ctx, e) => {
    // A result for a session this device no longer holds (forgotten, maybe set up again, while the
    // revoke was on its way) changes nothing: it must not mark the new session revoked.
    if (!ctx.session || e.delegate !== ctx.session.delegate) return out(ctx);
    if (!e.ok) {
      const failed = fail(ctx, 'REVOKE_FAILED', e.message, [LOCK_KEY]);
      failed.ctx.revoking = false;
      return failed;
    }
    // The chain has it revoked: record that wherever the app is now; only a resting state moves on.
    const next = step(ctx, REVOKABLE.has(ctx.state) ? 'GRANT_SESSION' : ctx.state);
    if (next.session) next.session.status = 'revoked';
    next.revoking = false;
    // The retired key sends its leftover fee money back (once no channel is open or orphaned).
    return out(next, [PERSIST, LOCK_KEY, { type: 'READ_BALANCE' }, { type: 'SWEEP_FEES', delegate: e.delegate }]);
  },
  SWEEP_RESULT: (ctx, e, now) => {
    if (e.outcome === 'waiting') return out(ctx); // retried at the next page load or refund
    // Unknown (devnet's finality stalls outlast the SDK's wait): look again in a minute, where the
    // key's balance decides, before telling the user anything.
    if (e.outcome === 'unknown' && !e.retry) return out(ctx, [{ type: 'SCHEDULE', at: now + 60_000, event: { type: 'SWEEP_TICK', delegate: e.delegate } }]);
    const next = structuredClone(ctx);
    if (e.outcome === 'ok') {
      if (next.session?.delegate === e.delegate) next.session.swept = true;
      next.retiredKeys = (next.retiredKeys ?? []).filter((k) => k.delegate !== e.delegate);
      return out(next, [PERSIST]);
    }
    next.notice = 'SWEEP_FAILED';
    return out(next);
  },
  SWEEP_TICK: (ctx, e) => (owedSweeps(ctx).some((x) => x.delegate === e.delegate)
    ? out(ctx, [{ type: 'SWEEP_FEES', delegate: e.delegate, retry: true }]) : out(ctx)),
  /** A verified answer the journal kept for a task a reload left "unknown" (nothing is sent or paid again). */
  ANSWER_RESTORED: (ctx, e, now) => {
    if (!mine(ctx, e)) return out(ctx);
    const t = findTask(ctx, e.taskId);
    if (!t || t.status !== 'unknown' || t.requestId !== e.requestId) return out(ctx);
    // A copy, not step(): what the screen is saying (error, notice) stays.
    const next = structuredClone(ctx);
    const task = findTask(next, e.taskId);
    Object.assign(task, { status: 'done', answer: e.answer, channelId: e.channelId, gn: e.gn, doneAt: task.doneAt ?? now, ...finishOf(e) });
    delete task.error;
    return out(next, [PERSIST]);
  },
  STATS_REGISTERED: (ctx, e) => {
    if (ctx.session?.status !== 'active' || ctx.session.registered || e.delegate !== ctx.session.delegate) return out(ctx);
    const next = structuredClone(ctx);
    next.session.registered = true;
    return out(next, [PERSIST]);
  },
  BALANCE: (ctx, e, now) => {
    if (e.address !== ctx.wallet?.address) return out(ctx); // read for a wallet forgotten meanwhile
    const next = structuredClone(ctx);
    next.balance = { planck: String(e.planck), at: now };
    // What the session has spent on-chain, when the read was for the session this device holds.
    if (e.sessionSpentPlanck != null && next.session && e.delegate === next.session.delegate) next.session.spentPlanck = String(e.sessionSpentPlanck);
    return out(next);
  },
  // "Ask" outside READY is "Add to the list" in the words of that state (SPENDING runs it in a held channel).
  ASK: (ctx, e, now) => (ON[ctx.state]?.ADD_TASK ?? ANY.ADD_TASK)(ctx, e, now),
  ADD_TASK: (ctx, e) => {
    if (!ctx.wallet) return out(ctx);
    const next = structuredClone(ctx);
    next.tasks.push({ ...e.task, status: 'queued', attempts: 0 });
    return out(next, [PERSIST]);
  },
  REMOVE_TASK: (ctx, e) => {
    const t = findTask(ctx, e.taskId);
    if (!t || t.status === 'running') return out(ctx);
    const next = structuredClone(ctx);
    next.tasks = next.tasks.filter((x) => x.id !== e.taskId);
    return out(next, [PERSIST]);
  },
  // Orphaned channels: their escrow comes back through a timeout once their window has ended.
  // A refund pass that failed (connection lost, journal busy): keep the 5-minute retries going.
  REFUNDS_FAILED: (ctx, e, now) => {
    if (!ctx.session || e.delegate !== ctx.session.delegate) return out(ctx);
    const next = structuredClone(ctx);
    return out(next, [refundTimer(next, now + 5 * 60_000, now)]);
  },
  // Only the newest refund timer counts (each refund result replaces it), so timers never pile up.
  REFUND_TICK: (ctx, e) => (ctx.session && (e.tag == null || e.tag === ctx.spend?.refundWait) ? out(ctx, [{ type: 'REFUND_ORPHANS' }]) : out(ctx)),
  REFUNDS_DONE: (ctx, e, now) => {
    if (!mine(ctx, e)) return out(ctx);
    const next = structuredClone(ctx);
    const effects = [];
    // A channel refunded or found closed leaves the run's list: it is no longer said at the run's end.
    const gone = new Set(e.results.filter((r) => r.outcome === 'refunded' || r.outcome === 'closed').map((r) => r.channel));
    const listed = next.direct?.runOrphans ?? [];
    if (next.direct) setRunOrphans(next, listed.filter((c) => !gone.has(c)));
    const waiting = e.results.some((r) => r.outcome === 'not_yet' || r.outcome === 'unknown' || r.outcome === 'failed');
    if (e.results.some((r) => r.outcome === 'refunded')) next.notice = 'CHANNEL_REFUNDED';
    // None of the run's channels is left waiting: "its escrow comes back" is no longer news. A notice
    // saved without a list (an older version of the app) goes once no channel at all is waiting.
    else if (next.notice === 'CHANNEL_NOT_SETTLED' && (listed.length ? !(next.direct?.runOrphans ?? []).length : !waiting)) next.notice = null;
    // Saved at once: a reload must not bring back a "not settled" already answered.
    effects.push(PERSIST);
    if (e.results.some((r) => r.outcome === 'not_yet' || r.outcome === 'unknown')) effects.push(refundTimer(next, now + 5 * 60_000, now));
    // A refund may have been what a revoked key's sweep was waiting for.
    effects.push(...owedSweeps(next));
    return out(next, effects);
  },
  /**
   * The page-load journal check runs in EVERY state (resume pushes RECOVER_JOURNAL), and its report names
   * the channels the chain now shows closed — including one the miner settled late. CHAIN_PENDING has a
   * handler of its own (it also drives the fee-blocked path); everywhere else this is the only place that
   * report is read. Without it a reload while PAUSED kept the channel on the run's list, so the return to
   * READY said the miner never settled a channel it did settle (review of dc57463, 24 Nov).
   */
  RECOVERED: (ctx, e) => {
    const listed = ctx.direct?.runOrphans ?? [];
    const closed = new Set(e.closed ?? []);
    if (!listed.some((c) => closed.has(c))) return out(ctx);
    const next = structuredClone(ctx);
    setRunOrphans(next, listed.filter((c) => !closed.has(c)));
    // Nothing left waiting: the message is answered, so it stops being shown (as REFUNDS_DONE does).
    if (!(next.direct.runOrphans ?? []).length && next.notice === 'CHANNEL_NOT_SETTLED') next.notice = null;
    return out(next, [PERSIST]); // saved at once: a reload must not bring back an answered message
  },
};

/**
 * @param {Ctx} ctx
 * @param {Event} event
 * @param {number} now  milliseconds since epoch, supplied by the caller
 * @returns {{ctx: Ctx, effects: Effect[]}}
 */
export function transition(ctx, event, now) {
  const handler = ON[ctx.state]?.[event.type] ?? ANY[event.type];
  return handler ? handler(ctx, event, now) : out(ctx);
}

/**
 * Page load: turn half-finished work into its safe "unknown" form and restart waits.
 * @param {Ctx} saved
 * @param {number} now
 * @returns {{ctx: Ctx, effects: Effect[]}}
 */
export function resume(saved, now) {
  const next = structuredClone(saved);
  const effects = [];
  next.revoking = false; // a revoke in flight did not survive the reload; tapping Revoke again settles it
  next.direct = { ...freshDirect(), ...(next.direct ?? {}), stopping: false, continue: false };
  // Agents: a signature already sent turns into "the chain decides", exactly as the session's own do.
  next.agents = { ...freshAgents(), ...(next.agents ?? {}) };
  next.ownKeys = [...new Set([...(next.ownKeys ?? []), next.session?.delegate, ...(next.retiredKeys ?? []).map((k) => k.delegate)].filter(Boolean))];
  next.agents.draft = null;
  // Every view after a reload is the list: a half-filled form, a confirm screen with no draft or a
  // signing screen would show numbers nobody can act on (SPEC: "AGENTS, list").
  next.agents.view = 'list';
  for (const g of next.agents.grants) {
    // Still being signed: its hash was never saved, so it was never sent.
    if (g.status === 'preparing') g.status = 'failed';
    if (g.status === 'submitted') g.status = 'unknown';
    // A new page load starts a new round of late checks.
    delete g.checks;
    if (g.fee) delete g.fee.checks;
    // A turn-off that was never sent (no hash saved) did not survive the reload: the button works again.
    // One that was sent may still land: it stays in flight and the chain settles it (below).
    if (g.revoking && !g.revoke) g.revoking = false;
    if (g.fee?.status === 'sent') g.fee.status = 'unknown';
    // One still being prepared was never saved, so never sent: it is signed again when asked.
    if (g.fee?.status === 'preparing') g.fee.status = 'none';
    // A limit whose fee step never started is finished from the list, not left looking in flight.
    if (g.status === 'fee' && g.fee?.status === 'none') delete g.fee;
  }
  if (next.session?.status === 'submitted') next.session.status = 'unknown';
  // A fee transfer that was signed (and maybe sent): the chain decides, never a second signature.
  if (next.session?.fee?.status === 'sent') next.session.fee.status = 'unknown';
  // One still being prepared was never saved, so never sent: it is signed again when asked.
  if (next.session?.fee?.status === 'preparing') next.session.fee.status = 'none';

  switch (next.state) {
    case 'BACKUP':
      // The recovery phrase lived only in memory; a wallet that was never backed up has never
      // been funded either, so starting over loses nothing.
      Object.assign(next, { state: 'CREATE_WALLET', wallet: null, backup: null, notice: 'BACKUP_RESTARTED' });
      effects.push(PERSIST);
      break;
    case 'CLAIM_FAUCET': {
      // The request may have been sent: treat it as unknown and reconcile, never re-send. Then on to
      // every load's checks below (journal, refunds, sweeps, balance).
      const attempt = next.faucet.attempt;
      if (attempt) attempt.status = 'unknown';
      const before = attempt?.balanceBefore;
      effects.push(...waitForBalance(next, before == null ? APP.minUsablePlanck : big(before) + APP.minUsablePlanck).effects);
      break;
    }
    case 'WAIT_FOR_BALANCE':
      effects.push({ type: 'WAIT_FOR_BALANCE', targetPlanck: next.faucet.waitTarget ?? String(APP.minUsablePlanck) });
      break;
    case 'OPENING':
    case 'SPENDING':
    case 'SETTLING':
      // A purchase may be pending: the journal is reconciled from the chain before anything else.
      // A batch that was ending for lack of fee money still lands on NEEDS_FEES afterwards.
      if (next.direct.after === 'NEEDS_FEES') {
        next.direct.afterCheck = { state: 'NEEDS_FEES', error: next.direct.blocked ?? { code: 'NEEDS_FEES' } };
        next.error = next.direct.afterCheck.error; // shown during the check, as without a reload
      }
      next.state = 'CHAIN_PENDING';
      effects.push(PERSIST, { type: 'RECOVER_JOURNAL' });
      break;
    case 'CHAIN_PENDING':
      effects.push({ type: 'RECOVER_JOURNAL' });
      break;
    case 'MINER_UNAVAILABLE':
      // The wait did not survive the reload, and neither does its reason ("we keep checking").
      next.state = 'READY';
      next.error = null;
      effects.push(PERSIST);
      break;
    case 'PAUSED':
      effects.push({ type: 'HEALTH_CHECK' });
      break;
    default:
      break;
  }
  for (const t of next.tasks) {
    if (t.status === 'running') {
      t.status = 'unknown';
      t.error = 'the page closed before the answer arrived';
    }
  }
  if (next.session?.status === 'unknown' && next.state === 'GRANT_SESSION') effects.push({ type: 'RECONCILE_SESSION' });
  if (next.session?.fee?.status === 'unknown' && (next.state === 'GRANT_SESSION' || next.state === 'NEEDS_FEES')) effects.push({ type: 'RECONCILE_FEES' });
  // An agent's transaction was in flight when the page closed: look, never re-send. The list is read
  // again too, so the screen shows the chain rather than what was last seen.
  for (const g of next.agents.grants) {
    if (g.status === 'unknown') effects.push({ type: 'RECONCILE_AGENT_SESSION', delegate: g.delegate });
    if (g.fee?.status === 'unknown') effects.push({ type: 'RECONCILE_AGENT_FEES', delegate: g.delegate });
    if (g.revoking && g.revoke) effects.push({ type: 'RECONCILE_AGENT_REVOKE', delegate: g.delegate });
  }
  if (next.wallet && (next.agents.grants.length || next.state === 'AGENTS')) effects.push({ type: 'READ_AGENT_SESSIONS' });
  // Channels a closed page left unsettled: their escrow comes back once their time is up, so ask on
  // every load (a revoked session's key still signs the permissionless refund).
  // The journal is reconciled on every load, wherever the app rests (a revoke from CHAIN_PENDING
  // must not end the check): then refunds, then the sweeps that wait for them.
  if (next.wallet && next.session && !effects.some((x) => x.type === 'RECOVER_JOURNAL')) effects.push({ type: 'RECOVER_JOURNAL' });
  // A task left "unknown" may have a verified answer in the journal (saved before its result arrived).
  if (next.wallet && next.session && next.tasks.some((t) => t.status === 'unknown' && t.requestId)) effects.push({ type: 'RESTORE_ANSWERS' });
  if (next.wallet && next.session) effects.push({ type: 'REFUND_ORPHANS' });
  if (next.wallet) effects.push(...owedSweeps(next));
  effects.push(...registerIfListed(next));
  if (next.wallet && next.state !== 'CREATE_WALLET') effects.push({ type: 'READ_BALANCE' });
  return out(next, effects);
}
