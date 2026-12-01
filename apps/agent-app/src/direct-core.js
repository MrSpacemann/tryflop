// SDK-free helpers of the direct-pay path (src/direct.js uses them), so Node tests cover them.
//  - identityFromInfoProof: read a miner's unauthenticated, enclave-signed info proof
//    (POST /session/info-proof) into the enclave key and model identity a bare channel open needs.
//    It mirrors the SDK's internal modelIdentityFromWire (dist/miner-admission.js). Before buying,
//    LongSession checks a fresh proof signed by this same enclave key, the miner's registration and
//    capacity, and the model against Flop's registry, at finality. The key is only as trustworthy as
//    the allowlisted miner and the path to it (security audit, 24 Nov).
//  - classifyDirectError: sort what a payment can end in, so the state machine knows whether
//    anything may have been spent (only "unknown" means it might have).
import { hexToU8a, u8aToHex } from '@polkadot/util';
import { decodeAddress } from '@polkadot/util-crypto';

/** @typedef {import('@flop-labs/sdk').computeChannel.VerifiedModelIdentity} VerifiedModelIdentity */

/** @param {unknown} value @param {number} bytes @returns {Uint8Array|undefined} */
function hexField(value, bytes) {
  if (typeof value !== 'string' || value.length !== bytes * 2 || !/^[0-9a-f]*$/.test(value)) return undefined;
  return hexToU8a(`0x${value}`);
}

/**
 * @param {any} proof  the parsed JSON of POST <endpoint>/session/info-proof
 * @param {{ genesis: string, minerAddress: string }} expected  this network's genesis (0x…) and the allowlisted miner
 * @returns {{ enclaveKey: Uint8Array, modelIdentity: VerifiedModelIdentity }}
 */
export function identityFromInfoProof(proof, { genesis, minerAddress }) {
  if (!proof || typeof proof !== 'object' || proof.ready !== true) throw new Error('the miner says it is not ready');
  if (`0x${proof.genesis_hash}` !== genesis.toLowerCase()) throw new Error('the miner\'s proof is for another network');
  if (`0x${proof.account_id}` !== u8aToHex(decodeAddress(minerAddress))) throw new Error('the proof is signed for another miner account');
  const enclaveKey = hexField(proof.enclave_key, 32);
  if (!enclaveKey) throw new Error('the miner\'s enclave key is malformed');
  const wire = proof.model_identity;
  const modelHash = hexField(wire?.model_hash, 32);
  const decodePolicyHash = hexField(wire?.decode_policy_hash, 32);
  const measuredRoot = hexField(wire?.measured_root, 32);
  const strings = [wire?.requested_slug, wire?.registry_model, wire?.registry_version, wire?.backend_model_name];
  if (!modelHash || !decodePolicyHash || !measuredRoot || !strings.every((s) => typeof s === 'string')
    || !Number.isInteger(wire.precision) || wire.precision < 0 || wire.precision > 255) {
    throw new Error('the miner\'s model identity is malformed');
  }
  return {
    enclaveKey,
    modelIdentity: {
      requestedSlug: wire.requested_slug, registryModel: wire.registry_model, registryVersion: wire.registry_version,
      modelHash, precision: wire.precision, decodePolicyHash, measuredRoot, backendModelName: wire.backend_model_name,
    },
  };
}

/**
 * Session-module errors (devnet runtime 1014034 metadata, flopSessionKeys) and what they mean here.
 * The SDK words a chain refusal "<section>.<name>: <docs>" (watch-transaction.js), so each pattern is
 * anchored at the start: text a miner wrote can never be mistaken for one (see classifyDirectError).
 */
const SESSION_ENDED = /^flopSessionKeys\.(SessionNotFound|SessionExpired|SessionRevoked|NotDelegate|SessionNonceExhausted|RetiredSessionRecordMissing)\b/;
const OUT_OF_BUDGET = /^(flopSessionKeys\.(SpendingCapExceeded|DailyCapExceeded)|[a-zA-Z]+\.CircuitBreakerTripped)\b/;
const LIMITS = /^flopSessionKeys\.(PerTxLimitExceeded|PalletNotAllowed)\b/;
const REFUSED = /^flopSessionKeys\.(InvalidSessionNonce|SpendExceedsDeclared)\b/;

/**
 * What a direct-pay error means for the money:
 *  frozen/locked — an earlier payment's outcome is unresolved, nothing new was bought;
 *  budget/limits/session_ended/fees/stale_head/refused/network — refused before or without spending;
 *  too_large — this one task is too large for any channel, nothing bought or sent for it;
 *  allowance — the channel cannot serve this task: it goes back unanswered, the batch ends (the counted
 *    waits, or the next miner when nothing was bought), and escrow left in a channel comes back by the
 *    timeout refund;
 *  miner_rejected — the miner refused the turn before serving it (not charged);
 *  unknown — the outcome is unknown: never re-run automatically.
 * @param {unknown} error
 * @returns {'frozen'|'budget'|'limits'|'locked'|'too_large'|'allowance'|'miner_rejected'|'turn_refused'|'fees'|'session_ended'|'stale_head'|'refused'|'network'|'unknown'}
 */
export function classifyDirectError(error) {
  if (!(error instanceof Error)) return 'unknown';
  const e = /** @type {any} */ (error);
  switch (e.code) {
    case 'SPENDING_FROZEN': return 'frozen';
    case 'BUDGET_EXCEEDED':
    // "Session circuit breaker tripped: the delegated call was not executed" (errors.js 0.9.0 to 0.12.1).
    case 'CIRCUIT_BREAKER_TRIPPED': return 'budget';
    case 'JOURNAL_LOCKED': return 'locked';
    case 'TURN_TOO_LARGE': return 'too_large';
    case 'CALIBRATED_ALLOWANCE_TOO_SMALL':
    case 'TARIFF_EXCEEDS_ESCROW': return 'allowance';
    // Our own guard (onePurchasePerBatch): a second channel in one batch, refused before signing.
    case 'ONE_CHANNEL_PER_BATCH': return 'miner_rejected';
    // A channel purchase in this turn ended unconfirmed (SDK 0.9.0 to 0.12.1 journal it as ambiguous, which
    // freezes spending until the chain settles it); the turn itself was never sent, so its task goes
    // back: NEEDS_FEES when the pool refused for fees (refusedForFees), else CHAIN_PENDING.
    case 'TRANSACTION_UNCONFIRMED': return refusedForFees(error) ? 'fees' : 'frozen';
    default: break;
  }
  // FenceBreachError carries the miner's own message, word for word (transport-http.js 0.9.0 to
  // 0.12.1): nothing in it may decide anything.
  if (e.name === 'FenceBreachError') return 'unknown';
  // HTTP 400/413 before serving: the miner's turn index did not move and the SDK keeps the channel
  // (long-session.js 0.9.0 to 0.12.1: "the channel serves on"). Only this question fails, and the batch goes on
  // in the same channel (automated review, 24 Nov).
  if (e.name === 'MinerTurnRejectedError') return 'turn_refused';
  if (e.name === 'TurnTimeoutError' || e.kind === 'TurnTimeout') return 'unknown';
  const message = String(e.message ?? '');
  // A miner's response text rides in SDK errors after "<url> → <status> " (transport-http.js), so no
  // such error ever means "nothing was sent".
  if (/^\S+ → \d{3}\b/.test(message)) return 'unknown';
  // Every pattern below is anchored at the start of the SDK's (or the chain's) own wording.
  if (SESSION_ENDED.test(message)) return 'session_ended';
  if (OUT_OF_BUDGET.test(message)) return 'budget';
  // LongSession's own checks before it signs an open (long-session.js 0.9.0 to 0.12.1): less of the cap
  // left than one escrow is a used-up limit; a miner pricing a channel above maxChannelPlanck cannot be
  // paid by this app right now (wait and retry, like a miner that refused). Nothing was sent.
  if (/^opening escrow \d+ would pass the lifetime budget/.test(message)) return 'budget';
  if (/^opening escrow \d+ exceeds maxChannelPlanck/.test(message)) return 'miner_rejected';
  // One worst-case turn priced above maxChannelPlanck. SDK 0.12.1 words it "one worst-case turn (<n>
  // atoms) exceeds maxChannelPlanck" (0.9.0 had no number). It is "allowance": the task goes back and the
  // batch ends.
  if (/^one worst-case turn (\(\d+ atoms\) )?exceeds maxChannelPlanck/.test(message)) return 'allowance';
  // The model's chain price, read before signing an open (channel-price.js readModelPricePerGn, SDK
  // 0.10.0 on): no market state for the model, or a zero price, refuses before anything is sent.
  if (/^model has no market price at this block|^model market price is zero/.test(message)) return 'miner_rejected';
  if (LIMITS.test(message)) return 'limits';
  if (REFUSED.test(message)) return 'refused';
  if (/^1010\b.*Inability to pay some fees/i.test(message)) return 'fees';
  // The SDK refuses while signing, before anything is sent (flop-submitter.js signMortal): "the RPC
  // node's finalized head is 17.4 s old … Refusing to sign a spend" (met live 23 Nov), "finality lags
  // too far behind the best block to sign a spend", and two "… is unreadable …; refusing to sign".
  if (/^(the RPC node's finalized head is |finality lags too far behind|babe\.expectedBlockTime is unreadable|system\.blockHashCount is unreadable|the finalized block's timestamp is unreadable)/.test(message)) return 'stale_head';
  // Refused before an open is signed because the miner cannot take a reservation now
  // (long-session.js waitCapacity, long-session-chain.js): wait and retry, like a busy miner.
  if (/^(miner capacity still \S+ at finality|miner has no live calibrated capacity|miner registration is not active at finality)/.test(message)) return 'miner_rejected';
  // The other checks buy() makes before it signs an open (0.9.0 to 0.12.1: assertModelIdentity, assertMinerAdmitted,
  // the fresh info proof): nothing was sent for this turn, so it waits and retries too (security audit,
  // 24 Nov: as "unknown" the task showed "may have been paid" and was never re-run).
  if (/^(miner is not registered at finality|miner has no finalized calibrated capacity|model is not registered at finality|model is \S+, not Verified$|registry model name or version differs at finality|model does not support this precision|measured root differs at finality|decode policy is not allowed at finality|invalid model precision \d+$|miner has no valid ready info proof for its pinned identity|info proof is for another miner or key|info proof refused: HTTP \d{3}$|info proof has no body$|info proof larger than \d+ bytes$)/.test(message)) return 'miner_rejected';
  if (e instanceof TypeError && /fetch/i.test(message)) return 'network';
  if (/^(disconnected from|WebSocket is not|No answer from)\b/.test(message)) return 'network';
  // A channel purchase the chain included and failed (FinalizedTransactionError, watch-transaction.js):
  // nothing was bought (the SDK journals it as failed) and the question was never sent; its message is
  // the chain's own error. The session's own refusals above keep their meaning (review of a28c8d9, 24 Nov).
  if (e.code === 'TRANSACTION_FINALIZED_FAILED') return 'refused';
  return 'unknown';
}

/**
 * The reasons kept in `error.cause` (up to 3 deep), for logs: the SDK's TransactionUnconfirmedError
 * has a fixed message ("Transaction outcome unconfirmed (SubmissionError, …)") and keeps the node's
 * own reason ("1010: Invalid Transaction: …") only as its cause. Never used to decide an outcome.
 * @param {unknown} error @returns {string} "" when there is none
 */
export function causeText(error) {
  const parts = [];
  // Never throws: it runs before a send's outcome is reported. An unreadable cause (a throwing
  // getter, a revoked Proxy, an object String() cannot convert) ends the list there.
  try {
    const seen = new Set([error]);
    let cause = error instanceof Error ? error.cause : undefined;
    while (cause != null && !seen.has(cause) && parts.length < 3) {
      seen.add(cause);
      parts.push(typeof cause === 'object' && 'message' in cause ? String(/** @type {any} */ (cause).message) : String(cause));
      cause = typeof cause === 'object' ? /** @type {any} */ (cause).cause : undefined;
    }
  } catch { /* keep what could be read */ }
  return parts.join(' ← ');
}

/**
 * The pool refused a send because its signer cannot pay the fee: definite, nothing was sent. SDK
 * 0.9.0 to 0.12.1 wrap every refusal at submit time as TransactionUnconfirmedError("SubmissionError") with the
 * node's own "1010: Invalid Transaction: Inability to pay some fees …" only in `cause`. Every other
 * reason stays unknown: "Transaction is outdated" can mean this very transaction already landed.
 * The cause comes from the RPC node, never from a miner. Never throws.
 * @param {unknown} error @returns {boolean}
 */
export function refusedForFees(error) {
  try {
    const e = /** @type {any} */ (error);
    if (!e || e.code !== 'TRANSACTION_UNCONFIRMED' || e.status !== 'SubmissionError') return false;
    return /^1010\b.*Inability to pay some fees/i.test(String(e.cause?.message ?? ''));
  } catch {
    return false;
  }
}

/**
 * What to do with an orphaned channel, from one finalized read of it (`channel` null when the node
 * cannot see it): "refund" once its window has passed while still Open; "closed" when it is closed,
 * or unseen although the node is past its end block; otherwise "not_yet". A node running behind does
 * not show a channel opened moments ago, so "unseen" alone never means closed (the escrow would stay
 * locked with no refund ever asked; automated review, 24 Nov).
 * @param {{ block: bigint, channel: { state: string, openedAt: bigint, maxDuration: bigint } | null, endBlock?: string }} read
 * @returns {'refund'|'closed'|'not_yet'}
 */
export function orphanAction({ block, channel, endBlock }) {
  if (!channel) return endBlock != null && block > BigInt(endBlock) ? 'closed' : 'not_yet';
  if (channel.state === 'Closed') return 'closed';
  // Any other state (e.g. force-settled, waiting for its challenge window) is not ours to time out.
  if (channel.state !== 'Open') return 'not_yet';
  return block > channel.openedAt + channel.maxDuration ? 'refund' : 'not_yet';
}

/** Thrown by onePurchasePerBatch: this batch already bought its channel. */
export class SecondPurchaseError extends Error {
  constructor() {
    super('this batch already bought its channel; a second purchase is refused before signing');
    this.name = 'SecondPurchaseError';
    this.code = 'ONE_CHANNEL_PER_BATCH';
  }
}

/**
 * LongSession's `beforeSpend` hook for one batch: at most one channel open per batch (security audit
 * review, 24 Nov). A further open is refused before signing, and the batch ends into the counted miner
 * waits. Top-ups are bounded per channel by maxChannelPlanck and pass.
 * `record.opened` turns true once an open passed `check`: the SDK calls this hook after every one of
 * its own checks, right before it journals and signs the open (long-session.js buy(), 0.12.1). So
 * while it is false, this batch has bought nothing, and the machine may try the next allowlisted miner.
 * @param {() => Promise<void>} check  runs before every purchase (the session must still be active)
 * @param {{ opened: boolean }} [record]  shared with the caller
 * @returns {(kind: string) => Promise<void>}
 */
export function onePurchasePerBatch(check, record = { opened: false }) {
  return async (kind) => {
    if (kind === 'open' && record.opened) throw new SecondPurchaseError();
    await check();
    if (kind === 'open') record.opened = true;
  };
}
