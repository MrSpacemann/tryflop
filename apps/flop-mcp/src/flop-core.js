// SDK-free rules behind src/flop-node.js, so Node tests cover them without loading the SDK (which only
// ever runs inside the sandbox): reading a granted session, building a turn, the orphan refund rules
// ported from apps/agent-app/src/direct.js refundOrphans (proven live there on 23 Nov), and what a
// transfer's error means (the agent app's flop.js sendOutcome).
import { hexToU8a, u8aToString } from '@polkadot/util';
import { PLANCK_PER_FLOP, toPlanck } from './shared/units.js';
import { causeText, refusedForFees } from './shared/direct-core.js';

/**
 * @typedef {{ found: boolean, active: boolean, expiresAtBlock: number, capPlanck: bigint, spentPlanck: bigint,
 *   perTxPlanck: bigint, dailyPlanck: bigint, epochSpentPlanck: bigint, epochStartBlock: number,
 *   dailyLeftPlanck: bigint, allowedPallets: string[] }} SessionView
 */

/**
 * Pallet names as text. The SDK's getSession returns the chain's raw JSON, so each name arrives as 0x hex
 * bytes ("0x436f…" = "ComputeChannel", seen live on devnet 24 Nov); text passes through.
 * @param {readonly string[]} pallets
 */
export function decodePallets(pallets) {
  return pallets.map((p) => (typeof p === 'string' && /^0x(?:[0-9a-fA-F]{2})*$/.test(p) ? u8aToString(hexToU8a(p)) : String(p)));
}

/**
 * Why this key may not buy, or null. "Compute only" means exactly ['ComputeChannel']:
 * an empty list (some devnet sessions have one) or any other pallet is refused.
 * @param {SessionView} view @param {{ minLeftPlanck: bigint }} limits
 * @returns {null | 'missing' | 'inactive' | 'too_broad' | 'cap_used'}
 */
export function sessionProblem(view, { minLeftPlanck }) {
  if (!view.found) return 'missing';
  if (!view.active) return 'inactive';
  if (view.allowedPallets.length !== 1 || view.allowedPallets[0] !== 'ComputeChannel') return 'too_broad';
  if (view.capPlanck - view.spentPlanck < minLeftPlanck) return 'cap_used';
  return null;
}

/**
 * A chat turn for the miner. A system message only when the caller gave one.
 * @param {{ version: string, model: string, prompt: string, system?: string, maxTokens: number }} input  version: the SDK's CHAT_TURN_VERSION, or STRUCTURED_CHAT_TURN_VERSION for a model with chatTemplate
 */
export function buildEnvelope({ version, model, prompt, system, maxTokens }) {
  return {
    version,
    model,
    messages: [...(system ? [{ role: /** @type {const} */ ('system'), content: system }] : []), { role: /** @type {const} */ ('user'), content: prompt }],
    max_tokens: maxTokens,
  };
}

/**
 * The most turns a channel the connector opens may carry (written on chain at the open). Since issue #163 (Flop's
 * registerSessionEvidence fee, ~1.31 FLOP per session, is charged to the MINER) miners refuse channels whose turn count
 * their share of the escrow cannot cover: on 28 Nov 2026 15:06 UTC antju2 answered a 64-turn, 1.733 FLOP open with
 * 503 max_turns_exceeded, maxAllowedTurns 4, AFTER the open had landed (the escrow then waits out its window for a
 * timeout refund). The daily run never asks more than 4 questions on one channel (daily.js MODES: 1 before scoring, 4 in
 * ON); Claude's ask_flop may ask more, and its 5th question then fails once ("nothing was charged") and the retry buys a
 * new channel within the same caps. The escrow does not depend on this number (a bare open is the capacity floor), so
 * the connector opens with 4. A cheaper miner may allow fewer turns for its smaller escrow (unmeasured).
 */
export const CHANNEL_MAX_TURNS = 4;

export const NON_TEXT_ANSWER = '(The miner\'s verified answer was not plain text, for example a tool call. It was paid for; the connector cannot show it.)';

/**
 * The text of a verified receipt's output. A non-text answer (the SDK's decodeTextTurnOutput throws on a
 * tool-call frame) is reported with a fixed notice, never thrown: a paid answer must never turn "unknown".
 * @param {(output: Uint8Array) => Uint8Array} decode  the SDK's decodeTextTurnOutput @param {Uint8Array} output
 */
export function answerText(decode, output) {
  try {
    return new TextDecoder().decode(decode(output));
  } catch {
    return NON_TEXT_ANSWER;
  }
}

/**
 * What is left of the granted session's daily limit at `block`. The chain clears `epoch_spent` only when the
 * session next pays, so a session whose epoch (day) has ended still stores the old day's number: taking it as
 * used would refuse every purchase for ever ("try again tomorrow" never comes; review, 24 Nov:
 * four live devnet sessions still showed yesterday's spend 47.5 h later). An unknown epoch length counts as a
 * fresh day: the chain enforces the real cap either way.
 * @param {{ dailyPlanck: bigint, epochSpentPlanck: bigint, epochStartBlock: number, epochLengthBlocks: number, block: number }} session
 * @returns {bigint}
 */
export function dailyLeftPlanck({ dailyPlanck, epochSpentPlanck, epochStartBlock, epochLengthBlocks, block }) {
  if (!(epochLengthBlocks > 0) || !(epochStartBlock > 0) || block >= epochStartBlock + epochLengthBlocks) return dailyPlanck;
  return dailyPlanck > epochSpentPlanck ? dailyPlanck - epochSpentPlanck : 0n;
}

/** True when the SDK journal holds this request's verified answer. @param {{ requests: Record<string, { status: string }> }} state @param {string} requestId */
export const requestDone = (state, requestId) => state.requests[requestId]?.status === 'done';

/**
 * Get the escrow of every orphaned channel back: once its window has ended and it is still Open at
 * finality, `submitTimeout` sends computeChannel.timeout (permissionless: it also works after a revoke),
 * which refunds the escrow to the owner. A channel already Closed (or gone) was settled late by the miner
 * or never opened: only a timeout submitted here counts as "refunded". Takes and releases the journal lock.
 * @param {import('@flop-labs/sdk').computeChannel.SpendJournal} journal
 * @param {{ readChannel: (channelHex: string) => Promise<{ block: bigint, channel: { state: string, openedAt: bigint, maxDuration: bigint } | null }>,
 *   submitTimeout: (channelHex: string) => Promise<void> }} chain
 * @returns {Promise<Array<{ channel: string, outcome: 'refunded'|'closed'|'not_yet'|'failed'|'unknown', message?: string }>>}
 */
export async function refundOrphansWith(journal, { readChannel, submitTimeout }) {
  await journal.acquire();
  try {
    const results = [];
    for (const record of journal.state().channels.filter((c) => c.state === 'orphaned')) {
      const { block, channel } = await readChannel(record.channel);
      if (!channel || channel.state === 'Closed') {
        await journal.putChannel({ ...record, state: 'closed', note: 'closed on chain before a refund was asked' });
        results.push({ channel: record.channel, outcome: /** @type {const} */ ('closed') });
        continue;
      }
      // Any other state (e.g. force-settled, waiting for its challenge window) is not ours to time out.
      if (channel.state !== 'Open' || block <= channel.openedAt + channel.maxDuration) {
        results.push({ channel: record.channel, outcome: /** @type {const} */ ('not_yet') });
        continue;
      }
      try {
        await submitTimeout(record.channel);
        await journal.putChannel({ ...record, state: 'closed', note: 'refunded by timeout' });
        results.push({ channel: record.channel, outcome: /** @type {const} */ ('refunded') });
      } catch (error) {
        const e = /** @type {any} */ (error);
        results.push({ channel: record.channel, outcome: e?.code === 'TRANSACTION_FINALIZED_FAILED' ? 'failed' : 'unknown', message: String(e?.message ?? e).slice(0, 300) });
      }
    }
    return results;
  } finally {
    await journal.release();
  }
}

/**
 * What a transfer's error means: "failed" only when it surely moved nothing (included and failed at finality,
 * or refused by the pool because the signer cannot pay the fee), else "unknown", which the chain settles. The
 * agent app's flop.js sendOutcome, keyed on the error's code instead of the SDK class so it runs without the
 * SDK, and stricter on a plain error: only the fee refusal counts there, never any 1010. SDK 0.9.0 to 0.12.1 wrap
 * every refusal at submit time as TransactionUnconfirmedError("SubmissionError") with the node's "1010: …" only
 * in `cause`; "outdated" (1010) and 1012 can mean this very transaction landed.
 * @param {unknown} error
 * @returns {{ outcome: 'failed'|'unknown', message: string, detail: string }} detail: the node's reason, for logs
 */
export function sendOutcome(error) {
  const message = error instanceof Error ? error.message : String(error);
  const detail = causeText(error);
  if (/** @type {any} */ (error)?.code === 'TRANSACTION_FINALIZED_FAILED') return { outcome: 'failed', message, detail };
  if (refusedForFees(error)) return { outcome: 'failed', message: detail, detail };
  if (/^1010\b.*Inability to pay some fees/i.test(message)) return { outcome: 'failed', message, detail };
  return { outcome: 'unknown', message, detail };
}

/**
 * Whether the testnet faucet can pay one agent grant now, from its own /limits (Flop's step before signing a claim,
 * flop.network/llms.txt): status "open" and the agent claim path, and room for one grant both above its balance floor
 * and in its daily cap. A faucet AT its floor still says "open" and answers every claim 503 low_balance (all of
 * 26 Nov 2026), which the SDK calls unknown and the connector would then hold for a day. The grant size is the
 * faucet's own when it states one. Amounts are FLOP as decimal strings; anything unreadable counts as not serving.
 * @param {any} limits  the parsed /limits JSON
 * @param {{ claimPath: string, grantFlop: number }} expected  the SDK's claim path; the network's published grant
 * @returns {{ open: boolean, status: string }}
 */
export function faucetServes(limits, { claimPath, grantFlop }) {
  const faucet = limits?.faucet;
  /** @param {unknown} value */
  const flop = (value) => {
    try {
      return typeof value === 'string' && value.length <= 40 ? toPlanck(value) : undefined;
    } catch {
      return undefined;
    }
  };
  const status = typeof faucet?.status === 'string' ? faucet.status.slice(0, 40) : 'missing';
  if (status !== 'open') return { open: false, status };
  if (faucet.agent?.claimPath !== claimPath) return { open: false, status: 'open, but not for this claim path' };
  const stated = faucet.agent?.grantFlop;
  const grant = BigInt(Number.isSafeInteger(stated) && stated > 0 ? stated : grantFlop) * PLANCK_PER_FLOP;
  const balance = flop(faucet.balanceFlop);
  const floor = flop(faucet.minBalanceFlop);
  if (balance === undefined || floor === undefined) return { open: false, status: 'open, but its balance is unreadable' };
  if (balance - floor < grant) return { open: false, status: 'open, but at its balance floor (it refuses grants until refilled)' };
  if (faucet.dailyCap !== undefined) {
    const left = flop(faucet.dailyCap?.remainingFlop);
    if (left === undefined || left < grant) return { open: false, status: 'open, but its daily cap is used up' };
  }
  return { open: true, status };
}
