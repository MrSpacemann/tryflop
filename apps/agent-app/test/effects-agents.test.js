// The agent-grant effects with fake adapters: what is saved before what is sent, and that nothing
// is ever sent twice. Addresses are made while the test runs.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { createEffectRunner } from '../src/effects.js';
import { initialContext, transition } from '../src/machine.js';
import { ownerBusy } from '../src/agents-core.js';
import { DIRECT } from '../src/config.js';
import { PLANCK_PER_FLOP } from '../src/units.js';

const FLOP = PLANCK_PER_FLOP;
const T0 = Date.UTC(2026, 10, 24, 9, 0, 0);
const keyring = () => new Keyring({ type: 'sr25519', ss58Format: 42 });
const who = () => keyring().addFromSeed(globalThis.crypto.getRandomValues(new Uint8Array(32)));
let OWNER_KEY;
let AGENT_ADDR;

/** Real machine, fake adapters, and a log of everything in order. */
function harness(ctx, over = {}) {
  const log = [];
  let current = ctx;
  const timers = [];
  const fakeApi = {};
  const flop = {
    freeBalance: async () => { log.push('freeBalance'); return over.feeBalance ?? 0n; },
    listOwnerSessions: async () => {
      log.push('listOwnerSessions');
      return over.chain ?? { sessions: [], bestBlock: 100, blockMs: 1000, maxDays: 10 };
    },
    freeBalances: async (_api, addresses) => { log.push(`freeBalances ${addresses.length}`); return over.fees ?? {}; },
    grantSession: async (_api, pair, s) => { log.push(`grant ${s.delegate} days=${s.days ?? 'app'}`); return { outcome: 'ok', txHash: '0x1' }; },
    // The agent's limit: signed first (hash and era), sent only when asked.
    prepareGrant: async (_api, _pair, s) => {
      log.push(`grant ${s.delegate} days=${s.days ?? 'app'}`);
      return { txHash: '0xgrant', eraBirth: 10, eraPeriod: 64, send: async () => { log.push('send grant'); return over.grantSend ? over.grantSend() : { outcome: 'ok' }; } };
    },
    findSession: async () => over.found ?? { found: false, active: false },
    revoke: async () => { log.push('revoke'); return '0x2'; },
    // An agent's turn-off: signed first (hash and era), sent only when asked.
    prepareRevoke: async (_api, _pair, delegate) => {
      log.push(`prepare revoke ${delegate}`);
      return { txHash: '0xoff', eraBirth: 20, eraPeriod: 64, send: async () => { log.push('revoke'); return over.revokeSend ? over.revokeSend() : { outcome: 'ok' }; } };
    },
    // An agent's fee money goes through the agent's own checked transfer, never the app's own one.
    // The SDK's own revokeSession, unprepared: only for a turn-off the SDK will not sign mortal.
    bestBlock: async () => { log.push('bestBlock'); if (over.best instanceof Error) throw over.best; return over.best ?? 1_000; },
    revokePlain: async (_api, _pair, delegate) => { log.push(`revoke plain ${delegate}`); return over.plainSend ? over.plainSend() : { outcome: 'ok' }; },
    prepareFeeTransfer: async () => { throw new Error('the app\'s own fee transfer must not pay an agent'); },
    prepareAgentFeeTransfer: async (_api, _pair, delegate) => {
      log.push(`prepare ${delegate}`);
      return { txHash: '0xfee', eraBirth: 10, eraPeriod: 64, send: async () => { log.push('send'); return { outcome: 'ok' }; } };
    },
    eraPassed: async () => over.eraPassed ?? false,
    txIncluded: async () => { log.push('txIncluded'); return over.included === undefined ? false : over.included; },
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
    persist: (c) => log.push(`persist ${c.state} view=${c.agents?.view}`),
    flop,
    connectClient: async () => { if (over.offline) throw new Error('No answer from wss://rpc'); return { api: fakeApi }; },
    direct: /** @type {any} */ ({}),
    journals: { open: async () => ({}), summary: async () => ({ unresolved: 0, openChannels: 0, debitedPlanck: '0' }), wipe: async () => {} },
    registerStats: async () => {},
    store: { length: 0, key: () => null, removeItem: () => {} },
    now: () => T0,
    setTimer: (fn) => { timers.push(fn); return timers.length; },
    clearTimer: () => {},
    onFatal: (e) => log.push(`fatal ${e.name}`),
    onWarn: (what) => log.push(`warn ${what}`),
  });
  return { runner, log, timers, get ctx() { return current; }, set ctx(c) { current = c; } };
}

const signedCtx = (extra = {}) => ({
  ...initialContext(),
  wallet: { address: OWNER_KEY.address, keystore: {} },
  state: 'AGENTS',
  balance: { planck: String(20n * FLOP), at: T0 },
  agents: {
    ...initialContext().agents, view: 'signing', from: 'READY', maxDays: 10, sessionCount: 1,
    // The signing view always shows the draft it signs (SIGN_AGENT needs one).
    draft: { delegate: AGENT_ADDR, capPlanck: String(5n * FLOP), perTxPlanck: String(2n * FLOP), dailyPlanck: String(5n * FLOP), days: 7 },
    grants: [{ delegate: AGENT_ADDR, status: 'submitted', capPlanck: String(5n * FLOP), perTxPlanck: String(2n * FLOP), dailyPlanck: String(5n * FLOP), days: 7, addedAt: T0 }],
  },
  ...extra,
});

before(async () => {
  await cryptoWaitReady();
  OWNER_KEY = who();
  AGENT_ADDR = who().address;
});

test('the list is read from the chain in one go, with every agent\'s float, and never this app\'s own key', async () => {
  const own = who().address;
  const h = harness({
    ...initialContext(),
    wallet: { address: OWNER_KEY.address, keystore: {} },
    state: 'AGENTS',
    session: { delegate: own, seed: '0x01', status: 'active', capPlanck: '1', perTxPlanck: '1', dailyPlanck: '1', fee: { status: 'done' } },
    agents: { ...initialContext().agents, grants: [{ delegate: AGENT_ADDR, status: 'active', addedAt: T0 }] },
  }, {
    chain: {
      sessions: [
        { delegate: own, spendingCap: 1n * FLOP, perTxLimit: 1n * FLOP, dailyCap: 1n * FLOP, epochSpent: 0n, spent: 0n, expiresAt: 999_999, active: true, allowedPallets: ['ComputeChannel'] },
        { delegate: AGENT_ADDR, spendingCap: 5n * FLOP, perTxLimit: 2n * FLOP, dailyCap: 5n * FLOP, epochSpent: FLOP, spent: 3n * FLOP, expiresAt: 200_000, active: true, allowedPallets: ['ComputeChannel'] },
      ],
      bestBlock: 1000, blockMs: 1000, maxDays: 10,
    },
    fees: { [AGENT_ADDR]: FLOP / 10n },
  });
  await h.runner.run([{ type: 'READ_AGENT_SESSIONS' }]);
  await h.runner.idle();
  assert.ok(h.log.includes('freeBalances 1'), 'the agent is asked about, not this app\'s own key');
  // The app's own key is live (unexpired, in use): it is not an agent, so it is not listed at all, and
  // nothing on this screen can turn it off (review, 26 Nov: it showed with "Turn off its limit").
  assert.equal(h.ctx.agents.rows.length, 1);
  assert.equal(h.ctx.agents.rows.filter((r) => r.own || r.address === own).length, 0);
  const row = h.ctx.agents.rows[0];
  assert.equal(row.address, AGENT_ADDR);
  assert.equal(row.status, 'active');
  assert.equal(row.capLeftPlanck, String(2n * FLOP));
  assert.equal(row.feeLow, false);
  assert.equal(h.ctx.agents.maxDays, 10);
});

test('this app\'s current key is listed (as its own) only once its row is over and the chain still counts it', async () => {
  const own = who().address;
  const row = (over) => ({ delegate: own, spendingCap: 1n * FLOP, perTxLimit: 1n * FLOP, dailyCap: 1n * FLOP, epochSpent: 0n, spent: 0n, active: true, allowedPallets: ['ComputeChannel'], ...over });
  const ctxWith = (status) => ({
    ...initialContext(), wallet: { address: OWNER_KEY.address, keystore: {} }, state: 'AGENTS',
    session: { delegate: own, seed: '0x01', status, capPlanck: '1', perTxPlanck: '1', dailyPlanck: '1', fee: { status: 'done' } },
  });
  // Past its end block (the chain still stores active: true): the place in the cap of 10 can be freed.
  const over = harness(ctxWith('active'), { chain: { sessions: [row({ expiresAt: 900 })], bestBlock: 1000, blockMs: 1000, maxDays: 10 } });
  await over.runner.run([{ type: 'READ_AGENT_SESSIONS' }]);
  await over.runner.idle();
  assert.deepEqual(over.ctx.agents.rows.map((r) => [r.address, r.own]), [[own, true]]);
  // Retired on this device (revoked here) but the chain still holds the record: listed as ours too.
  const retired = harness(ctxWith('revoked'), { chain: { sessions: [row({ expiresAt: 999_999 })], bestBlock: 1000, blockMs: 1000, maxDays: 10 } });
  await retired.runner.run([{ type: 'READ_AGENT_SESSIONS' }]);
  await retired.runner.idle();
  assert.deepEqual(retired.ctx.agents.rows.map((r) => [r.address, r.own]), [[own, true]]);
});

test('"left today" uses the chain\'s own day length and the row\'s day start, read with the list', async () => {
  const row = { delegate: AGENT_ADDR, spendingCap: 5n * FLOP, perTxLimit: 2n * FLOP, dailyCap: 5n * FLOP, epochSpent: 4n * FLOP, epochStart: 1_000, spent: 4n * FLOP, expiresAt: 999_999, active: true, allowedPallets: ['ComputeChannel'] };
  const read = async (bestBlock) => {
    const h = harness({ ...initialContext(), wallet: { address: OWNER_KEY.address, keystore: {} }, state: 'AGENTS', agents: { ...initialContext().agents } },
      { chain: { sessions: [row], bestBlock, blockMs: 1000, maxDays: 10, epochLengthBlocks: 86_400 } });
    await h.runner.run([{ type: 'READ_AGENT_SESSIONS' }]);
    await h.runner.idle();
    return h.ctx.agents.rows[0].dayLeftPlanck;
  };
  assert.equal(await read(1_000 + 100), String(1n * FLOP), 'the same day: 5 less the 4 spent');
  assert.equal(await read(1_000 + 86_400 + 10), String(5n * FLOP), 'a day later the chain still says 4 spent; 5 are left');
});

test('the limit is looked up before it is sent: a live session for that address is never re-sent', async () => {
  const h = harness(signedCtx(), { found: { found: true, active: true } });
  await h.runner.run([{ type: 'SUBMIT_AGENT_SESSION', delegate: AGENT_ADDR }]);
  await h.runner.idle();
  assert.ok(!h.log.some((l) => l.startsWith('grant ')), 'nothing was signed');
  assert.equal(h.ctx.error?.code, 'ALREADY_HAS_LIMIT');
  assert.equal(h.ctx.agents.view, 'confirm');
});

test('a locked wallet signs nothing and says so', async () => {
  const h = harness(signedCtx());
  await h.runner.run([{ type: 'SUBMIT_AGENT_SESSION', delegate: AGENT_ADDR }]);
  await h.runner.idle();
  assert.ok(!h.log.some((l) => l.startsWith('grant ')));
  assert.equal(h.ctx.agents.grants[0].status, 'failed');
  assert.equal(h.ctx.agents.view, 'confirm');
});

test('the limit is saved BEFORE it is sent', async () => {
  // Through the machine, so the PERSIST it emits is the one that has to land first.
  const ctx = { ...signedCtx(), agents: { ...signedCtx().agents, view: 'confirm', grants: [], draft: { delegate: AGENT_ADDR, capPlanck: String(5n * FLOP), perTxPlanck: String(2n * FLOP), dailyPlanck: String(5n * FLOP), days: 7 } } };
  const h = harness(ctx);
  h.runner.unlocked.set(OWNER_KEY);
  const res = transition(h.ctx, { type: 'SIGN_AGENT' }, T0);
  h.ctx = res.ctx;
  await h.runner.run(res.effects);
  await h.runner.idle();
  const iPersist = h.log.findIndex((l) => l.startsWith('persist'));
  const iGrant = h.log.findIndex((l) => l.startsWith('grant '));
  assert.ok(iPersist >= 0 && iGrant > iPersist, h.log.join(' | '));
  // Signed, then its hash and era saved, then sent: an unknown outcome can be settled by the chain.
  const iPrepared = h.log.indexOf('event AGENT_SESSION_PREPARED');
  const iSend = h.log.indexOf('send grant');
  assert.ok(iPrepared > iGrant && h.log.slice(iPrepared, iSend).some((l) => l.startsWith('persist')), h.log.join(' | '));
  assert.equal(h.log.filter((l) => l === 'send grant').length, 1);
  assert.equal(h.ctx.agents.grants[0].txHash, '0xgrant');
});

test('an unconfirmed limit is never signed again on one "not found": it waits for its era and the block', async () => {
  // Review, 26 Nov: the send's watch ended without an answer, one lookup on a node that had not seen it
  // yet said "not found", the grant was called failed and a second limit could be signed.
  const draft = { delegate: AGENT_ADDR, capPlanck: String(5n * FLOP), perTxPlanck: String(2n * FLOP), dailyPlanck: String(5n * FLOP), days: 7 };
  const ctx = { ...signedCtx(), agents: { ...signedCtx().agents, view: 'confirm', grants: [], draft } };
  const h = harness(ctx, { grantSend: () => ({ outcome: 'unknown', message: 'Transaction outcome unconfirmed (Timeout)' }), eraPassed: false });
  for (let i = 0; i < 2; i += 1) {
    h.runner.unlocked.set(OWNER_KEY);
    const res = transition(h.ctx, { type: 'SIGN_AGENT' }, T0);
    h.ctx = res.ctx;
    await h.runner.run(res.effects);
    await h.runner.idle();
  }
  assert.equal(h.log.filter((l) => l.startsWith('grant ')).length, 1, 'signed once');
  assert.equal(h.ctx.agents.grants[0].status, 'unknown');
  assert.equal(ownerBusy(h.ctx), 'AGENT_LIMIT');
  assert.ok(!h.log.includes('txIncluded'), 'no block scan while its era is open');
  // Once the era is over and the chain says it is in no block, it may be signed again.
  const after = harness(h.ctx, { eraPassed: true, included: false });
  await after.runner.run([{ type: 'RECONCILE_AGENT_SESSION', delegate: AGENT_ADDR }]);
  await after.runner.idle();
  assert.equal(after.ctx.agents.grants[0].status, 'failed');
  assert.equal(after.ctx.error?.code, 'AGENT_NOT_FOUND');
  // …and found live on the chain, it landed: on to its fee money.
  const landed = harness(h.ctx, { found: { found: true, active: true } });
  await landed.runner.run([{ type: 'RECONCILE_AGENT_SESSION', delegate: AGENT_ADDR }]);
  await landed.runner.idle();
  assert.equal(landed.ctx.agents.grants[0].status, 'active', 'it landed; the fee step ran');
});

test('the reconcilers read the era first, then the row: a transaction landing between the two reads is seen', async () => {
  // Review, 26 Nov: the row was read first; one that landed just after that read, with its era over
  // by the second read, got the verdict "it never landed".
  let landed = false;
  const order = [];
  /** The era read is where the transaction lands; the row shows `after` once it has, `before` until then. */
  const stubs = (before, after) => ({
    eraPassed: async () => { order.push('era'); landed = true; return true; },
    findSession: async () => { order.push('row'); return landed ? after : before; },
  });
  const ctx = signedCtx();
  ctx.agents.grants[0] = { ...ctx.agents.grants[0], status: 'unknown', txHash: '0xgrant', eraBirth: 10, eraPeriod: 64 };
  const grant = harness(ctx, { included: false, flop: stubs({ found: false, active: false }, { found: true, active: true }) });
  await grant.runner.run([{ type: 'RECONCILE_AGENT_SESSION', delegate: AGENT_ADDR }]);
  await grant.runner.idle();
  assert.deepEqual(order.slice(0, 2), ['era', 'row']);
  assert.notEqual(grant.ctx.agents.grants[0].status, 'failed', 'it landed: never "it never landed"');
  assert.ok(['fee', 'active'].includes(grant.ctx.agents.grants[0].status), grant.ctx.agents.grants[0].status);

  landed = false;
  order.length = 0;
  const off = signedCtx();
  off.agents.grants[0] = { ...off.agents.grants[0], status: 'active', revoking: true, revoke: { txHash: '0xoff', eraBirth: 10, eraPeriod: 64 } };
  const revoke = harness(off, { included: false, flop: stubs({ found: true, active: true, chainActive: true }, { found: true, active: false, chainActive: false }) });
  await revoke.runner.run([{ type: 'RECONCILE_AGENT_REVOKE', delegate: AGENT_ADDR }]);
  await revoke.runner.idle();
  assert.deepEqual(order.slice(0, 2), ['era', 'row']);
  assert.equal(revoke.ctx.agents.grants[0].status, 'off', 'it landed: never "still on"');
});

test('a late check of another agent never locks the key a running grant still needs for its fee money', async () => {
  // Review, 26 Nov (proof 3): A's check fired while B's limit waited for finality, locked the key, and
  // B's automatic fee step then failed with "the wallet locked".
  let releaseSend;
  const held = new Promise((r) => { releaseSend = r; });
  const draft = { delegate: AGENT_ADDR, capPlanck: String(5n * FLOP), perTxPlanck: String(2n * FLOP), dailyPlanck: String(5n * FLOP), days: 7 };
  const other = who().address;
  const ctx = { ...signedCtx(), agents: { ...signedCtx().agents, view: 'confirm', draft,
    grants: [{ delegate: other, status: 'unknown', txHash: '0xa', eraBirth: 10, eraPeriod: 64, eraOver: true, checks: 1, addedAt: T0 }] } };
  const h = harness(ctx, {
    eraPassed: true, included: null, feeBalance: 0n,
    flop: { prepareGrant: async () => ({ txHash: '0xb', eraBirth: 300, eraPeriod: 64, send: async () => { h.log.push('send grant'); await held; return { outcome: 'ok' }; } }) },
  });
  h.runner.unlocked.set(OWNER_KEY);
  assert.equal(ownerBusy(h.ctx), null, 'the other agent no longer holds the key');
  const sign = transition(h.ctx, { type: 'SIGN_AGENT' }, T0);
  h.ctx = sign.ctx;
  await h.runner.run(sign.effects);
  while (!h.log.includes('send grant')) await new Promise((r) => setImmediate(r));
  const tick = transition(h.ctx, { type: 'AGENT_RECONCILE_TICK', delegate: other }, T0);
  h.ctx = tick.ctx;
  await h.runner.run(tick.effects);
  while (!h.log.includes('event AGENT_RECONCILED')) await new Promise((r) => setImmediate(r));
  assert.notEqual(h.runner.unlocked.get(), null, 'the key the running grant needs is still there');
  releaseSend();
  await h.runner.idle();
  const g = h.ctx.agents.grants.find((x) => x.delegate === AGENT_ADDR);
  assert.ok(h.log.includes(`prepare ${AGENT_ADDR}`), 'its fee money was signed');
  assert.equal(g.fee?.status, 'done');
  assert.equal(h.ctx.agents.view, 'result');
});

test('a fee whose era is over and whose block scan stays inconclusive stops holding the wallet, and the checks end', async () => {
  // Review, 26 Nov: the re-check ran every 20 s for ever and every owner signature stayed refused.
  const ctx = { ...signedCtx(), state: 'READY', session: { delegate: who().address, seed: '0x01', status: 'active', capPlanck: '1', perTxPlanck: '1', dailyPlanck: '1', fee: { status: 'done', amountPlanck: '1', at: T0 } },
    agents: { ...initialContext().agents, view: 'list', grants: [{ delegate: AGENT_ADDR, status: 'fee', addedAt: T0,
      fee: { status: 'unknown', amountPlanck: String(DIRECT.feeFloatPlanck), beforePlanck: '0', txHash: '0xfeefee', eraBirth: 10, eraPeriod: 64, at: T0 } }] } };
  const h = harness(ctx, { feeBalance: 0n, eraPassed: true, included: null });
  await h.runner.run([{ type: 'RECONCILE_AGENT_FEES', delegate: AGENT_ADDR }]);
  await h.runner.idle();
  let fired = 0;
  for (; fired < 50; fired += 1) {
    const fire = h.timers.shift();
    if (!fire) break;
    fire();
    await h.runner.idle();
  }
  assert.ok(fired <= 6, `the checks end (${fired} more)`);
  assert.equal(h.timers.length, 0);
  assert.equal(ownerBusy(h.ctx), null, 'the wallet may sign again');
  assert.equal(h.ctx.agents.grants[0].fee.status, 'unknown', 'not called arrived, not called lost');
  assert.ok(!h.log.some((l) => l.startsWith('prepare ') || l === 'send'), 'never re-sent');
  assert.equal(transition(h.ctx, { type: 'REVOKE' }, T0).effects.map((e) => e.type).join(), 'REVOKE_SESSION');
});

test('the chain\'s hourly cap is named, not shown raw', async () => {
  const ctx = signedCtx();
  ctx.agents.grants[0].status = 'preparing';
  const h = harness(ctx, { grantSend: () => ({ outcome: 'failed', message: 'flopSessionKeys.SessionRotationLimited: too many' }) });
  h.runner.unlocked.set(OWNER_KEY);
  await h.runner.run([{ type: 'SUBMIT_AGENT_SESSION', delegate: AGENT_ADDR }]);
  await h.runner.idle();
  assert.equal(h.log.filter((l) => l === 'send grant').length, 1);
  assert.equal(h.ctx.error?.code, 'SESSION_ROTATION_LIMITED');
  assert.equal(h.ctx.agents.grants[0].status, 'failed');
});

test('fee money is not sent when the agent already holds enough', async () => {
  const ctx = signedCtx();
  ctx.agents.grants[0].status = 'fee';
  const h = harness(ctx, { feeBalance: DIRECT.feeMinPlanck });
  h.runner.unlocked.set(OWNER_KEY);
  await h.runner.run([{ type: 'PREPARE_AGENT_FEES', delegate: AGENT_ADDR }]);
  await h.runner.idle();
  assert.ok(!h.log.some((l) => l.startsWith('prepare ')));
  assert.equal(h.ctx.agents.grants[0].status, 'active');
  assert.equal(h.ctx.agents.view, 'result');
});

test('fee money is prepared and then sent exactly once', async () => {
  const ctx = signedCtx();
  ctx.agents.grants[0].status = 'fee';
  const h = harness(ctx);
  h.runner.unlocked.set(OWNER_KEY);
  await h.runner.run([{ type: 'PREPARE_AGENT_FEES', delegate: AGENT_ADDR }]);
  await h.runner.idle();
  assert.equal(h.log.filter((l) => l === 'send').length, 1);
  assert.equal(h.ctx.agents.grants[0].status, 'active');
  assert.equal(h.ctx.agents.grants[0].fee.status, 'done');
  // Sending again after the fact finds nothing prepared: never a second signature.
  await h.runner.run([{ type: 'SEND_AGENT_FEES', delegate: AGENT_ADDR, txHash: '0xfee' }]);
  await h.runner.idle();
  assert.equal(h.log.filter((l) => l === 'send').length, 1);
});

test('an old spending key of this app\'s own is listed as ours only while the chain counts it', async () => {
  // A swept key leaves retiredKeys. Its row is not an AI agent, but while the chain still counts it
  // towards the cap of 10, the screen must be able to free that place.
  const old = who().address;
  const h = harness({
    ...initialContext(), wallet: { address: OWNER_KEY.address, keystore: {} }, state: 'AGENTS',
    ownKeys: [old], retiredKeys: [], agents: { ...initialContext().agents },
  }, {
    chain: {
      sessions: [{ delegate: old, spendingCap: 5n * FLOP, perTxLimit: 2n * FLOP, dailyCap: 5n * FLOP, epochSpent: 0n, spent: 0n, expiresAt: 999_999, active: true, allowedPallets: [] }],
      bestBlock: 100, blockMs: 1000, maxDays: 10,
    },
  });
  await h.runner.run([{ type: 'READ_AGENT_SESSIONS' }]);
  await h.runner.idle();
  assert.equal(h.ctx.agents.rows.length, 1);
  assert.equal(h.ctx.agents.rows[0].own, true, 'flagged as this app\'s own, not an agent');
});

test('the session count the screen uses counts only live records', async () => {
  // The chain's cap of 10 counts records whose `active` flag is set; turned-off rows stay for ever.
  const h = harness({ ...initialContext(), wallet: { address: OWNER_KEY.address, keystore: {} }, state: 'AGENTS', agents: { ...initialContext().agents } }, {
    chain: {
      sessions: [
        { delegate: AGENT_ADDR, spendingCap: 5n * FLOP, perTxLimit: 2n * FLOP, dailyCap: 5n * FLOP, epochSpent: 0n, spent: 0n, expiresAt: 999_999, active: true, allowedPallets: ['ComputeChannel'] },
        { delegate: who().address, spendingCap: 5n * FLOP, perTxLimit: 2n * FLOP, dailyCap: 5n * FLOP, epochSpent: 0n, spent: 0n, expiresAt: 999_999, active: false, allowedPallets: [] },
      ],
      bestBlock: 100, blockMs: 1000, maxDays: 10,
    },
  });
  await h.runner.run([{ type: 'READ_AGENT_SESSIONS' }]);
  await h.runner.idle();
  assert.equal(h.ctx.agents.sessionCount, 1, 'the turned-off record does not count');
});

test('an unconfirmed fee is settled by the agent\'s balance', async () => {
  const ctx = signedCtx();
  ctx.agents.grants[0] = { ...ctx.agents.grants[0], status: 'fee', fee: { status: 'unknown', amountPlanck: '1', at: T0 } };
  const h = harness(ctx, { feeBalance: DIRECT.feeFloatPlanck });
  await h.runner.run([{ type: 'RECONCILE_AGENT_FEES', delegate: AGENT_ADDR }]);
  await h.runner.idle();
  assert.equal(h.ctx.agents.grants[0].fee.status, 'done');
  assert.equal(h.ctx.agents.grants[0].status, 'active');
});

test('an unconfirmed fee is settled by the block it would be in, not by a balance an agent can spend', async () => {
  // The agent holds nothing at the check (it spent what arrived). Only the block settles this.
  const ctx = signedCtx();
  ctx.agents.grants[0] = { ...ctx.agents.grants[0], status: 'fee', fee: { status: 'unknown', amountPlanck: '1', beforePlanck: '0', txHash: '0xfeefee', eraBirth: 10, eraPeriod: 64, at: T0 } };

  const landed = harness(ctx, { feeBalance: 0n, eraPassed: true, flop: { txIncluded: async () => true } });
  await landed.runner.run([{ type: 'RECONCILE_AGENT_FEES', delegate: AGENT_ADDR }]);
  await landed.runner.idle();
  assert.equal(landed.ctx.agents.grants[0].fee.status, 'done', 'found in a block: it arrived');

  const lost = harness(ctx, { feeBalance: 0n, eraPassed: true, flop: { txIncluded: async () => false } });
  await lost.runner.run([{ type: 'RECONCILE_AGENT_FEES', delegate: AGENT_ADDR }]);
  await lost.runner.idle();
  assert.equal(lost.ctx.error?.code, 'AGENT_FEE_NOT_SENT', 'in no block and past its era: it may be signed again');

  // A scan that could not finish (a block the node would not give) is INCONCLUSIVE: no re-send.
  const partial = harness(ctx, { feeBalance: 0n, eraPassed: true, flop: { txIncluded: async () => null } });
  await partial.runner.run([{ type: 'RECONCILE_AGENT_FEES', delegate: AGENT_ADDR }]);
  await partial.runner.idle();
  assert.equal(partial.ctx.error?.code, 'AGENT_FEE_UNCONFIRMED', 'an incomplete scan proves nothing');
  assert.notEqual(partial.ctx.agents.grants[0].fee.status, 'none', 'so nothing offers a second transfer');

  // While its era is still open, nothing is concluded and no scan is run.
  let scanned = 0;
  const waiting = harness(ctx, { feeBalance: 0n, eraPassed: false, flop: { txIncluded: async () => { scanned += 1; return false; } } });
  await waiting.runner.run([{ type: 'RECONCILE_AGENT_FEES', delegate: AGENT_ADDR }]);
  await waiting.runner.idle();
  assert.equal(scanned, 0);
  assert.equal(waiting.ctx.agents.grants[0].fee.status, 'unknown');
});

test('turning a limit off signs once, and a revoke whose answer was lost but did land is believed', async () => {
  const ctx = signedCtx();
  ctx.agents.grants[0].status = 'active';
  ctx.agents.grants[0].revoking = true; // as AGENT_REVOKE leaves it
  const h = harness(ctx);
  h.runner.unlocked.set(OWNER_KEY);
  await h.runner.run([{ type: 'REVOKE_AGENT_SESSION', delegate: AGENT_ADDR }]);
  await h.runner.idle();
  assert.equal(h.log.filter((l) => l === 'revoke').length, 1);
  assert.equal(h.ctx.agents.grants[0].status, 'off');
  // Signed, saved (hash and era), then sent.
  const iPrepared = h.log.indexOf('event AGENT_REVOKE_PREPARED');
  assert.ok(iPrepared >= 0 && h.log.slice(iPrepared, h.log.indexOf('revoke')).some((l) => l.startsWith('persist')), h.log.join(' | '));

  // The answer was lost, but the chain says the row is no longer active: that is a success.
  const h2 = harness(ctx, { revokeSend: () => ({ outcome: 'unknown', message: 'no answer' }), found: { found: true, active: false, chainActive: false } });
  h2.runner.unlocked.set(OWNER_KEY);
  await h2.runner.run([{ type: 'REVOKE_AGENT_SESSION', delegate: AGENT_ADDR }]);
  await h2.runner.idle();
  assert.equal(h2.ctx.agents.grants[0].status, 'off');
});

/** The SDK's own words when it will not sign against a stale finalized head (flop-submitter.js signMortal). */
const STALE = 'the RPC node\'s finalized head is 17.4 s old (limit 16 s, a quarter of the 64-block spend era); the node lags or this machine\'s clock is off. Refusing to sign a spend';

test('a turn-off the SDK will not sign against a stale head goes the SDK\'s own way, saved first, and is never called refused', async () => {
  // Review, 26 Nov: a device clock 8-10 s fast, or a finality stall, refused every turn-off and the
  // screen said Flop's chain had refused it: the user's brake on an outside spender failed.
  const ctx = signedCtx();
  ctx.agents.grants[0] = { ...ctx.agents.grants[0], status: 'active', revoking: true };
  const h = harness(ctx, { found: { found: true, active: false, chainActive: false }, flop: { prepareRevoke: async () => { throw new Error(STALE); } } });
  h.runner.unlocked.set(OWNER_KEY);
  await h.runner.run([{ type: 'REVOKE_AGENT_SESSION', delegate: AGENT_ADDR }]);
  await h.runner.idle();
  assert.equal(h.log.filter((l) => l.startsWith('revoke plain')).length, 1, 'sent once, the SDK\'s own way');
  const iSaved = h.log.indexOf('event AGENT_REVOKE_PLAIN');
  assert.ok(iSaved >= 0 && h.log.slice(iSaved, h.log.findIndex((l) => l.startsWith('revoke plain'))).some((l) => l.startsWith('persist')), h.log.join(' | '));
  assert.equal(h.ctx.agents.grants[0].status, 'off', 'the chain shows it off');
  assert.notEqual(h.ctx.error?.code, 'AGENT_REVOKE_FAILED');
  // The chain's best block is read before it is sent, and saved with it: the wait ends by the chain.
  assert.ok(h.log.indexOf('bestBlock') < h.log.indexOf('event AGENT_REVOKE_PLAIN') && h.log.includes('bestBlock'), h.log.join(' | '));

  // Its "done" cannot show the events, so the row decides: still active means not confirmed yet.
  const unsure = harness(ctx, { found: { found: true, active: true, chainActive: true }, flop: { prepareRevoke: async () => { throw new Error(STALE); } } });
  unsure.runner.unlocked.set(OWNER_KEY);
  await unsure.runner.run([{ type: 'REVOKE_AGENT_SESSION', delegate: AGENT_ADDR }]);
  await unsure.runner.idle();
  assert.equal(unsure.ctx.agents.grants[0].revoking, true, '"Turning off…" stays');
  assert.equal(ownerBusy(unsure.ctx), 'AGENT_REVOKE');
  assert.equal(unsure.ctx.error?.code, 'AGENT_REVOKE_UNCONFIRMED');
  assert.equal(unsure.log.filter((l) => l.startsWith('revoke plain')).length, 1, 'never sent twice by itself');
  assert.deepEqual(unsure.ctx.agents.grants[0].revoke, { plainAt: T0, plainBlock: 1_000 });
  // Its check reports the chain's best block, which ends the wait.
  const check = harness(unsure.ctx, { best: 1_700, found: { found: true, active: true, chainActive: true } });
  await check.runner.run([{ type: 'RECONCILE_AGENT_REVOKE', delegate: AGENT_ADDR }]);
  await check.runner.idle();
  assert.equal(check.ctx.agents.grants[0].revoking, false);
  assert.equal(check.ctx.error?.code, 'AGENT_REVOKE_NOT_CONFIRMED');
  // With the best block unreadable before sending, nothing is sent: there would be no chain-backed end.
  const blind = harness(ctx, { best: new Error('no answer'), flop: { prepareRevoke: async () => { throw new Error(STALE); } } });
  blind.runner.unlocked.set(OWNER_KEY);
  await blind.runner.run([{ type: 'REVOKE_AGENT_SESSION', delegate: AGENT_ADDR }]);
  await blind.runner.idle();
  assert.equal(blind.log.filter((l) => l.startsWith('revoke plain')).length, 0);
  assert.equal(blind.ctx.agents.grants[0].revoking, false);
  assert.equal(blind.ctx.agents.grants[0].revokeNote, 'AGENT_REVOKE_OFFLINE', 'nothing was sent: never "the chain refused"');

  // Any other refusal while signing is still the refusal it was (nothing sent), with no second way.
  const other = harness(ctx, { flop: { prepareRevoke: async () => { throw new Error('extrinsic not available'); } } });
  other.runner.unlocked.set(OWNER_KEY);
  await other.runner.run([{ type: 'REVOKE_AGENT_SESSION', delegate: AGENT_ADDR }]);
  await other.runner.idle();
  assert.equal(other.log.filter((l) => l.startsWith('revoke plain')).length, 0);
  assert.equal(other.ctx.agents.grants[0].revoking, false);
});

test('a limit the SDK will not sign against a stale head is never sent another way, and says why', async () => {
  const ctx = signedCtx();
  ctx.agents.grants[0].status = 'preparing';
  const h = harness(ctx, { flop: { prepareGrant: async () => { throw new Error(STALE); } } });
  h.runner.unlocked.set(OWNER_KEY);
  await h.runner.run([{ type: 'SUBMIT_AGENT_SESSION', delegate: AGENT_ADDR }]);
  await h.runner.idle();
  assert.ok(!h.log.some((l) => l.startsWith('grant ') || l.startsWith('revoke')), 'nothing signed or sent');
  assert.equal(h.ctx.error?.code, 'AGENT_STALE_HEAD', 'the clock or the network, never "the chain refused"');
  assert.equal(h.ctx.agents.grants[0].status, 'failed');
  assert.equal(h.ctx.agents.view, 'confirm', 'it can be signed again once the clock or the network is right');
});

test('a turn-off that did not happen says why: the chain refused it, the network turned it away, or nothing was sent', async () => {
  // Review, 26 Nov (round 4): every one of these read "Flop's chain refused to turn it off", and the card
  // kept that text, though most never reached the chain at all.
  const turningOff = () => { const c = signedCtx(); c.agents.grants[0] = { ...c.agents.grants[0], status: 'active', revoking: true }; c.agents.view = 'list'; c.agents.draft = null; return c; };
  const runCase = async (over, unlocked = true) => {
    const h = harness(turningOff(), over);
    if (unlocked) h.runner.unlocked.set(OWNER_KEY);
    await h.runner.run([{ type: 'REVOKE_AGENT_SESSION', delegate: AGENT_ADDR }]);
    await h.runner.idle();
    assert.equal(h.ctx.agents.grants[0].revoking, false, JSON.stringify(over));
    return h.ctx.agents.grants[0].revokeNote;
  };
  assert.equal(await runCase({}, false), 'AGENT_REVOKE_LOCKED', 'the wallet locked: nothing was sent');
  assert.equal(await runCase({ offline: true }), 'AGENT_REVOKE_OFFLINE', 'no connection: nothing was sent');
  assert.equal(await runCase({ flop: { prepareRevoke: async () => { throw new Error('this chain has no flopSessionKeys.revokeSession, so nothing was signed'); } } }), 'AGENT_REVOKE_NOT_SIGNED');
  assert.equal(await runCase({ revokeSend: () => ({ outcome: 'failed', by: 'chain', message: 'flopSessionKeys.SessionNotFound: …' }) }), 'AGENT_REVOKE_FAILED', 'only this one is the chain refusing');
  assert.equal(await runCase({ revokeSend: () => ({ outcome: 'failed', by: 'node', message: 'Inability to pay some fees' }) }), 'AGENT_REVOKE_NOT_ACCEPTED');
  // The SDK's own way (stale finalized head), each case likewise.
  const stale = { prepareRevoke: async () => { throw new Error(STALE); } };
  assert.equal(await runCase({ best: new Error('no answer'), flop: stale }), 'AGENT_REVOKE_OFFLINE');
  for (const [by, code] of [['chain', 'AGENT_REVOKE_FAILED'], ['node', 'AGENT_REVOKE_NOT_ACCEPTED'], ['before', 'AGENT_REVOKE_NOT_SIGNED']]) {
    assert.equal(await runCase({ plainSend: () => ({ outcome: 'failed', by, message: 'x' }), flop: stale }), code, by);
  }
});

test('a turn-off whose failure no one can place waits for the chain instead of saying anything', async () => {
  // Review, 26 Nov (round 4): an unrecognised failure must never read "nothing was sent" (or "the
  // chain refused"): it takes the unknown path, "Turning off…" until the chain settles it.
  for (const over of [
    { revokeSend: () => ({ outcome: 'failed', by: 'unknown', message: 'Session circuit breaker tripped' }) },
    { plainSend: () => ({ outcome: 'failed', by: 'unknown', message: 'Session circuit breaker tripped' }), flop: { prepareRevoke: async () => { throw new Error(STALE); } } },
  ]) {
    const ctx = signedCtx();
    ctx.agents.grants[0] = { ...ctx.agents.grants[0], status: 'active', revoking: true };
    const h = harness(ctx, { ...over, found: { found: true, active: true, chainActive: true } });
    h.runner.unlocked.set(OWNER_KEY);
    await h.runner.run([{ type: 'REVOKE_AGENT_SESSION', delegate: AGENT_ADDR }]);
    await h.runner.idle();
    assert.equal(h.ctx.agents.grants[0].revoking, true, JSON.stringify(Object.keys(over)));
    assert.equal(ownerBusy(h.ctx), 'AGENT_REVOKE');
    assert.equal(h.ctx.agents.grants[0].revokeNote, undefined);
    assert.equal(h.ctx.error?.code, 'AGENT_REVOKE_UNCONFIRMED');
  }
});

test('an unknown turn-off on a row that still reads active stays in flight; it clears only once its era is over', async () => {
  // Review, 26 Nov: this was reported as "refused" and the flag cleared at once.
  const ctx = signedCtx();
  ctx.agents.grants[0].status = 'active';
  ctx.agents.grants[0].revoking = true;
  const h = harness(ctx, { revokeSend: () => ({ outcome: 'unknown', message: 'Transaction outcome unconfirmed (Timeout)' }), found: { found: true, active: true, chainActive: true }, eraPassed: false });
  h.runner.unlocked.set(OWNER_KEY);
  await h.runner.run([{ type: 'REVOKE_AGENT_SESSION', delegate: AGENT_ADDR }]);
  await h.runner.idle();
  assert.equal(h.ctx.agents.grants[0].revoking, true);
  assert.equal(ownerBusy(h.ctx), 'AGENT_REVOKE', 'nothing else signs while it may still land');
  assert.notEqual(h.ctx.error?.code, 'AGENT_REVOKE_FAILED');
  assert.ok(!h.log.includes('txIncluded'), 'no block scan while its era is open');
  // Era over, in no block: it never landed, and never will. Still on; the wallet may sign again.
  const later = harness(h.ctx, { found: { found: true, active: true, chainActive: true }, eraPassed: true, included: false });
  await later.runner.run([{ type: 'RECONCILE_AGENT_REVOKE', delegate: AGENT_ADDR }]);
  await later.runner.idle();
  assert.equal(later.ctx.agents.grants[0].revoking, false);
  assert.equal(later.ctx.agents.grants[0].status, 'active');
  assert.equal(later.ctx.error?.code, 'AGENT_REVOKE_NOT_SENT');
  assert.equal(later.log.filter((l) => l === 'revoke').length, 0, 'never re-sent by itself');
});

test('a result for an agent this device never granted is ignored', async () => {
  const h = harness(signedCtx());
  await h.runner.run([{ type: 'REVOKE_AGENT_SESSION', delegate: who().address }]);
  await h.runner.idle();
  assert.ok(!h.log.includes('revoke'));
});