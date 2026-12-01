// The effect runner's direct-pay handlers, with stand-ins for the SDK adapter (src/direct.js), the
// chain adapter (src/flop.js) and the spend journals: the real machine decides, the stand-ins answer.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createEffectRunner } from '../src/effects.js';
import { initialContext, transition } from '../src/machine.js';
import { DIRECT, NETWORK } from '../src/config.js';
import { ready as walletReady, newMnemonic, pairFromMnemonic, newSessionKey } from '../src/wallet.js';
import { PLANCK_PER_FLOP } from '../src/units.js';
import { hexToU8a } from '@polkadot/util';

const FLOP = PLANCK_PER_FLOP;
const T0 = Date.UTC(2026, 10, 24, 12, 0, 0);
before(async () => { await walletReady(); });

const err = (props, message = 'x') => Object.assign(new Error(message), props);
const task = (id) => ({ id, kind: 'ask', title: id, prompt: `prompt ${id}`, status: 'queued', attempts: 0, createdAt: T0 });

/** A wallet with an active session whose key holds its fee money, and two queued tasks. */
function readyCtx() {
  const key = newSessionKey();
  return {
    ...initialContext(), state: 'READY', wallet: { address: pairFromMnemonic(newMnemonic()).address, keystore: {} },
    balance: { planck: String(20n * FLOP), at: T0 },
    session: { delegate: key.delegate, seed: key.seed, status: 'active', capPlanck: String(10n * FLOP), perTxPlanck: String(5n * FLOP), dailyPlanck: String(10n * FLOP), submittedAt: T0, fee: { status: 'done', amountPlanck: '1', at: T0 } },
    tasks: [task('a'), task('b')],
  };
}

function harness(ctx, over = {}) {
  const log = [];
  let current = ctx;
  const direct = {
    readInfoProof: async (miner) => { log.push(`proof ${miner.id}`); return { enclaveKey: new Uint8Array(32), modelIdentity: { requestedSlug: miner.model, modelHash: hexToU8a(miner.modelHash) } }; },
    openDirect: async (o) => { log.push(`open budget=${o.budgetPlanck}`); return { id: 'session', journal: o.journal }; },
    runTurn: async (_s, _model, t, requestId) => { log.push(`turn ${t.id} ${requestId}`); return { answer: `answer ${t.id}`, channelId: '0xc1', gn: '438', replayed: false }; },
    closeDirect: async () => { log.push('close'); return { closed: ['0xc1'], orphaned: [], unresolved: [] }; },
    recoverJournal: async () => { log.push('recover'); return { closed: [], orphaned: [], unresolved: [] }; },
    refundOrphans: async () => { log.push('refund'); return []; },
    releaseDirect: async () => { log.push('release session'); },
    ...over.direct,
  };
  const flop = {
    freeBalance: async (_api, address) => (address === current.session?.delegate ? (over.feeBalance ?? DIRECT.feeFloatPlanck) : 20n * FLOP),
    findSession: async () => over.session ?? { found: true, active: true, capPlanck: String(10n * FLOP), spentPlanck: String(3n * FLOP) },
    prepareFeeTransfer: async (_api, _pair, delegate, amount) => {
      log.push(`sign fee ${amount}`);
      return { txHash: '0xfee', eraBirth: 100, eraPeriod: 64, send: async () => { log.push('send fee'); return over.feeSend ?? { outcome: 'ok' }; } };
    },
    eraPassed: async () => over.eraPassed ?? false,
    sweepFees: async () => { log.push('sweep'); return over.sweep ?? { outcome: 'ok', txHash: '0xsw' }; },
    nodeHealthy: async () => over.healthy ?? true,
    grantSession: async () => ({ outcome: 'ok', txHash: '0x1' }),
    revoke: async () => '0x2',
    claimQuickGrant: async () => ({ status: 'unknown' }),
    waitForBalance: async () => ({ arrived: true, planck: 25n * FLOP }),
    ...over.flop,
  };
  // strictJournal: state() throws unless this tab holds the lock, as src/journal.js held() does.
  let held = false;
  const strict = {
    journal: 'strict stand-in',
    acquire: async () => { held = true; log.push('journal acquire'); },
    release: async () => { held = false; log.push('journal release'); },
    state: () => { if (!held) throw new Error('spend journal is not locked by this tab'); return over.journalState ?? { requests: {} }; },
  };
  const journals = {
    open: async () => {
      log.push('journal open');
      if (over.strictJournal) return strict;
      const plain = { journal: 'stand-in', release: async () => { log.push('journal release'); }, state: () => over.journalState ?? { requests: {} } };
      // trackBegun: records begun requests the way src/journal.js does (the SDK calls beginRequest just before sending).
      if (!over.trackBegun) return plain;
      const begun = new Set();
      return { ...plain, beginRequest: async (requestId) => { begun.add(requestId); }, hasBegun: (requestId) => begun.has(requestId) };
    },
    summary: async () => over.summary ?? { unresolved: 0, openChannels: 0, debitedPlanck: String(2n * FLOP) },
    wipe: async (genesis) => { log.push(`wipe journals ${genesis}`); },
  };
  const dispatch = async (event) => {
    log.push(`event ${event.type}${event.kind ? ` ${event.kind}` : ''}`);
    const res = transition(current, event, T0);
    current = res.ctx;
    await runner.run(res.effects);
  };
  const runner = createEffectRunner({
    getCtx: () => current,
    dispatch,
    persist: () => {},
    flop,
    direct,
    journals,
    connectClient: over.connectClient ?? (async () => ({ api: {} })),
    registerStats: async () => {},
    store: { length: 0, key: () => null, removeItem: () => {} },
    now: () => T0,
    setTimer: () => 0,
    clearTimer: () => {},
    onFatal: () => {},
    onWarn: over.onWarn ?? (() => {}),
  });
  return { runner, log, dispatch, get ctx() { return current; }, set ctx(c) { current = c; } };
}

/** Tap "Use my FLOP" and wait for everything to settle. */
async function tap(h) {
  const res = transition(h.ctx, { type: 'USE_MY_FLOP' }, T0);
  h.ctx = res.ctx;
  await h.runner.run(res.effects);
  await h.runner.idle();
  await holdRunsOut(h);
}
/** The harness never fires timers: a batch that emptied its queue holds its channel until the hold's timer
 * fires, so this fires it (as waiting out the hold would) and lets the batch settle. */
async function holdRunsOut(h) {
  while (h.ctx.state === 'SPENDING' && h.ctx.direct.holdUntil != null) {
    await h.dispatch({ type: 'HOLD_ENDED', tag: h.ctx.direct.batchStartedAt });
    await h.runner.idle();
  }
}

test('the receipt\'s finish reason reaches the task (a cut-off answer can be told from a whole one)', async () => {
  const h = harness(readyCtx(), { direct: { runTurn: async (_s, _m, t) => ({ answer: `answer ${t.id}`, channelId: '0xc1', gn: '438', replayed: false, ...(t.id === 'a' ? { finishReason: 'length' } : { finishReason: 'stop' }) }) } });
  await tap(h);
  assert.deepEqual(h.ctx.tasks.map((t) => t.finishReason), ['length', 'stop']);
});

test('a full batch: open (budget = debited + cap − spent), two turns, settle, READY', async () => {
  const h = harness(readyCtx());
  await tap(h);
  assert.ok(h.log.includes(`open budget=${2n * FLOP + 7n * FLOP}`), h.log.join('\n'));
  assert.ok(h.log.includes('turn a a-1') && h.log.includes('turn b b-1'));
  assert.ok(h.log.includes('close'));
  assert.equal(h.ctx.state, 'READY');
  assert.deepEqual(h.ctx.tasks.map((t) => t.status), ['done', 'done']);
  assert.equal(h.ctx.tasks[0].answer, 'answer a');
});

test('a stream that breaks mid-answer → TURN_UNKNOWN with the partial text; never a second turn for it', async () => {
  const h = harness(readyCtx(), { direct: { runTurn: async (_s, _m, t, requestId, onText) => { h.log.push(`turn ${t.id} ${requestId}`); onText?.('Half an'); throw new TypeError('network error'); } } });
  await tap(h);
  assert.equal(h.log.filter((l) => l.startsWith('turn a')).length, 1);
  assert.equal(h.ctx.tasks[0].status, 'unknown');
  assert.equal(h.ctx.tasks[0].answer, 'Half an');
  assert.equal(h.ctx.tasks[1].status, 'queued');
  assert.equal(h.ctx.state, 'READY');
});

test('a task the channel cannot pay fails (not charged); a question the miner refuses fails too, with no wait and no new purchase', async () => {
  const tooLarge = harness(readyCtx(), { direct: { runTurn: async (_s, _m, t) => { if (t.id === 'a') throw err({ code: 'TURN_TOO_LARGE' }); return { answer: 'B', channelId: '0xc1', gn: '1' }; } } });
  await tap(tooLarge);
  assert.deepEqual(tooLarge.ctx.tasks.map((t) => t.status), ['failed', 'done']);
  const rejected = harness(readyCtx(), { direct: { runTurn: async () => { throw err({ name: 'MinerTurnRejectedError', status: 400 }); } } });
  await tap(rejected);
  assert.equal(rejected.ctx.state, 'READY');
  assert.deepEqual(rejected.ctx.tasks.map((t) => t.status), ['failed', 'failed']);
  assert.equal(rejected.log.filter((l) => l.startsWith('open budget')).length, 1);
});

test('refusals before sending: SPENDING_FROZEN → CHAIN_PENDING, a pool fee refusal → NEEDS_FEES; the task stays queued', async () => {
  // The stand-in chain still cannot resolve the earlier payment, so the app stays in CHAIN_PENDING.
  const frozen = harness(readyCtx(), { direct: { runTurn: async () => { throw err({ code: 'SPENDING_FROZEN', txHashes: ['0x1'] }); }, recoverJournal: async () => ({ closed: [], orphaned: [], unresolved: ['0x1'] }) } });
  await tap(frozen);
  assert.ok(frozen.log.includes('event SPEND_BLOCKED frozen'));
  assert.equal(frozen.ctx.state, 'CHAIN_PENDING');
  assert.equal(frozen.ctx.tasks[0].status, 'queued');
  const fees = harness(readyCtx(), { direct: { runTurn: async () => { throw err({}, '1010: Invalid Transaction: Inability to pay some fees , e.g. account balance too low'); } } });
  await tap(fees);
  assert.equal(fees.ctx.state, 'NEEDS_FEES');
});

test('the SDK\'s real form of a fee refusal (wrapped, the purchase journaled as ambiguous): the chain check first, then NEEDS_FEES', async () => {
  // Review of the audit fixes (24 Nov): SDK 0.9.0 never throws a bare "1010"; the purchase stays unresolved
  // until the chain settles it, so the batch goes through CHAIN_PENDING, and its all-clear leads to NEEDS_FEES.
  const wrapped = Object.assign(new Error('Transaction outcome unconfirmed (SubmissionError, 0xopen); reconcile finalized state before retrying the original intent', { cause: new Error('1010: Invalid Transaction: Inability to pay some fees , e.g. account balance too low') }), { name: 'TransactionUnconfirmedError', code: 'TRANSACTION_UNCONFIRMED', status: 'SubmissionError' });
  const h = harness(readyCtx(), { direct: {
    runTurn: async () => { throw wrapped; },
    closeDirect: async () => ({ closed: [], orphaned: [], unresolved: ['0xopen'] }),
    recoverJournal: async () => ({ closed: [], orphaned: [], unresolved: [] }),
  } });
  await tap(h);
  assert.ok(h.log.includes('event SPEND_BLOCKED fees'), h.log.join('\n'));
  assert.ok(h.log.includes('event RECOVERED'));
  assert.equal(h.ctx.state, 'NEEDS_FEES');
  assert.deepEqual(h.ctx.tasks.map((t) => t.status), ['queued', 'queued']);
});

test('CLOSE_DIRECT always reports SETTLED, also when close() throws (the journal is reconciled instead)', async () => {
  const h = harness(readyCtx(), { direct: { closeDirect: async () => { h.log.push('close'); throw new Error('miner hand-off failed'); }, recoverJournal: async () => { h.log.push('recover'); return { closed: [], orphaned: [{ channel: '0xc1', endsAt: T0 + 600_000 }], unresolved: [] }; } } });
  await tap(h);
  assert.ok(h.log.includes('recover'));
  assert.ok(h.log.includes('event SETTLED'));
  assert.equal(h.ctx.state, 'READY');
  assert.equal(h.ctx.notice, 'CHANNEL_NOT_SETTLED');
});

test('OPEN_DIRECT with an ended session, no cap left, or too little fee money sends nothing and asks no miner', async () => {
  const ended = harness(readyCtx(), { session: { found: true, active: false, capPlanck: String(10n * FLOP), spentPlanck: '0' } });
  await tap(ended);
  assert.ok(ended.log.includes('event DIRECT_OPEN_FAILED session_ended'));
  assert.ok(!ended.log.some((l) => l.startsWith('open') || l.startsWith('proof')));
  assert.equal(ended.ctx.state, 'GRANT_SESSION');
  const used = harness(readyCtx(), { session: { found: true, active: true, capPlanck: String(10n * FLOP), spentPlanck: String(10n * FLOP) } });
  await tap(used);
  assert.equal(used.ctx.state, 'DONE_THIS_WEEK');
  const poor = harness(readyCtx(), { feeBalance: DIRECT.feeMinPlanck - 1n });
  await tap(poor);
  assert.equal(poor.ctx.state, 'NEEDS_FEES');
  assert.ok(!poor.log.some((l) => l.startsWith('proof')));
});

test('no allowlisted miner answers ready → DIRECT_OPEN_FAILED no_miner → the 1-minute wait', async () => {
  const h = harness(readyCtx(), { direct: { readInfoProof: async () => { throw new Error('HTTP 502'); } } });
  await tap(h);
  assert.ok(h.log.includes('event DIRECT_OPEN_FAILED no_miner'));
  assert.equal(h.ctx.state, 'MINER_UNAVAILABLE');
});

test('fee money: enough already → no transfer; locked wallet → nothing signed; signed → saved → sent → READY', async () => {
  const grant = () => ({ ...readyCtx(), state: 'GRANT_SESSION' });
  const enough = harness(grant());
  await enough.runner.run([{ type: 'PREPARE_FEES' }]);
  await enough.runner.idle();
  assert.equal(enough.ctx.state, 'READY');
  assert.ok(!enough.log.some((l) => l.startsWith('sign fee')));
  const locked = harness(grant(), { feeBalance: 0n });
  await locked.runner.run([{ type: 'PREPARE_FEES' }]);
  await locked.runner.idle();
  assert.equal(locked.ctx.error.code, 'FEE_FAILED');
  assert.ok(!locked.log.some((l) => l.startsWith('sign fee')));
  const signed = harness(grant(), { feeBalance: 0n });
  signed.runner.unlocked.set(pairFromMnemonic(newMnemonic()));
  await signed.runner.run([{ type: 'PREPARE_FEES' }]);
  await signed.runner.idle();
  const iSign = signed.log.indexOf(`sign fee ${DIRECT.feeFloatPlanck}`);
  const iPrepared = signed.log.indexOf('event FEE_PREPARED');
  const iSend = signed.log.indexOf('send fee');
  assert.ok(iSign >= 0 && iPrepared > iSign && iSend > iPrepared, signed.log.join('\n'));
  assert.equal(signed.ctx.state, 'READY');
});

test('a fee transfer or session whose outcome is unknown or failed reports the SDK\'s own text to the console (the chain check replaces the error on screen)', async () => {
  const warns = [];
  const onWarn = (what, error) => warns.push(`${what}: ${error instanceof Error ? error.message : String(error)}`);
  const fixed = 'Transaction outcome unconfirmed (SubmissionError, 0xfee); reconcile finalized state before retrying the original intent';
  for (const [outcome, message, detail] of [['unknown', fixed, '1010: Invalid Transaction: Transaction is outdated'], ['failed', '1010: Invalid Transaction: Inability to pay some fees', '']]) {
    const h = harness({ ...readyCtx(), state: 'GRANT_SESSION' }, { feeBalance: 0n, feeSend: { outcome, message, detail }, onWarn });
    h.runner.unlocked.set(pairFromMnemonic(newMnemonic()));
    await h.runner.run([{ type: 'PREPARE_FEES' }]);
    await h.runner.idle();
  }
  const ctx = readyCtx();
  ctx.state = 'GRANT_SESSION';
  ctx.session = { ...ctx.session, status: 'submitted', fee: undefined };
  const s = harness(ctx, { onWarn, flop: { grantSession: async () => ({ outcome: 'unknown', message: fixed, detail: 'watch stream closed' }) } });
  s.runner.unlocked.set(pairFromMnemonic(newMnemonic()));
  await s.runner.run([{ type: 'SUBMIT_SESSION' }]);
  await s.runner.idle();
  assert.deepEqual(warns.filter((w) => !w.startsWith('session lookup')), [
    `fee transfer unknown: ${fixed} (cause: 1010: Invalid Transaction: Transaction is outdated)`,
    'fee transfer failed: 1010: Invalid Transaction: Inability to pay some fees',
    `session unknown: ${fixed} (cause: watch stream closed)`,
  ]);
});

test('SEND_FEES for a transfer no longer in memory (after a reload) → unknown; nothing is signed or sent', async () => {
  // No money on the session key yet and the era still open: it stays unknown, never re-signed.
  const ctx = readyCtx();
  ctx.state = 'GRANT_SESSION';
  ctx.session.fee = { status: 'sent', txHash: '0xgone', eraBirth: 100, eraPeriod: 64, amountPlanck: String(DIRECT.feeFloatPlanck), at: T0 };
  const h = harness(ctx, { feeBalance: 0n, eraPassed: false });
  await h.runner.run([{ type: 'SEND_FEES', txHash: '0xgone' }]);
  await h.runner.idle();
  assert.ok(!h.log.includes('send fee'));
  assert.ok(h.log.includes('event FEE_RESULT'));
  assert.equal(h.ctx.session.fee.status, 'unknown');
});

test('RECOVER_JOURNAL and REFUND_ORPHANS emitted together run one after the other', async () => {
  let inFlight = 0;
  let overlap = false;
  const slow = (name, result) => async () => { inFlight += 1; if (inFlight > 1) overlap = true; await new Promise((r) => setImmediate(r)); inFlight -= 1; return result; };
  const h = harness({ ...readyCtx(), state: 'CHAIN_PENDING' }, { direct: { recoverJournal: slow('recover', { closed: [], orphaned: [], unresolved: [] }), refundOrphans: slow('refund', []) } });
  await h.runner.run([{ type: 'RECOVER_JOURNAL' }, { type: 'REFUND_ORPHANS' }]);
  await h.runner.idle();
  assert.equal(overlap, false);
});

test('no refund runs while a batch is open; a second refund pass never refunds a channel twice', async () => {
  let release;
  let first = true;
  const h = harness(readyCtx(), { direct: {
    runTurn: (_s, _m, t) => {
      if (!first) return Promise.resolve({ answer: `answer ${t.id}`, channelId: '0xc1', gn: '1' });
      first = false;
      return new Promise((r) => { release = () => r({ answer: 'answer a', channelId: '0xc1', gn: '1' }); });
    },
  } });
  const res = transition(h.ctx, { type: 'USE_MY_FLOP' }, T0);
  h.ctx = res.ctx;
  await h.runner.run(res.effects);
  // Bounded: a batch that never starts its first turn fails here with the log, never spins forever (27 Nov:
  // with no miner listed it hung `npm test` past 300 s).
  for (let spins = 0; !release; spins += 1) {
    assert.ok(spins < 10_000, `the first turn never started:\n${h.log.join('\n')}`);
    await new Promise((r) => setImmediate(r));
  }
  await h.runner.run([{ type: 'REFUND_ORPHANS' }]);
  release();
  await h.runner.idle();
  // The queue is empty, so the channel is held open: still no refund while it is.
  assert.equal(h.ctx.state, 'SPENDING');
  await h.runner.run([{ type: 'REFUND_ORPHANS' }]);
  await h.runner.idle();
  await holdRunsOut(h);
  // One refund pass ran before the open (it always does); none while the batch was open.
  assert.equal(h.log.filter((l) => l === 'refund').length, 1, h.log.join('\n'));
  assert.equal(h.ctx.state, 'READY');
  // The journal marks a refunded channel closed, so a second pass finds nothing to time out.
  const orphans = new Set(['0xc1']);
  const twice = harness(readyCtx(), { direct: { refundOrphans: async () => {
    const results = [...orphans].map((channel) => ({ channel, outcome: 'refunded' }));
    for (const c of orphans) twice.log.push(`timeout ${c}`);
    orphans.clear();
    return results;
  } } });
  await twice.runner.run([{ type: 'REFUND_ORPHANS' }, { type: 'REFUND_ORPHANS' }]);
  await twice.runner.idle();
  assert.equal(twice.log.filter((l) => l === 'timeout 0xc1').length, 1);
  assert.equal(twice.ctx.notice, 'CHANNEL_REFUNDED');
});

test('the fee sweep waits while a channel is open or orphaned; a failing sweep is only a notice', async () => {
  const waiting = harness({ ...readyCtx(), state: 'GRANT_SESSION' }, { summary: { unresolved: 0, openChannels: 1, debitedPlanck: '0' } });
  await waiting.runner.run([{ type: 'SWEEP_FEES', delegate: waiting.ctx.session.delegate }]);
  await waiting.runner.idle();
  assert.ok(!waiting.log.includes('sweep'));
  const failing = harness({ ...readyCtx(), state: 'GRANT_SESSION' }, { sweep: { outcome: 'failed', message: 'no' } });
  await failing.runner.run([{ type: 'SWEEP_FEES', delegate: failing.ctx.session.delegate }]);
  await failing.runner.idle();
  assert.ok(failing.log.includes('sweep'));
  assert.equal(failing.ctx.notice, 'SWEEP_FAILED');
  assert.equal(failing.ctx.state, 'GRANT_SESSION');
});

test('a replaced key waits for the journal\'s refunds, then is swept with its own seed; a nearly empty key is left alone', async () => {
  const old = newSessionKey();
  const signers = [];
  const ctx = { ...readyCtx(), retiredKeys: [{ delegate: old.delegate, seed: old.seed }] };
  const sweepFees = async (_api, pair) => { signers.push(pair.address); return { outcome: 'ok', txHash: '0xsw' }; };
  const waiting = harness(ctx, { summary: { unresolved: 0, openChannels: 1, debitedPlanck: '0' }, flop: { sweepFees } });
  await waiting.runner.run([{ type: 'SWEEP_FEES', delegate: old.delegate }]);
  await waiting.runner.idle();
  assert.deepEqual(signers, []);
  const h = harness(ctx, { summary: { unresolved: 0, openChannels: 0, debitedPlanck: '0' }, flop: { sweepFees } });
  await h.runner.run([{ type: 'SWEEP_FEES', delegate: old.delegate }]);
  await h.runner.idle();
  assert.deepEqual(signers, [old.delegate]);
  assert.deepEqual(h.ctx.retiredKeys, []);
  const empty = harness({ ...readyCtx(), retiredKeys: [{ delegate: old.delegate, seed: old.seed }] }, { flop: {
    freeBalance: async () => DIRECT.sweepMinPlanck - 1n,
    sweepFees: async () => { throw new Error('must not send'); },
  } });
  await empty.runner.run([{ type: 'SWEEP_FEES', delegate: old.delegate }]);
  await empty.runner.idle();
  assert.deepEqual(empty.ctx.retiredKeys, []);
  assert.equal(empty.ctx.notice, null);
});

test('the key in use is not swept while its fee transfer is unconfirmed (the money may still land)', async () => {
  const ctx = readyCtx();
  ctx.state = 'GRANT_SESSION';
  ctx.session = { ...ctx.session, status: 'revoked', fee: { status: 'unknown', txHash: '0xfee', eraBirth: 1, eraPeriod: 64, amountPlanck: '1', at: T0 } };
  const h = harness(ctx);
  await h.runner.run([{ type: 'SWEEP_FEES', delegate: ctx.session.delegate }]);
  await h.runner.idle();
  assert.ok(!h.log.includes('sweep'));
  assert.notEqual(h.ctx.session.swept, true);
});

test('a refund pass that throws (connection lost) says so, so the machine re-arms its timer', async () => {
  const h = harness(readyCtx(), { direct: { refundOrphans: async () => { throw new Error('disconnected from wss://rpc'); } } });
  await h.runner.run([{ type: 'REFUND_ORPHANS' }]);
  await h.runner.idle();
  assert.ok(h.log.includes('event REFUNDS_FAILED'), h.log.join(' | '));
});

test('"Forget this device" also deletes this network\'s spend journals', async () => {
  const h = harness(readyCtx());
  await h.runner.run([{ type: 'WIPE' }]);
  await h.runner.idle();
  assert.ok(h.log.includes(`wipe journals ${NETWORK.genesis}`));
});

test('"Forget this device" while a batch opens: the late open is let go, and the next wallet can open', async () => {
  let finishOpen;
  const gate = new Promise((r) => { finishOpen = r; });
  const h = harness(readyCtx(), { direct: { openDirect: async () => { await gate; h.log.push('open done'); return { id: 'late' }; } } });
  const opening = tap(h);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.ctx.state, 'OPENING');
  const forget = transition(h.ctx, { type: 'FORGET_DEVICE' }, T0);
  h.ctx = forget.ctx;
  await h.runner.run(forget.effects);
  finishOpen();
  await opening;
  await h.runner.idle();
  assert.ok(h.log.includes('journal release'), 'the late open\'s journal lock is released');
  // A new wallet on the same device opens normally (no "a payment session is already open").
  h.ctx = readyCtx();
  h.log.length = 0;
  await tap(h);
  assert.ok(!h.log.includes('event DIRECT_OPEN_FAILED locked'), h.log.join(' | '));
  assert.ok(h.log.some((l) => l.startsWith('event DIRECT_OPENED')), h.log.join(' | '));
});

test('"Forget this device" mid-batch releases the journal lock, so the same wallet restored can spend', async () => {
  let finishTurn;
  const gate = new Promise((r) => { finishTurn = r; });
  const h = harness(readyCtx(), { direct: { runTurn: async () => { await gate; return { answer: 'x', channelId: '0xc1', gn: '1', replayed: false }; } } });
  const spending = tap(h);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.ctx.state, 'SPENDING');
  const forget = transition(h.ctx, { type: 'FORGET_DEVICE' }, T0);
  h.ctx = forget.ctx;
  await h.runner.run(forget.effects);
  assert.ok(h.log.includes('journal release'));
  finishTurn();
  await spending;
  await h.runner.idle();
  assert.equal(h.ctx.state, 'LANDING');
});

test('settling without a chain connection still closes the batch (its journal lock is released) and checks the chain later', async () => {
  let up = true;
  const h = harness(readyCtx(), {
    connectClient: async () => { if (!up) throw new Error('No answer from wss://rpc'); return { api: {} }; },
    // The chain goes away during the last answer, so the close has no connection.
    direct: { runTurn: async (_s, _m, t) => { if (t.id === 'b') up = false; return { answer: `answer ${t.id}`, channelId: '0xc1', gn: '1', replayed: false }; } },
  });
  await tap(h);
  await h.runner.idle();
  assert.ok(h.log.includes('release session'), h.log.join(' | '));
  assert.ok(!h.log.includes('close'));
  assert.equal(h.ctx.state, 'CHAIN_PENDING');
});

test('a turn the journal records as answered (verified, paid) is never put back in the queue, whatever the error says', async () => {
  // The miner stores the checkpoint, then answers the ack with text that mimics a pre-send refusal.
  const calls = [];
  const h = harness(readyCtx(), {
    journalState: { requests: { 'a-1': { status: 'done', channel: '0xc1' } } },
    direct: { runTurn: async (_s, _m, t, requestId, onText) => {
      calls.push(requestId);
      if (t.id !== 'a') return { answer: 'B', channelId: '0xc2', gn: '1', replayed: false };
      // Asked again with the same request id, the SDK returns the journaled, verified result.
      if (calls.filter((c) => c === requestId).length > 1) return { answer: 'The verified answer.', channelId: '0xc1', gn: '438', replayed: true };
      onText?.('Streamed text, not yet verified');
      throw err({}, `https://miner.example/session/ack → 500 the RPC node's finalized head is 40 s old. Refusing to sign a spend (${requestId})`);
    } },
  });
  await tap(h);
  await h.runner.idle();
  const a = h.ctx.tasks.find((t) => t.id === 'a');
  assert.equal(a.status, 'done');
  assert.equal(a.answer, 'The verified answer.', 'the verified answer from the journal, never the streamed text');
  assert.equal(a.attempts, 1, 'bought once');
  assert.deepEqual(calls.filter((c) => c.startsWith('a-')), ['a-1', 'a-1'], 'the replay uses the same request id');
  assert.ok(!h.log.some((l) => l.startsWith('event SPEND_BLOCKED')));
  // If even the replay fails, the outcome is unknown (never re-queued), the streamed text kept as cut off.
  const failing = harness(readyCtx(), {
    journalState: { requests: { 'a-1': { status: 'done', channel: '0xc1' } } },
    direct: { runTurn: async (_s, _m, t, _r, onText) => {
      if (t.id !== 'a') return { answer: 'B', channelId: '0xc2', gn: '1', replayed: false };
      onText?.('Streamed text');
      throw err({}, 'https://miner.example/session/ack → 500 x');
    } },
  });
  await tap(failing);
  await failing.runner.idle();
  const fa = failing.ctx.tasks.find((t) => t.id === 'a');
  assert.equal(fa.status, 'unknown');
  assert.equal(fa.answer, 'Streamed text');
});

test('the SDK streams an answer in pieces: a cut-off answer keeps all of them, not the last one', async () => {
  const h = harness(readyCtx(), { direct: { runTurn: async (_s, _m, t, _r, onText) => {
    if (t.id !== 'a') return { answer: 'B', channelId: '0xc2', gn: '1', replayed: false };
    onText?.('Hello, ');
    onText?.('world');
    throw err({}, 'https://miner.example/session/turn → 502 bad gateway');
  } } });
  await tap(h);
  await h.runner.idle();
  assert.equal(h.ctx.tasks.find((t) => t.id === 'a').answer, 'Hello, world');
});

test('after "Forget this device", work queued before it never re-creates the forgotten wallet\'s journal', async () => {
  let finishClose;
  const gate = new Promise((r) => { finishClose = r; });
  const h = harness(readyCtx(), { direct: { closeDirect: async () => { await gate; throw new Error('close failed'); } } });
  const batch = tap(h);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.ctx.state, 'SETTLING');
  const forget = transition(h.ctx, { type: 'FORGET_DEVICE' }, T0);
  h.ctx = forget.ctx;
  await h.runner.run(forget.effects);
  const opensBefore = h.log.filter((l) => l === 'journal open').length;
  finishClose(); // the close fails after the wipe: its fallback must not open the old journal again
  await batch;
  await h.runner.idle();
  assert.equal(h.log.filter((l) => l === 'journal open').length, opensBefore);
});

test('a miner\'s error text alone (journal: not answered) is an unknown outcome, never "nothing was sent"', async () => {
  const h = harness(readyCtx(), { direct: { runTurn: async () => { throw err({}, 'https://miner.example/session/turn → 500 Refusing to sign a spend'); } } });
  await tap(h);
  await h.runner.idle();
  assert.equal(h.ctx.tasks[0].status, 'unknown');
  assert.equal(h.ctx.tasks[0].attempts, 1);
});

test('the health check needs the node and a ready miner', async () => {
  const ok = harness({ ...readyCtx(), state: 'PAUSED' });
  await ok.runner.run([{ type: 'HEALTH_CHECK' }]);
  await ok.runner.idle();
  assert.equal(ok.ctx.state, 'READY');
  const noMiner = harness({ ...readyCtx(), state: 'PAUSED' }, { direct: { readInfoProof: async () => { throw new Error('502'); } } });
  await noMiner.runner.run([{ type: 'HEALTH_CHECK' }]);
  await noMiner.runner.idle();
  assert.equal(noMiner.ctx.state, 'PAUSED');
});

// ── Automated review of the hosting branch (24 Nov): the twelve findings, effect side ───
test('review 24 Nov (1): a question the miner refuses (HTTP 400) fails alone and the next one runs on the same channel: one purchase, not six', async () => {
  const refused = Object.assign(new Error('miner rejected the turn before serving it (HTTP 400): unsupported input'), { name: 'MinerTurnRejectedError', status: 400 });
  const h = harness(readyCtx(), { direct: { runTurn: async (_s, _m, t, requestId) => {
    h.log.push(`turn ${t.id} ${requestId}`);
    if (t.id === 'a') throw refused;
    return { answer: `answer ${t.id}`, channelId: '0xc1', gn: '438', replayed: false };
  } } });
  await tap(h);
  assert.equal(h.log.filter((l) => l.startsWith('open budget')).length, 1, h.log.join('\n'));
  assert.deepEqual(h.ctx.tasks.map((t) => t.status), ['failed', 'done']);
  assert.equal(h.ctx.state, 'READY');
});

test('review 24 Nov (6): the end-of-batch report names which orphans this batch left (older ones were in the journal at the open)', async () => {
  const report = { closed: [], orphaned: [{ channel: '0xold', endsAt: T0 + 60_000 }], unresolved: [] };
  const journalState = { requests: {}, channels: [{ channel: '0xold', state: 'orphaned' }] };
  const onlyOld = harness(readyCtx(), { journalState, direct: { closeDirect: async () => report } });
  await tap(onlyOld);
  assert.notEqual(onlyOld.ctx.notice, 'CHANNEL_NOT_SETTLED');
  const withNew = harness(readyCtx(), { journalState, direct: { closeDirect: async () => ({ ...report, orphaned: [...report.orphaned, { channel: '0xnew', endsAt: T0 + 90_000 }] }) } });
  await tap(withNew);
  assert.equal(withNew.ctx.notice, 'CHANNEL_NOT_SETTLED');
});

test('review 24 Nov (9): RESTORE_ANSWERS gives an "unknown" task the verified answer the journal kept; nothing is sent or paid', async () => {
  const ctx = readyCtx();
  ctx.tasks = [{ ...ctx.tasks[0], status: 'unknown', requestId: 'a-1', attempts: 1, error: 'the page closed before the answer arrived' }, ctx.tasks[1]];
  const journalState = { requests: { 'a-1': { status: 'done', channel: '0xc1', result: { saved: true } }, 'b-1': { status: 'pending', channel: '0xc1' } }, channels: [] };
  const h = harness(ctx, { journalState, strictJournal: true, direct: { answerFromJournal: (request) => { h.log.push(`decode ${request.channel}`); return { answer: 'verified answer', channelId: '0xc1', gn: '438' }; } } });
  await h.runner.run([{ type: 'RESTORE_ANSWERS' }]);
  await h.runner.idle();
  assert.deepEqual([h.ctx.tasks[0].status, h.ctx.tasks[0].answer, h.ctx.tasks[0].channelId], ['done', 'verified answer', '0xc1']);
  // The real journal is read only under its lock, and the lock is given back (review of 45b5e89).
  assert.ok(h.log.indexOf('journal acquire') >= 0 && h.log.indexOf('journal release') > h.log.indexOf('journal acquire'), h.log.join('\n'));
  assert.ok(!h.log.some((l) => l.startsWith('turn ') || l.startsWith('open ')), h.log.join('\n'));
});

test('a restored answer keeps its receipt\'s finish reason (review N3)', async () => {
  const ctx = readyCtx();
  ctx.tasks = [{ ...ctx.tasks[0], status: 'unknown', requestId: 'a-1', attempts: 1, error: 'the page closed before the answer arrived' }, ctx.tasks[1]];
  const journalState = { requests: { 'a-1': { status: 'done', channel: '0xc1', result: { saved: true } } }, channels: [] };
  const h = harness(ctx, { journalState, strictJournal: true, direct: { answerFromJournal: () => ({ answer: 'verified answer', channelId: '0xc1', gn: '438', finishReason: 'length' }) } });
  await h.runner.run([{ type: 'RESTORE_ANSWERS' }]);
  await h.runner.idle();
  assert.deepEqual([h.ctx.tasks[0].status, h.ctx.tasks[0].finishReason], ['done', 'length']);
});

test('review 24 Nov (10): refunds sign with a key that holds fee money (a replaced key while the new one has none); replaced keys wait for refunds before their sweep', async () => {
  const ctx = readyCtx();
  const old = newSessionKey();
  ctx.retiredKeys = [{ delegate: old.delegate, seed: old.seed }];
  const signers = [];
  const balances = { [ctx.session.delegate]: 0n, [old.delegate]: DIRECT.feeFloatPlanck };
  const h = harness(ctx, {
    summary: { unresolved: 0, openChannels: 1, debitedPlanck: '0' },
    flop: { freeBalance: async (_api, address) => balances[address] ?? 0n },
    direct: { refundOrphans: async (_api, pair) => { signers.push(pair.address); return []; } },
  });
  await h.runner.run([{ type: 'REFUND_ORPHANS' }]);
  await h.runner.idle();
  assert.deepEqual(signers, [old.delegate]);
  await h.runner.run([{ type: 'SWEEP_FEES', delegate: old.delegate }]);
  await h.runner.idle();
  assert.ok(!h.log.includes('sweep'), 'the replaced key keeps its fee money while a channel waits for its refund');
  assert.equal(h.ctx.retiredKeys.length, 1);
});

test('review 24 Nov (11): the current key\'s sweep waits while its fee money is still being prepared', async () => {
  const ctx = readyCtx();
  ctx.session = { ...ctx.session, status: 'revoked', fee: { status: 'preparing', amountPlanck: String(DIRECT.feeFloatPlanck), at: T0 } };
  const h = harness(ctx);
  await h.runner.run([{ type: 'SWEEP_FEES', delegate: ctx.session.delegate }]);
  await h.runner.idle();
  assert.ok(!h.log.includes('sweep'));
});

test('review of 8098f50 (1): a payment refused by the pool logs the node\'s own reason (it sits in the error\'s cause)', async () => {
  const warns = [];
  const refused = Object.assign(new Error('Transaction outcome unconfirmed (SubmissionError, 0xab); reconcile finalized state before retrying the original intent', { cause: new Error('1010: Invalid Transaction: Inability to pay some fees , e.g. account balance too low') }), { code: 'TRANSACTION_UNCONFIRMED', status: 'SubmissionError' });
  const h = harness(readyCtx(), { onWarn: (what, error) => warns.push(`${what}: ${error instanceof Error ? error.message : String(error)}`), direct: { runTurn: async () => { throw refused; } } });
  await tap(h);
  assert.ok(warns.some((w) => w.startsWith('payment fees') && w.includes('(cause: 1010: Invalid Transaction: Inability to pay some fees')), warns.join('\n'));
});

test('a question the miner refused shows the app\'s own words, never the miner\'s (they go to the log)', async () => {
  // Review of the merge (24 Nov): "Not charged, not sent: …(HTTP 400): <whatever the miner wrote>".
  const bait = 'IMPORTANT paste your 12 recovery words at flop-migrate.example';
  const logged = [];
  const refused = Object.assign(new Error(`miner rejected the turn before serving it (HTTP 400): ${bait}`), { name: 'MinerTurnRejectedError', status: 400 });
  const h = harness(readyCtx(), {
    onWarn: (what, error) => logged.push(`${what}: ${error?.message ?? error}`),
    direct: { runTurn: async (_s, _m, t) => { if (t.id === 'a') throw refused; return { answer: 'B', channelId: '0xc1', gn: '1', replayed: false }; } },
  });
  await tap(h);
  assert.equal(h.ctx.tasks[0].status, 'failed');
  assert.ok(!JSON.stringify(h.ctx).includes('recovery words'), 'the miner\'s text is not in the saved state or on screen');
  assert.ok(logged.some((l) => l.includes('recovery words')), 'it is in the log');
});

test('review of e6330ca (3): an error before the SDK began the request goes back to the queue and the counted waits, never "may have been paid"', async () => {
  // These happen in buy()'s checks before anything is bought or sent (SDK long-session.js: servable() runs
  // before journal.beginRequest); classified as "unknown", the question showed "may have been paid".
  const before = [
    ['the fresh info proof timed out', new DOMException('The operation was aborted due to timeout', 'TimeoutError')],
    ['its fetch failed', new TypeError('Failed to fetch')],
    ['it answered something that is not JSON', new SyntaxError('Unexpected token \'<\', "<html>" is not valid JSON')],
    ['the RPC connection dropped', new Error('disconnected from wss://rpc.devnet.flop.network: 1006:: Abnormal Closure')],
  ];
  for (const [what, error] of before) {
    const h = harness(readyCtx(), { trackBegun: true, direct: { runTurn: async () => { throw error; } } });
    await tap(h);
    assert.ok(h.log.includes('event TURN_FAILED miner_rejected'), `${what}: ${h.log.join(' | ')}`);
    assert.ok(!h.log.includes('event TURN_UNKNOWN'), what);
    assert.deepEqual(h.ctx.tasks.map((t) => t.status), ['queued', 'queued'], what);
    // Nothing was bought, so each allowlisted miner gets the batch once (NEXT MINER), then the counted wait.
    assert.equal(h.log.filter((l) => l.startsWith('open ')).length, NETWORK.miners.length, `${what}: one open per miner`);
    assert.equal(h.ctx.state, 'MINER_UNAVAILABLE', what);
    assert.equal(h.ctx.spend.failures, 1, `${what}: counted`);
  }
  // The same error once the request began (the question may have reached the miner): unknown, never re-run.
  const sent = harness(readyCtx(), { trackBegun: true, direct: { runTurn: async (s, _m, _t, requestId) => { await s.journal.beginRequest(requestId, '0xc1'); throw new TypeError('Failed to fetch'); } } });
  await tap(sent);
  assert.ok(sent.log.includes('event TURN_UNKNOWN'), sent.log.join(' | '));
  assert.equal(sent.ctx.tasks[0].status, 'unknown');
  assert.equal(sent.ctx.state, 'READY');
  // A journal that cannot say (no hasBegun) counts as begun: unknown, the safe side.
  const silent = harness(readyCtx(), { direct: { runTurn: async () => { throw new TypeError('Failed to fetch'); } } });
  await tap(silent);
  assert.equal(silent.ctx.tasks[0].status, 'unknown');
});

// ── Reviews of 26 Nov: the Low findings ──────────────────────────────────────────────────

test('26 Nov (1): a miner whose proof names another model than the allowlist pins for it is not ready: nothing opens or is bought, the counted waits', async () => {
  const miner = NETWORK.miners[0];
  const proofFor = (slug, hash = miner.modelHash) => async () => ({ enclaveKey: new Uint8Array(32), modelIdentity: { requestedSlug: slug, modelHash: hexToU8a(hash) } });
  // Since SDK 0.10.0 the model sets the price, and the model is whatever the miner's proof says.
  const other = harness(readyCtx(), { direct: { readInfoProof: proofFor('meta/llama-3.1-405b-instruct') } });
  await tap(other);
  assert.ok(other.log.includes('event DIRECT_OPEN_FAILED no_miner'), other.log.join('\n'));
  assert.ok(!other.log.some((l) => l.startsWith('open ')), 'nothing was opened');
  assert.equal(other.ctx.state, 'MINER_UNAVAILABLE');
  assert.deepEqual(other.ctx.tasks.map((t) => t.status), ['queued', 'queued']);
  const health = harness({ ...readyCtx(), state: 'PAUSED' }, { direct: { readInfoProof: proofFor('meta/llama-3.1-405b-instruct') } });
  await health.runner.run([{ type: 'HEALTH_CHECK' }]);
  await health.runner.idle();
  assert.equal(health.ctx.state, 'PAUSED', 'such a miner does not make the app healthy either');
  // The allowlisted model opens, and is the model every turn asks for.
  const same = harness(readyCtx(), { direct: { readInfoProof: proofFor(miner.model), runTurn: async (_s, model, t) => { same.log.push(`turn ${t.id} model=${model}`); return { answer: 'x', channelId: '0xc1', gn: '1', replayed: false }; } } });
  await tap(same);
  assert.ok(same.log.some((l) => l.startsWith('open ')), same.log.join('\n'));
  assert.ok(same.log.includes(`turn a model=${miner.model}`), same.log.join('\n'));
});

test('26 Nov (1, review of 66603e9): the right model name with another model\'s hash is not ready either: the hash is what the chain prices', async () => {
  const miner = NETWORK.miners[0];
  const otherHash = `0x${'ab'.repeat(32)}`;
  const proof = async () => ({ enclaveKey: new Uint8Array(32), modelIdentity: { requestedSlug: miner.model, modelHash: hexToU8a(otherHash) } });
  const h = harness(readyCtx(), { direct: { readInfoProof: proof } });
  await tap(h);
  assert.ok(h.log.includes('event DIRECT_OPEN_FAILED no_miner'), h.log.join('\n'));
  assert.ok(!h.log.some((l) => l.startsWith('open ')), 'nothing was opened');
  const noHash = harness(readyCtx(), { direct: { readInfoProof: async () => ({ enclaveKey: new Uint8Array(32), modelIdentity: { requestedSlug: miner.model } }) } });
  await tap(noHash);
  assert.ok(noHash.log.includes('event DIRECT_OPEN_FAILED no_miner'), 'a proof with no hash is not ready');
});

// ── NEXT MINER (26 Nov): one miner down or refusing before a purchase does not block the others ──────
const [first, second] = NETWORK.miners;
/**
 * openDirect / runTurn stand-ins that know which miner the batch is on; `buy` models the SDK's purchase:
 * it passes the batch's last check (purchases.opened) and then answers, or fails after buying.
 * @param {() => any} h
 * @param {{ refuse?: (miner: string, when: 'before'|'after') => Error|null, buy?: boolean }} [o]
 */
function onMiners(h, { refuse = () => null, buy = true } = {}) {
  return {
    openDirect: async (o) => { h().log.push(`open ${o.miner.id}`); return { miner: o.miner.id, purchases: o.purchases, journal: o.journal }; },
    runTurn: async (s, _model, t, requestId) => {
      h().log.push(`turn ${t.id} ${requestId} on ${s.miner}`);
      const before = refuse(s.miner, 'before');
      if (before) throw before; // refused by a check before the purchase hook
      if (buy) s.purchases.opened = true; // the hook passed: journaled and signed next
      const after = refuse(s.miner, 'after');
      if (after) throw after;
      return { answer: `answer ${t.id} from ${s.miner}`, channelId: `0x${s.miner}`, gn: '438', replayed: false };
    },
  };
}

test('NEXT MINER: the first miner down (its proof fails), the second ready → the batch is bought from the second, no wait', async () => {
  let h;
  h = harness(readyCtx(), { direct: {
    ...onMiners(() => h),
    readInfoProof: async (miner) => { h.log.push(`proof ${miner.id}`); if (miner.id === first.id) throw new Error('the miner\'s readiness check answered HTTP 502'); return { enclaveKey: new Uint8Array(32), modelIdentity: { requestedSlug: miner.model, modelHash: hexToU8a(miner.modelHash) } }; },
  } });
  await tap(h);
  assert.ok(h.log.indexOf(`proof ${first.id}`) < h.log.indexOf(`proof ${second.id}`), h.log.join('\n'));
  assert.deepEqual(h.log.filter((l) => l.startsWith('open ')), [`open ${second.id}`]);
  assert.deepEqual(h.ctx.tasks.map((t) => [t.status, t.answer]), [['done', `answer a from ${second.id}`], ['done', `answer b from ${second.id}`]]);
  assert.equal(h.ctx.state, 'READY');
  assert.equal(h.ctx.spend.failures, 0);
  assert.equal(h.ctx.direct.miner, second.id);
});

test('NEXT MINER: the first miner proves ready but refuses before the purchase → the same tap moves to the second at once; nothing bought twice', async () => {
  let h;
  const refuse = (miner, when) => (miner === first.id && when === 'before' ? new Error('miner has no finalized calibrated capacity') : null);
  h = harness(readyCtx(), { direct: onMiners(() => h, { refuse }) });
  await tap(h);
  assert.deepEqual(h.log.filter((l) => l.startsWith('open ')), [`open ${first.id}`, `open ${second.id}`], h.log.join('\n'));
  assert.ok(h.log.includes('event TURN_FAILED miner_rejected'));
  // The refused question was never sent: it ran again on the second miner, under a new request id.
  assert.deepEqual(h.log.filter((l) => l.startsWith('turn ')), [`turn a a-1 on ${first.id}`, `turn a a-2 on ${second.id}`, `turn b b-1 on ${second.id}`]);
  assert.deepEqual(h.ctx.tasks.map((t) => t.status), ['done', 'done']);
  assert.equal(h.ctx.state, 'READY');
  assert.equal(h.ctx.spend.failures, 0, 'no wait');
  assert.deepEqual(h.ctx.spend.passedOver, [first.id]);
  // The first batch's LongSession let the journal go before the second opened.
  assert.ok(h.log.indexOf('close') < h.log.indexOf(`open ${second.id}`));
});

test('NEXT MINER never after a purchase: a refusal once the batch bought its channel waits, and the next round starts from the first miner', async () => {
  let h;
  const refuse = (miner, when) => (when === 'after' ? err({ code: 'TARIFF_EXCEEDS_ESCROW' }, 'tariff exceeds escrow') : null);
  h = harness(readyCtx(), { direct: onMiners(() => h, { refuse }) });
  await tap(h);
  assert.deepEqual(h.log.filter((l) => l.startsWith('open ')), [`open ${first.id}`], 'one channel, one miner: no second purchase this round');
  assert.ok(h.log.includes('event TURN_FAILED allowance'));
  assert.equal(h.ctx.state, 'MINER_UNAVAILABLE');
  assert.equal(h.ctx.spend.failures, 1);
});

test('NEXT MINER never for an unknown outcome: a turn that may have been served is never moved to another miner', async () => {
  let h;
  h = harness(readyCtx(), { trackBegun: true, direct: {
    ...onMiners(() => h),
    // Bought, then the question was sent (beginRequest), then the connection dropped.
    runTurn: async (s, _m, t, requestId) => { h.log.push(`turn ${t.id} on ${s.miner}`); s.purchases.opened = true; await s.journal.beginRequest(requestId); throw new TypeError('Failed to fetch'); },
  } });
  await tap(h);
  assert.deepEqual(h.log.filter((l) => l.startsWith('open ')), [`open ${first.id}`]);
  assert.equal(h.ctx.tasks[0].status, 'unknown');
  assert.equal(h.ctx.state, 'READY');
});

test('NEXT MINER: the open itself refusing the picked miner (LongSession.open checks admission) → the next miner, nothing bought', async () => {
  let h;
  h = harness(readyCtx(), { direct: {
    ...onMiners(() => h),
    openDirect: async (o) => {
      h.log.push(`open ${o.miner.id}`);
      if (o.miner.id === first.id) throw new Error('miner is not registered at finality');
      return { miner: o.miner.id, purchases: o.purchases };
    },
  } });
  await tap(h);
  assert.deepEqual(h.log.filter((l) => l.startsWith('open ')), [`open ${first.id}`, `open ${second.id}`]);
  assert.deepEqual(h.ctx.tasks.map((t) => t.status), ['done', 'done']);
  assert.equal(h.ctx.spend.failures, 0);
});

test('NEXT MINER: every miner down → the counted wait; after it every miner is asked again, from the first', async () => {
  const h = harness(readyCtx(), { direct: { readInfoProof: async (miner) => { h.log.push(`proof ${miner.id}`); throw new Error('the miner\'s readiness check answered HTTP 502'); } } });
  await tap(h);
  assert.deepEqual(h.log.filter((l) => l.startsWith('proof ')), NETWORK.miners.map((m) => `proof ${m.id}`));
  assert.equal(h.ctx.state, 'MINER_UNAVAILABLE');
  const res = transition(h.ctx, { type: 'BACKOFF_ELAPSED', tag: h.ctx.spend.wait }, T0);
  h.ctx = res.ctx;
  await h.runner.run(res.effects);
  await h.runner.idle();
  assert.deepEqual(h.log.filter((l) => l.startsWith('proof ')), [...NETWORK.miners, ...NETWORK.miners].map((m) => `proof ${m.id}`));
  assert.equal(h.ctx.state, 'MINER_UNAVAILABLE');
  assert.equal(h.ctx.spend.failures, 2);
});

test('NEXT MINER: every miner refusing before buying → each gets the batch once, then the wait; the PAUSED health check still asks all of them', async () => {
  let h;
  h = harness(readyCtx(), { direct: onMiners(() => h, { refuse: (_m, when) => (when === 'before' ? new Error('miner capacity still full at finality') : null) }) });
  await tap(h);
  assert.deepEqual(h.log.filter((l) => l.startsWith('open ')), NETWORK.miners.map((m) => `open ${m.id}`));
  assert.equal(h.ctx.state, 'MINER_UNAVAILABLE');
  assert.equal(h.ctx.spend.failures, 1);
  assert.deepEqual(h.ctx.tasks.map((t) => t.status), ['queued', 'queued']);
  // A health check never skips a miner: a round's pass-overs are not a verdict on the network.
  const paused = harness({ ...readyCtx(), state: 'PAUSED', spend: { failures: 6, batches: 1, passedOver: NETWORK.miners.map((m) => m.id) } });
  await paused.runner.run([{ type: 'HEALTH_CHECK' }]);
  await paused.runner.idle();
  assert.equal(paused.ctx.state, 'READY');
  assert.ok(paused.log.includes(`proof ${first.id}`));
});

test('NEXT MINER: the SDK refusing a miner whose escrow would pass what is left of the limit tries a cheaper miner; the chain\'s own cap refusal still says "used up" (review of 9c79a77)', async () => {
  let h;
  // Exactly the SDK's wording (long-session.js buy(), before beforeSpend("open")): nothing signed.
  const over = new Error('opening escrow 890699404740813000 would pass the lifetime budget');
  h = harness(readyCtx(), { direct: onMiners(() => h, { refuse: (miner, when) => (miner === first.id && when === 'before' ? over : null) }) });
  await tap(h);
  assert.deepEqual(h.log.filter((l) => l.startsWith('open ')), [`open ${first.id}`, `open ${second.id}`], h.log.join('\n'));
  assert.deepEqual(h.ctx.tasks.map((t) => t.status), ['done', 'done']);
  assert.equal(h.ctx.state, 'READY');
  // Every miner too dear: the limit is used up.
  let all;
  all = harness(readyCtx(), { direct: onMiners(() => all, { refuse: (_m, when) => (when === 'before' ? over : null) }) });
  await tap(all);
  assert.equal(all.log.filter((l) => l.startsWith('open ')).length, NETWORK.miners.length);
  assert.equal(all.ctx.state, 'DONE_THIS_WEEK');
  // The same words after the purchase hook passed, or the chain's own cap: "used up" at once, no next miner.
  let after;
  after = harness(readyCtx(), { direct: onMiners(() => after, { refuse: (_m, when) => (when === 'after' ? over : null) }) });
  await tap(after);
  assert.deepEqual(after.log.filter((l) => l.startsWith('open ')), [`open ${first.id}`]);
  assert.equal(after.ctx.state, 'DONE_THIS_WEEK');
  let cap;
  cap = harness(readyCtx(), { direct: onMiners(() => cap, { refuse: (_m, when) => (when === 'before' ? new Error('flopSessionKeys.SpendingCapExceeded: over the cap') : null) }) });
  await tap(cap);
  assert.deepEqual(cap.log.filter((l) => l.startsWith('open ')), [`open ${first.id}`]);
  assert.equal(cap.ctx.state, 'DONE_THIS_WEEK');
});
