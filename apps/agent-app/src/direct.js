// Paying a named miner from the user's own wallet through the capped session key. Browser only
// (imports the SDK; Node tests use stand-ins). The SDK's computeChannel.LongSession with
// SessionChainSubmitter wraps every channel call in execute_via_session(owner, call, spend, nonce),
// signed by the session key: the owner is the channel's agent and pays the escrow, the session key
// pays the network fee, and the chain refuses anything above the session's caps.
// Miners publish no web address and send no CORS headers: the allowlist in config.js names them,
// and src/miner-fetch.js sends the SDK's requests through this page's relay.
import { computeChannel } from '@flop-labs/sdk';
import { APP, DIRECT, NETWORK, modelProfile } from './config.js';
import { identityFromInfoProof, onePurchasePerBatch, orphanAction } from './direct-core.js';
import { findSession } from './flop.js';
import { buildMessages } from './tasks.js';

/** @typedef {import('@polkadot/api').ApiPromise} Api */
/** @typedef {import('@polkadot/keyring/types').KeyringPair} KeyringPair */
/** @typedef {import('@flop-labs/sdk').computeChannel.LongSession} LongSession */
/** @typedef {import('@flop-labs/sdk').computeChannel.SpendJournal} SpendJournal */
/** @typedef {import('@flop-labs/sdk').computeChannel.VerifiedModelIdentity} VerifiedModelIdentity */

/**
 * The miner's unauthenticated, enclave-signed readiness proof, read into the enclave key and model
 * identity a bare channel open pins. Before buying, LongSession asks for a fresh proof signed by this
 * same key and checks the model against Flop's registry.
 * @param {import('./config.js').Miner} miner
 */
export async function readInfoProof(miner) {
  const challenge = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const hex = Array.from(challenge, (b) => b.toString(16).padStart(2, '0')).join('');
  const response = await fetch(`${miner.endpoint}/session/info-proof`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ challenge: hex }),
    redirect: 'error', signal: AbortSignal.timeout(25_000),
  });
  if (response.status !== 200) throw new Error(`the miner's readiness check answered HTTP ${response.status}`);
  return identityFromInfoProof(await response.json(), { genesis: NETWORK.genesis, minerAddress: miner.address });
}

/** The session-key submitter: owner pays escrow, session key signs and pays the fee. @param {Api} api @param {KeyringPair} sessionPair @param {string} owner */
export const sessionSubmitter = (api, sessionPair, owner) => new computeChannel.SessionChainSubmitter(api, sessionPair, owner, true);

/**
 * Open a long session on `miner` (buys nothing until a turn needs it).
 * `purchases.opened` turns true once this batch's one channel purchase passed its last check.
 * @param {{ api: Api, owner: string, sessionPair: KeyringPair, journal: SpendJournal, miner: import('./config.js').Miner,
 *   enclaveKey: Uint8Array, modelIdentity: VerifiedModelIdentity, budgetPlanck: bigint, purchases?: { opened: boolean } }} o
 * @returns {Promise<LongSession>}
 */
export async function openDirect({ api, owner, sessionPair, journal, miner, enclaveKey, modelIdentity, budgetPlanck, purchases }) {
  return computeChannel.LongSession.open({
    api,
    submitter: sessionSubmitter(api, sessionPair, owner),
    journal,
    miner: miner.address,
    endpoint: miner.endpoint,
    modelIdentity,
    // Without indexerUrl the SDK lists no offers. Since 0.12.1 it then asks the miner itself for a signed
    // offer (POST /session/offer, through the relay) and takes one that fits: the offer then sets the
    // enclave key, the window (between windowSeconds and maxLockSeconds) and the turn limit, its escrow
    // still capped by maxChannelPlanck. A miner without that route (ecamli answered 404 on 26 Nov 2026)
    // gets a bare open pinned to the enclave key from its own proof, as before.
    enclaveKey,
    windowSeconds: DIRECT.windowSeconds,
    maxLockSeconds: DIRECT.maxLockSeconds,
    maxChannelPlanck: DIRECT.maxChannelPlanck,
    topUpPlanck: DIRECT.topUpPlanck,
    budgetPlanck,
    maxTurns: DIRECT.maxTurns,
    // The largest G_n one turn can meter. Since SDK 0.10.0 the SDK prices it itself: one turn costs
    // BasePerTurn + price · G_n, at the model's chain price before an open and at the price the chain
    // pins on the channel after it. ecamli's model is priced 2·10^10 atoms per G_n (devnet, read 26 Nov
    // 2026), so 20,000 G_n is 0.0004 FLOP, far below one escrow; some devnet models are priced at
    // 3·10^15, where the same turn would be 60 FLOP and refused (above maxChannelPlanck), so size a
    // model's worstTurnGn (config.js MODELS) before listing a miner of it. Before 0.10.0 every G_n cost one
    // atom and this field took the tariff in atoms (BasePerTurn + G_n).
    worstCaseTurnGn: () => modelProfile(miner.model).worstTurnGn,
    turnTimeoutSeconds: DIRECT.turnTimeoutSeconds,
    // Before every open and top-up: the session must still be active on-chain; and one channel per
    // batch (a second open is refused before signing).
    beforeSpend: onePurchasePerBatch(async () => {
      const s = await findSession(api, owner, sessionPair.address);
      if (!s.found || !s.active) throw new Error('flopSessionKeys.SessionExpired: the spending session is no longer active');
    }, purchases),
  });
}

/** The chat turn version for `model` (config.js MODELS). @param {string} model */
export const turnVersion = (model) => (modelProfile(model).chatTemplate ? computeChannel.STRUCTURED_CHAT_TURN_VERSION : computeChannel.CHAT_TURN_VERSION);

/**
 * Serve one task as a turn; the answer is the miner's verified, signed output.
 * @param {LongSession} session @param {string} model  the requested slug @param {{prompt: string}} task
 * @param {string} requestId  idempotency key (a journaled result replays instead of buying again)
 * @param {(text: string) => void} [onText]  provisional streamed text
 */
export async function runTurn(session, model, task, requestId, onText) {
  const result = await session.turn(
    { version: turnVersion(model), model, messages: buildMessages(task), max_tokens: APP.maxTokens },
    { requestId, ...(onText ? { onText } : {}) },
  );
  const answer = new TextDecoder().decode(computeChannel.decodeTextTurnOutput(result.receipt.output));
  return {
    answer,
    channelId: result.channelId,
    gn: result.receipt.gN.toString(),
    replayed: result.replayed,
    ...(result.receipt.finishReason ? { finishReason: result.receipt.finishReason } : {}),
  };
}

/** Wall-clock estimate of when each orphaned channel's window ends. @param {Api} api @param {import('@flop-labs/sdk').computeChannel.ChannelRecord[]} channels */
async function orphanTimes(api, channels) {
  const orphans = channels.filter((c) => c.state === 'orphaned');
  if (!orphans.length) return [];
  const head = await api.rpc.chain.getFinalizedHead();
  const finalized = BigInt((await api.rpc.chain.getHeader(head)).number.toString());
  const blockMs = BigInt(/** @type {any} */ (api.consts.babe).expectedBlockTime.toString());
  const now = Date.now();
  return orphans.map((c) => {
    const end = c.endBlock ? BigInt(c.endBlock) : finalized;
    const ahead = end > finalized ? end - finalized : 0n;
    return { channel: c.channel, endsAt: now + Number(ahead * blockMs) };
  });
}

/** @param {Api} api @param {import('@flop-labs/sdk').computeChannel.LongSessionReport} report */
async function summarize(api, report) {
  return {
    closed: report.channels.filter((c) => c.state === 'closed').map((c) => c.channel),
    orphaned: await orphanTimes(api, report.channels),
    unresolved: report.unresolved,
  };
}

/**
 * The verified answer a journal request holds, decoded the way LongSession replays it
 * (long-session.js 0.9.0 to 0.12.1: decodeJournalValue(prior.result)); nothing is sent or paid.
 * @param {{ status: string, result?: unknown }} request  a "done" request record
 * @returns {{ answer: string, channelId: string, gn: string, finishReason?: string }}
 */
export function answerFromJournal(request) {
  const saved = /** @type {any} */ (computeChannel.decodeJournalValue(request.result));
  return {
    answer: new TextDecoder().decode(computeChannel.decodeTextTurnOutput(saved.receipt.output)),
    channelId: saved.channelId,
    gn: saved.receipt.gN.toString(),
    ...(saved.receipt.finishReason ? { finishReason: saved.receipt.finishReason } : {}),
  };
}

/**
 * Settle the live channel cooperatively, reconcile, release the journal lock.
 * @param {Api} api @param {LongSession} session
 */
export async function closeDirect(api, session) {
  return summarize(api, await session.close());
}

/**
 * Close a LongSession when its report cannot be read (no chain connection): it settles if it can,
 * records the channel as orphaned otherwise, and always releases the journal lock.
 * @param {LongSession} session
 */
export async function releaseDirect(session) {
  await session.close();
}

/**
 * Reconcile the journal from finalized chain state (no miner needed). Takes and releases the lock.
 * @param {Api} api @param {SpendJournal} journal
 */
export async function recoverJournal(api, journal) {
  await journal.acquire();
  try {
    return await summarize(api, await computeChannel.reconcileSpendJournal(journal, computeChannel.createJournalChainReader(api)));
  } finally {
    await journal.release();
  }
}

/**
 * Get the escrow of every orphaned channel back: once its window has ended and it is still Open at
 * finality, the session key signs computeChannel.timeout (permissionless: no session wrapper, so it
 * also works after a revoke). Each outcome is read back from the channel state.
 * @param {Api} api @param {KeyringPair} sessionPair @param {SpendJournal} journal
 * A channel already Closed (or gone) when asked is "closed": the miner settled it late, or it never
 * opened; only a timeout this function submitted is "refunded" (the user is told escrow came back).
 * @returns {Promise<Array<{channel: string, outcome: 'refunded'|'closed'|'not_yet'|'failed'|'unknown', message?: string}>>}
 */
export async function refundOrphans(api, sessionPair, journal) {
  await journal.acquire();
  try {
    const reader = computeChannel.createJournalChainReader(api);
    const results = [];
    for (const record of journal.state().channels.filter((c) => c.state === 'orphaned')) {
      const { block, channel } = await reader.channel(/** @type {any} */ (record.channel));
      const action = orphanAction({ block, channel, endBlock: record.endBlock });
      if (action === 'closed') {
        await journal.putChannel({ ...record, state: 'closed', note: 'closed on chain before a refund was asked' });
        results.push({ channel: record.channel, outcome: /** @type {const} */ ('closed') });
        continue;
      }
      if (action === 'not_yet') {
        results.push({ channel: record.channel, outcome: /** @type {const} */ ('not_yet') });
        continue;
      }
      try {
        await new computeChannel.FlopChainSubmitter(api, sessionPair, true).submit('computeChannel', 'timeout', [record.channel]);
        await journal.putChannel({ ...record, state: 'closed', note: 'refunded by timeout' });
        results.push({ channel: record.channel, outcome: /** @type {const} */ ('refunded') });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        results.push({ channel: record.channel, outcome: error?.code === 'TRANSACTION_FINALIZED_FAILED' ? 'failed' : 'unknown', message });
      }
    }
    return results;
  } finally {
    await journal.release();
  }
}
