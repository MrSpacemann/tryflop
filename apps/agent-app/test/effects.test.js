// The effect runner with fake adapters: the order of saving and sending is what these pin down.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeAddress, sr25519Verify } from '@polkadot/util-crypto';
import { stringToU8a, u8aWrapBytes } from '@polkadot/util';
import { NETWORK } from '../src/config.js';
import { createEffectRunner } from '../src/effects.js';
import { initialContext, transition } from '../src/machine.js';
import { ready as walletReady, newMnemonic, pairFromMnemonic, newSessionKey } from '../src/wallet.js';
import { PLANCK_PER_FLOP } from '../src/units.js';
import { StorageError } from '../src/storage.js';

const FLOP = PLANCK_PER_FLOP;
const T0 = Date.UTC(2026, 10, 20, 12, 0, 0);
before(async () => { await walletReady(); });

/**
 * A small app harness: real machine, fake adapters, a log of everything that happened in order.
 * @param {any} ctx  starting context
 * @param {any} [over]  adapter overrides
 */
function harness(ctx, over = {}) {
  const log = [];
  let current = ctx;
  const fakeApi = {};
  const flop = {
    connect: async () => ({ api: fakeApi }),
    freeBalance: async () => { log.push('freeBalance'); return 2n * FLOP; },
    claimQuickGrant: async () => { log.push('claim'); return { status: 'unknown', httpStatus: 200 }; },
    waitForBalance: async (_api, _a, target) => { log.push(`wait ${target}`); return { arrived: true, planck: 27n * FLOP }; },
    grantSession: async (_api, pair, s) => { log.push(`grant ${s.delegate} signer=${pair.isLocked ? 'locked' : 'unlocked'}`); return { outcome: 'ok', txHash: '0x1' }; },
    findSession: async () => ({ found: true, active: true, expiresAtBlock: 9 }),
    revoke: async () => '0x2',
    nodeHealthy: async () => true,
    ...over.flop,
  };
  const runner = createEffectRunner({
    getCtx: () => current,
    dispatch: async (event) => {
      log.push(`event ${event.type}`);
      const res = transition(current, event, T0);
      current = res.ctx;
      await runner.run(res.effects);
    },
    persist: (c) => {
      if (over.persistFails) throw new StorageError('blocked');
      log.push(`persist ${c.state}${c.faucet.attempt ? ` attempt=${c.faucet.attempt.status} before=${c.faucet.attempt.balanceBefore}` : ''}`);
    },
    flop,
    connectClient: async () => ({ api: fakeApi }),
    direct: over.direct ?? {},
    journals: over.journals ?? { open: async () => ({}), summary: async () => ({ unresolved: 0, openChannels: 0, debitedPlanck: '0' }), wipe: async () => {} },
    registerStats: over.registerStats ?? (async () => { log.push('register'); }),
    store: over.store ?? { length: 0, key: () => null, removeItem: () => {} },
    now: () => T0,
    setTimer: (fn, ms) => { log.push(`timer ${ms}`); return 0; },
    clearTimer: () => {},
    onFatal: (e) => log.push(`fatal ${e.name}`),
    onWiped: () => log.push('wiped'),
  });
  return { runner, log, get ctx() { return current; }, set ctx(c) { current = c; } };
}

const wallet = (m) => ({ address: pairFromMnemonic(m).address, keystore: {} });

test('quick grant: the attempt and the baseline balance are saved BEFORE the faucet is asked', async () => {
  const m = newMnemonic();
  const h = harness({ ...initialContext(), state: 'VERIFY_HUMAN', wallet: wallet(m), balance: { planck: '0', at: T0 } });
  const res = transition(h.ctx, { type: 'QUICK_GRANT' }, T0);
  h.ctx = res.ctx;
  await h.runner.run(res.effects);
  await h.runner.idle();
  const iPending = h.log.findIndex((l) => l.startsWith('persist CLAIM_FAUCET attempt=pending before=null'));
  const iBaseline = h.log.findIndex((l) => l === `persist CLAIM_FAUCET attempt=pending before=${2n * FLOP}`);
  const iClaim = h.log.indexOf('claim');
  assert.ok(iPending >= 0 && iBaseline > iPending && iClaim > iBaseline, h.log.join('\n'));
  assert.equal(h.ctx.state, 'GRANT_SESSION'); // unknown → wait → arrived, enough for a limit: FUNDED is skipped
});

test('if the browser refuses to save, the faucet is never asked', async () => {
  const m = newMnemonic();
  const h = harness({ ...initialContext(), state: 'VERIFY_HUMAN', wallet: wallet(m), balance: { planck: '0', at: T0 } }, { persistFails: true });
  const res = transition(h.ctx, { type: 'QUICK_GRANT' }, T0);
  h.ctx = res.ctx;
  await h.runner.run(res.effects);
  await h.runner.idle();
  assert.ok(!h.log.includes('claim'), h.log.join('\n'));
  assert.ok(h.log.includes('fatal StorageError'));
});

test('after a storage failure, "Forget this device" still wipes this browser\'s copy', async () => {
  const removed = [];
  const store = { length: 2, key: (i) => ['flop-agent-app/v1', 'flop-agent-app/v1/corrupt/1'][i], removeItem: (k) => removed.push(k) };
  const h2 = harness({ ...initialContext(), state: 'VERIFY_HUMAN', wallet: wallet(newMnemonic()), balance: { planck: '0', at: T0 } }, { persistFails: true, store });
  let res = transition(h2.ctx, { type: 'QUICK_GRANT' }, T0);
  h2.ctx = res.ctx;
  await h2.runner.run(res.effects);
  assert.ok(h2.log.includes('fatal StorageError'));
  res = transition(h2.ctx, { type: 'FORGET_DEVICE' }, T0);
  h2.ctx = res.ctx;
  await h2.runner.run(res.effects);
  assert.deepEqual(removed.sort(), ['flop-agent-app/v1', 'flop-agent-app/v1/corrupt/1']);
});

test('a faucet call that throws becomes "unknown" (it may have been sent), never a retry', async () => {
  const m = newMnemonic();
  let claims = 0;
  const h = harness({ ...initialContext(), state: 'VERIFY_HUMAN', wallet: wallet(m), balance: { planck: '0', at: T0 } }, {
    flop: { claimQuickGrant: async () => { claims += 1; throw new Error('socket hang up'); }, waitForBalance: async () => ({ arrived: false, planck: 0n }) },
  });
  const res = transition(h.ctx, { type: 'QUICK_GRANT' }, T0);
  h.ctx = res.ctx;
  await h.runner.run(res.effects);
  await h.runner.idle();
  assert.equal(claims, 1);
  assert.equal(h.ctx.state, 'FAUCET_UNCONFIRMED');
  assert.equal(h.ctx.faucet.attempt.status, 'unknown');
});

test('no connection before sending → "unavailable" (nothing was sent, so Retry is safe)', async () => {
  const m = newMnemonic();
  const h = harness({ ...initialContext(), state: 'VERIFY_HUMAN', wallet: wallet(m), balance: { planck: '0', at: T0 } }, {
    flop: { freeBalance: async () => { throw new Error('No answer from node'); } },
  });
  const res = transition(h.ctx, { type: 'QUICK_GRANT' }, T0);
  h.ctx = res.ctx;
  await h.runner.run(res.effects);
  await h.runner.idle();
  assert.ok(!h.log.includes('claim'));
  assert.equal(h.ctx.state, 'FAUCET_UNAVAILABLE');
});

/** A ready-to-spend context with one queued task (the session key holds its fee money). */
const spendCtx = (m) => ({
  ...initialContext(), state: 'READY', wallet: wallet(m), balance: { planck: String(20n * FLOP), at: T0 },
  session: { delegate: '5D', seed: '0x01', status: 'active', fee: { status: 'done', amountPlanck: '1', at: T0 } },
  tasks: [{ id: 'a', kind: 'ask', title: 'a', prompt: 'p', status: 'queued', attempts: 0, createdAt: T0 }],
});

test('"Forget this device" after a failed save: the runner works again and the page can clear its warning', async () => {
  const h = harness({ ...initialContext(), state: 'VERIFY_HUMAN', wallet: wallet(newMnemonic()) }, { persistFails: true });
  await h.runner.run([{ type: 'PERSIST' }, { type: 'READ_BALANCE' }]);
  await h.runner.idle();
  assert.equal(h.runner.stopped, true);
  assert.ok(!h.log.includes('freeBalance'), 'nothing runs after a failed save');
  await h.runner.run([{ type: 'WIPE' }]);
  assert.equal(h.runner.stopped, false);
  assert.ok(h.log.includes('wiped'));
});

test('every revoke result names the session it was for, so a stale one can be told apart', async () => {
  const m = newMnemonic();
  // The chain stand-in for a revoke that landed: the session is inactive once revoke() resolved.
  const landed = () => {
    let revoked = false;
    return { revoke: async () => { revoked = true; return '0x2'; }, findSession: async () => ({ found: true, active: !revoked }) };
  };
  const cases = [
    { name: 'confirmed', flopOver: landed(), unlock: true, sessionStatus: 'revoked' },
    { name: 'refused, still active on-chain', flopOver: { revoke: async () => { throw new Error('refused'); }, findSession: async () => ({ found: true, active: true }) }, unlock: true, sessionStatus: 'active' },
    { name: 'wallet locked', flopOver: {}, unlock: false, sessionStatus: 'active' },
  ];
  for (const { name, flopOver, unlock, sessionStatus } of cases) {
    const h = harness(spendCtx(m), { flop: flopOver });
    if (unlock) h.runner.unlocked.set(pairFromMnemonic(m));
    const res = transition(h.ctx, { type: 'REVOKE' }, T0);
    h.ctx = res.ctx;
    await h.runner.run(res.effects);
    await h.runner.idle();
    assert.equal(h.ctx.revoking, false, name);
    assert.equal(h.ctx.session.status, sessionStatus, name);
    if (sessionStatus === 'active') assert.equal(h.ctx.error.code, 'REVOKE_FAILED', name);
  }
});

test('a re-sent session key that already landed on-chain becomes active without a second send', async () => {
  const m = newMnemonic();
  const key = newSessionKey();
  /** @type {Array<{name: string, before: any, after: any}>} */
  const cases = [
    { name: 'landed before the re-send', before: { found: true, active: true, expiresAtBlock: 7 }, after: null },
    { name: 'landed while re-sending ("already exists")', before: { found: false }, after: { found: true, active: true, expiresAtBlock: 7 } },
  ];
  for (const { name, before, after } of cases) {
    let sends = 0;
    let lookups = 0;
    const h = harness({
      ...initialContext(), state: 'GRANT_SESSION', wallet: wallet(m), balance: { planck: String(25n * FLOP), at: T0 },
      session: { delegate: key.delegate, seed: key.seed, status: 'failed', capPlanck: String(5n * FLOP), perTxPlanck: String(5n * FLOP), dailyPlanck: String(5n * FLOP), submittedAt: T0 },
    }, { flop: {
      findSession: async () => { lookups += 1; return lookups === 1 ? before : after; },
      grantSession: async () => { sends += 1; return { outcome: 'failed', message: 'flopSessionKeys.SessionAlreadyExists' }; },
    } });
    h.runner.unlocked.set(pairFromMnemonic(m));
    const res = transition(h.ctx, { type: 'SIGN_SESSION', capPlanck: String(5n * FLOP), newKey: newSessionKey() }, T0);
    h.ctx = res.ctx;
    await h.runner.run(res.effects);
    await h.runner.idle();
    assert.equal(h.ctx.session.status, 'active', name);
    assert.equal(h.ctx.session.delegate, key.delegate, name);
    assert.equal(sends, before.found ? 0 : 1, `${name}: sends`);
  }
});

test('balance answers name the wallet they were read for', async () => {
  const m = newMnemonic();
  const h = harness({ ...initialContext(), state: 'VERIFY_HUMAN', wallet: wallet(m) });
  await h.runner.run([{ type: 'READ_BALANCE' }]);
  await h.runner.idle();
  assert.equal(h.ctx.balance.planck, String(2n * FLOP), 'the answer for this wallet is applied');
});

test('a re-sent session key whose session landed but already ended is retired, not re-sent', async () => {
  const m = newMnemonic();
  const key = newSessionKey();
  let sends = 0;
  const h = harness({
    ...initialContext(), state: 'GRANT_SESSION', wallet: wallet(m), balance: { planck: String(25n * FLOP), at: T0 },
    session: { delegate: key.delegate, seed: key.seed, status: 'failed', capPlanck: String(5n * FLOP), perTxPlanck: String(5n * FLOP), dailyPlanck: String(5n * FLOP), submittedAt: T0 },
  }, { flop: {
    findSession: async () => ({ found: true, active: false, expiresAtBlock: 3, capPlanck: String(5n * FLOP), perTxPlanck: String(5n * FLOP), dailyPlanck: String(5n * FLOP) }),
    grantSession: async () => { sends += 1; return { outcome: 'ok', txHash: '0x1' }; },
  } });
  h.runner.unlocked.set(pairFromMnemonic(m));
  const res = transition(h.ctx, { type: 'SIGN_SESSION', capPlanck: String(5n * FLOP), newKey: newSessionKey() }, T0);
  h.ctx = res.ctx;
  await h.runner.run(res.effects);
  await h.runner.idle();
  assert.equal(sends, 0, 'never re-sent: the chain would refuse it (SessionAlreadyExists)');
  assert.equal(h.ctx.session.status, 'revoked');
  assert.equal(h.ctx.error.code, 'SESSION_ENDED');
});

test('stats registration names the network the session was made on', async () => {
  const key = newSessionKey();
  const payloads = [];
  const session = { delegate: key.delegate, seed: key.seed, status: 'active', capPlanck: '1', perTxPlanck: '1', dailyPlanck: '1', submittedAt: T0 };
  const h = harness({ ...initialContext(), state: 'READY', wallet: wallet(newMnemonic()), session }, { registerStats: async (p) => { payloads.push(p); } });
  await h.runner.run([{ type: 'REGISTER_STATS' }]);
  await h.runner.idle();
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].network, NETWORK.name);
  assert.equal(payloads[0].owner, h.ctx.wallet.address);
  assert.equal(payloads[0].delegate, key.delegate);
});

// ── Reviews of 26 Nov: the Low findings ──────────────────────────────────────────────────

test('26 Nov (2): a session the SDK reports sent counts only once the chain shows it active; otherwise unknown, and looked up again', async () => {
  const m = newMnemonic();
  const grantCtx = () => {
    const key = newSessionKey();
    return {
      ...initialContext(), state: 'GRANT_SESSION', wallet: wallet(m), balance: { planck: String(25n * FLOP), at: T0 },
      session: { delegate: key.delegate, seed: key.seed, status: 'submitted', capPlanck: String(5n * FLOP), perTxPlanck: String(5n * FLOP), dailyPlanck: String(5n * FLOP), submittedAt: T0 },
    };
  };
  // @polkadot/api could not read the block's events: the SDK resolves with the hash although the call failed.
  const failedUnseen = harness(grantCtx(), { flop: { findSession: async () => ({ found: false, active: false }) } });
  failedUnseen.runner.unlocked.set(pairFromMnemonic(m));
  await failedUnseen.runner.run([{ type: 'SUBMIT_SESSION' }]);
  await failedUnseen.runner.idle();
  assert.ok(failedUnseen.log.includes('event SESSION_RESULT') && failedUnseen.log.includes('event RECONCILE_RESULT'), failedUnseen.log.join('\n'));
  assert.equal(failedUnseen.ctx.session.status, 'failed', 'not active: the chain has no such session');
  assert.equal(failedUnseen.ctx.error.code, 'SESSION_NOT_FOUND');
  // A lookup that fails leaves it unknown (never "active" on the SDK's word alone).
  const noLookup = harness(grantCtx(), { flop: { findSession: async () => { throw new Error('disconnected'); } } });
  noLookup.runner.unlocked.set(pairFromMnemonic(m));
  await noLookup.runner.run([{ type: 'SUBMIT_SESSION' }]);
  await noLookup.runner.idle();
  assert.notEqual(noLookup.ctx.session.status, 'active');
  assert.equal(noLookup.ctx.error.code, 'SESSION_UNCONFIRMED');
  // Seen on the chain: active, with the chain's limits.
  const seen = harness(grantCtx(), { flop: { findSession: async () => ({ found: true, active: true, expiresAtBlock: 9, capPlanck: String(5n * FLOP), perTxPlanck: String(5n * FLOP), dailyPlanck: String(5n * FLOP) }) } });
  seen.runner.unlocked.set(pairFromMnemonic(m));
  await seen.runner.run([{ type: 'SUBMIT_SESSION' }]);
  await seen.runner.idle();
  assert.equal(seen.ctx.session.status, 'active');
});

test('26 Nov (2): a revoke the SDK reports sent counts only once the chain no longer shows the session active', async () => {
  const m = newMnemonic();
  const stillActive = harness(spendCtx(m), { flop: { findSession: async () => ({ found: true, active: true }) } });
  stillActive.runner.unlocked.set(pairFromMnemonic(m));
  const res = transition(stillActive.ctx, { type: 'REVOKE' }, T0);
  stillActive.ctx = res.ctx;
  await stillActive.runner.run(res.effects);
  await stillActive.runner.idle();
  assert.equal(stillActive.ctx.session.status, 'active', stillActive.log.join('\n'));
  assert.equal(stillActive.ctx.error.code, 'REVOKE_FAILED');
  assert.equal(stillActive.ctx.revoking, false, 'the button works again');
});

test('26 Nov (3): a failed save still locks the wallet key (the runner stops, the key does not stay unlocked)', async () => {
  const m = newMnemonic();
  const h = harness({ ...initialContext(), state: 'FAUCET_REFUSED', wallet: wallet(m) }, { persistFails: true });
  const pair = pairFromMnemonic(m);
  h.runner.unlocked.set(pair);
  await h.runner.run([{ type: 'PERSIST' }, { type: 'LOCK_KEY' }]);
  assert.equal(h.runner.stopped, true);
  assert.equal(h.runner.unlocked.get(), null);
  assert.equal(pair.isLocked, true);
});
