// Reading flopSessionKeys.sessions over HTTPS JSON-RPC without the chain's metadata (Cloudflare's stats
// code). Pinned to real devnet storage captured by e2e/capture-session-storage.mjs, whose expected
// values come from @polkadot/api decoding with the chain's own metadata.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeAddress } from '@polkadot/util-crypto';
import { decodeSession, sessionExistsHttp, sessionInfosHttp, sessionStorageKey } from '../src/chain-http.js';

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/rpc/session-storage.live.json', import.meta.url), 'utf8'));
const NETWORK = { rpcHttp: 'https://rpc.example', genesis: FIXTURE.genesis };
const HEAD = Number(JSON.parse(FIXTURE.batch.answer.body).find((a) => a.id === 2).result.number);

test('the fixture covers active and revoked sessions, and allowed-module lists of 0, 1 and 9 entries', () => {
  assert.deepEqual(FIXTURE.sessions.map((s) => [s.expected.active, s.expected.allowedPallets.length]), [[true, 1], [true, 1], [false, 0], [false, 9]]);
});

test('storage keys: the key for each captured (owner, session key) pair is the key the chain stores it under', () => {
  for (const s of [...FIXTURE.sessions, FIXTURE.empty]) assert.equal(sessionStorageKey(s.owner, s.delegate), s.key, s.owner);
});

test('decodeSession reads active, end block and spent from the raw value, for every captured shape', () => {
  for (const s of FIXTURE.sessions) {
    assert.deepEqual(decodeSession(s.value, s.key), { active: s.expected.active, expiresAt: s.expected.expiresAt, spentPlanck: s.expected.spentPlanck }, s.owner);
  }
});

test('decodeSession refuses a value that does not fit the known layout (a runtime upgrade must not be misread)', () => {
  const [a, b] = FIXTURE.sessions;
  assert.throws(() => decodeSession(a.value, b.key), /does not belong/); // another pair's value
  // The same value with only its owner (bytes 0–31) or only its session key (bytes 32–63) swapped for b's.
  const hexOf = (address) => Buffer.from(decodeAddress(address)).toString('hex');
  const body = a.value.slice(2);
  assert.throws(() => decodeSession(`0x${hexOf(b.owner)}${body.slice(64)}`, a.key), /does not belong/);
  assert.throws(() => decodeSession(`0x${body.slice(0, 64)}${hexOf(b.delegate)}${body.slice(128)}`, a.key), /does not belong/);
  assert.throws(() => decodeSession(a.value.slice(0, -2), a.key), /layout/); // one byte short
  assert.throws(() => decodeSession(`${a.value}00`, a.key), /layout/); // one byte too many
  assert.throws(() => decodeSession(`${a.value.slice(0, -2)}02`, a.key), /layout/); // "active" is neither 0 nor 1
  assert.throws(() => decodeSession('0x', a.key), /layout/);
  assert.throws(() => decodeSession(a.value, `${a.key}00`), /not a session key/);
});

// ── sessionExistsHttp: one HTTP request asking for the chain's genesis and the pair's storage ─────
/** A fetch that checks what was asked and answers each JSON-RPC call from `answers` (by method). */
function rpcStandIn(answers, { status = 200, reverse = false } = {}) {
  const requests = [];
  const fetchImpl = async (url, init) => {
    assert.equal(url, NETWORK.rpcHttp);
    assert.equal(init.method, 'POST');
    assert.equal(new Headers(init.headers).get('content-type'), 'application/json');
    const calls = JSON.parse(init.body);
    requests.push(calls);
    if (status !== 200) return new Response('{"error":"slow down"}', { status });
    const out = calls.map((c) => {
      const a = answers[c.method];
      if (!a) throw new Error(`unexpected call ${c.method}`);
      return { ...(typeof a === 'function' ? a(c) : a), jsonrpc: '2.0', id: c.id };
    });
    return new Response(JSON.stringify(reverse ? out.reverse() : out), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetchImpl, requests };
}
const storageAnswer = (captured) => JSON.parse(captured.answer.body);
const GENESIS_OK = { result: FIXTURE.genesis };

test('sessionExistsHttp: a stored session → true, after checking the chain\'s genesis in the same request', async () => {
  const s = FIXTURE.sessions[0];
  const rpc = rpcStandIn({ chain_getBlockHash: GENESIS_OK, state_getStorage: storageAnswer(s) });
  assert.equal(await sessionExistsHttp(NETWORK, s.owner, s.delegate, rpc.fetchImpl), true);
  assert.equal(rpc.requests.length, 1);
  assert.deepEqual(rpc.requests[0].map((c) => [c.method, c.params]), [['chain_getBlockHash', [0]], ['state_getStorage', [s.key]]]);
});

test('sessionExistsHttp: no stored session (null) → false', async () => {
  const e = FIXTURE.empty;
  const rpc = rpcStandIn({ chain_getBlockHash: GENESIS_OK, state_getStorage: storageAnswer(e) }, { reverse: true });
  assert.equal(await sessionExistsHttp(NETWORK, e.owner, e.delegate, rpc.fetchImpl), false);
});

test('sessionExistsHttp never says "no session" when it could not read: errors throw', async () => {
  const s = FIXTURE.sessions[0];
  const cases = [
    rpcStandIn({ chain_getBlockHash: GENESIS_OK, state_getStorage: storageAnswer(FIXTURE.malformed) }), // a real JSON-RPC error
    rpcStandIn({ chain_getBlockHash: GENESIS_OK, state_getStorage: storageAnswer(s) }, { status: 429 }),
    rpcStandIn({ chain_getBlockHash: { result: `0x${'00'.repeat(32)}` }, state_getStorage: storageAnswer(FIXTURE.empty) }), // another chain
    { fetchImpl: async () => new Response('<html>502 Bad Gateway</html>', { status: 200 }) },
    { fetchImpl: async () => new Response(JSON.stringify([{ jsonrpc: '2.0', id: 1, result: FIXTURE.genesis }]), { status: 200 }) }, // an answer missing
    { fetchImpl: async () => { throw new TypeError('fetch failed'); } },
  ];
  for (const [i, rpc] of cases.entries()) await assert.rejects(sessionExistsHttp(NETWORK, s.owner, s.delegate, rpc.fetchImpl), Error, `case ${i}`);
});

test('a chain that never answers is given up on after timeoutMs (a request must not hang forever)', { timeout: 5_000 }, async () => {
  const s = FIXTURE.sessions[0];
  // Like a server that never answers: it settles only if the caller aborts.
  const silent = (_url, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal.reason)));
  const started = Date.now();
  await assert.rejects(sessionExistsHttp(NETWORK, s.owner, s.delegate, silent, { timeoutMs: 50 }));
  await assert.rejects(sessionInfosHttp(NETWORK, PAIRS_FOR_TIMEOUT, { fetchImpl: silent, timeoutMs: 50 }));
  assert.ok(Date.now() - started < 2_000);
});
const PAIRS_FOR_TIMEOUT = [{ owner: FIXTURE.sessions[0].owner, delegate: FIXTURE.sessions[0].delegate }];

// ── sessionInfosHttp: the stats read, many pairs per request ──────────────────────────────────────
const BATCH = JSON.parse(FIXTURE.batch.answer.body);
const answersFromBatch = (method) => BATCH.find((a) => a.id === { chain_getBlockHash: 1, chain_getHeader: 2, state_queryStorageAt: 3 }[method]);
/** state_queryStorageAt answered from the captured batch, for exactly the keys asked (in reverse, to prove keys are matched, not positions). */
const queryFromCapture = (call) => {
  const all = new Map(answersFromBatch('state_queryStorageAt').result[0].changes);
  const changes = call.params[0].map((k) => { assert.ok(all.has(k), `asked for an uncaptured key ${k}`); return [k, all.get(k)]; }).reverse();
  return { result: [{ block: answersFromBatch('state_queryStorageAt').result[0].block, changes }] };
};
const PAIRS = [...FIXTURE.sessions, FIXTURE.empty].map((s) => ({ owner: s.owner, delegate: s.delegate }));
const EXPECTED = [
  ...FIXTURE.sessions.map((s) => ({ found: true, active: s.expected.active && s.expected.expiresAt > HEAD, spentPlanck: s.expected.spentPlanck })),
  { found: false },
];

test('sessionInfosHttp: found / active / spent per pair, in the order asked, from one request', async () => {
  const rpc = rpcStandIn({ chain_getBlockHash: answersFromBatch('chain_getBlockHash'), chain_getHeader: answersFromBatch('chain_getHeader'), state_queryStorageAt: queryFromCapture });
  assert.deepEqual(await sessionInfosHttp(NETWORK, PAIRS, { fetchImpl: rpc.fetchImpl }), EXPECTED);
  assert.equal(rpc.requests.length, 1);
  assert.deepEqual(rpc.requests[0].map((c) => c.method), ['chain_getBlockHash', 'chain_getHeader', 'state_queryStorageAt']);
  assert.deepEqual(rpc.requests[0][2].params, [PAIRS.map((p) => sessionStorageKey(p.owner, p.delegate))]);
});

test('sessionInfosHttp: a session past its end block is not active, even when its flag says active', async () => {
  const late = { result: { ...answersFromBatch('chain_getHeader').result, number: `0x${(FIXTURE.sessions[0].expected.expiresAt).toString(16)}` } };
  const rpc = rpcStandIn({ chain_getBlockHash: answersFromBatch('chain_getBlockHash'), chain_getHeader: late, state_queryStorageAt: queryFromCapture });
  const [first] = await sessionInfosHttp(NETWORK, PAIRS.slice(0, 1), { fetchImpl: rpc.fetchImpl });
  assert.deepEqual(first, { found: true, active: false, spentPlanck: FIXTURE.sessions[0].expected.spentPlanck });
});

test('sessionInfosHttp: at most batchSize keys per request (the RPC failed on every key at once); none for no pairs', async () => {
  const rpc = rpcStandIn({ chain_getBlockHash: answersFromBatch('chain_getBlockHash'), chain_getHeader: answersFromBatch('chain_getHeader'), state_queryStorageAt: queryFromCapture });
  assert.deepEqual(await sessionInfosHttp(NETWORK, PAIRS, { fetchImpl: rpc.fetchImpl, batchSize: 2 }), EXPECTED);
  assert.deepEqual(rpc.requests.map((r) => r[2].params[0].length), [2, 2, 1]);
  assert.deepEqual(await sessionInfosHttp(NETWORK, [], { fetchImpl: rpc.fetchImpl }), []);
  assert.equal(rpc.requests.length, 3);
});

test('sessionInfosHttp throws rather than report a session as missing when the read is incomplete or wrong', async () => {
  const base = { chain_getBlockHash: answersFromBatch('chain_getBlockHash'), chain_getHeader: answersFromBatch('chain_getHeader') };
  const dropOne = (call) => { const r = queryFromCapture(call); r.result[0].changes.pop(); return r; };
  const corrupt = (call) => { const r = queryFromCapture(call); r.result[0].changes = r.result[0].changes.map(([k, v]) => [k, v && `${v}00`]); return r; };
  const cases = [
    rpcStandIn({ ...base, state_queryStorageAt: dropOne }),
    rpcStandIn({ ...base, state_queryStorageAt: corrupt }),
    rpcStandIn({ ...base, state_queryStorageAt: { error: { code: -32603, message: 'Internal error' } } }),
    rpcStandIn({ ...base, chain_getBlockHash: { result: `0x${'11'.repeat(32)}` }, state_queryStorageAt: queryFromCapture }),
    rpcStandIn({ ...base, state_queryStorageAt: queryFromCapture }, { status: 503 }),
  ];
  for (const [i, rpc] of cases.entries()) await assert.rejects(sessionInfosHttp(NETWORK, PAIRS, { fetchImpl: rpc.fetchImpl }), Error, `case ${i}`);
});
