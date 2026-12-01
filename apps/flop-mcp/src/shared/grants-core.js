// Pure rules for what the owner's wallet sends and signs (no SDK, no network; test/grants-core.test.js):
//  - sendSucceeded: when a send that came back "included" counts as done.
//  - claimSigner / signedClaimOutcome: how the wallet key signs a faucet claim, and what the faucet's
//    answer to it means (testnet's agent lane, SDK claimTestnetAgentFunds).
import { u8aWrapBytes } from '@polkadot/util';

/** @typedef {import('@polkadot/keyring/types').KeyringPair} KeyringPair */

/**
 * Did a send that came back "included" actually work? Only `system.ExtrinsicSuccess` among the send's own
 * events says so; anything else is "unknown", which the era and the block settle.
 * @param {{txHash?: string, events?: Array<{section?: string, method?: string, data?: unknown}>}|null|undefined} result
 *   what the send returned (the SDK submitter's mapped events)
 * @returns {boolean}
 */
export function sendSucceeded(result) {
  return (result?.events ?? []).some((e) => e?.section === 'system' && e?.method === 'ExtrinsicSuccess');
}

/**
 * Send, and say what came of it: "ok" only with sendSucceeded's evidence; an included send without it is
 * "unknown" (the chain settles it); a send that threw goes to the caller's own rule for errors.
 * @template F
 * @param {() => Promise<{txHash?: string, events?: Array<{section?: string, method?: string}>}>} send
 * @param {(error: unknown) => F} failure  how the caller sorts a thrown error (failed or unknown)
 * @param {string} label  the call, for the message ("balances.transferAll")
 * @returns {Promise<{outcome: 'ok'|'unknown', txHash?: string, message?: string} | F>}
 */
export async function settleSend(send, failure, label) {
  let result;
  try {
    result = await send();
  } catch (error) {
    return failure(error);
  }
  const txHash = result?.txHash ? { txHash: result.txHash } : {};
  if (sendSucceeded(result)) return { outcome: 'ok', ...txHash };
  return { outcome: 'unknown', ...txHash, message: `${label} was sent, but its success is not confirmed yet; the chain decides` };
}

/**
 * The signing function a signed faucet claim gets: the key signs the claim text wrapped as
 * <Bytes>…</Bytes>, exactly what Flop's own faucet page signs through a wallet extension (signRaw, type
 * "bytes"), and polkadot's standard for messages: a wrapped message can never be a valid transaction.
 * @param {KeyringPair} pair  the unlocked wallet key
 * @returns {(message: Uint8Array) => Uint8Array}
 */
export const claimSigner = (pair) => (message) => pair.sign(u8aWrapBytes(message));

/**
 * What the faucet's answer to a signed claim means here. Anything the SDK refuses before posting (the
 * /chain check, the nonce, the signature: "refused" with no HTTP status) is "unavailable", nothing sent;
 * the faucet's own refusal (an HTTP 4xx) is "refused"; everything else, an accepted grant included, is
 * "unknown" and settled from the balance, never by asking again.
 * @param {Awaited<ReturnType<typeof import('@flop-labs/sdk').claimTestnetAgentFunds>>} r  what the SDK returned
 * @returns {{status: 'refused'|'unavailable'|'unknown', httpStatus?: number, reason?: string,
 *   retryAfterSeconds?: number, txHash?: string, error?: string}}
 */
export function signedClaimOutcome(r) {
  const status = r.outcome !== 'refused' ? 'unknown' : r.status ? 'refused' : 'unavailable';
  return {
    status,
    ...(r.status ? { httpStatus: r.status } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
    ...(r.retryAfterSeconds !== undefined ? { retryAfterSeconds: r.retryAfterSeconds } : {}),
    ...(r.txHash ? { txHash: r.txHash } : {}),
    ...(r.error ? { error: r.error } : {}),
  };
}
