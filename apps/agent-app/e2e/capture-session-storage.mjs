// Capture real session storage from Flop's chain as a test fixture for src/chain-http.js.
//
//   node e2e/capture-session-storage.mjs <network> <owner>[/<session key>] [<owner>[/<session key>] …]
//
// For each owner it lists that owner's sessions (or takes the one named after "/"), reads each one's
// raw storage at the FINALIZED head,
// and records what @polkadot/api (driven by the chain's own metadata) decodes it to. It also records
// one pair with no session (the first owner and a freshly generated, never-used session address) and
// the RPC's exact answers. chain-http.js derives storage keys and decodes values without metadata;
// test/chain-http.test.js pins it to this file. Re-run it after a runtime upgrade that touches
// flopSessionKeys, and when testnet opens.
// Uses @polkadot/api, not the Flop SDK (the SDK only ever runs in a browser tab in this repo).
import { writeFileSync, mkdirSync } from 'node:fs';
import { ApiPromise, HttpProvider } from '@polkadot/api';
import { cryptoWaitReady, encodeAddress, randomAsU8a } from '@polkadot/util-crypto';
import { NETWORKS } from '../src/config.js';

const [network, ...owners] = process.argv.slice(2);
const net = NETWORKS[/** @type {'devnet'|'testnet'} */ (network)];
if (!net || net.status !== 'live' || !owners.length) {
  console.error('usage: node e2e/capture-session-storage.mjs <devnet|testnet> <owner>[/<session key>] [<owner>[/<session key>] …]');
  process.exit(2);
}

/** POST one JSON-RPC call and keep the answer's exact body. */
async function rpcRaw(method, params) {
  const res = await fetch(net.rpcHttp, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return { status: res.status, body: await res.text() };
}

await cryptoWaitReady();
const api = await ApiPromise.create({ provider: new HttpProvider(net.rpcHttp), noInitWarn: true });
try {
  if (api.genesisHash.toHex() !== net.genesis) throw new Error('the RPC serves another chain');
  const at = await api.rpc.chain.getFinalizedHead();
  const header = await api.rpc.chain.getHeader(at);
  const apiAt = await api.at(at);
  const specVersion = (await api.rpc.state.getRuntimeVersion(at)).specVersion.toNumber();

  const entry = apiAt.query.flopSessionKeys.sessions;
  const valueType = apiAt.registry.createLookupType(entry.creator.meta.type.asMap.value);
  const sessions = [];
  for (const arg of owners) {
    const [owner, delegate] = arg.split('/');
    const keys = delegate ? [entry.key(owner, delegate)] : (await entry.keys(owner)).map((k) => k.toHex());
    for (const key of keys) {
      const raw = await rpcRaw('state_getStorage', [key, at.toHex()]);
      const value = JSON.parse(raw.body).result;
      if (!value) throw new Error(`no session stored at ${key} (${arg})`);
      const s = /** @type {any} */ (apiAt.registry.createType(valueType, value));
      // The key @polkadot/api derives for the stored pair is the key read, and its own query returns the same bytes.
      if (entry.key(s.owner.toString(), s.delegate.toString()) !== key) throw new Error(`key mismatch for ${key}`);
      const viaQuery = /** @type {any} */ (await entry(s.owner.toString(), s.delegate.toString()));
      if (viaQuery.unwrap().toHex() !== value) throw new Error(`raw read and api read differ for ${key}`);
      sessions.push({
        owner: s.owner.toString(),
        delegate: s.delegate.toString(),
        key,
        value,
        expected: { active: s.active.isTrue, expiresAt: s.expiresAt.toNumber(), spentPlanck: s.spent.toString(), allowedPallets: s.allowedPallets.map((p) => p.toUtf8()) },
        answer: raw,
      });
    }
  }
  if (!sessions.length) throw new Error('none of these owners has a session at the finalized head');

  const nobody = encodeAddress(randomAsU8a(32), 42);
  const firstOwner = owners[0].split('/')[0];
  const emptyKey = entry.key(firstOwner, nobody);
  const empty = { owner: firstOwner, delegate: nobody, key: emptyKey, answer: await rpcRaw('state_getStorage', [emptyKey, at.toHex()]) };
  const malformed = { key: '0x26d6', answer: await rpcRaw('state_getStorage', ['0xzz', at.toHex()]) };
  // The shape chain-http.js reads stats with: one HTTP request holding genesis, head and every key.
  const batchRequest = [
    { jsonrpc: '2.0', id: 1, method: 'chain_getBlockHash', params: [0] },
    { jsonrpc: '2.0', id: 2, method: 'chain_getHeader', params: [at.toHex()] },
    { jsonrpc: '2.0', id: 3, method: 'state_queryStorageAt', params: [[...sessions.map((s) => s.key), emptyKey], at.toHex()] },
  ];
  const batchRes = await fetch(net.rpcHttp, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(batchRequest) });
  const batch = { request: batchRequest, answer: { status: batchRes.status, body: await batchRes.text() } };

  const fixture = {
    note: 'Captured by e2e/capture-session-storage.mjs. Public chain data of the agent app\'s own test wallets; expected values decoded by @polkadot/api from the chain\'s metadata.',
    capturedAt: new Date().toISOString(),
    network: net.name,
    rpc: net.rpcHttp,
    genesis: net.genesis,
    specVersion,
    at: { number: header.number.toNumber(), hash: at.toHex() },
    sessionsPrefix: apiAt.query.flopSessionKeys.sessions.keyPrefix(),
    sessions,
    empty,
    malformed,
    batch,
  };
  const dir = new URL('../test/fixtures/rpc/', import.meta.url);
  mkdirSync(dir, { recursive: true });
  const file = new URL(`session-storage${net.name === 'devnet' ? '' : `-${net.name}`}.live.json`, dir);
  writeFileSync(file, `${JSON.stringify(fixture, null, 1)}\n`);
  console.log(`saved ${sessions.length} sessions + 1 empty pair, read at finalized block ${fixture.at.number} (spec ${specVersion}) → ${file.pathname}`);
} finally {
  await api.disconnect();
}
