// Who tryflop may pay on each network: the agent app's allowlist (src/shared/config.js, a byte copy) plus the testnet
// miners this package vetted itself. The agent app lists a miner only after a paid run through the app (it lists
// m11 when its own run passes); this package's runs are paid through this package, so it keeps
// its own additions here instead of changing the app's list under that card. When the app lists one of these, the
// app's entry wins (same id or same account) and the duplicate here is ignored.
//
// Every entry: the operator's own post naming the account AND the host (miners publish their web address nowhere
// else), a signed readiness proof for that account on testnet, registered, active and calibrated at the finalized head,
// its model Verified in the chain's registry with this hash (a miner proving another model is never paid: payer.js),
// and a bare open priced under the 2 FLOP ceiling. The checks were made on 27 Nov 2026, the order on 28 Nov; the
// order is what the daily run tries first (it moves to the next one only before anything is bought).
import { NETWORKS } from './shared/config.js';

/** @typedef {import('./shared/config.js').Miner} Miner */

const QWEN3_8B = '0x2dc476dabd39fb86d216e04f3c50313a22fa9e5bfa65f8e236557c30ddfaba55';
const QWEN3_4B = '0xf2a08aee12ffc0695999ece482a09fc85dd3d6abed479ea7445533f42cc4da21';

/** @type {Readonly<Record<'devnet'|'testnet', readonly Miner[]>>} */
export const PACKAGE_MINERS = Object.freeze({
  devnet: Object.freeze([]),
  testnet: Object.freeze([
    // Operator ariabrain, flop-labs/network#1651 (account and host in one post). Left out on 27 Nov (no cooperative settle
    // in its last 50 then). FIRST since 28 Nov 15:31 UTC (read-only check): ready, escrow 0.470 FLOP, 25 cooperative settles
    // with 11 other buyers in 24 h, last job paid; and a Try Flop paid run settled a 0.47 FLOP channel with it cooperatively
    // the same day (0xa9c2be7f…f669, block 336,243, miner paid 0.3999 FLOP, 3 answers). antju2 is no longer listed: since
    // 28 Nov it refuses, after the open, any escrow under its #163 fee minimum (7.94 FLOP for 4 turns), above the 2 FLOP cap.
    Object.freeze({
      id: 'ariabrain-m1', address: '5EZ1QVRE3gbSxupfYMreegFAgvmL4mhe5pCgHJaRUFvaZUTW', endpoint: 'https://m1.flop.ariabrain.com',
      model: 'qwen/qwen3-8b', modelHash: QWEN3_8B, source: 'https://github.com/flop-labs/network/issues/1651', checked: '2026-11-28',
    }),
    // Operator erkancamli (devnet's ecamli), flop-labs/network#935: the comment that corrects the account names the host.
    // 27 Nov 2026 16:32 UTC: ready, registered, calibrated (lease to block 794,800), escrow per batch 0.945 FLOP.
    Object.freeze({
      id: 'ecamli-testnet', address: '5Gjy2TuHGNkojLggYFMcXVrZvWq8hx9qt2bQKYfW9MomYWgn', endpoint: 'https://testnet.ecamliflop.fyi',
      model: 'qwen/qwen3-8b', modelHash: QWEN3_8B, source: 'https://github.com/flop-labs/network/issues/935#issuecomment-7198236370', checked: '2026-11-27',
    }),
    // Operator doboongkun, flop-labs/network#1404 ("Physical 11 / tn11: 5EA9iNrZ… / m11.floptest.xyz"). 27 Nov 2026 16:32 UTC:
    // ready, registered, calibrated (lease to block 776,529), many cooperative settles with other buyers; escrow 1.68 FLOP.
    Object.freeze({
      id: 'floptest-m11', address: '5EA9iNrZzNS2eAiZNQv55pA1hUYGVS8aK4ZQsfxuQcnx48ZD', endpoint: 'https://m11.floptest.xyz',
      model: 'qwen/qwen3-8b', modelHash: QWEN3_8B, source: 'https://github.com/flop-labs/network/issues/1404', checked: '2026-11-27',
    }),
    // Operator 0xull, flop-labs/network#1665 (account and host in one post). 27 Nov 2026 01:32 UTC: ready, registered,
    // calibrated, cooperative settles with other buyers; escrow 0.70 FLOP. Its connection was reset at 16:32 UTC.
    Object.freeze({
      id: 'ikehakinyemi', address: '5CoqW8nTc8xEWAmYmpUS1xh2qs6UiyYfDbGi4ct971zstS5e', endpoint: 'https://flop-miner.ikehakinyemi.net',
      model: 'qwen/qwen3-8b', modelHash: QWEN3_8B, source: 'https://github.com/flop-labs/network/issues/1665', checked: '2026-11-27',
    }),
    // Operator Silk Nodes, flop-labs/network#2919 (both accounts and hosts in one post). 8 Dec 2026 15:30 UTC: ready,
    // registered, active and calibrated (v2, 1x RTX 4090), signed standing and on-demand offers, min escrow 0.5 FLOP,
    // maxTurns 1024; cooperative settles with many outside buyers the same day.
    Object.freeze({
      id: 'silknodes-m1', address: '5FRcmDSRve8NQgF2hVzyuzEK83XLJpEB5SaJsSY2wyCsiBDp', endpoint: 'https://flop-miner1.silknodes.io',
      model: 'qwen/qwen3-4b', modelHash: QWEN3_4B, source: 'https://github.com/flop-labs/network/issues/2919#issuecomment-7517411311', checked: '2026-12-08',
    }),
    Object.freeze({
      id: 'silknodes-m2', address: '5EnKaXL9cL7HnYbxYbqohd6C5QEpcJBaVNkejzkHa44BwZ59', endpoint: 'https://flop-miner2.silknodes.io',
      model: 'qwen/qwen3-4b', modelHash: QWEN3_4B, source: 'https://github.com/flop-labs/network/issues/2919#issuecomment-7517411311', checked: '2026-12-08',
    }),
  ]),
});

/**
 * Every miner tryflop may pay on `network`, in the order to try them: the agent app's list first, then this package's
 * additions it does not already have (by id or account).
 * @param {import('./shared/config.js').NetworkConfig} network @param {Readonly<Record<string, readonly Miner[]>>} [extra]
 * @returns {readonly Miner[]}
 */
export function minersFor(network, extra = PACKAGE_MINERS) {
  const listed = network.miners;
  const more = (Object.hasOwn(extra, network.name) ? extra[network.name] : []).filter((m) => !listed.some((n) => n.id === m.id || n.address === m.address));
  return Object.freeze([...listed, ...more]);
}

/** Every miner id across every network, the app's and this package's: each must name one miner. */
export const allMinerIds = () => [...Object.values(NETWORKS).flatMap((n) => minersFor(n).map((m) => m.id))];
