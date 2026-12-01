// Judge a direct-pay channel from Flop's chain, never from the app's own summary.
//
//   node e2e/verify-channel.mjs <network> <channelId> <owner> [--refund-ok] [--miner <address>] [--own-wallet]
//
// Exit 0 only if, read at FINALIZED blocks from the network's RPC:
//  1. the channel is Closed, or gone from storage, at the finalized head;
//  2. a computeChannel.Settled event for it exists with cooperative = true and minerPaid > 0
//     (with --refund-ok, a timeout that returned the escrow is accepted instead);
//  3. its agent (the payer) is <owner>;
//  4. it was opened by the session pallet's executeViaSession, wrapping computeChannel.openChannel*,
//     signed by a key other than <owner> (the capped session key); with --own-wallet (tryflop: the agent's own wallet
//     pays as itself), by computeChannel.openChannel* signed by <owner> itself, with no session in between;
//  5. with --miner, the channel's miner is <address> (which allowlisted miner was paid).
// The explorer API is used only to find which blocks to read; every fact is re-read from the RPC.
// Uses @polkadot/api, not the Flop SDK (the SDK only ever runs in a browser tab in this repo).
import { ApiPromise, WsProvider } from '@polkadot/api';
import { NETWORKS } from '../src/config.js';

const [network, channelId, owner, ...flags] = process.argv.slice(2);
const refundOk = flags.includes('--refund-ok');
const ownWallet = flags.includes('--own-wallet');
const expectedMiner = flags.includes('--miner') ? flags[flags.indexOf('--miner') + 1] : null;
const net = NETWORKS[/** @type {'devnet'|'testnet'} */ (network)];
if (!net || net.status !== 'live' || !/^0x[0-9a-f]{64}$/.test(channelId ?? '') || !owner || (flags.includes('--miner') && !expectedMiner)) {
  console.error('usage: node e2e/verify-channel.mjs <devnet|testnet> <0x channel id> <owner address> [--refund-ok] [--miner <address>] [--own-wallet]');
  process.exit(2);
}

const checks = [];
const check = (name, ok, detail) => { checks.push({ name, ok }); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`); };

/** An event's fields by camelCase name (the runtime names them channel_id, miner_paid, …), as strings. @param {any} event */
function fieldsOf(event) {
  const names = event.meta.fields.map((f) => f.name.toString().replace(/_([a-z])/g, (_m, c) => c.toUpperCase()));
  return Object.fromEntries(event.data.map((value, i) => [names[i] ?? String(i), value.toString()]));
}

const api = await ApiPromise.create({ provider: new WsProvider(net.rpc, 2_500), noInitWarn: true, throwOnConnect: true });
try {
  if (api.genesisHash.toHex() !== net.genesis) throw new Error('the RPC serves another chain');
  const head = await api.rpc.chain.getFinalizedHead();
  const finalized = (await api.rpc.chain.getHeader(head)).number.toNumber();
  console.log(`${network} finalized head ${finalized}`);

  // 1. State at the finalized head.
  const now = /** @type {any} */ (await (await api.at(head)).query.computeChannel.channels(channelId));
  const state = now.isSome ? now.unwrap().state.type : 'gone';
  check('channel closed at the finalized head', state === 'Closed' || state === 'gone', state);

  // Where to look: the explorer's row names the open and settlement blocks.
  const row = await (await fetch(`${net.explorer}/api/compute-channels/${channelId}`, { signal: AbortSignal.timeout(20_000) })).json();
  const openedBlock = Number(row.openedBlock);
  const closedBlock = Number(row.settlement?.blockNumber ?? row.latestTransition?.blockNumber ?? row.statusBlockNumber);
  console.log(`explorer: opened at ${openedBlock}, last transition ${row.latestTransition?.event ?? '?'} at ${closedBlock}`);

  /** Events and extrinsics of a finalized block. @param {number} n */
  const blockAt = async (n) => {
    if (!(n <= finalized)) throw new Error(`block ${n} is not finalized yet (head ${finalized})`);
    const hash = await api.rpc.chain.getBlockHash(n);
    const [events, block] = await Promise.all([(await api.at(hash)).query.system.events(), api.rpc.chain.getBlock(hash)]);
    return { hash, events: /** @type {any} */ (events), extrinsics: block.block.extrinsics };
  };
  const forChannel = (events, section, methods) => events.filter((r) => r.event.section === section && methods.test(r.event.method)
    && fieldsOf(r.event).channelId?.toLowerCase() === channelId.toLowerCase());

  // 2. Settled (or refunded by timeout).
  const closing = await blockAt(closedBlock);
  const settled = forChannel(closing.events, 'computeChannel', /^Settled$/);
  if (settled.length) {
    const f = fieldsOf(settled[0].event);
    check('Settled event, cooperative, miner paid', f.cooperative === 'true' && BigInt(f.minerPaid.replace(/,/g, '')) > 0n,
      `block ${closedBlock}, minerPaid ${f.minerPaid}, aggregateGn ${f.aggregateGn}, cooperative ${f.cooperative}`);
  } else {
    const refunded = forChannel(closing.events, 'computeChannel', /time ?out|refund|expire/i);
    check(refundOk ? 'refunded through timeout (accepted with --refund-ok)' : 'Settled event', refundOk && refunded.length > 0,
      refunded.length ? `${refunded[0].event.method} at block ${closedBlock}` : `no Settled event at block ${closedBlock}`);
  }

  // 3 + 4. The open: payer and who signed it.
  const opening = await blockAt(openedBlock);
  const openedEvent = forChannel(opening.events, 'computeChannel', /^ChannelOpened$/)[0];
  check('ChannelOpened event found', Boolean(openedEvent), `block ${openedBlock}`);
  if (openedEvent) {
    const atOpen = /** @type {any} */ (await (await api.at(opening.hash)).query.computeChannel.channels(channelId));
    const agent = atOpen.isSome ? atOpen.unwrap().agent.toString() : fieldsOf(openedEvent.event).agent;
    check('payer (agent) is the owner', agent === owner, agent);
    if (expectedMiner) {
      const miner = atOpen.isSome ? atOpen.unwrap().miner.toString() : fieldsOf(openedEvent.event).miner;
      check('paid the named miner', miner === expectedMiner, miner);
    }
    const index = openedEvent.phase.isApplyExtrinsic ? openedEvent.phase.asApplyExtrinsic.toNumber() : -1;
    const ext = opening.extrinsics[index];
    const outer = ext ? `${ext.method.section}.${ext.method.method}` : '?';
    const call = /** @type {any} */ (ext?.method.args?.[1]);
    const inner = call?.section ? `${call.section}.${call.method}` : '?';
    const signer = ext?.signer?.toString();
    if (ownWallet) {
      check('opened by the owner itself (computeChannel.openChannel*, no session)', /^computeChannel\.openChannel/.test(outer), outer);
      check('signed by the owner', signer === owner, signer);
    } else {
      check('opened through the session key (executeViaSession → openChannel*)', /\.executeViaSession$/.test(outer) && /^computeChannel\.openChannel/.test(inner),
        `${outer} → ${inner}`);
      check('signed by a key other than the owner', Boolean(signer) && signer !== owner, signer);
      check('executeViaSession names the owner', ext?.method.args?.[0]?.toString() === owner, ext?.method.args?.[0]?.toString());
    }
  }
} finally {
  await api.disconnect();
}
const failed = checks.filter((c) => !c.ok).length;
console.log(failed ? `${failed} check(s) failed` : 'all checks passed: judged from finalized chain state');
process.exit(failed ? 1 : 0);
