// How a failed turn ends (SPEC.md, "One ask_flop call", PAYING_TURN). The money rule: anything that does
// not prove "nothing was sent" is UNKNOWN and is never re-run automatically. Facts come from the SDK's own
// wording via the shared classifier (src/shared/direct-core.js), from the connector's own limit errors, and
// from the guarded journal (did this request's turn start? is one of its spends unresolved?).
// Messages are fixed texts: an error's own message can carry a miner's words and is never repeated.
import { DIRECT } from './shared/config.js';
import { formatFlop } from './shared/units.js';
import { classifyDirectError } from './shared/direct-core.js';

/** Classes that prove nothing was sent for this answer (refused before or by the chain). A purchase the
 * answer needed may still have been sent and is reported on its own: only the turn is accounted for here. */
const NOTHING_SENT = new Set(['frozen', 'budget', 'limits', 'locked', 'too_large', 'allowance', 'price_ceiling', 'miner_rejected', 'turn_refused', 'fees', 'session_ended', 'stale_head', 'refused', 'network']);
/** Refusals that still leave this answer unpaid after the turn reached the miner (refused before serving, or its receipt was refused). */
const NOT_CHARGED_AFTER_START = new Set(['miner_rejected', 'turn_refused', 'too_large', 'allowance', 'price_ceiling']);

/**
 * @typedef {{ kind: 'answered'|'retry'|'failed'|'unknown', reason: string }} TurnOutcome
 */

/**
 * The shared classifier's class, with one case of "allowance" told apart for its message: the SDK's own
 * "one worst-case turn (<n> atoms) exceeds maxChannelPlanck" (long-session.js turnTariff, 0.12.1; 0.9.0 had
 * no number), which means the miner's price for one worst-case turn is above the per-channel ceiling. The
 * worst case is the model's worstTurnGn (agent-app config.js MODELS), a constant, so "a shorter question" cannot help. Only a class the
 * classifier already gave as "allowance" is refined (its own anchored rule matched the SDK's wording).
 * @param {unknown} error
 */
function classify(error) {
  const c = classifyDirectError(error);
  const message = String(/** @type {any} */ (error)?.message ?? '');
  return c === 'allowance' && /^one worst-case turn (\(\d+ atoms\) )?exceeds maxChannelPlanck/.test(message) ? 'price_ceiling' : c;
}

/**
 * @param {unknown} error  what session.turn() threw
 * @param {{ started: boolean, unresolvedSpend: boolean, journalDone: boolean, staleRetriesLeft: number }} facts
 *   started: the guarded journal saw beginRequest for this request (the turn may have reached the miner);
 *   (rules: SPEC.md PAYING_TURN; before the turn started with nothing unresolved, any error is "not charged")
 *   unresolvedSpend: a spend this request reserved is still pending or ambiguous in the journal;
 *   journalDone: the SDK journal holds this request's verified answer
 * @returns {TurnOutcome}
 */
export function turnOutcome(error, { started, unresolvedSpend, journalDone, staleRetriesLeft }) {
  if (journalDone) return { kind: 'answered', reason: 'replayed' };
  const e = /** @type {any} */ (error);
  if (!started && !unresolvedSpend) {
    // The guard proves it: no spend of this request is in doubt and the turn never reached the miner, so
    // nothing was sent for this answer, whatever the error says (a chain read timeout included).
    if (e?.code === 'CONNECTOR_LIMIT' && e?.name === 'LimitError') return { kind: 'failed', reason: String(e.which) };
    const c = classify(error);
    if (c === 'stale_head' && staleRetriesLeft > 0) return { kind: 'retry', reason: 'stale_head' };
    return { kind: 'failed', reason: NOTHING_SENT.has(c) ? c : 'not_sent' };
  }
  if (!started) return { kind: 'unknown', reason: 'payment_unresolved' };
  const c = classify(error);
  if (NOT_CHARGED_AFTER_START.has(c)) return { kind: 'failed', reason: c };
  return { kind: 'unknown', reason: 'turn_unknown' };
}

/** Why a failed answer was not charged, in plain English. */
const WHY = /** @type {Record<string, string>} */ ({
  per_ask: 'Answering needed a purchase above this answer\'s FLOP limit (max_flop, or maxFlopPerAsk in config.json).',
  per_day: 'Today\'s FLOP limit on this computer (maxFlopPerDay in config.json) is used up.',
  no_request: 'A purchase outside a question was refused.',
  ledger_damaged: 'The connector\'s spend ledger is damaged, so no purchase is made until it is fixed (see flop_status).',
  chain_cap: `Your wallet's spending limit on Flop has less left than this purchase needs (a new channel locks an escrow of up to ${formatFlop(DIRECT.maxChannelPlanck)} FLOP, never more than this answer's FLOP limit). Grant it a new limit from your wallet.`,
  chain_per_tx: 'This purchase is above the per-payment limit your wallet granted. Raise that limit in your wallet.',
  chain_per_day: 'Your wallet\'s daily spending limit on Flop is used up for today. Try again tomorrow, or raise that limit in your wallet.',
  no_chain_check: 'The spending limit on Flop\'s chain could not be checked before the purchase, so nothing was bought.',
  per_batch: 'One batch buys at most one channel, and this batch already had one that could not serve this answer. Nothing was charged for it; ask again and a new batch will buy a channel if it needs to.',
  budget: 'The spending limit is used up: the one your wallet granted on chain, or this connector\'s lifetime limit (maxFlopTotal in config.json).',
  limits: 'Flop\'s chain refused the payment: it is above your limit\'s per-payment cap, or your limit does not allow compute payments.',
  locked: 'Another Claude session on this computer is paying with this wallet right now.',
  too_large: 'The question (with its answer length) is too large for the miner to take.',
  allowance: 'The miner cannot settle this much work in one channel; try a shorter question or a shorter answer.',
  price_ceiling: `The miner's price for one question is above the most one channel may hold (${formatFlop(DIRECT.maxChannelPlanck)} FLOP), so nothing more was bought for it. The price is set by the miner's model on Flop's chain; try again later.`,
  miner_rejected: 'The miner turned this question down before answering (busy, or over its own limits). Try again in a few minutes.',
  turn_refused: 'The miner turned this question down before answering (busy, or over its own limits). Try again in a few minutes.',
  fees: 'The session key has no FLOP left for network fees. Send it 0.5 FLOP from your wallet.',
  session_ended: 'The spending limit your wallet gave this key has ended (expired or revoked). Grant a new one from your wallet.',
  stale_head: 'Flop\'s chain is running behind (its newest confirmed block is too old), so nothing was signed. Try again in a few minutes.',
  refused: 'Flop\'s chain refused the payment (a counter or amount did not match). Try again.',
  network: 'Flop\'s network could not be reached.',
  frozen: 'An earlier payment is still being confirmed on Flop\'s chain; new purchases wait until it is (usually a minute or two).',
  // That failure can follow a channel purchase (the SDK opens, then cannot read the channel back; run of 24 Nov
  // 09:28 UTC), so the retry's cost is named: Claude asked 11 times and bought 4 channels for one answer.
  // tryflop's own wallet (SPEC.md "Asking as the wallet itself").
  wallet_balance: 'The wallet holds too little FLOP for this purchase beyond what it keeps for network fees. The daily run claims Flop\'s free test FLOP for it.',
  per_channel: `This purchase is above what one channel may hold (${formatFlop(DIRECT.maxChannelPlanck)} FLOP).`,
  per_run: 'This run, or today, has already spent what it may (the mode\'s cap: one channel a day before Flop\'s scoring starts). Nothing more was bought.',
  no_flop: 'The wallet holds too little FLOP to buy an answer. The daily run claims Flop\'s free test FLOP for it.',
  not_sent: `Something failed before the question reached the miner (for example a slow chain read), so this answer was not paid for. Waiting a minute before asking again matters: a retry can buy another channel (an escrow of up to ${formatFlop(DIRECT.maxChannelPlanck)} FLOP, never more than this answer's FLOP limit).`,
});

/**
 * The user-facing explanation of a failed or unknown answer.
 * @param {TurnOutcome} outcome
 * @param {{ requestId: string, clockSkewMs?: number, boughtUnservedPlanck?: bigint, boughtOrphaned?: boolean }} facts
 *   clockSkewMs: this computer's clock minus the chain's latest finalized timestamp;
 *   boughtUnservedPlanck: escrow of a channel this request bought that served no answer (both of its
 *   possible endings are stated: it serves a later question, or its unused escrow comes back);
 *   boughtOrphaned: the SDK journal already holds that channel as orphaned, so only the refund is said
 */
export function userMessage(outcome, { requestId, clockSkewMs = 0, boughtUnservedPlanck = 0n, boughtOrphaned = false }) {
  const lines = [];
  if (outcome.kind === 'failed') {
    lines.push(`Not charged for this answer. ${WHY[outcome.reason] ?? 'Flop refused it before anything was sent.'}`);
    // The SDK refuses to sign when the finalized head looks older than 16 s by this computer's clock, so a
    // clock that is off by more than that refuses every purchase. Real chain lag is usually under 10 s.
    if (outcome.reason === 'stale_head' && Math.abs(clockSkewMs) > 30_000) {
      const skew = Math.abs(clockSkewMs) >= 90_000 ? `${Math.round(Math.abs(clockSkewMs) / 60_000)} minutes` : `${Math.round(Math.abs(clockSkewMs) / 1000)} seconds`;
      lines.push(`This computer's clock reads about ${skew} off from Flop's newest confirmed block; if this keeps happening, check the date and time settings.`);
    }
  } else {
    lines.push(`Flop could not confirm an answer, and the question was not re-sent (sending it again could pay twice). Request id: ${requestId}. Call flop_result with that id later: if the answer arrived, it is there.`);
    if (outcome.reason === 'payment_unresolved') lines.push('A payment for it is still being confirmed on Flop\'s chain; new purchases wait until it is.');
  }
  if (boughtUnservedPlanck > 0n) {
    // The window is the miner's offer or a bare open's: between DIRECT.windowSeconds and maxLockSeconds.
    const back = `its unused escrow comes back to your wallet once the channel's window ends (${DIRECT.windowSeconds / 60} to ${DIRECT.maxLockSeconds / 60} minutes after it was bought)`;
    // Recorded as unusable already: only the refund is left. Otherwise both endings are possible and the SDK records
    // the truth only later, so neither is promised (SPEC.md).
    lines.push(boughtOrphaned
      ? `A channel was bought for it (${formatFlop(boughtUnservedPlanck)} FLOP escrow) and cannot serve: ${back}.`
      : `A channel was bought for it (${formatFlop(boughtUnservedPlanck)} FLOP escrow): if that channel can still serve, a later question is answered on it at no new cost; if it cannot, ${back}.`);
  }
  return lines.join(' ');
}
