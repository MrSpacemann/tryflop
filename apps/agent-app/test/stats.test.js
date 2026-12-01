import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { ready as walletReady, newMnemonic, pairFromMnemonic, newSessionKey, signText } from '../src/wallet.js';
import { registrationMessage, verifyRegistration, createRegistry, listStore, computeStats, statsBody } from '../src/stats-core.js';

const GENESIS = '0x99c172c095340ace980631f9123544c6bebd4839f3437e463533422d8be2d631';
before(async () => { await walletReady(); });

function signedRegistration() {
  const owner = pairFromMnemonic(newMnemonic()).address;
  const key = newSessionKey();
  return { owner, delegate: key.delegate, signature: signText(key.seed, registrationMessage(GENESIS, owner, key.delegate)), key };
}
const chainWith = (...pairs) => ({ sessionExists: async (o, d) => pairs.some(([po, pd]) => po === o && pd === d) });

test('a registration signed by the session key, for a session that exists on-chain, is accepted', async () => {
  const r = signedRegistration();
  assert.deepEqual(await verifyRegistration(r, { genesis: GENESIS, chain: chainWith([r.owner, r.delegate]) }), { ok: true });
});

test('a wrong signature is refused (nobody can register sessions that are not theirs)', async () => {
  const r = signedRegistration();
  const other = newSessionKey();
  const bad = { ...r, signature: signText(other.seed, registrationMessage(GENESIS, r.owner, r.delegate)) };
  assert.equal((await verifyRegistration(bad, { genesis: GENESIS, chain: chainWith([r.owner, r.delegate]) })).reason, 'BAD_SIGNATURE');
});

test('a session that does not exist on-chain is refused', async () => {
  const r = signedRegistration();
  assert.equal((await verifyRegistration(r, { genesis: GENESIS, chain: chainWith() })).reason, 'NO_SESSION');
});

test('malformed input is refused before any chain lookup', async () => {
  let looked = false;
  const chain = { sessionExists: async () => { looked = true; return true; } };
  for (const body of [null, {}, { owner: 'x', delegate: 'y', signature: 'z' }, { owner: 1, delegate: 2, signature: 3 }]) {
    assert.equal((await verifyRegistration(body, { genesis: GENESIS, chain })).reason, 'BAD_INPUT');
  }
  assert.equal(looked, false);
});

const freshRegistry = (opts) => createRegistry(listStore({ load: () => [], save: () => {} }), opts);
const row = (owner, delegate, registeredAt, network = 'devnet') => ({ owner, delegate, registeredAt, network, key: `k:${owner}:${delegate}` });

test('the registry counts each (owner, session key) pair once, and saves only when it adds one', async () => {
  const saved = [];
  const reg = createRegistry(listStore({ load: () => [], save: (list) => saved.push(list.length) }));
  const r = signedRegistration();
  assert.equal(await reg.add(row(r.owner, r.delegate, 1)), 'added');
  assert.equal(await reg.add(row(r.owner, r.delegate, 2)), 'known');
  assert.equal((await reg.list('devnet')).length, 1);
  assert.deepEqual(saved, [1]);
});

test('stats: distinct wallets, sessions, and on-chain spend summed exactly', () => {
  const a = signedRegistration();
  const b = signedRegistration();
  const pairs = [
    { owner: a.owner, delegate: a.delegate, registeredAt: 1 },
    { owner: a.owner, delegate: newSessionKey().delegate, registeredAt: 2 },
    { owner: b.owner, delegate: b.delegate, registeredAt: 3 },
  ];
  const info = new Map([
    [`${pairs[0].owner}|${pairs[0].delegate}`, { found: true, active: true, spentPlanck: '1000000000000000001' }],
    [`${pairs[1].owner}|${pairs[1].delegate}`, { found: true, active: false, spentPlanck: '2' }],
    [`${pairs[2].owner}|${pairs[2].delegate}`, { found: false }],
  ]);
  const s = computeStats(pairs, info, 99);
  assert.equal(s.wallets, 2);
  assert.equal(s.sessions, 3);
  assert.equal(s.activeSessions, 1);
  assert.equal(s.onChainSpentPlanck, '1000000000000000003');
  assert.equal(s.updatedAt, 99);
  assert.equal(s.pairs.length, 3);
});

test('only the standard (prefix 42) address form is accepted, so one session cannot be counted many times', async () => {
  const { encodeAddress, decodeAddress } = await import('@polkadot/util-crypto');
  const r = signedRegistration();
  const otherPrefix = encodeAddress(decodeAddress(r.owner), 0);
  const body = { owner: otherPrefix, delegate: r.delegate, signature: signText(r.key.seed, registrationMessage(GENESIS, otherPrefix, r.delegate)) };
  assert.equal((await verifyRegistration(body, { genesis: GENESIS, chain: chainWith([r.owner, r.delegate]) })).reason, 'BAD_INPUT');
});

test('at most 10 session keys per wallet are counted (the chain\'s own maximum)', async () => {
  const reg = freshRegistry();
  const owner = signedRegistration().owner;
  for (let i = 0; i < 10; i += 1) assert.equal(await reg.add(row(owner, newSessionKey().delegate, i)), 'added');
  assert.equal(await reg.add(row(owner, newSessionKey().delegate, 11)), 'owner_full');
  assert.equal((await reg.list('devnet')).length, 10);
});

test('registrations are kept per network: the same pair on another network is a new row', async () => {
  const reg = freshRegistry();
  const r = signedRegistration();
  assert.equal(await reg.add(row(r.owner, r.delegate, 1, 'devnet')), 'added');
  assert.equal(await reg.add(row(r.owner, r.delegate, 2, 'devnet')), 'known');
  assert.equal(await reg.add(row(r.owner, r.delegate, 3, 'testnet')), 'added');
  assert.deepEqual((await reg.list('testnet')).map((p) => p.registeredAt), [3]);
  assert.deepEqual((await reg.list('devnet')).map((p) => p.registeredAt), [1]);
});

test('rows saved before networks existed count as devnet', async () => {
  const r = signedRegistration();
  const reg = createRegistry(listStore({ load: () => [{ owner: r.owner, delegate: r.delegate, registeredAt: 1 }], save: () => {} }));
  assert.deepEqual((await reg.list('devnet')).map((p) => p.network), ['devnet']);
  assert.equal((await reg.list('testnet')).length, 0);
  assert.equal(await reg.add(row(r.owner, r.delegate, 2, 'devnet')), 'known');
});

test('the 10-per-wallet limit applies per network', async () => {
  const reg = freshRegistry();
  const owner = signedRegistration().owner;
  for (let i = 0; i < 10; i += 1) assert.equal(await reg.add(row(owner, newSessionKey().delegate, i, 'devnet')), 'added');
  assert.equal(await reg.add(row(owner, newSessionKey().delegate, 11, 'devnet')), 'owner_full');
  assert.equal(await reg.add(row(owner, newSessionKey().delegate, 12, 'testnet')), 'added');
});

test('the registry stops at maxRows, counted over every network, and says it is full', async () => {
  const reg = freshRegistry({ maxRows: 3 });
  assert.equal(await reg.isFull(), false);
  assert.equal(await reg.add(row('a', 'x', 1, 'devnet')), 'added');
  assert.equal(await reg.add(row('b', 'x', 2, 'testnet')), 'added');
  assert.equal(await reg.add(row('c', 'x', 3, 'devnet')), 'added');
  assert.equal(await reg.isFull(), true);
  assert.equal(await reg.add(row('d', 'x', 4, 'devnet')), 'full');
  assert.equal(await reg.add(row('a', 'x', 5, 'devnet')), 'known'); // a pair already in stays "known", not "full"
});

test('a pair the store refuses as a duplicate at insert time (two requests at once) is reported as known', async () => {
  const store = listStore({ load: () => [], save: () => {} });
  const reg = createRegistry({ ...store, has: async () => false });
  const r = signedRegistration();
  assert.equal(await reg.add(row(r.owner, r.delegate, 1)), 'added');
  assert.equal(await reg.add(row(r.owner, r.delegate, 2)), 'known');
});

test('the list store keeps each row\'s storage key, and list order is the order of joining', async () => {
  const reg = freshRegistry();
  await reg.add(row('b', 'y', 2));
  await reg.add(row('a', 'x', 1));
  assert.deepEqual((await reg.list('devnet')).map((p) => [p.owner, p.key]), [['b', 'k:b:y'], ['a', 'k:a:x']]);
});

test('statsBody: newest 500 rows first, totals over everyone, rows without storage keys', () => {
  const pairs = Array.from({ length: 501 }, (_, i) => ({ owner: `o${i}`, delegate: `d${i}`, registeredAt: i, network: 'devnet', key: `k${i}` }));
  const info = new Map([['o500|d500', { found: true, active: true, spentPlanck: '7' }]]);
  const body = statsBody({ name: 'devnet', explorer: 'https://explorer.example' }, computeStats(pairs, info, 42));
  assert.equal(body.network, 'devnet');
  assert.equal(body.explorer, 'https://explorer.example');
  assert.equal(body.sessions, 501);
  assert.equal(body.wallets, 501);
  assert.equal(body.onChainSpentPlanck, '7');
  assert.equal(body.updatedAt, 42);
  assert.equal(body.pairsShown, 500);
  assert.equal(body.pairs.length, 500);
  assert.deepEqual(body.pairs[0], { owner: 'o500', delegate: 'd500', registeredAt: 500, network: 'devnet', onChain: { active: true, spentPlanck: '7' } });
  assert.equal(body.pairs[499].owner, 'o1');
});
