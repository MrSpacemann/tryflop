// The connector's only runtime import of @flop-labs/sdk (pinned 0.13.1). It runs only inside the sandbox
// (src/sandbox.js); Node tests use stand-ins for it and test its rules in src/flop-core.js. It mirrors the
// agent app's src/direct.js and src/flop.js with the network passed in (those choose the network from the
// browser's address bar) and with Node's tools instead of the browser's: the SDK's FileSpendJournal and
// plain HTTPS to the miner (no relay). Every SDK call below is checked by tsc against the SDK's .d.ts.
import { claimTestnetAgentFunds, computeChannel, D10_AGENT_CLAIM_PATH, FlopClient, fundFromFaucetDetailed, getSession } from '@flop-labs/sdk';
import { ApiPromise, WsProvider } from '@polkadot/api';
import { hexToU8a, u8aToHex } from '@polkadot/util';
import { APP, DIRECT, modelProfile } from './shared/config.js';
import { answerText, buildEnvelope, CHANNEL_MAX_TURNS, dailyLeftPlanck, decodePallets, faucetServes, refundOrphansWith, sendOutcome } from './flop-core.js';
import { identityFromInfoProof } from './shared/direct-core.js';
import { claimSigner, settleSend, signedClaimOutcome } from './shared/grants-core.js';

/** @typedef {import('@polkadot/api').ApiPromise} Api */
/** @typedef {import('@polkadot/keyring/types').KeyringPair} KeyringPair */
/** @typedef {import('@flop-labs/sdk').computeChannel.LongSession} LongSession */
/** @typedef {import('@flop-labs/sdk').computeChannel.SpendJournal} SpendJournal */
/** @typedef {import('@flop-labs/sdk').computeChannel.VerifiedModelIdentity} VerifiedModelIdentity */
/** @typedef {import('./shared/config.js').NetworkConfig} NetworkConfig */
/** @typedef {import('./shared/config.js').Miner} Miner */
/** @typedef {import('./flop-core.js').SessionView} SessionView */

const CONNECT_TIMEOUT_MS = 60_000;
const PROOF_TIMEOUT_MS = 25_000;
const PROOF_MAX_BYTES = 65_536;

/**
 * Connect to the network's node. The genesis must match the shared config, and FlopClient's read-only
 * wrapper keeps the SDK's runtime-version guard (an unsupported runtime throws RUNTIME_INCOMPATIBLE).
 * @param {NetworkConfig} network @returns {Promise<Api>}
 */
export async function connect(network) {
  const provider = new WsProvider(network.rpc, 2_500);
  let timer;
  try {
    const api = await Promise.race([
      ApiPromise.create({ provider, noInitWarn: true, throwOnConnect: true }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`No answer from ${network.rpc} within ${CONNECT_TIMEOUT_MS / 1000} s`)), CONNECT_TIMEOUT_MS); }),
    ]);
    if (api.genesisHash.toHex() !== network.genesis) {
      await api.disconnect();
      throw new Error(`${network.rpc} serves another chain than ${network.name}.`);
    }
    return FlopClient.fromApiReadOnly(api).api;
  } catch (error) {
    await provider.disconnect().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** The session the owner granted this key, as the chain enforces it. @param {Api} api @param {string} owner @param {string} delegate @returns {Promise<SessionView>} */
export async function readSession(api, owner, delegate) {
  const info = await getSession(api, owner, delegate);
  if (!info) {
    return { found: false, active: false, expiresAtBlock: 0, capPlanck: 0n, spentPlanck: 0n, perTxPlanck: 0n, dailyPlanck: 0n, epochSpentPlanck: 0n, epochStartBlock: 0, dailyLeftPlanck: 0n, allowedPallets: [] };
  }
  const best = Number((await api.derive.chain.bestNumber()).toString());
  const epochLengthBlocks = Number(String(/** @type {any} */ (api.consts.flopSessionKeys)?.sessionEpochLength ?? 0));
  return {
    found: true, active: info.active && info.expiresAt > best, expiresAtBlock: info.expiresAt,
    capPlanck: info.spendingCap, spentPlanck: info.spent, perTxPlanck: info.perTxLimit, dailyPlanck: info.dailyCap,
    epochSpentPlanck: info.epochSpent, epochStartBlock: Number(info.epochStart),
    dailyLeftPlanck: dailyLeftPlanck({ dailyPlanck: info.dailyCap, epochSpentPlanck: info.epochSpent, epochStartBlock: Number(info.epochStart), epochLengthBlocks, block: best }),
    allowedPallets: decodePallets(info.allowedPallets),
  };
}

/** Free balance in planck. @param {Api} api @param {string} address */
export async function freeBalance(api, address) {
  const account = /** @type {any} */ (await api.query.system.account(address));
  return BigInt(account.data.free.toString());
}

/** The finalized head's number and timestamp (for "is the chain running behind?" and the clock hint). @param {Api} api */
export async function finalizedInfo(api) {
  const head = await api.rpc.chain.getFinalizedHead();
  const [header, at] = await Promise.all([api.rpc.chain.getHeader(head), api.at(head)]);
  const timestampMs = Number((/** @type {any} */ (await at.query.timestamp.now())).toString());
  return { number: BigInt(header.number.toString()), timestampMs };
}

/**
 * The miner's unauthenticated, enclave-signed readiness proof, read into the enclave key and model identity
 * a bare channel open pins (LongSession re-verifies a fresh proof and the miner's registration before buying).
 * @param {Miner} miner @param {string} genesis
 */
export async function readInfoProof(miner, genesis) {
  const challenge = u8aToHex(globalThis.crypto.getRandomValues(new Uint8Array(32))).slice(2);
  const response = await fetch(`${miner.endpoint}/session/info-proof`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ challenge }),
    redirect: 'error', signal: AbortSignal.timeout(PROOF_TIMEOUT_MS),
  });
  if (response.status !== 200) throw new Error(`miner ${miner.id}'s readiness check answered HTTP ${response.status}`);
  const text = await response.text();
  if (text.length > PROOF_MAX_BYTES) throw new Error(`miner ${miner.id}'s readiness proof is too large`);
  let proof;
  try {
    proof = JSON.parse(text);
  } catch {
    throw new Error(`miner ${miner.id}'s readiness proof is not JSON`);
  }
  return identityFromInfoProof(proof, { genesis, minerAddress: miner.address });
}

/**
 * The SDK's own file journal for this owner (one per network folder), its payer lock under `payersRoot`.
 * @param {import('./home.js').Home} home @param {string} genesis @param {string} owner @param {string} payersRoot
 * @returns {SpendJournal}
 */
export const openJournal = (home, genesis, owner, payersRoot) => new computeChannel.FileSpendJournal(home.journalDir(owner), genesis, owner, { payersRoot });

/**
 * Open a long session on `miner` (verifies the miner and model at finality and takes the payer lock; buys
 * nothing until a turn needs it). The owner is the channel's agent and pays the escrow. flop-mcp: the session key
 * signs every payment through execute_via_session and pays its network fee. tryflop (`own`): the wallet IS the owner
 * and signs its own payments (FlopChainSubmitter, payer = the signer: SDK 0.12.1 flop-submitter.js `get payer()`),
 * the path the SDK's runDirectSession takes; the miner's channel login is signed by a fresh per-channel key either
 * way (long-session.js buy()), so nothing miner-side changes.
 * @param {{ api: Api, owner: string, sessionPair: KeyringPair, journal: SpendJournal, miner: Miner,
 *   enclaveKey: Uint8Array, modelIdentity: VerifiedModelIdentity, budgetPlanck: bigint, beforeSpend: (kind: 'open'|'topUp') => Promise<void>,
 *   own?: boolean }} o  own: sessionPair is the wallet itself and owner its address
 * @returns {Promise<LongSession>}
 */
export async function openBatch({ api, owner, sessionPair, journal, miner, enclaveKey, modelIdentity, budgetPlanck, beforeSpend, own = false }) {
  if (own && sessionPair.address !== owner) throw new Error('an own-wallet batch must be paid by that wallet');
  return computeChannel.LongSession.open({
    api,
    submitter: own ? new computeChannel.FlopChainSubmitter(api, sessionPair, true) : new computeChannel.SessionChainSubmitter(api, sessionPair, owner, true),
    journal,
    miner: miner.address,
    endpoint: miner.endpoint,
    modelIdentity,
    // Allowlisted miners list no signed offers (no indexerUrl here), so SDK 0.12.1 asks the miner itself
    // (POST /session/offer) and, when it signs none (ecamli: 404 on 26 Nov 2026), makes a bare open pinned
    // to the enclave key from the miner's own proof. Either way the escrow stays within maxChannelPlanck
    // and the budget, the enclave must prove it is this miner's, and beforeSpend('open') runs first.
    enclaveKey,
    windowSeconds: DIRECT.windowSeconds,
    maxLockSeconds: DIRECT.maxLockSeconds,
    maxChannelPlanck: DIRECT.maxChannelPlanck,
    topUpPlanck: DIRECT.topUpPlanck,
    budgetPlanck,
    // Not DIRECT.maxTurns (64, the agent app's): miners now refuse a turn count the escrow cannot cover (flop-core.js).
    maxTurns: Math.min(DIRECT.maxTurns, CHANNEL_MAX_TURNS),
    // The model's own worst case (agent-app config.js MODELS): a 14B model meters ~30 times a 0.5B one per token.
    worstCaseTurnGn: () => modelProfile(miner.model).worstTurnGn,
    turnTimeoutSeconds: DIRECT.turnTimeoutSeconds,
    beforeSpend,
  });
}

/** @param {{ receipt: { output: Uint8Array } }} result */
const answerOf = (result) => answerText((output) => computeChannel.decodeTextTurnOutput(output), result.receipt.output);

/**
 * Serve one question as a turn. A request id the journal already holds as done replays its verified
 * answer and buys nothing (the SDK's rule); callers never pass an id whose earlier turn may have started.
 * @param {LongSession} session @param {{ model: string, prompt: string, system?: string, maxTokens: number }} input @param {string} requestId
 */
export async function runTurn(session, input, requestId) {
  // Qwen3 goes through its own chat template with thinking off (v2); as plain text (v1) it answers with its reasoning.
  const version = modelProfile(input.model).chatTemplate ? computeChannel.STRUCTURED_CHAT_TURN_VERSION : computeChannel.CHAT_TURN_VERSION;
  const envelope = /** @type {import('@flop-labs/sdk').computeChannel.ChatTurnEnvelope} */ (buildEnvelope({ version, ...input }));
  const result = await session.turn(envelope, { requestId });
  return {
    answer: answerOf(result), channelId: result.channelId, gn: result.receipt.gN.toString(), replayed: result.replayed,
    ...(result.receipt.finishReason ? { finishReason: String(result.receipt.finishReason) } : {}),
  };
}

/** @param {import('@flop-labs/sdk').computeChannel.LongSessionReport} report */
function summarize(report) {
  return {
    closed: report.channels.filter((c) => c.state === 'closed').map((c) => c.channel),
    orphaned: report.channels.filter((c) => c.state === 'orphaned').map((c) => ({ channel: c.channel, endBlock: c.endBlock })),
    unresolved: report.unresolved,
  };
}

/** Settle the live channel cooperatively, reconcile, release the payer lock (≤ ~10 min). @param {LongSession} session */
export async function closeBatch(session) {
  return summarize(await session.close());
}

/**
 * Reconcile the journal from finalized chain state (no miner needed), and read the verified answers it
 * holds for `wanted` request ids. Takes and releases the payer lock.
 * @param {Api} api @param {SpendJournal} journal @param {string[]} [wanted]
 */
export async function recoverJournal(api, journal, wanted = []) {
  await journal.acquire();
  try {
    const report = await computeChannel.reconcileSpendJournal(journal, computeChannel.createJournalChainReader(api));
    /** @type {Record<string, { answer: string, channelId: string }>} */
    const answers = {};
    const { requests } = journal.state();
    for (const id of wanted) {
      const record = requests[id];
      if (record?.status !== 'done') continue;
      try {
        const saved = /** @type {any} */ (computeChannel.decodeJournalValue(record.result));
        answers[id] = { answer: answerOf(saved), channelId: saved.channelId };
      } catch {
        // one unreadable saved answer must not stop the others, or the refunds that follow
      }
    }
    return { ...summarize(report), answers };
  } finally {
    await journal.release();
  }
}

/**
 * Refund every orphaned channel whose window has ended (the rules: src/flop-core.js refundOrphansWith).
 * The session key signs computeChannel.timeout directly (permissionless, no session wrapper).
 * @param {Api} api @param {KeyringPair} sessionPair @param {SpendJournal} journal
 */
export function refundOrphans(api, sessionPair, journal) {
  const reader = computeChannel.createJournalChainReader(api);
  return refundOrphansWith(journal, {
    readChannel: async (channelHex) => {
      const { block, channel } = await reader.channel(hexToU8a(channelHex));
      return { block, channel: channel ? { state: channel.state, openedAt: channel.openedAt, maxDuration: channel.maxDuration } : null };
    },
    submitTimeout: async (channelHex) => {
      await new computeChannel.FlopChainSubmitter(api, sessionPair, true).submit('computeChannel', 'timeout', [channelHex]);
    },
  });
}

/**
 * A retired session key sends its leftover fee money back to the owner (keep-alive off). Done only when the send's own
 * events include system.ExtrinsicSuccess (@polkadot/api can resolve with no events when it cannot read the block);
 * a sure failure is "failed", anything else "unknown" (flop-core.js sendOutcome; the agent app's sweep rule).
 * @param {Api} api @param {KeyringPair} sessionPair @param {string} owner
 * @returns {Promise<{ outcome: 'ok'|'failed'|'unknown', txHash?: string, message?: string }>}
 */
export async function sweepFees(api, sessionPair, owner) {
  return settleSend(() => new computeChannel.FlopChainSubmitter(api, sessionPair, true).submit('balances', 'transferAll', [owner, false]), sendOutcome, 'balances.transferAll');
}

// ── Testnet: the key's own faucet claim, and the transfer of what it does not need to the owner (src/claim.js) ──

/**
 * Testnet's agent claim for this key, signed by the key itself and requested exactly once: SDK claimTestnetAgentFunds
 * (0.12.0 on) checks that the faucet's /chain is testnet's genesis, then posts address, nonce and signature. The
 * signature and what each answer means are the agent app's rules (src/shared/grants-core.js, a byte copy).
 * @param {KeyringPair} pair  this connector's key: it signs, and its address receives the FLOP
 * @param {NetworkConfig} network @param {string} nonce  recorded in claim.json before this call
 */
export async function claimAgentGrant(pair, network, nonce) {
  return signedClaimOutcome(await claimTestnetAgentFunds(pair.address, { sign: claimSigner(pair), endpoint: network.faucet, timeout: APP.faucetTimeoutMs, nonce }));
}

/**
 * Devnet's faucet: the anonymous lane (an address, nothing signed; 25 FLOP per address per 24 h), requested exactly once,
 * as the agent app's claimQuickGrant asks it. The SDK checks the faucet's /chain first; any accepted answer is "unknown"
 * and settled from the balance (claim.js), never by asking again.
 * @param {Api} api @param {string} address @param {NetworkConfig} network
 */
export async function claimAnonymousGrant(api, address, network) {
  const outcome = await fundFromFaucetDetailed(api, address, { network: network.name, endpoint: network.faucet, timeout: APP.faucetTimeoutMs });
  const r = /** @type {any} */ (outcome).request ?? {};
  return {
    status: /** @type {'refused'|'unavailable'|'unknown'} */ (outcome.status === 'unavailable' ? 'unavailable' : outcome.status === 'refused' ? (r.status ? 'refused' : 'unavailable') : 'unknown'),
    ...(r.status ? { httpStatus: r.status } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
    ...(r.retryAfterSeconds !== undefined ? { retryAfterSeconds: r.retryAfterSeconds } : {}),
    ...(r.txHash ? { txHash: r.txHash } : {}),
    ...(r.error ? { error: r.error } : {}),
  };
}

/**
 * Whether the faucet can pay this key's agent claim right now, from its own /limits (Flop's step before signing, in
 * flop.network/llms.txt; the rules are flop-core.js faucetServes, tested on a captured live answer).
 * @param {NetworkConfig} network @returns {Promise<{ open: boolean, status: string }>}
 */
export async function faucetReady(network) {
  const response = await fetch(`${network.faucet}/limits`, { redirect: 'error', signal: AbortSignal.timeout(APP.faucetTimeoutMs) });
  if (response.status !== 200) throw new Error(`the faucet's /limits answered HTTP ${response.status}`);
  const text = await response.text();
  if (text.length > 65_536) throw new Error('the faucet\'s /limits is too large');
  return faucetServes(JSON.parse(text), { claimPath: D10_AGENT_CLAIM_PATH, grantFlop: network.quickGrant.flop });
}

/** Free balance at the finalized head (a faucet grant counts once final). @param {Api} api @param {string} address */
export async function finalizedBalance(api, address) {
  const head = await api.rpc.chain.getFinalizedHead();
  const account = /** @type {any} */ (await (await api.at(head)).query.system.account(address));
  return BigInt(account.data.free.toString());
}

/** The node's estimate of a keep-alive transfer's fee from this key. @param {Api} api @param {KeyringPair} pair @param {string} to @param {bigint} amountPlanck */
export async function transferFee(api, pair, to, amountPlanck) {
  const info = await api.tx.balances.transferKeepAlive(to, amountPlanck).paymentInfo(pair);
  return BigInt(info.partialFee.toString());
}

/**
 * Sign, but do not send, a keep-alive transfer from this key: a 64-block mortal era on the finalized head (the SDK's
 * FlopChainSubmitter.prepare), so its hash is known before it leaves and it is provably dead once finality passes the
 * era. `send` broadcasts it once and waits for finality; "ok" only with its own ExtrinsicSuccess event.
 * @param {Api} api @param {KeyringPair} pair @param {string} to @param {bigint} amountPlanck
 */
export async function prepareTransfer(api, pair, to, amountPlanck) {
  const prepared = await new computeChannel.FlopChainSubmitter(api, pair, true).prepare('balances', 'transferKeepAlive', [to, amountPlanck]);
  return {
    txHash: prepared.txHash, eraBirth: prepared.eraBirth, eraPeriod: prepared.eraPeriod,
    send: () => settleSend(() => prepared.send(), sendOutcome, 'balances.transferKeepAlive'),
  };
}

/** The finalized head's number. @param {Api} api */
export async function finalizedNumber(api) {
  const head = await api.rpc.chain.getFinalizedHead();
  return BigInt((await api.rpc.chain.getHeader(head)).number.toString());
}

/**
 * Look for a transaction by its hash in blocks fromBlock..toBlock (finalized ones: the caller waits until finality
 * has passed toBlock), and whether its own events include ExtrinsicSuccess.
 * @param {Api} api @param {string} txHash @param {bigint} fromBlock @param {bigint} toBlock
 * @returns {Promise<null | { block: bigint, success: boolean }>}
 */
export async function findExtrinsic(api, txHash, fromBlock, toBlock) {
  for (let number = fromBlock; number <= toBlock; number += 1n) {
    const hash = await api.rpc.chain.getBlockHash(Number(number));
    const signed = await api.rpc.chain.getBlock(hash);
    const index = signed.block.extrinsics.findIndex((extrinsic) => extrinsic.hash.toHex() === txHash);
    if (index < 0) continue;
    const events = /** @type {any[]} */ (/** @type {unknown} */ (await (await api.at(hash)).query.system.events()));
    const own = events.filter(({ phase }) => phase.isApplyExtrinsic && phase.asApplyExtrinsic.toNumber() === index);
    return { block: number, success: own.some(({ event }) => event.section === 'system' && event.method === 'ExtrinsicSuccess') };
  }
  return null;
}

/** A channel's state at the finalized head: the variant name, or 'gone'. @param {Api} api @param {string} channelHex */
export async function channelState(api, channelHex) {
  const head = await api.rpc.chain.getFinalizedHead();
  const found = /** @type {any} */ (await (await api.at(head)).query.computeChannel.channels(channelHex));
  return found.isSome ? String(found.unwrap().state.type) : 'gone';
}
