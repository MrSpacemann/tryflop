// One of the two modules that import @flop-labs/sdk (with src/direct.js; pinned to 0.13.1, which admits
// devnet's runtime 1014038 and testnet's 1014040; 0.12.1 stopped at 1014039, 0.9.0 at 1014034). Both run in
// the browser only: Node tests use fakes, so the SDK never executes on a developer's machine outside a
// browser tab. Every call below was checked against the SDK's type definitions (tsc checks it too);
// createCalibratedSession, getSession and revokeSession are byte-identical from 0.9.0 to 0.13.1, and the
// README's createSession(client, wallet, {spendingLimit, expiresAt}) does not exist.
import {
  FlopClient, FLOP_NETWORK_PROFILES, createCalibratedSession, getSession, listSessions, revokeSession,
  fundFromFaucetDetailed, claimTestnetAgentFunds, waitForAvailableBalance, TransactionUnconfirmedError, FinalizedTransactionError, computeChannel,
} from '@flop-labs/sdk';
import { ApiPromise, WsProvider } from '@polkadot/api';
import { APP, NETWORK } from './config.js';
import { causeText, refusedForFees } from './direct-core.js';
import { failedBy, palletName } from './agents-core.js';
import { claimSigner, settleSend, signedClaimOutcome } from './grants-core.js';
import { planckToNumber } from './units.js';

/** @typedef {import('@polkadot/api').ApiPromise} Api */
/** @typedef {import('@polkadot/keyring/types').KeyringPair} KeyringPair */

/**
 * Fail loudly if our RPC address drifts from the SDK's own profile for this network. A profile the SDK
 * still marks "planned" holds guessed hostnames: there Flop's published endpoints in config.js win, and
 * connect()'s genesis check guards the network's identity.
 *
 * The FAUCET is deliberately not compared: the SDK's baked-in profile goes stale as soon as Flop moves a
 * host, which it did on 25 Nov 2026 (config.js devnet carries the full story), and the guard would then
 * block the corrected, verified URL. Nothing is lost — `fundFromFaucetDetailed` and
 * `claimTestnetAgentFunds` check the faucet's own /chain answer (its genesis AND its network name) before
 * sending anything, so a wrong host is refused rather than used, and test/config.test.js pins both URLs.
 * Nor is the GATEWAY (compared until 26 Nov 2026): this app has called no gateway since v1.1 pays miners
 * directly, and SDK 0.12.1 (0.13.1 too: same profiles) calls testnet live with a gateway Flop had not put
 * live when it shipped, so the comparison could only ever refuse a connection over an address nothing uses.
 */
export function checkEndpoints() {
  const sdk = FLOP_NETWORK_PROFILES[NETWORK.name];
  if (!sdk || sdk.status === 'planned') return;
  if (sdk.rpc !== NETWORK.rpc) throw new Error(`Endpoint mismatch for rpc: app ${NETWORK.rpc}, SDK ${sdk.rpc}`);
}

/**
 * Connect to this network's node. We open the connection ourselves because the SDK's connectFlopApi
 * gives up after 10 s, and a browser needed 8.6–9.5 s on 13 Nov (951 KB of chain metadata).
 * Wrapping the api in FlopClient.fromApiReadOnly keeps the SDK's runtime-version guard, which lives in
 * FlopClient's CONSTRUCTOR: an unsupported runtime throws (code RUNTIME_INCOMPATIBLE) there, so this
 * function fails after the connection and the genesis check below, never before them (24 Nov 2026:
 * testnet ran runtime 1014035, which SDK 0.9.0 refused; 26 Nov: devnet's 1014038 too, until 0.12.1; 28 Nov
 * 04:48 UTC: testnet's 1014040, until 0.13.1).
 * @returns {Promise<FlopClient>}
 */
export async function connect() {
  checkEndpoints();
  const provider = new WsProvider(NETWORK.rpc, 2_500);
  let timer;
  try {
    const api = await Promise.race([
      ApiPromise.create({ provider, noInitWarn: true, throwOnConnect: true }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`No answer from ${NETWORK.rpc} within ${APP.connectTimeoutMs / 1000} s`)), APP.connectTimeoutMs); }),
    ]);
    if (api.genesisHash.toHex() !== NETWORK.genesis) {
      await api.disconnect();
      throw new Error('Connected to a different Flop network than this app was built for (genesis mismatch).');
    }
    return FlopClient.fromApiReadOnly(api);
  } catch (error) {
    await provider.disconnect().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Free balance in planck. @param {Api} api @param {string} address */
export async function freeBalance(api, address) {
  const account = /** @type {any} */ (await api.query.system.account(address));
  return BigInt(account.data.free.toString());
}

/**
 * The quick (anonymous) faucet grant, requested exactly once. The SDK checks that the faucet and
 * the node are the same chain first; if that check fails, nothing was sent ("unavailable").
 * @param {Api} api @param {string} address
 * @returns {Promise<{status: 'refused'|'unavailable'|'unknown', httpStatus?: number, reason?: string,
 *   retryAfterSeconds?: number, txHash?: string, error?: string}>}
 */
export async function claimQuickGrant(api, address) {
  const outcome = await fundFromFaucetDetailed(api, address, { network: NETWORK.name, endpoint: NETWORK.faucet, timeout: APP.faucetTimeoutMs });
  const r = outcome.request;
  return {
    status: outcome.status,
    ...(r.status ? { httpStatus: r.status } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
    ...(r.retryAfterSeconds !== undefined ? { retryAfterSeconds: r.retryAfterSeconds } : {}),
    ...(r.txHash ? { txHash: r.txHash } : {}),
    ...(r.error ? { error: r.error } : {}),
  };
}

/**
 * A claim the wallet's own key signs (`NETWORK.quickGrant.signed`: testnet's agent lane, 10 FLOP per wallet
 * per 24 h), requested exactly once through SDK claimTestnetAgentFunds (0.12.0 on). The SDK checks that the
 * faucet's /chain is testnet's genesis, then hands us "flop-faucet-agent/v1|<genesis>|<address>|<nonce>" to
 * sign, then posts it. How the key signs it (wrapped as <Bytes>…</Bytes>) and what each answer means are
 * the pure rules in grants-core.js (claimSigner, signedClaimOutcome), tested there.
 * @param {KeyringPair} owner  the unlocked wallet key: it signs, and its address receives the FLOP
 * @returns {Promise<{status: 'refused'|'unavailable'|'unknown', httpStatus?: number, reason?: string,
 *   retryAfterSeconds?: number, txHash?: string, error?: string}>}
 */
export async function claimSignedGrant(owner) {
  const r = await claimTestnetAgentFunds(owner.address, {
    sign: claimSigner(owner),
    endpoint: NETWORK.faucet,
    timeout: APP.faucetTimeoutMs,
  });
  return signedClaimOutcome(r);
}

/**
 * Wait (SDK waitForAvailableBalance, polling every 2 s) until the free balance reaches the target.
 * @param {Api} api @param {string} address @param {bigint} targetPlanck @param {number} timeoutMs
 */
export async function waitForBalance(api, address, targetPlanck, timeoutMs) {
  const arrived = await waitForAvailableBalance(api, address, planckToNumber(targetPlanck), timeoutMs);
  return { arrived, planck: await freeBalance(api, address) };
}

/** Session length in blocks for `days`, from the chain's own block time, within its maximum. @param {Api} api */
export function sessionBlocks(api, days) {
  const blockMs = Number(/** @type {any} */ (api.consts.babe.expectedBlockTime).toString());
  const max = Number(/** @type {any} */ (api.consts.flopSessionKeys.maxSessionDuration).toString());
  return Math.min(Math.floor((days * 86_400_000) / blockMs), max);
}

/**
 * Create the capped on-chain session (owner signs; the delegate is our saved session key).
 * The chain enforces: lifetime cap, per-tx limit, daily cap, expiry, and ComputeChannel calls only;
 * it reverts any session call that moves more out of the owner's account than declared.
 * "ok" here means the send resolved; the caller counts the session as made only once the chain shows it
 * active (effects.js SUBMIT_SESSION), and the same for revoke() below.
 * @param {Api} api @param {KeyringPair} owner
 * @param {{delegate: string, capPlanck: string, perTxPlanck: string, dailyPlanck: string, days?: number}} s
 * @returns {Promise<{outcome: 'ok'|'failed'|'unknown', txHash?: string, message?: string, detail?: string}>}
 *   detail: the node's own reason (error.cause), for logs only
 */
export async function grantSession(api, owner, s) {
  try {
    const txHash = await createCalibratedSession(api, owner, {
      delegate: s.delegate,
      spendingCap: BigInt(s.capPlanck),
      perTxLimit: BigInt(s.perTxPlanck),
      dailyCap: BigInt(s.dailyPlanck),
      // An agent's limit carries its own length; the app's own setup uses APP.sessionDays.
      durationBlocks: sessionBlocks(api, s.days ?? APP.sessionDays),
      allowedPallets: [...APP.allowedPallets],
    });
    return { outcome: 'ok', txHash };
  } catch (error) {
    // A watch that ended without an answer is not proof of failure: reconcile on-chain first.
    if (error instanceof TransactionUnconfirmedError) return { outcome: 'unknown', message: error.message, detail: causeText(error) };
    return { outcome: 'failed', message: error instanceof Error ? error.message : String(error), detail: causeText(error) };
  }
}

/**
 * Look the session up on-chain (the reconcile step after an unknown outcome).
 * @param {Api} api @param {string} owner @param {string} delegate
 */
export async function findSession(api, owner, delegate) {
  const info = await getSession(api, owner, delegate);
  if (!info) return { found: false, active: false };
  const best = Number((await api.derive.chain.bestNumber()).toString());
  return {
    found: true,
    // `active` folds expiry in (for spending); `chainActive` is the chain's own flag, which stays
    // true on an expired row. Anything that asks "did the chain clear this session?" needs the raw one.
    active: info.active && info.expiresAt > best,
    chainActive: info.active,
    expiresAtBlock: info.expiresAt, spentPlanck: info.spent.toString(),
    // The limits the chain enforces (a session adopted after a retry keeps these, not what was typed).
    capPlanck: info.spendingCap.toString(), perTxPlanck: info.perTxLimit.toString(), dailyPlanck: info.dailyCap.toString(),
  };
}

/**
 * Every session this wallet has on chain, in the plain shape the agent list uses (one storage-prefix
 * read, the SDK's own `listSessions`). Numbers are the chain's, never what was typed.
 * @param {Api} api @param {string} owner
 */
export async function listOwnerSessions(api, owner) {
  const rows = await listSessions(api, { owner });
  const best = Number((await api.derive.chain.bestNumber()).toString());
  const blockMs = Number(/** @type {any} */ (api.consts.babe.expectedBlockTime).toString());
  return {
    bestBlock: best,
    blockMs,
    // A "day" of the daily cap, in blocks: the chain's own constant (86 400 on devnet, 24 Nov). The
    // chain keeps a row's old `epochSpent` until its next payment, so "left today" needs it.
    epochLengthBlocks: Number(String(/** @type {any} */ (api.consts.flopSessionKeys)?.sessionEpochLength ?? 0)),
    // The chain's own ceiling on a limit's length, in days (864 000 blocks at 1 s on devnet).
    maxDays: Math.max(1, Math.floor((Number(/** @type {any} */ (api.consts.flopSessionKeys.maxSessionDuration).toString()) * blockMs) / 86_400_000)),
    sessions: rows.map((/** @type {any} */ s) => ({
      delegate: s.delegate,
      spendingCap: s.spendingCap,
      perTxLimit: s.perTxLimit,
      dailyCap: s.dailyCap,
      epochSpent: s.epochSpent,
      epochStart: Number(s.epochStart),
      spent: s.spent,
      expiresAt: s.expiresAt,
      active: s.active,
      // The chain's bytes arrive as hex: decode them, or "AI answers only" can never be confirmed.
      allowedPallets: s.allowedPallets.map(palletName),
    })),
  };
}

/**
 * Fee money left on several addresses at once (an agent's float decides whether it can pay a fee).
 * @param {Api} api @param {string[]} addresses
 * @returns {Promise<Record<string, bigint>>}
 */
export async function freeBalances(api, addresses) {
  if (!addresses.length) return {};
  const accounts = await api.query.system.account.multi(addresses);
  /** @type {Record<string, bigint>} */
  const out = {};
  addresses.forEach((address, i) => { out[address] = BigInt(/** @type {any} */ (accounts[i]).data.free.toString()); });
  return out;
}

/**
 * Owner revokes the session (SDK revokeSession). The caller counts it as done only once the chain no
 * longer shows the session active.
 * @param {Api} api @param {KeyringPair} owner @param {string} delegate
 */
export async function revoke(api, owner, delegate) {
  return revokeSession(api, owner, delegate);
}

/** The chain's best block number, as this node sees it. @param {Api} api */
export async function bestBlock(api) {
  return Number((await api.derive.chain.bestNumber()).toString());
}

/**
 * Turn an AI agent's limit off the SDK's own way (revokeSession: signed and sent at once with
 * @polkadot/api's own mortal era, nothing saved first). Only for a turn-off the SDK will not sign
 * mortal against a stale finalized head: it moves no money, so a duplicate costs one fee and nothing
 * else. Its "done" carries no events this app can read, so the caller asks the chain's own row.
 * @param {Api} api @param {KeyringPair} owner @param {string} delegate
 * @returns {Promise<{ outcome: 'ok'|'failed'|'unknown', by?: 'chain'|'node'|'before'|'unknown', message?: string, detail?: string }>}
 */
export async function revokePlain(api, owner, delegate) {
  try {
    await revokeSession(api, owner, delegate);
    return { outcome: 'ok' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const detail = causeText(error);
    // A watch that ended without an answer may still land, unless the pool refused it for its fee.
    // Anything else (refused before sending, or failed in its block) changed nothing.
    if (error instanceof TransactionUnconfirmedError) return refusedForFees(error) ? { outcome: 'failed', by: 'node', message: detail, detail } : { outcome: 'unknown', message, detail };
    // Failed in its block (the chain refused it), or known to stop before it was sent. Anything else
    // (the SDK's circuit breaker trips only AFTER inclusion) is unknown: the chain decides.
    const by = failedBy(error);
    return by === 'unknown' ? { outcome: 'unknown', message, detail } : { outcome: 'failed', by, message, detail };
  }
}

/** True when the node answers and is not syncing. @param {Api} api */
export async function nodeHealthy(api) {
  try {
    const h = await api.rpc.system.health();
    return api.isConnected && !h.isSyncing.isTrue;
  } catch {
    return false;
  }
}

// ── Fee money for the session key ─────────────────────────────────────────────────────────
// The session key signs every payment (execute_via_session), so it pays each one's network fee
// from a small float the owner sends it. The transfer is signed BEFORE it is sent, with a 64-block
// mortal era on the finalized head (the SDK's FlopChainSubmitter.prepare): its hash is saved first,
// and an unknown outcome is settled by the chain: the money arrived, or the era passed without it.
// A send counts as done only when its own events include system.ExtrinsicSuccess (settleSend);
// otherwise the outcome is "unknown", settled the same way.

/** A send that failed for sure (refused by the pool, or included and failed) vs. one whose outcome is unknown. */
function sendOutcome(error) {
  const message = error instanceof Error ? error.message : String(error);
  // detail (the node's reason, from error.cause) is for logs; the outcome is decided on `message`, and
  // on the cause only for the node's own "1010" refusal: SDK 0.9.0 to 0.12.1 wrap it as
  // TransactionUnconfirmedError with a fixed message (watch-transaction.js is byte-identical across them),
  // so it used to read as "unknown" (security audit review, 24 Nov).
  const detail = causeText(error);
  if (error instanceof FinalizedTransactionError) return { outcome: /** @type {const} */ ('failed'), message, detail };
  // The pool refused it: the signer cannot pay the fee. Definite; the node's own words are the message.
  if (refusedForFees(error)) return { outcome: /** @type {const} */ ('failed'), message: detail, detail };
  // Not 1012 ("temporarily banned"): it can mean the same transaction was already taken (may have landed).
  if (/\b1010\b|Invalid Transaction|Inability to pay/i.test(message)) return { outcome: /** @type {const} */ ('failed'), message, detail };
  return { outcome: /** @type {const} */ ('unknown'), message, detail };
}

/**
 * Sign, but do not send, the owner's fee-money transfer to the session key.
 * @param {Api} api @param {KeyringPair} ownerPair @param {string} delegate @param {bigint} amountPlanck
 * @returns {Promise<{ txHash: string, eraBirth: number, eraPeriod: number,
 *   send: () => Promise<{ outcome: 'ok'|'failed'|'unknown', message?: string, detail?: string }> }>}
 */
export async function prepareFeeTransfer(api, ownerPair, delegate, amountPlanck) {
  const prepared = await new computeChannel.FlopChainSubmitter(api, ownerPair, true).prepare('balances', 'transferKeepAlive', [delegate, amountPlanck]);
  return {
    txHash: prepared.txHash,
    eraBirth: Number(prepared.eraBirth),
    eraPeriod: Number(prepared.eraPeriod),
    send: () => settleSend(() => prepared.send(), sendOutcome, 'balances.transferKeepAlive'),
  };
}

/** Where the chain keeps its session calls (devnet: flopSessionKeys; the SDK's own fallback names). */
const SESSION_PALLETS = ['flopSessionKeys', 'sessionKeys'];

/**
 * Sign, but do not send, the owner's limit for an AI agent: the same `createSession` call the SDK's
 * createCalibratedSession makes, signed the way the fee money is (a 64-block mortal era on the
 * finalized head), so its hash and era are saved before it is sent. An unknown outcome then has an
 * end: once the era is over at finality it can never land, and the block scan says whether it did.
 * @param {Api} api @param {KeyringPair} ownerPair
 * @param {{delegate: string, capPlanck: string, perTxPlanck: string, dailyPlanck: string, days?: number}} s
 */
export async function prepareGrant(api, ownerPair, s) {
  return prepareSessionCall(api, ownerPair, 'createSession', [
    s.delegate,
    BigInt(s.capPlanck),
    BigInt(s.perTxPlanck),
    BigInt(s.dailyPlanck),
    sessionBlocks(api, s.days ?? APP.sessionDays),
    // The pallet names as bytes, exactly as createCalibratedSession encodes them.
    APP.allowedPallets.map((p) => Array.from(new TextEncoder().encode(p))),
  ]);
}

/**
 * Sign, but do not send, the owner's turn-off of an agent's limit (the call revokeSession makes), the
 * same way as the limit itself: its hash and era are saved before it is sent, so an unknown outcome
 * ends once the era is over at finality (review, 26 Nov).
 * @param {Api} api @param {KeyringPair} ownerPair @param {string} delegate
 */
export async function prepareRevoke(api, ownerPair, delegate) {
  return prepareSessionCall(api, ownerPair, 'revokeSession', [delegate]);
}

/** One owner call on the session-keys pallet, signed and not sent (see preparedOwnerCall). */
async function prepareSessionCall(api, ownerPair, method, args) {
  const pallet = SESSION_PALLETS.find((p) => /** @type {any} */ (api.tx)[p]?.[method]);
  if (!pallet) throw new Error(`this chain has no flopSessionKeys.${method}, so nothing was signed`);
  return preparedOwnerCall(api, ownerPair, pallet, method, args);
}

/**
 * Sign, but do not send, the owner's fee-money transfer to an AI agent. The same transfer as the app's
 * own (prepareFeeTransfer), but "sent" only when its own events show it worked, as for the agent's
 * limit and turn-off.
 * @param {Api} api @param {KeyringPair} ownerPair @param {string} delegate @param {bigint} amountPlanck
 */
export async function prepareAgentFeeTransfer(api, ownerPair, delegate, amountPlanck) {
  return preparedOwnerCall(api, ownerPair, 'balances', 'transferKeepAlive', [delegate, amountPlanck]);
}

/**
 * One owner call signed with a 64-block mortal era (the SDK's FlopChainSubmitter.prepare) and not
 * sent: the caller saves its hash and era first. Its send counts as done only when the call's own
 * events include system.ExtrinsicSuccess (settleSend, the same rule as the app's own fee money): the SDK's
 * watcher also resolves when the finalized block's events could not be read, and then a call that failed
 * looked sent (review, 26 Nov). Without that proof the outcome is "unknown", settled by the era and the
 * block scan.
 * @param {Api} api @param {KeyringPair} ownerPair @param {string} pallet @param {string} method @param {unknown[]} args
 * @returns {Promise<{ txHash: string, eraBirth: number, eraPeriod: number,
 *   send: () => Promise<{ outcome: 'ok'|'failed'|'unknown', txHash?: string, by?: 'chain'|'node'|'before'|'unknown', message?: string, detail?: string }> }>}
 */
async function preparedOwnerCall(api, ownerPair, pallet, method, args) {
  const prepared = await new computeChannel.FlopChainSubmitter(api, ownerPair, true).prepare(pallet, method, args);
  return {
    txHash: prepared.txHash,
    eraBirth: Number(prepared.eraBirth),
    eraPeriod: Number(prepared.eraPeriod),
    send: () => settleSend(() => prepared.send(), (error) => {
      const r = sendOutcome(error);
      if (r.outcome !== 'failed') return r;
      // A sure failure says who stopped it, the chain (in a block) or the network (before any block);
      // one nobody can place is "unknown" and waits for the chain.
      const by = failedBy(error);
      return by === 'unknown' ? { ...r, outcome: /** @type {const} */ ('unknown') } : { ...r, by };
    }, `${pallet}.${method}`),
  };
}

/**
 * Did this signed transaction land, and did it work? The definitive answer for "did the fee money go
 * out", which a balance cannot give: the address on the other side may spend what it holds, so an
 * unchanged balance says nothing (security reviews, 24 Nov).
 *
 * Scans the only blocks it can be in — the mortal era it was signed for — newest first, and reads
 * each candidate block's events: a transaction can be INCLUDED and still fail, and money that never
 * moved must not be called arrived.
 *
 * @returns {Promise<true|false|null>} true = in a block and succeeded; false = in no block, or in one
 *   and failed (no money moved, so signing again is safe); null = could not determine. A block this
 *   node would not give us makes the whole scan inconclusive: an incomplete scan must never be read
 *   as "it never landed", because that is what offers the user a second transfer.
 * @param {Api} api @param {string} txHash @param {number} eraBirth @param {number} eraPeriod
 */
export async function txIncluded(api, txHash, eraBirth, eraPeriod) {
  /** @type {number[]} */
  const numbers = [];
  for (let n = eraBirth + eraPeriod; n >= eraBirth; n -= 1) numbers.push(n);
  let unknown = false;
  // Eight at a time: 64 blocks one by one is slow, and this runs only for an unconfirmed transfer.
  for (let i = 0; i < numbers.length; i += 8) {
    const seen = await Promise.all(numbers.slice(i, i + 8).map(async (n) => {
      try {
        const hash = await api.rpc.chain.getBlockHash(n);
        // No block at that height proves nothing: the node may simply be behind (devnet's RPC
        // fronts nodes that lag). Counting it as "not in that block" is how a scan that
        // missed the transfer concludes it never landed and offers a second one.
        if (!hash || hash.isEmpty) return 'unknown';
        const block = await api.rpc.chain.getBlock(hash);
        const index = block.block.extrinsics.findIndex((x) => x.hash.toHex() === txHash);
        if (index < 0) return 'out';
        const events = /** @type {any[]} */ (await api.query.system.events.at(hash));
        const mine = events.filter((r) => r.phase.isApplyExtrinsic && Number(r.phase.asApplyExtrinsic) === index);
        if (mine.some((r) => r.event.section === 'system' && r.event.method === 'ExtrinsicSuccess')) return 'in';
        // Included but failed: no money moved, so this is a definite "not sent", not an inconclusive.
        if (mine.some((r) => r.event.section === 'system' && r.event.method === 'ExtrinsicFailed')) return 'failed';
        return 'unknown'; // in the block, but nothing says whether it worked
      } catch {
        return 'unknown'; // the node would not answer: the scan is incomplete
      }
    }));
    if (seen.includes('in')) return true;
    if (seen.includes('failed')) return false;
    if (seen.includes('unknown')) unknown = true;
  }
  return unknown ? null : false;
}

/** True once the finalized head is past the era: a transaction signed for it can no longer land. @param {Api} api @param {number} eraBirth @param {number} eraPeriod */
export async function eraPassed(api, eraBirth, eraPeriod) {
  const head = await api.rpc.chain.getFinalizedHead();
  const number = Number((await api.rpc.chain.getHeader(head)).number.toString());
  return number > eraBirth + eraPeriod;
}

/**
 * A retired session key sends its leftover fee money back to the owner (keep-alive off).
 * @param {Api} api @param {KeyringPair} sessionPair @param {string} owner
 * @returns {Promise<{ outcome: 'ok'|'failed'|'unknown', txHash?: string, message?: string, detail?: string }>}
 */
export async function sweepFees(api, sessionPair, owner) {
  // Unknown is looked at again a minute later, where the key's balance decides (machine.js SWEEP_RESULT).
  return settleSend(() => new computeChannel.FlopChainSubmitter(api, sessionPair, true).submit('balances', 'transferAll', [owner, false]), sendOutcome, 'balances.transferAll');
}
