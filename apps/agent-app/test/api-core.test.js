// The public stats API shared by the Node server and Cloudflare (src/api-core.js): fetch-style
// requests in, responses out; storage, chain reads, clock and background work are stand-ins here.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { ready as walletReady, newMnemonic, pairFromMnemonic, newSessionKey, signText } from '../src/wallet.js';
import { createApi, memoryStatsCache, STATS_TIMING } from '../src/api-core.js';
import { createRegistry, listStore, registrationMessage } from '../src/stats-core.js';
import { sessionStorageKey } from '../src/chain-http.js';
import { NETWORKS } from '../src/config.js';

const DEVNET = NETWORKS.devnet;
before(async () => { await walletReady(); });

function signedRegistration(genesis = DEVNET.genesis) {
  const owner = pairFromMnemonic(newMnemonic()).address;
  const key = newSessionKey();
  return { owner, delegate: key.delegate, signature: signText(key.seed, registrationMessage(genesis, owner, key.delegate)), key };
}

/** A chain stand-in: which sessions exist, and the stats read (each call can be held open). */
function chainStandIn({ sessions = [], fail = false } = {}) {
  const calls = { exists: 0, infos: 0 };
  const held = [];
  return {
    calls,
    held,
    sessions,
    fail,
    async exists(network, owner, delegate) {
      calls.exists += 1;
      if (this.fail) throw new Error('rpc down');
      return this.sessions.some(([o, d]) => o === owner && d === delegate);
    },
    async infos(network, pairs) {
      calls.infos += 1;
      if (this.fail) throw new Error('rpc down');
      const answer = pairs.map((p) => {
        assert.equal(p.key, sessionStorageKey(p.owner, p.delegate), 'rows reach the chain read with their storage key');
        return { found: true, active: true, spentPlanck: '5' };
      });
      if (!this.hold) return answer;
      return new Promise((resolve) => held.push(() => resolve(answer)));
    },
  };
}

/** @param {{ chain?: any, maxRows?: number, now?: number, timing?: Partial<typeof STATS_TIMING>, networks?: any }} [opts] */
function setup({ chain = chainStandIn(), maxRows, now = 1_000_000, timing, networks } = {}) {
  const clock = { t: now };
  const saved = [];
  const registry = createRegistry(listStore({ load: () => [], save: (list) => saved.push(list.length) }), { maxRows });
  const statsCache = memoryStatsCache();
  const background = [];
  const logged = [];
  const api = createApi({ registry, statsCache, chain, now: () => clock.t, log: (...a) => logged.push(a), statsTiming: timing, networks: networks ?? NETWORKS });
  const ctx = (ip = '1.2.3.4') => ({ ip, waitUntil: (p) => { background.push(p); } });
  /** @param {any} body @param {{ ip?: string, raw?: string }} [opts] */
  const register = (body, { ip, raw } = {}) => api.register(new Request('http://app/api/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw ?? JSON.stringify(body) }), ctx(ip));
  // Devnet unless a test names another network: the wallets these tests register are devnet's (the plain
  // /api/stats is testnet's since 27 Nov 2026; its own test below).
  const stats = (query = '?network=devnet') => api.stats(new Request(`http://app/api/stats${query}`), ctx());
  const settle = () => Promise.all(background.splice(0));
  return { api, chain, registry, statsCache, clock, saved, background, logged, register, stats, settle, ctx };
}
const json = async (res) => ({ status: res.status, body: await res.json() });

// ── /api/register ─────────────────────────────────────────────────────────────────────────────
test('register: a signed registration for a session on the chain → 200 new; the same again → 200 not new', async () => {
  const r = signedRegistration();
  const s = setup({ chain: chainStandIn({ sessions: [[r.owner, r.delegate]] }) });
  const body = { owner: r.owner, delegate: r.delegate, signature: r.signature, network: 'devnet' };
  assert.deepEqual(await json(await s.register(body)), { status: 200, body: { ok: true, new: true } });
  assert.deepEqual(await json(await s.register(body)), { status: 200, body: { ok: true, new: false } });
  const rows = await s.registry.list('devnet');
  assert.deepEqual(rows.map((p) => [p.owner, p.delegate, p.registeredAt, p.key]), [[r.owner, r.delegate, 1_000_000, sessionStorageKey(r.owner, r.delegate)]]);
  assert.deepEqual(s.saved, [1]);
});

test('register: no network in the body (v1 clients) counts as devnet; a network not open, or unknown → 400 BAD_INPUT', async () => {
  const r = signedRegistration();
  const s = setup({ chain: chainStandIn({ sessions: [[r.owner, r.delegate]] }) });
  for (const network of ['nope', '__proto__']) {
    assert.deepEqual(await json(await s.register({ owner: r.owner, delegate: r.delegate, signature: r.signature, network })), { status: 400, body: { error: 'BAD_INPUT' } }, network);
  }
  // A network Flop has not opened (no such one on 24 Nov 2026: devnet and testnet are both open, so the
  // branch is reached with a made-up table) is not a place to store a registration either.
  const notOpen = setup({ networks: { ...NETWORKS, mainnet: { ...NETWORKS.testnet, name: 'mainnet', label: 'Mainnet', status: 'unpublished' } } });
  assert.deepEqual(await json(await notOpen.register({ owner: r.owner, delegate: r.delegate, signature: r.signature, network: 'mainnet' })), { status: 400, body: { error: 'BAD_INPUT' } });
  assert.equal(s.chain.calls.exists, 0);
  assert.deepEqual(await json(await s.register({ owner: r.owner, delegate: r.delegate, signature: r.signature })), { status: 200, body: { ok: true, new: true } });
  assert.equal((await s.registry.list('devnet')).length, 1);
});

test('register: a session on testnet is signed over testnet\'s genesis and listed under testnet (24 Nov 2026)', async () => {
  const onTestnet = signedRegistration(NETWORKS.testnet.genesis);
  const s = setup({ chain: chainStandIn({ sessions: [[onTestnet.owner, onTestnet.delegate]] }) });
  assert.deepEqual(await json(await s.register({ owner: onTestnet.owner, delegate: onTestnet.delegate, signature: onTestnet.signature, network: 'testnet' })), { status: 200, body: { ok: true, new: true } });
  assert.equal((await s.registry.list('testnet')).length, 1);
  assert.equal((await s.registry.list('devnet')).length, 0);
  // A registration signed over devnet's genesis is not a testnet registration.
  const onDevnet = signedRegistration();
  assert.deepEqual(await json(await s.register({ owner: onDevnet.owner, delegate: onDevnet.delegate, signature: onDevnet.signature, network: 'testnet' })), { status: 400, body: { error: 'BAD_SIGNATURE' } });
});

test('register: a wrong signature → 400 BAD_SIGNATURE, no session on the chain → 400 NO_SESSION; nothing stored', async () => {
  const r = signedRegistration();
  const s = setup();
  const other = newSessionKey();
  const forged = signText(other.seed, registrationMessage(DEVNET.genesis, r.owner, r.delegate));
  assert.deepEqual(await json(await s.register({ owner: r.owner, delegate: r.delegate, signature: forged })), { status: 400, body: { error: 'BAD_SIGNATURE' } });
  assert.deepEqual(await json(await s.register({ owner: r.owner, delegate: r.delegate, signature: r.signature })), { status: 400, body: { error: 'NO_SESSION' } });
  assert.equal((await s.registry.list('devnet')).length, 0);
});

test('register: the chain cannot be read → 503 chain_unavailable, nothing stored (never "no session")', async () => {
  const r = signedRegistration();
  const s = setup({ chain: chainStandIn({ sessions: [[r.owner, r.delegate]], fail: true }) });
  assert.deepEqual(await json(await s.register({ owner: r.owner, delegate: r.delegate, signature: r.signature })), { status: 503, body: { error: 'chain_unavailable' } });
  assert.equal((await s.registry.list('devnet')).length, 0);
  assert.equal(s.logged.length, 1);
});

test('register: bad JSON → 400 bad_json; a body over 2 KB → 413 too_large; any method but POST → 405', async () => {
  const s = setup();
  assert.deepEqual(await json(await s.register(null, { raw: '{"owner":' })), { status: 400, body: { error: 'bad_json' } });
  assert.deepEqual(await json(await s.register(null, { raw: `{"x":"${'a'.repeat(2048)}"}` })), { status: 413, body: { error: 'too_large' } });
  const get = await s.api.register(new Request('http://app/api/register'), s.ctx());
  assert.deepEqual(await json(get), { status: 405, body: { error: 'method_not_allowed' } });
});

test('register: an 11th session key for one wallet → 400 TOO_MANY_SESSIONS', async () => {
  const owner = pairFromMnemonic(newMnemonic());
  const keys = Array.from({ length: 11 }, () => newSessionKey());
  const s = setup({ chain: chainStandIn({ sessions: keys.map((k) => [owner.address, k.delegate]) }) });
  const bodyFor = (k) => ({ owner: owner.address, delegate: k.delegate, signature: signText(k.seed, registrationMessage(DEVNET.genesis, owner.address, k.delegate)) });
  for (const k of keys.slice(0, 10)) assert.equal((await s.register(bodyFor(k), { ip: k.delegate })).status, 200);
  assert.deepEqual(await json(await s.register(bodyFor(keys[10]))), { status: 400, body: { error: 'TOO_MANY_SESSIONS' } });
});

test('register: the list is full → 503 registry_full, checked only once the registration proved real (signature + session on chain)', async () => {
  const r = signedRegistration();
  const s = setup({ chain: chainStandIn({ sessions: [[r.owner, r.delegate]] }), maxRows: 0 });
  assert.deepEqual(await json(await s.register({ owner: r.owner, delegate: r.delegate, signature: r.signature })), { status: 503, body: { error: 'registry_full' } });
  assert.equal(s.chain.calls.exists, 1);
});

test('review 24 Nov (5): a junk registration never counts the stored list (on D1 a count reads every row)', async () => {
  const r = signedRegistration();
  let counted = 0;
  const store = listStore({ load: () => [], save: () => {} });
  const registry = createRegistry({ ...store, total: async () => { counted += 1; return store.total(); } });
  const api = createApi({ registry, statsCache: memoryStatsCache(), chain: chainStandIn(), now: () => 1_000_000, log: () => {} });
  const ctx = { ip: '7.7.7.7', waitUntil: () => {} };
  const post = (body) => api.register(new Request('http://app/api/register', { method: 'POST', body: JSON.stringify(body) }), ctx);
  const forged = signText(newSessionKey().seed, registrationMessage(DEVNET.genesis, r.owner, r.delegate));
  for (const body of [{ owner: 'x', delegate: 'y', signature: 'z' }, { owner: r.owner, delegate: r.delegate, signature: forged }, { owner: r.owner, delegate: r.delegate, signature: r.signature }]) {
    assert.equal((await post(body)).status, 400);
  }
  assert.equal(counted, 0);
});

test('register: more than 20 a minute from one address → 429; another address still gets through; a minute later it works again', async () => {
  const s = setup();
  for (let i = 0; i < 20; i += 1) assert.equal((await s.register(null, { raw: 'x', ip: '9.9.9.9' })).status, 400);
  assert.deepEqual(await json(await s.register(null, { raw: 'x', ip: '9.9.9.9' })), { status: 429, body: { error: 'rate_limited' } });
  assert.equal((await s.register(null, { raw: 'x', ip: '8.8.8.8' })).status, 400);
  s.clock.t += 60_001;
  assert.equal((await s.register(null, { raw: 'x', ip: '9.9.9.9' })).status, 400);
});

test('register: a new wallet starts no stats read (each one lists every row); the stats include it once their copy is a minute old', async () => {
  // Automated review of the audit branch (24 Nov): a read per sign-up made D1's rows read grow with the
  // square of the list (the free plan stops every query at 5M rows a day).
  const r = signedRegistration();
  const s = setup({ chain: chainStandIn({ sessions: [[r.owner, r.delegate]] }) });
  await s.stats(); // a copy without the new wallet
  await s.settle();
  s.clock.t += 1_000;
  await s.register({ owner: r.owner, delegate: r.delegate, signature: r.signature });
  assert.equal(s.background.length, 0);
  assert.equal(s.chain.calls.infos, 1);
  s.clock.t += STATS_TIMING.ttlMs;
  await s.stats(); // the old copy, and a fresh read in the background
  await s.settle();
  const { body } = await json(await s.stats());
  assert.equal(body.wallets, 1);
  assert.equal(body.pairs[0].owner, r.owner);
});

test('register: a junk or wrongly signed request never touches the list (D1 bills every row read), a replay never asks the chain', async () => {
  const r = signedRegistration();
  const s = setup({ chain: chainStandIn({ sessions: [[r.owner, r.delegate]] }) });
  const used = [];
  for (const name of ['has', 'isFull', 'add', 'list']) {
    const real = s.registry[name];
    s.registry[name] = (...args) => { used.push(name); return real(...args); };
  }
  assert.equal((await s.register({})).status, 400);
  assert.equal((await s.register({ owner: r.owner, delegate: r.delegate, signature: `0x${'00'.repeat(64)}` })).status, 400);
  assert.deepEqual(used, []);
  assert.equal(s.chain.calls.exists, 0);
  assert.deepEqual(await json(await s.register({ owner: r.owner, delegate: r.delegate, signature: r.signature })), { status: 200, body: { ok: true, new: true } });
  assert.equal(s.chain.calls.exists, 1);
  used.length = 0;
  assert.deepEqual(await json(await s.register({ owner: r.owner, delegate: r.delegate, signature: r.signature })), { status: 200, body: { ok: true, new: false } });
  assert.equal(s.chain.calls.exists, 1, 'a pair already listed is not looked up again');
  assert.deepEqual(used, ['has']);
});

// ── /api/stats ────────────────────────────────────────────────────────────────────────────────
async function withRows(s, n) {
  for (let i = 0; i < n; i += 1) {
    const r = signedRegistration();
    await s.registry.add({ owner: r.owner, delegate: r.delegate, registeredAt: i, network: 'devnet', key: sessionStorageKey(r.owner, r.delegate) });
  }
}

test('stats: no copy yet → waits for a fresh read and answers it', async () => {
  const s = setup();
  await withRows(s, 2);
  const { status, body } = await json(await s.stats());
  assert.equal(status, 200);
  assert.deepEqual([body.network, body.explorer, body.wallets, body.sessions, body.activeSessions, body.onChainSpentPlanck, body.updatedAt], ['devnet', DEVNET.explorer, 2, 2, 2, '10', 1_000_000]);
  assert.equal(s.chain.calls.infos, 1);
});

test('stats: a copy younger than a minute is served without asking the chain', async () => {
  const s = setup();
  await s.stats();
  await s.settle();
  s.clock.t += STATS_TIMING.ttlMs - 1;
  await withRows(s, 1);
  const { body } = await json(await s.stats());
  assert.equal(body.sessions, 0);
  assert.equal(s.chain.calls.infos, 1);
  assert.equal(s.background.length, 0);
});

test('stats: a copy 1–5 minutes old is served at once, while a fresh read runs in the background', async () => {
  const s = setup();
  await s.stats();
  await s.settle();
  await withRows(s, 1);
  s.clock.t += STATS_TIMING.staleMs - 1;
  const { body } = await json(await s.stats());
  assert.equal(body.sessions, 0);
  assert.equal(s.background.length, 1);
  await s.settle();
  assert.equal((await json(await s.stats())).body.sessions, 1);
});

test('stats: a copy more than 5 minutes old is not served while a fresh read can finish in time', async () => {
  const s = setup();
  await s.stats();
  await withRows(s, 1);
  s.clock.t += STATS_TIMING.staleMs;
  const { body } = await json(await s.stats());
  assert.equal(body.sessions, 1);
  assert.equal(body.updatedAt, 1_000_000 + STATS_TIMING.staleMs);
});

test('stats: a fresh read slower than the wait → the old copy is served (its updatedAt says how old); with no copy → 503', async () => {
  const chain = chainStandIn();
  const s = setup({ chain, timing: { waitMs: 20 } });
  await s.stats();
  await s.settle();
  s.clock.t += STATS_TIMING.staleMs + 1;
  chain.hold = true;
  const old = await json(await s.stats());
  assert.deepEqual([old.status, old.body.updatedAt], [200, 1_000_000]);
  assert.equal(s.background.length, 1); // the read goes on in the background and lands later
  chain.held.forEach((release) => release());
  await s.settle();
  s.clock.t += 1;
  assert.equal((await json(await s.stats())).body.updatedAt, 1_000_000 + STATS_TIMING.staleMs + 1);

  const fresh = setup({ chain: Object.assign(chainStandIn(), { hold: true }), timing: { waitMs: 20 } });
  assert.deepEqual(await json(await fresh.stats()), { status: 503, body: { error: 'chain_unavailable' } });
});

test('stats: the chain fails → the old copy (whatever its age) or 503 chain_unavailable; the failure is logged', async () => {
  const chain = chainStandIn();
  const s = setup({ chain });
  await s.stats();
  chain.fail = true;
  s.clock.t += 3_600_000;
  const old = await json(await s.stats());
  assert.deepEqual([old.status, old.body.updatedAt], [200, 1_000_000]);
  assert.ok(s.logged.length >= 1);
  const none = setup({ chain: chainStandIn({ fail: true }) });
  assert.deepEqual(await json(await none.stats()), { status: 503, body: { error: 'chain_unavailable' } });
});

test('stats: a read that never finishes (Cloudflare cut it off) is not waited on again once it is past the read deadline', async () => {
  const chain = chainStandIn();
  const s = setup({ chain, timing: { waitMs: 10, readDeadlineMs: 60_000 } });
  chain.hold = true; // this read's answer never comes (its held release is never called)
  assert.equal((await s.stats()).status, 503);
  chain.hold = false;
  s.clock.t += 60_000; // a later request, past the deadline: the stuck read is not reused
  const { status, body } = await json(await s.stats());
  assert.deepEqual([status, body.updatedAt], [200, 1_060_000]);
  assert.equal(chain.calls.infos, 2);
});

test('stats: a read that runs past the read deadline is given up (and logged), so a request a minute after it started starts a new one', async () => {
  const chain = chainStandIn();
  const s = setup({ chain, timing: { waitMs: 5, readDeadlineMs: 30 } });
  chain.hold = true;
  assert.equal((await s.stats()).status, 503);
  await new Promise((r) => setTimeout(r, 60)); // real time passes the 30 ms deadline; the fake clock does not move
  assert.ok(s.logged.some(([message, error]) => /stats read failed/.test(message) && /longer than/.test(String(error?.message))), JSON.stringify(s.logged));
  chain.hold = false;
  assert.equal((await s.stats()).status, 503, 'given up, but it started less than a minute ago (review of e6330ca)');
  assert.equal(chain.calls.infos, 1);
  s.clock.t += STATS_TIMING.retryMs;
  assert.equal((await s.stats()).status, 200);
  assert.equal(chain.calls.infos, 2);
  assert.equal(s.logged.length, 1, 'a read not started is not logged as a failure');
});

test('stats: a request that has to wait hands its read to waitUntil at once (a visitor leaving must not cancel it)', async () => {
  const s = setup();
  await s.stats();
  assert.equal(s.background.length, 1);
});

test('stats: requests at the same time share one chain read', async () => {
  const s = setup();
  await withRows(s, 1);
  const answers = await Promise.all([s.stats(), s.stats(), s.stats()]);
  assert.deepEqual(answers.map((a) => a.status), [200, 200, 200]);
  assert.equal(s.chain.calls.infos, 1);
});

test('stats: ?network= names an open network, else 400 unknown_network; any method but GET → 405', async () => {
  const s = setup();
  assert.equal((await s.stats('?network=devnet')).status, 200);
  // Testnet has its own list (its sessions are not devnet's), and both are open on 24 Nov 2026.
  const testnet = await json(await s.stats('?network=testnet'));
  assert.equal(testnet.status, 200);
  assert.equal(testnet.body.network, 'testnet');
  assert.deepEqual(await json(await s.stats('?network=nope')), { status: 400, body: { error: 'unknown_network' } });
  // No ?network= → the default network, testnet since 27 Nov 2026 (the home page and a plain stats page ask this).
  const plain = await json(await s.stats(''));
  assert.equal(plain.status, 200);
  assert.equal(plain.body.network, 'testnet');
  const post = await s.api.stats(new Request('http://app/api/stats', { method: 'POST', body: '{}' }), s.ctx());
  assert.deepEqual(await json(post), { status: 405, body: { error: 'method_not_allowed' } });
});

/** Count the full reads of the list (on D1 each one reads every row). */
function countLists(registry) {
  const count = { lists: 0 };
  const real = registry.list;
  registry.list = (...args) => { count.lists += 1; return real(...args); };
  return count;
}

test('review of e6330ca (1): while the chain fails, the whole list is read at most once a minute, whatever the last read did', async () => {
  // Reproduced by the reviewer: with the chain failing, 10 requests made 10 full reads (D1 bills every row).
  const chain = chainStandIn({ fail: true });
  const s = setup({ chain });
  await withRows(s, 3);
  const count = countLists(s.registry);
  for (let i = 0; i < 10; i += 1) {
    assert.deepEqual(await json(await s.stats()), { status: 503, body: { error: 'chain_unavailable' } });
    await s.settle();
    s.clock.t += 5_000;
  }
  assert.equal(count.lists, 1);
  assert.equal(chain.calls.infos, 1);
  s.clock.t = 1_000_000 + STATS_TIMING.retryMs; // a minute after the first read started
  await s.stats();
  await s.settle();
  assert.equal(count.lists, 2);

  // With an old copy to show: served each time, still one read a minute (the 1–5 minute path included).
  const t = setup({ chain: chainStandIn() });
  await t.stats();
  await t.settle();
  t.chain.fail = true;
  const counted = countLists(t.registry);
  t.clock.t += STATS_TIMING.ttlMs;
  for (let i = 0; i < 10; i += 1) {
    const { status, body } = await json(await t.stats());
    assert.deepEqual([status, body.updatedAt], [200, 1_000_000]);
    await t.settle();
    t.clock.t += 1_000;
  }
  assert.equal(counted.lists, 1);
  t.clock.t += STATS_TIMING.staleMs;
  for (let i = 0; i < 5; i += 1) { await t.stats(); await t.settle(); t.clock.t += 1_000; }
  assert.equal(counted.lists, 2);
});

test('review of e6330ca (1): a read started by another isolate less than a minute ago is not repeated (the attempt is kept in the shared cache)', async () => {
  const statsCache = memoryStatsCache();
  const clock = { t: 1_000_000 };
  const make = (chain) => {
    const registry = createRegistry(listStore({ load: () => [], save: () => {} }));
    return { registry, count: countLists(registry), api: createApi({ registry, statsCache, chain, now: () => clock.t, log: () => {} }) };
  };
  const ctx = { ip: '1.2.3.4', waitUntil: () => {} };
  const get = (api) => api.stats(new Request('http://app/api/stats'), ctx);
  const one = make(chainStandIn({ fail: true }));
  const two = make(chainStandIn());
  assert.equal((await get(one.api)).status, 503);
  clock.t += STATS_TIMING.retryMs - 1;
  assert.equal((await get(two.api)).status, 503);
  assert.equal(two.count.lists, 0);
  clock.t += 1;
  assert.equal((await get(two.api)).status, 200);
  assert.equal(two.count.lists, 1);
});

test('the memory stats cache: a read may start when none started in the last gap', async () => {
  const cache = memoryStatsCache();
  assert.equal(await cache.claim('devnet', 100, 60), true);
  assert.equal(await cache.claim('devnet', 159, 60), false);
  assert.equal(await cache.claim('testnet', 159, 60), true);
  assert.equal(await cache.claim('devnet', 160, 60), true);
  assert.equal(await cache.claim('devnet', 150, 60), false, 'a clock that went back never starts a read early');
  assert.equal(await cache.read('devnet'), null, 'an attempt is not a stats answer');
});

test('the stats cache never lets an older read replace a newer one', async () => {
  const cache = memoryStatsCache();
  await cache.write('devnet', { at: 2, body: { n: 'new' } });
  await cache.write('devnet', { at: 1, body: { n: 'old' } });
  assert.deepEqual(await cache.read('devnet'), { at: 2, body: { n: 'new' } });
  assert.equal(await cache.read('testnet'), null);
});

test('every answer carries the security headers and is never cached', async () => {
  const s = setup();
  for (const res of [await s.stats(), await s.register(null, { raw: '{' }), await s.stats('?network=nope')]) {
    assert.equal(res.headers.get('content-type'), 'application/json');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.match(res.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  }
});

test('review of 45b5e89: a new registration counts the list once (the registry\'s own cap check), not twice', async () => {
  const r = signedRegistration();
  let counted = 0;
  const store = listStore({ load: () => [], save: () => {} });
  const registry = createRegistry({ ...store, total: async () => { counted += 1; return store.total(); } });
  const api = createApi({ registry, statsCache: memoryStatsCache(), chain: chainStandIn({ sessions: [[r.owner, r.delegate]] }), now: () => 1_000_000, log: () => {} });
  const res = await api.register(new Request('http://app/api/register', { method: 'POST', body: JSON.stringify({ owner: r.owner, delegate: r.delegate, signature: r.signature }) }), { ip: '6.6.6.6', waitUntil: () => {} });
  assert.equal(res.status, 200);
  assert.equal(counted, 1);
});
