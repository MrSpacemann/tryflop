import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { loadState, saveState, wipeState, storageKey, STORAGE_KEY, StorageError, withoutSecrets } from '../src/storage.js';
import { initialContext } from '../src/machine.js';

const T0 = Date.UTC(2026, 10, 20, 12, 0, 0);

/** Minimal Web Storage stand-in; `failWrites` makes setItem throw like a full or blocked storage. */
function memoryStore({ failWrites = false } = {}) {
  const map = new Map();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { if (failWrites) throw new Error('QuotaExceededError'); map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    clear: () => { map.clear(); },
    key: (i) => [...map.keys()][i] ?? null,
    get length() { return map.size; },
  };
}

test('nothing saved yet → a fresh start', () => {
  assert.deepEqual(loadState(memoryStore(), T0), initialContext());
});

test('save then load gives the same context back', () => {
  const store = memoryStore();
  const ctx = { ...initialContext(), state: 'READY', wallet: { address: '5Fake', keystore: { encoded: 'x' } } };
  saveState(store, ctx);
  assert.deepEqual(loadState(store, T0), ctx);
});

test('a pending faucet attempt survives a save and load (so a reload can reconcile it)', () => {
  const store = memoryStore();
  const ctx = initialContext();
  ctx.state = 'CLAIM_FAUCET';
  ctx.faucet.attempt = { id: 'faucet-1', at: T0, status: 'pending', balanceBefore: null, prevNextClaimAt: null };
  saveState(store, ctx);
  assert.equal(loadState(store, T0).faucet.attempt.status, 'pending');
});

test('unreadable or unknown saved data → fresh start, but the raw text is kept (it may hold a wallet)', () => {
  for (const raw of ['{not json', JSON.stringify({ version: 99, state: 'READY' }), JSON.stringify({ version: 1, state: 'NOT_A_STATE' })]) {
    const store = memoryStore();
    store.setItem(STORAGE_KEY, raw);
    assert.deepEqual(loadState(store, T0), initialContext());
    assert.equal(store.getItem(`${STORAGE_KEY}/corrupt/${T0}`), raw);
  }
});

test('fields added in later versions of the app get their defaults', () => {
  const store = memoryStore();
  const old = { ...initialContext(), state: 'READY' };
  delete old.spend;
  delete old.notice;
  store.setItem(STORAGE_KEY, JSON.stringify(old));
  const loaded = loadState(store, T0);
  assert.deepEqual(loaded.spend, { failures: 0, batches: 0 });
  assert.equal(loaded.notice, null);
});

test('a failed save throws StorageError instead of silently continuing', () => {
  assert.throws(() => saveState(memoryStore({ failWrites: true }), initialContext()), StorageError);
});

test('only the newest 200 answered tasks are kept; queued and unknown tasks are never dropped', () => {
  const store = memoryStore();
  const ctx = initialContext();
  const t = (id, status, createdAt) => ({ id, kind: 'ask', title: id, prompt: id, status, attempts: 1, createdAt });
  for (let i = 0; i < 250; i += 1) ctx.tasks.push(t(`d${i}`, 'done', i));
  ctx.tasks.push(t('q', 'queued', 999), t('u', 'unknown', 1000));
  saveState(store, ctx);
  const loaded = loadState(store, T0);
  assert.equal(loaded.tasks.filter((t) => t.status === 'done').length, 200);
  assert.equal(loaded.tasks[0].id, 'd50');
  assert.ok(loaded.tasks.some((t) => t.id === 'q'));
  assert.ok(loaded.tasks.some((t) => t.id === 'u'));
});

test('devnet keeps the v1 storage key, so v1 data loads without a migration', () => {
  assert.equal(storageKey('devnet'), 'flop-agent-app/v1');
  assert.equal(STORAGE_KEY, 'flop-agent-app/v1');
  assert.equal(storageKey('testnet'), 'flop-agent-app/v1/testnet');
});

test('each network keeps its own saved state', () => {
  const store = memoryStore();
  const devnet = { ...initialContext(), state: 'READY', wallet: { address: '5Dev', keystore: { encoded: 'd' } } };
  const testnet = { ...initialContext(), state: 'FUNDED', wallet: { address: '5Test', keystore: { encoded: 't' } } };
  saveState(store, devnet);
  saveState(store, testnet, storageKey('testnet'));
  assert.deepEqual(loadState(store, T0), devnet);
  assert.deepEqual(loadState(store, T0, storageKey('testnet')), testnet);
});

test('"Forget" on devnet keeps the testnet wallet (and the other way round)', () => {
  const store = memoryStore();
  saveState(store, initialContext());
  store.setItem(`${STORAGE_KEY}/corrupt/1`, 'old devnet copy');
  saveState(store, initialContext(), storageKey('testnet'));
  store.setItem(`${storageKey('testnet')}/corrupt/2`, 'old testnet copy');
  wipeState(store);
  assert.deepEqual([...store.map.keys()].sort(), ['flop-agent-app/v1/testnet', 'flop-agent-app/v1/testnet/corrupt/2']);
  wipeState(store, storageKey('testnet'));
  assert.equal(store.length, 0);
});

test('wipe removes every key of this app and nothing else', () => {
  const store = memoryStore();
  saveState(store, initialContext());
  store.setItem(`${STORAGE_KEY}/corrupt/1`, 'x');
  store.setItem('someone-else', 'keep me');
  wipeState(store);
  assert.deepEqual([...store.map.keys()], ['someone-else']);
});

test('v1 data loads without the retired gateway allowance, with v1.1\'s direct-pay defaults', () => {
  const store = memoryStore();
  const old = { ...initialContext(), state: 'READY', allowance: { key: 'flop_old', model: 'm', remainingQuota: 5, expiresAt: T0, status: 'active' } };
  delete old.direct;
  store.setItem(STORAGE_KEY, JSON.stringify(old));
  const loaded = loadState(store, T0);
  assert.equal('allowance' in loaded, false);
  assert.deepEqual(loaded.direct, initialContext().direct);
});

test('the page\'s test hook gets the context without any secret: keystore, session seed, retired keys\' seeds', () => {
  // Generated at run time: stand-ins for secrets, never real keys.
  const seedNow = `0x${randomBytes(32).toString('hex')}`;
  const seedOld = `0x${randomBytes(32).toString('hex')}`;
  const keystoreMark = randomBytes(24).toString('base64');
  const ctx = {
    ...initialContext(),
    state: 'READY',
    wallet: { address: '5Owner', keystore: { encoded: keystoreMark, address: '5Owner' } },
    session: { delegate: '5Now', seed: seedNow, status: 'active', capPlanck: '10' },
    retiredKeys: [{ delegate: '5Old', seed: seedOld }],
  };
  const before = JSON.stringify(ctx);
  const shown = withoutSecrets(ctx);
  const text = JSON.stringify(shown);
  for (const secret of [seedNow, seedOld, keystoreMark]) assert.ok(!text.includes(secret), 'a secret reached the hook');
  // What the browser tests read is still there.
  assert.equal(shown.state, 'READY');
  assert.equal(shown.wallet.address, '5Owner');
  assert.equal(shown.session.delegate, '5Now');
  assert.equal(shown.session.status, 'active');
  assert.deepEqual(shown.retiredKeys, [{ delegate: '5Old' }]);
  // The app's own context is untouched.
  assert.equal(JSON.stringify(ctx), before);
});

test('a secret field added later anywhere in the context is left out too', () => {
  const seed = `0x${randomBytes(32).toString('hex')}`;
  const shown = withoutSecrets({ ...initialContext(), direct: { batch: { channel: { sessionSeed: seed, mnemonic: seed, passphrase: seed, id: 'c1' } } } });
  assert.ok(!JSON.stringify(shown).includes(seed));
  assert.equal(shown.direct.batch.channel.id, 'c1');
});
