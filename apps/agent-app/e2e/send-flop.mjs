// One transfer of test FLOP from a keypair held in memory (`drive.mjs live --claim-from-node --send-after-grant`),
// judged from the chain: sent once, never again whatever happens (the app's rule for a transfer whose outcome is
// unknown), and counted as landed only when the receiver's balance shows it.
import { ApiPromise, HttpProvider } from '@polkadot/api';
import { decodeAddress, encodeAddress } from '@polkadot/util-crypto';

/** "<ss58 address>:<FLOP>" → { to, planck }; throws on anything else. @param {string} text */
export function parseSend(text) {
  const m = /^([1-9A-HJ-NP-Za-km-z]{46,48}):(\d{1,2}(?:\.\d{1,6})?)$/.exec(text ?? '');
  if (!m) throw new Error('--send-after-grant: <address>:<FLOP>, e.g. 5ECH…1PPy:5');
  const to = encodeAddress(decodeAddress(m[1]), 42);
  if (to !== m[1]) throw new Error('--send-after-grant: not a Flop (ss58 42) address');
  const [whole, frac = ''] = m[2].split('.');
  const planck = BigInt(whole) * 10n ** 18n + BigInt((frac + '000000').slice(0, 6)) * 10n ** 12n;
  if (planck <= 0n || planck > 9n * 10n ** 18n) throw new Error('--send-after-grant: more than 0 and at most 9 FLOP');
  return { to, planck };
}

/**
 * @param {{ rpcHttp: string }} net @param {import('@polkadot/keyring/types').KeyringPair} pair
 * @param {{ to: string, planck: bigint }} send
 * @param {{ log: (...a: any[]) => void, freeOf: (address: string) => Promise<bigint>,
 *   waitFor: (address: string, ok: (b: bigint) => boolean, ms: number) => Promise<bigint|null>, dryRun?: boolean }} io
 * @returns {Promise<{ status: 'landed'|'unknown'|'not_sent'|'dry_run', hash?: string, fee?: string, error?: string }>}
 */
export async function sendFlop(net, pair, send, io) {
  // A node refusing connections (testnet's 429s last tens of minutes) must end in "not sent", never a hang: the run
  // after this send holds the only copy of the wallet's words (review of f1e0965).
  const within = (/** @type {Promise<any>} */ p, /** @type {string} */ what) => Promise.race([p,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${what}: no answer in 2 minutes`)), 120_000).unref())]);
  let api;
  try {
    api = await within(ApiPromise.create({ provider: new HttpProvider(net.rpcHttp), noInitWarn: true, throwOnConnect: true }), 'connecting to the node');
  } catch (error) {
    return { status: 'not_sent', error: String(error?.message ?? error).slice(0, 200) };
  }
  try {
    const tx = api.tx.balances.transferKeepAlive(send.to, send.planck);
    let fee;
    try {
      fee = (await within(tx.paymentInfo(pair), 'pricing the transfer')).partialFee.toString();
    } catch (error) {
      return { status: 'not_sent', error: String(error?.message ?? error).slice(0, 200) };
    }
    if (io.dryRun) return { status: 'dry_run', fee };
    const before = await io.freeOf(send.to);
    let hash;
    /** The node said no before accepting anything (a 1010 "Invalid Transaction"): the only "not sent" after a submit. */
    let refused = false;
    try {
      hash = (await within(tx.signAndSend(pair, { nonce: -1 }), 'submitting the transfer')).toHex();
    } catch (error) {
      refused = /\b1010\b|Invalid Transaction/i.test(String(error?.message ?? error));
      // The node's refusal came back before anything was accepted, or the answer was lost: the chain decides below.
      io.log(`transfer: the node answered ${String(error?.message ?? error).slice(0, 160)}; never sent again, judged by the receiver's balance`);
    }
    io.log(`transfer of ${send.planck} planck to ${send.to} ${hash ? `submitted (${hash})` : 'unclear'}; fee about ${fee} planck`);
    const after = await io.waitFor(send.to, (b) => b >= before + send.planck, 10 * 60_000);
    if (after !== null && after >= before + send.planck) return { status: 'landed', hash, fee };
    // Submitted (or its answer lost) and not seen landing: unknown, never "not sent" (review of c98fba4).
    return { status: refused ? 'not_sent' : 'unknown', hash, fee };
  } finally {
    await api.disconnect().catch(() => {});
  }
}
