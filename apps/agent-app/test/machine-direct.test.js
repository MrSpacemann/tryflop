// The v1.1 edges of the SPEC.md diagram: fee money for the session key, paying a miner directly
// (OPENING → SPENDING → SETTLING), CHAIN_PENDING, NEEDS_FEES, refunds, and the reload rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STATES, initialContext, resume, transition } from '../src/machine.js';
import { APP, DIRECT, MAX_BATCH_SECONDS, NETWORK } from '../src/config.js';
import { PLANCK_PER_FLOP } from '../src/units.js';

const FLOP = PLANCK_PER_FLOP;
const T0 = Date.UTC(2026, 10, 24, 12, 0, 0); // fixed clock, never Date.now()
const wallet = { address: '5FakeOwnerAddressForTests', keystore: { encoded: 'x' } };
const key1 = { delegate: '5DelegateOne', seed: '0x01' };

function run(ctx, events, now = T0) {
  let all = [];
  let res = { ctx, effects: [] };
  for (const event of events) {
    res = transition(res.ctx, event, now);
    all = all.concat(res.effects);
  }
  return { ...res, all };
}
const types = (effects) => effects.map((e) => e.type);
const task = (id, status = 'queued') => ({ id, kind: 'ask', title: id, prompt: `prompt ${id}`, status, attempts: 0, createdAt: T0 });
const session = (extra = {}) => ({ delegate: key1.delegate, seed: key1.seed, status: 'active', capPlanck: String(10n * FLOP), perTxPlanck: String(5n * FLOP), dailyPlanck: String(10n * FLOP), submittedAt: T0, ...extra });
const feeDone = { status: 'done', amountPlanck: String(DIRECT.feeFloatPlanck), at: T0 };
const at = (state, extra = {}) => ({ ...initialContext(), wallet, state, balance: { planck: String(20n * FLOP), at: T0 }, ...extra });
const ready = (extra = {}) => at('READY', { session: session({ fee: feeDone }), tasks: [task('a'), task('b')], ...extra });
const opened = (extra = {}) => run(ready(extra), [{ type: 'USE_MY_FLOP' }, { type: 'DIRECT_OPENED', delegate: key1.delegate, miner: 'ecamli' }]).ctx;
/** A batch whose queue emptied holds its channel open; this lets the hold run out, so the batch settles. */
const settleHeld = (ctx) => {
  assert.equal(ctx.state, 'SPENDING');
  assert.notEqual(ctx.direct.holdUntil, null);
  return transition(ctx, { type: 'HOLD_ENDED', tag: ctx.direct.batchStartedAt }, ctx.direct.holdUntil).ctx;
};

test('the machine knows the 22 states of the v1.1 diagram', () => {
  assert.deepEqual([...STATES].sort(), [
    'AGENTS', 'BACKUP', 'CHAIN_PENDING', 'CLAIM_FAUCET', 'CREATE_WALLET', 'DONE_THIS_WEEK', 'FAUCET_REFUSED',
    'FAUCET_UNAVAILABLE', 'FAUCET_UNCONFIRMED', 'FUNDED', 'GRANT_SESSION', 'LANDING', 'MINER_UNAVAILABLE', 'NEEDS_FEES',
    'OPENING', 'PAUSED', 'READY', 'RESTORE_WALLET', 'SETTLING', 'SPENDING', 'VERIFY_HUMAN', 'WAIT_FOR_BALANCE',
  ]);
});

// ── GRANT_SESSION step 2: fee money for the session key ───────────────────────────────────
test('the session cap leaves 1 FLOP for fees and the fee money for the session key', () => {
  const funded = at('GRANT_SESSION', { balance: { planck: String(25n * FLOP), at: T0 } });
  const max = 25n * FLOP - APP.feeReservePlanck - DIRECT.feeFloatPlanck;
  assert.equal(run(funded, [{ type: 'SIGN_SESSION', capPlanck: String(max + 1n), newKey: key1 }]).ctx.error.code, 'CAP_TOO_HIGH');
  assert.equal(run(funded, [{ type: 'SIGN_SESSION', capPlanck: String(max), newKey: key1 }]).ctx.session.status, 'submitted');
});

test('the session cap is at least what one batch can reserve, so a tap can never be "limit used up" from the start', () => {
  const funded = at('GRANT_SESSION', { balance: { planck: String(25n * FLOP), at: T0 } });
  assert.equal(run(funded, [{ type: 'SIGN_SESSION', capPlanck: String(DIRECT.maxChannelPlanck - 1n), newKey: key1 }]).ctx.error.code, 'CAP_TOO_LOW');
  assert.equal(run(funded, [{ type: 'SIGN_SESSION', capPlanck: String(DIRECT.maxChannelPlanck), newKey: key1 }]).ctx.session.status, 'submitted');
});

test('session ok → the fee money is prepared next (the key is still unlocked)', () => {
  const signing = run(at('GRANT_SESSION'), [{ type: 'SIGN_SESSION', capPlanck: String(10n * FLOP), newKey: key1 }]).ctx;
  const ok = run(signing, [{ type: 'SESSION_RESULT', delegate: key1.delegate, outcome: 'ok', txHash: '0x1', expiresAtBlock: 9 }]);
  assert.equal(ok.ctx.state, 'GRANT_SESSION');
  assert.equal(ok.ctx.session.status, 'active');
  assert.deepEqual(types(ok.effects), ['PERSIST', 'PREPARE_FEES', 'REGISTER_STATS', 'READ_BALANCE']);
  assert.ok(!types(ok.effects).includes('LOCK_KEY'));
});

test('the signed fee transfer is saved BEFORE it is sent', () => {
  const s = at('GRANT_SESSION', { session: session() });
  const r = run(s, [{ type: 'FEE_PREPARED', delegate: key1.delegate, txHash: '0xfee', eraBirth: 100, eraPeriod: 64 }]);
  assert.deepEqual(types(r.effects), ['PERSIST', 'SEND_FEES']);
  assert.equal(r.effects[1].txHash, '0xfee');
  assert.deepEqual({ status: r.ctx.session.fee.status, txHash: r.ctx.session.fee.txHash, eraBirth: r.ctx.session.fee.eraBirth, eraPeriod: r.ctx.session.fee.eraPeriod },
    { status: 'sent', txHash: '0xfee', eraBirth: 100, eraPeriod: 64 });
});

test('fee money landed → READY, and the key is locked', () => {
  const sent = run(at('GRANT_SESSION', { session: session() }), [{ type: 'FEE_PREPARED', delegate: key1.delegate, txHash: '0xfee', eraBirth: 100, eraPeriod: 64 }]).ctx;
  const r = run(sent, [{ type: 'FEE_RESULT', delegate: key1.delegate, outcome: 'ok' }]);
  assert.equal(r.ctx.state, 'READY');
  assert.equal(r.ctx.session.fee.status, 'done');
  assert.deepEqual(types(r.effects), ['PERSIST', 'LOCK_KEY']);
});

test('the key already held enough fee money → READY without a transfer', () => {
  const r = run(at('GRANT_SESSION', { session: session() }), [{ type: 'FEE_RESULT', delegate: key1.delegate, outcome: 'ok', skipped: true }]);
  assert.equal(r.ctx.state, 'READY');
  assert.equal(r.ctx.session.fee.status, 'done');
});

test('a definite fee failure stays in GRANT_SESSION; signing again prepares a new transfer', () => {
  const r = run(at('GRANT_SESSION', { session: session() }), [{ type: 'FEE_RESULT', delegate: key1.delegate, outcome: 'failed', message: 'The wallet locked before signing.' }]);
  assert.equal(r.ctx.state, 'GRANT_SESSION');
  assert.equal(r.ctx.session.fee.status, 'none');
  assert.equal(r.ctx.error.code, 'FEE_FAILED');
  assert.deepEqual(types(run(r.ctx, [{ type: 'SIGN_SESSION', capPlanck: String(10n * FLOP), newKey: key1 }]).effects), ['PREPARE_FEES']);
});

test('an unknown fee outcome is never signed again until the chain settles it', () => {
  const sent = run(at('GRANT_SESSION', { session: session() }), [{ type: 'FEE_PREPARED', delegate: key1.delegate, txHash: '0xfee', eraBirth: 100, eraPeriod: 64 }]).ctx;
  const unknown = run(sent, [{ type: 'FEE_RESULT', delegate: key1.delegate, outcome: 'unknown', message: 'socket closed' }]);
  assert.equal(unknown.ctx.session.fee.status, 'unknown');
  assert.deepEqual(types(unknown.effects), ['PERSIST', 'RECONCILE_FEES']);
  // Tapping "Sign and finish" again only reconciles.
  assert.deepEqual(types(run(unknown.ctx, [{ type: 'SIGN_SESSION', capPlanck: String(10n * FLOP), newKey: key1 }]).effects), ['RECONCILE_FEES']);
  // The money arrived → done.
  const arrived = run(unknown.ctx, [{ type: 'FEE_RECONCILED', delegate: key1.delegate, balancePlanck: String(DIRECT.feeFloatPlanck), eraPassed: false }]);
  assert.equal(arrived.ctx.state, 'READY');
  assert.equal(arrived.ctx.session.fee.status, 'done');
  // Not yet, era still open → look again later, never sign.
  const wait = run(unknown.ctx, [{ type: 'FEE_RECONCILED', delegate: key1.delegate, balancePlanck: '0', eraPassed: false }]);
  assert.equal(wait.ctx.session.fee.status, 'unknown');
  assert.deepEqual(types(wait.effects), ['PERSIST', 'SCHEDULE']);
  assert.equal(wait.effects[1].event.type, 'FEE_RECHECK');
  assert.deepEqual(types(run(wait.ctx, [{ type: 'FEE_RECHECK' }]).effects), ['RECONCILE_FEES']);
  // The era passed with no money → it can never land: signing again is allowed.
  const dead = run(unknown.ctx, [{ type: 'FEE_RECONCILED', delegate: key1.delegate, balancePlanck: '0', eraPassed: true }]);
  assert.equal(dead.ctx.session.fee.status, 'none');
  assert.equal(dead.ctx.error.code, 'FEE_NOT_SENT');
  assert.deepEqual(types(run(dead.ctx, [{ type: 'SIGN_SESSION', capPlanck: String(10n * FLOP), newKey: key1 }]).effects), ['PREPARE_FEES']);
});

test('fee results for another session key are ignored', () => {
  const s = at('GRANT_SESSION', { session: session() });
  for (const e of [
    { type: 'FEE_PREPARED', delegate: '5Other', txHash: '0x9', eraBirth: 1, eraPeriod: 64 },
    { type: 'FEE_RESULT', delegate: '5Other', outcome: 'ok' },
    { type: 'FEE_RECONCILED', delegate: '5Other', balancePlanck: '1', eraPassed: true },
  ]) assert.equal(run(s, [e]).ctx, s, e.type);
});

// ── READY → OPENING → SPENDING → SETTLING ──────────────────────────────────────────────────
test('"Use my FLOP" opens a direct session; the same tap twice opens one', () => {
  const r = run(ready(), [{ type: 'USE_MY_FLOP' }, { type: 'USE_MY_FLOP' }]);
  assert.equal(r.ctx.state, 'OPENING');
  assert.deepEqual(types(r.all), ['PERSIST', 'OPEN_DIRECT']);
});

test('"Use my FLOP" with an empty queue, during a revoke, or without fee money does nothing', () => {
  assert.equal(run(ready({ tasks: [] }), [{ type: 'USE_MY_FLOP' }]).ctx.state, 'READY');
  assert.equal(run(ready({ revoking: true }), [{ type: 'USE_MY_FLOP' }]).ctx.state, 'READY');
  const noFee = run(ready({ session: session() }), [{ type: 'USE_MY_FLOP' }]);
  assert.equal(noFee.ctx.state, 'GRANT_SESSION');
  assert.equal(noFee.ctx.error.code, 'FEE_MISSING');
});

test('opened → the first task runs as a turn with a request id', () => {
  const r = run(ready(), [{ type: 'USE_MY_FLOP' }, { type: 'DIRECT_OPENED', delegate: key1.delegate, miner: 'ecamli' }]);
  assert.equal(r.ctx.state, 'SPENDING');
  assert.equal(r.ctx.direct.miner, 'ecamli');
  const last = r.effects.at(-1);
  assert.equal(last.type, 'RUN_TURN');
  assert.equal(last.taskId, 'a');
  assert.equal(last.requestId, 'a-1');
  assert.equal(r.ctx.tasks[0].status, 'running');
});

test('answered → next turn; the last answer holds the channel, and the hold\'s end → SETTLING, which closes it', () => {
  const a = run(opened(), [{ type: 'TURN_DONE', delegate: key1.delegate, taskId: 'a', answer: 'A', channelId: '0xc1', gn: '145' }]);
  assert.equal(a.ctx.tasks[0].status, 'done');
  assert.equal(a.ctx.tasks[0].channelId, '0xc1');
  assert.equal(a.effects.at(-1).type, 'RUN_TURN');
  const b = run(a.ctx, [{ type: 'TURN_DONE', delegate: key1.delegate, taskId: 'b', answer: 'B', channelId: '0xc1', gn: '90' }]);
  assert.equal(b.ctx.state, 'SPENDING');
  assert.ok(!types(b.effects).includes('CLOSE_DIRECT'));
  const end = run(b.ctx, [{ type: 'HOLD_ENDED', tag: T0 }], b.ctx.direct.holdUntil);
  assert.equal(end.ctx.state, 'SETTLING');
  assert.deepEqual(types(end.effects), ['PERSIST', 'CLOSE_DIRECT']);
});

test('an answer keeps the finish reason its signed receipt names (\'length\' = cut off at max_tokens); odd values are dropped', () => {
  const cut = run(opened(), [{ type: 'TURN_DONE', delegate: key1.delegate, taskId: 'a', answer: 'A', channelId: '0xc1', gn: '145', finishReason: 'length' }]);
  assert.equal(cut.ctx.tasks[0].finishReason, 'length');
  const plain = run(opened(), [{ type: 'TURN_DONE', delegate: key1.delegate, taskId: 'a', answer: 'A', channelId: '0xc1', gn: '145' }]);
  assert.ok(!('finishReason' in plain.ctx.tasks[0]), 'no reason given: no field');
  const odd = run(opened(), [{ type: 'TURN_DONE', delegate: key1.delegate, taskId: 'a', answer: 'A', channelId: '0xc1', gn: '145', finishReason: '<b>stop</b>' }]);
  assert.ok(!('finishReason' in odd.ctx.tasks[0]), 'a reason that is not a plain word is not kept');
});

// A follow-up and the channel it rides (26 Nov 2026): a channel costs the same for one
// answer or several, so after the last answer the batch HOLDS its channel open until 330 s after it opened,
// and a task added meanwhile runs at once in it instead of buying a new one.
const HOLD_END = T0 + MAX_BATCH_SECONDS * 1000;
const answered = (id) => ({ type: 'TURN_DONE', delegate: key1.delegate, taskId: id, answer: id.toUpperCase(), channelId: '0xc1', gn: '1' });
const held = () => run(opened({ tasks: [task('a')] }), [answered('a')], T0 + 40_000).ctx;

test('a follow-up typed while a turn runs rides the same channel', () => {
  const added = run(opened({ tasks: [task('a')] }), [{ type: 'ADD_TASK', task: task('f') }]).ctx;
  const a = run(added, [answered('a')], T0 + 40_000);
  assert.equal(a.ctx.state, 'SPENDING');
  assert.equal(a.effects.at(-1).type, 'RUN_TURN');
  assert.equal(a.effects.at(-1).taskId, 'f');
  assert.ok(!types(a.effects).includes('OPEN_DIRECT'));
});

test('the last answer holds the channel open until 330 s after the batch opened, and closes nothing', () => {
  const r = run(opened({ tasks: [task('a')] }), [answered('a')], T0 + 40_000);
  assert.equal(r.ctx.state, 'SPENDING');
  assert.equal(r.ctx.direct.holdUntil, HOLD_END);
  assert.ok(!types(r.effects).includes('CLOSE_DIRECT'));
  const timer = r.effects.find((e) => e.type === 'SCHEDULE');
  assert.equal(timer.at, HOLD_END);
  assert.deepEqual(timer.event, { type: 'HOLD_ENDED', tag: T0 });
});

test('a task added while held runs at once in the same channel, and the hold starts again after it', () => {
  const r = run(held(), [{ type: 'ADD_TASK', task: task('f') }], T0 + 60_000);
  assert.equal(r.ctx.state, 'SPENDING');
  assert.equal(r.ctx.direct.holdUntil, null);
  assert.equal(r.effects.at(-1).type, 'RUN_TURN');
  assert.equal(r.effects.at(-1).taskId, 'f');
  assert.ok(!types(r.effects).includes('OPEN_DIRECT'));
  // The same tap twice: the second task waits for the first, still in this channel.
  const twice = run(r.ctx, [{ type: 'ADD_TASK', task: task('g') }], T0 + 61_000);
  assert.ok(!types(twice.effects).includes('RUN_TURN'));
  assert.equal(twice.ctx.tasks.find((t) => t.id === 'g').status, 'queued');
  const again = run(twice.ctx, [answered('f')], T0 + 90_000);
  assert.equal(again.effects.at(-1).taskId, 'g');
  const last = run(again.ctx, [answered('g')], T0 + 120_000);
  assert.equal(last.ctx.direct.holdUntil, HOLD_END);
});

test('the hold\'s end settles; a stale or early timer, or one while a turn runs, does nothing', () => {
  const end = run(held(), [{ type: 'HOLD_ENDED', tag: T0 }], HOLD_END);
  assert.equal(end.ctx.state, 'SETTLING');
  assert.deepEqual(types(end.effects), ['PERSIST', 'CLOSE_DIRECT']);
  assert.equal(end.ctx.direct.after, 'READY');
  assert.equal(run(held(), [{ type: 'HOLD_ENDED', tag: T0 - 1 }], HOLD_END).ctx.state, 'SPENDING');
  const busy = run(held(), [{ type: 'ADD_TASK', task: task('f') }], T0 + 60_000).ctx;
  const fired = run(busy, [{ type: 'HOLD_ENDED', tag: T0 }], HOLD_END);
  assert.equal(fired.ctx.state, 'SPENDING');
  assert.deepEqual(fired.effects, []);
});

// The hold's timer can fire late (a laptop asleep pauses browser timers): a task added once the hold's time
// is up must not run, or its turn would find the batch out of time and open a new channel by itself.
test('a task added after the hold\'s time is up, before its late timer fires, waits for a tap: no new channel', () => {
  const r = run(held(), [{ type: 'ADD_TASK', task: task('f') }], HOLD_END + 2_400_000);
  assert.equal(r.ctx.state, 'SETTLING');
  assert.equal(r.ctx.direct.after, 'READY');
  assert.equal(r.ctx.direct.continue, false);
  assert.ok(!types(r.effects).includes('RUN_TURN'));
  const settled = run(r.ctx, [{ type: 'SETTLED', delegate: key1.delegate, closed: ['0xc1'], orphaned: [], unresolved: [] }], HOLD_END + 2_500_000);
  assert.equal(settled.ctx.state, 'READY');
  assert.equal(settled.ctx.tasks.find((t) => t.id === 'f').status, 'queued');
  assert.ok(!types(settled.effects).includes('OPEN_DIRECT'));
});

// The hold is for a batch that has answered: a batch whose queue is empty the moment its payment opens (the
// task removed while opening) closes at once, as before, instead of sitting in OPENING with a timer nothing hears.
test('a payment that opens with nothing queued settles at once: no hold while opening', () => {
  const opening = run(ready({ tasks: [task('a')] }), [{ type: 'USE_MY_FLOP' }, { type: 'REMOVE_TASK', taskId: 'a' }]).ctx;
  assert.equal(opening.state, 'OPENING');
  const r = run(opening, [{ type: 'DIRECT_OPENED', delegate: key1.delegate, miner: 'ecamli' }], T0 + 5_000);
  assert.equal(r.ctx.state, 'SETTLING');
  assert.ok(types(r.effects).includes('CLOSE_DIRECT'));
  assert.equal(r.ctx.direct.holdUntil, null);
});

test('"Finish now" while held settles at once', () => {
  const r = run(held(), [{ type: 'STOP' }], T0 + 50_000);
  assert.equal(r.ctx.state, 'SETTLING');
  assert.ok(types(r.effects).includes('CLOSE_DIRECT'));
});

test('no hold after "Stop", at 330 s or at the turn limit: the last answer settles', () => {
  const stopping = run(opened({ tasks: [task('a')] }), [{ type: 'STOP' }, answered('a')], T0 + 40_000);
  assert.equal(stopping.ctx.state, 'SETTLING');
  const late = run(opened({ tasks: [task('a')] }), [answered('a')], HOLD_END);
  assert.equal(late.ctx.state, 'SETTLING');
  const full = opened({ tasks: [task('a')] });
  full.direct.turns = DIRECT.maxTurns - 1;
  assert.equal(run(full, [answered('a')], T0 + 40_000).ctx.state, 'SETTLING');
});

test('a reload while held reconciles from the chain, as any reload mid-batch', () => {
  const r = resume(held(), T0 + 100_000);
  assert.equal(r.ctx.state, 'CHAIN_PENDING');
  assert.ok(types(r.effects).includes('RECOVER_JOURNAL'));
});

test('a follow-up typed while settling waits for the settle, then needs a tap and a new channel', () => {
  const settling = run(held(), [{ type: 'STOP' }], T0 + 50_000).ctx;
  assert.equal(settling.state, 'SETTLING');
  const added = run(settling, [{ type: 'ADD_TASK', task: task('f') }], T0 + 60_000);
  assert.equal(added.ctx.state, 'SETTLING');
  assert.deepEqual(types(added.effects), ['PERSIST']);
  const settled = run(added.ctx, [{ type: 'SETTLED', delegate: key1.delegate, closed: ['0xc1'], orphaned: [], unresolved: [] }], T0 + 400_000);
  assert.equal(settled.ctx.state, 'READY');
  assert.equal(settled.ctx.tasks.find((t) => t.id === 'f').status, 'queued');
  assert.ok(!types(settled.effects).includes('OPEN_DIRECT'), 'no batch opens by itself');
  const tap = run(settled.ctx, [{ type: 'USE_MY_FLOP' }], T0 + 400_000);
  assert.equal(tap.ctx.state, 'OPENING');
  assert.ok(types(tap.effects).includes('OPEN_DIRECT'), 'the tap buys a new channel');
});

test('settled → READY with the settled channels; an orphan schedules its refund', () => {
  const settling = settleHeld(run(opened({ tasks: [task('a')] }), [{ type: 'TURN_DONE', delegate: key1.delegate, taskId: 'a', answer: 'A', channelId: '0xc1', gn: '1' }]).ctx);
  const ok = run(settling, [{ type: 'SETTLED', delegate: key1.delegate, closed: ['0xc1'], orphaned: [], unresolved: [] }]);
  assert.equal(ok.ctx.state, 'READY');
  assert.deepEqual(ok.ctx.direct.lastSettle.channels, ['0xc1']);
  const orphan = run(settling, [{ type: 'SETTLED', delegate: key1.delegate, closed: [], orphaned: [{ channel: '0xc1', endsAt: T0 + 600_000 }], unresolved: [] }]);
  assert.equal(orphan.ctx.state, 'READY');
  assert.equal(orphan.ctx.notice, 'CHANNEL_NOT_SETTLED');
  const sched = orphan.effects.find((e) => e.type === 'SCHEDULE');
  assert.equal(sched.at, T0 + 660_000);
  assert.equal(sched.event.type, 'REFUND_TICK');
  const unresolved = run(settling, [{ type: 'SETTLED', delegate: key1.delegate, closed: [], orphaned: [], unresolved: ['0xtx'] }]);
  assert.equal(unresolved.ctx.state, 'CHAIN_PENDING');
  assert.ok(types(unresolved.effects).includes('RECOVER_JOURNAL'));
});

test('"settled" lists only channels this batch answered in: never one the journal closed as never opened, nor an earlier batch\'s', () => {
  // The SDK's close report lists every closed channel in the journal (it is never compacted),
  // including a channel whose open was refused before signing ("never opened", live 23 Nov).
  const settling = settleHeld(run(opened({ tasks: [task('a')] }), [{ type: 'TURN_DONE', delegate: key1.delegate, taskId: 'a', answer: 'A', channelId: '0xc2', gn: '1' }], T0 + 10_000).ctx);
  const r = run(settling, [{ type: 'SETTLED', delegate: key1.delegate, closed: ['0xold', '0xnever', '0xc2'], orphaned: [], unresolved: [] }], T0 + 20_000);
  assert.deepEqual(r.ctx.direct.lastSettle.channels, ['0xc2']);
  // A batch that answered nothing settles nothing.
  const none = run(opened({ tasks: [task('a')] }), [{ type: 'SPEND_BLOCKED', delegate: key1.delegate, kind: 'stale_head', message: 'x' }]).ctx;
  assert.deepEqual(run(none, [{ type: 'SETTLED', delegate: key1.delegate, closed: ['0xnever'], orphaned: [], unresolved: [] }]).ctx.direct.lastSettle.channels, []);
});

test('a channel already closed when its refund is asked for is not reported as refunded', () => {
  const r = run(ready(), [{ type: 'REFUNDS_DONE', delegate: key1.delegate, results: [{ channel: '0xc1', outcome: 'closed' }] }]);
  assert.notEqual(r.ctx.notice, 'CHANNEL_REFUNDED');
  assert.ok(!r.effects.some((e) => e.type === 'SCHEDULE'));
});

test('a batch that has run 330 s settles, and with tasks still queued the next batch opens by itself', () => {
  assert.equal(MAX_BATCH_SECONDS, 330);
  const o = opened({ tasks: [task('a'), task('b'), task('c')] });
  const early = run(o, [{ type: 'TURN_DONE', delegate: key1.delegate, taskId: 'a', answer: 'A', channelId: '0xc1', gn: '1' }], T0 + 329_000);
  assert.equal(early.ctx.state, 'SPENDING');
  const late = run(early.ctx, [{ type: 'TURN_DONE', delegate: key1.delegate, taskId: 'b', answer: 'B', channelId: '0xc1', gn: '1' }], T0 + 331_000);
  assert.equal(late.ctx.state, 'SETTLING');
  assert.equal(late.ctx.tasks.find((t) => t.id === 'c').status, 'queued');
  const next = run(late.ctx, [{ type: 'SETTLED', delegate: key1.delegate, closed: ['0xc1'], orphaned: [], unresolved: [] }], T0 + 700_000);
  assert.equal(next.ctx.state, 'OPENING');
  assert.deepEqual(types(next.effects), ['PERSIST', 'OPEN_DIRECT', 'READ_BALANCE']); // the balance after every batch (review 24 Nov)
});

test('"Stop" ends the batch for good: settled with tasks queued → READY, no new batch', () => {
  const stopped = run(opened(), [{ type: 'STOP' }, { type: 'TURN_DONE', delegate: key1.delegate, taskId: 'a', answer: 'A', channelId: '0xc1', gn: '1' }]).ctx;
  assert.equal(run(stopped, [{ type: 'SETTLED', delegate: key1.delegate, closed: ['0xc1'], orphaned: [], unresolved: [] }]).ctx.state, 'READY');
});

test('"Stop" holds when the running turn ends in a wait (stale head, miner refusal): READY, no new batch', () => {
  // Automated review, 23 Nov: Stop greyed out as "Stopping…", then a new paid batch a minute later.
  const ends = [
    { type: 'SPEND_BLOCKED', delegate: key1.delegate, kind: 'stale_head', message: "the RPC node's finalized head is 17 s old" },
    { type: 'TURN_FAILED', delegate: key1.delegate, taskId: 'a', kind: 'miner_rejected', message: 'busy' },
    // The channel cannot settle the task (security audit, 24 Nov): the same wait path, so Stop holds too.
    { type: 'TURN_FAILED', delegate: key1.delegate, taskId: 'a', kind: 'allowance', message: 'tariff exceeds escrow' },
  ];
  for (const end of ends) {
    const stopped = run(opened(), [{ type: 'STOP' }, end]).ctx;
    const settled = run(stopped, [{ type: 'SETTLED', delegate: key1.delegate, closed: [], orphaned: [], unresolved: [] }]);
    assert.equal(settled.ctx.state, 'READY', end.type);
    assert.ok(!settled.effects.some((e) => e.type === 'SCHEDULE'), `${end.type}: no wait scheduled`);
    assert.equal(settled.ctx.tasks[0].status, 'queued', end.type);
  }
  // No "we keep checking" on READY: nothing retries after Stop.
  const stale = run(run(opened(), [{ type: 'STOP' }, ends[0]]).ctx, [{ type: 'SETTLED', delegate: key1.delegate, closed: [], orphaned: [], unresolved: [] }]);
  assert.equal(stale.ctx.error, null);
});

test('a refund pass that failed re-arms the refund timer (the 5-minute retries go on)', () => {
  const r = run(ready(), [{ type: 'REFUNDS_FAILED', delegate: key1.delegate }]);
  const tick = r.effects.find((e) => e.type === 'SCHEDULE');
  assert.equal(tick.at, T0 + 5 * 60_000);
  assert.equal(tick.event.tag, r.ctx.spend.refundWait);
  assert.deepEqual(types(run(r.ctx, [tick.event]).effects), ['REFUND_ORPHANS']);
});

test('one refund timer at a time: every result replaces the last timer, and an older tick does nothing', () => {
  const owed = { type: 'REFUNDS_DONE', delegate: key1.delegate, results: [{ channel: '0xc1', outcome: 'not_yet' }] };
  const a = run(ready(), [owed], T0);
  const tickA = a.effects.find((e) => e.type === 'SCHEDULE').event;
  const b = run(a.ctx, [owed], T0 + 30_000); // a CHAIN_PENDING pass 30 s later
  const tickB = b.effects.find((e) => e.type === 'SCHEDULE').event;
  assert.notEqual(tickA.tag, tickB.tag);
  assert.deepEqual(run(b.ctx, [tickA]).effects, [], 'the older timer is ignored');
  assert.deepEqual(types(run(b.ctx, [tickB]).effects), ['REFUND_ORPHANS']);
});

test('"Stop" while a turn runs waits for its result, then settles; the rest stays queued', () => {
  const stopped = run(opened(), [{ type: 'STOP' }]);
  assert.equal(stopped.ctx.state, 'SPENDING');
  const r = run(stopped.ctx, [{ type: 'TURN_DONE', delegate: key1.delegate, taskId: 'a', answer: 'A', channelId: '0xc1', gn: '1' }]);
  assert.equal(r.ctx.state, 'SETTLING');
  assert.equal(r.ctx.tasks.find((t) => t.id === 'b').status, 'queued');
  assert.ok(!types(r.effects).includes('RUN_TURN'));
});

test('a task too large for any channel fails (not charged: nothing bought or sent); the next one runs', () => {
  const r = run(opened(), [{ type: 'TURN_FAILED', delegate: key1.delegate, taskId: 'a', kind: 'too_large', message: 'too_large' }]);
  assert.equal(r.ctx.tasks[0].status, 'failed');
  assert.equal(r.ctx.state, 'SPENDING');
  assert.equal(r.effects.at(-1).taskId, 'b');
});

test('the channel cannot settle the task → the task goes back, the batch settles, then the no-miner wait', () => {
  // Security audit, 24 Nov: "allowance" sends the task back and ends the batch into the counted waits.
  const r = run(opened(), [{ type: 'TURN_FAILED', delegate: key1.delegate, taskId: 'a', kind: 'allowance', message: 'tariff 3 exceeds escrow 2' }]);
  assert.equal(r.ctx.tasks[0].status, 'queued');
  assert.equal(r.ctx.state, 'SETTLING');
  assert.ok(!types(r.effects).includes('RUN_TURN'), 'no next task in this batch');
  const settled = run(r.ctx, [{ type: 'SETTLED', delegate: key1.delegate, closed: [], orphaned: [{ channel: '0xc1', endsAt: T0 + 900_000 }], unresolved: [] }]);
  assert.equal(settled.ctx.state, 'MINER_UNAVAILABLE');
  assert.equal(settled.ctx.notice, 'CHANNEL_NOT_SETTLED');
  assert.ok(settled.effects.some((e) => e.type === 'SCHEDULE' && e.event.type === 'BACKOFF_ELAPSED'));
});

test('repeated "allowance" failures end the batch: one channel per wait, however many tasks are queued', () => {
  const tasks = Array.from({ length: 10 }, (_, i) => task(`t${i}`));
  let ctx = run(ready({ tasks }), [{ type: 'USE_MY_FLOP' }, { type: 'DIRECT_OPENED', delegate: key1.delegate, miner: 'ecamli' }]).ctx;
  let turnsInBatch = 1; // DIRECT_OPENED started the first task
  for (let i = 0; i < 10 && ctx.state === 'SPENDING'; i += 1) {
    const runningTask = ctx.tasks.find((t) => t.status === 'running');
    const r = run(ctx, [{ type: 'TURN_FAILED', delegate: key1.delegate, taskId: runningTask.id, kind: 'allowance', message: 'x' }]);
    ctx = r.ctx;
    turnsInBatch += r.effects.filter((e) => e.type === 'RUN_TURN').length;
  }
  assert.equal(turnsInBatch, 1, 'no further task runs in this batch');
  assert.equal(ctx.state, 'SETTLING');
});

test('an answer between refusals does not start the waits over: 6 channels a tap at most', () => {
  // Security audit, 24 Nov: the waits are counted per tap, whatever happens between them.
  const tasks = Array.from({ length: 12 }, (_, i) => task(`t${i}`));
  let ctx = run(ready({ tasks }), [{ type: 'USE_MY_FLOP' }]).ctx;
  let opens = 1;
  let now = T0;
  for (let guard = 0; guard < 40 && ctx.state === 'OPENING'; guard += 1) {
    ctx = run(ctx, [{ type: 'DIRECT_OPENED', delegate: key1.delegate, miner: 'ecamli' }], now).ctx;
    const answered = ctx.tasks.find((t) => t.status === 'running');
    ctx = run(ctx, [{ type: 'TURN_DONE', delegate: key1.delegate, taskId: answered.id, answer: 'A', channelId: `0xc${opens}`, gn: '1' }], now).ctx;
    const refused = ctx.tasks.find((t) => t.status === 'running');
    if (!refused) break;
    ctx = run(ctx, [{ type: 'TURN_FAILED', delegate: key1.delegate, taskId: refused.id, kind: 'miner_rejected', message: 'busy' }], now).ctx;
    const settled = run(ctx, [{ type: 'SETTLED', delegate: key1.delegate, closed: [`0xc${opens}`], orphaned: [], unresolved: [] }], now);
    ctx = settled.ctx;
    const wait = settled.effects.find((e) => e.type === 'SCHEDULE' && e.event.type === 'BACKOFF_ELAPSED');
    if (!wait) break;
    now = wait.at;
    const again = run(ctx, [wait.event], now);
    ctx = again.ctx;
    if (again.effects.some((e) => e.type === 'OPEN_DIRECT')) opens += 1;
  }
  assert.ok(opens <= 1 + APP.backoffSeconds.length, `${opens} channels opened in one tap`);
  assert.equal(ctx.state, 'PAUSED');
  assert.ok(ctx.tasks.some((t) => t.status === 'queued'), 'the rest waits for the next tap');
});

test('the miner refused a turn before serving it → the task goes back, settle, then the no-miner wait', () => {
  const r = run(opened(), [{ type: 'TURN_FAILED', delegate: key1.delegate, taskId: 'a', kind: 'miner_rejected', message: 'busy' }]);
  assert.equal(r.ctx.tasks[0].status, 'queued');
  assert.equal(r.ctx.state, 'SETTLING');
  const settled = run(r.ctx, [{ type: 'SETTLED', delegate: key1.delegate, closed: ['0xc1'], orphaned: [], unresolved: [] }]);
  assert.equal(settled.ctx.state, 'MINER_UNAVAILABLE');
  assert.equal(settled.effects.find((e) => e.type === 'SCHEDULE').at, T0 + 60_000);
});

test('an unknown turn outcome is never re-run: the task is "unknown" and the batch settles', () => {
  const r = run(opened(), [{ type: 'TURN_UNKNOWN', delegate: key1.delegate, taskId: 'a', message: 'connection reset', partial: 'Half an ans' }]);
  assert.equal(r.ctx.tasks[0].status, 'unknown');
  assert.equal(r.ctx.tasks[0].answer, 'Half an ans');
  assert.equal(r.ctx.state, 'SETTLING');
  const settled = run(r.ctx, [{ type: 'SETTLED', delegate: key1.delegate, closed: [], orphaned: [], unresolved: [] }]);
  assert.equal(settled.ctx.state, 'READY');
  assert.equal(settled.ctx.tasks[0].status, 'unknown');
  assert.equal(settled.ctx.tasks[1].status, 'queued');
});

test('a payment refused before sending puts the task back, settles, then goes where it must', () => {
  const cases = { fees: 'NEEDS_FEES', session_ended: 'GRANT_SESSION', budget: 'DONE_THIS_WEEK', frozen: 'CHAIN_PENDING', locked: 'CHAIN_PENDING', network: 'PAUSED', stale_head: 'MINER_UNAVAILABLE', refused: 'PAUSED', limits: 'READY' };
  for (const [kind, after] of Object.entries(cases)) {
    const r = run(opened(), [{ type: 'SPEND_BLOCKED', delegate: key1.delegate, kind, message: kind }]);
    assert.equal(r.ctx.state, 'SETTLING', kind);
    assert.equal(r.ctx.tasks[0].status, 'queued', kind);
    const settled = run(r.ctx, [{ type: 'SETTLED', delegate: key1.delegate, closed: [], orphaned: [], unresolved: [] }]);
    assert.equal(settled.ctx.state, after, kind);
  }
});

test('a stale RPC head (nothing signed) retries by itself after a wait, and says why', () => {
  const r = run(opened(), [{ type: 'SPEND_BLOCKED', delegate: key1.delegate, kind: 'stale_head', message: "the RPC node's finalized head is 40 s old" }]);
  const settled = run(r.ctx, [{ type: 'SETTLED', delegate: key1.delegate, closed: [], orphaned: [], unresolved: [] }]);
  assert.equal(settled.ctx.state, 'MINER_UNAVAILABLE');
  assert.equal(settled.ctx.error.code, 'STALE_HEAD');
  const wait = settled.effects.find((e) => e.type === 'SCHEDULE');
  assert.equal(wait.at, T0 + APP.backoffSeconds[0] * 1000);
  const again = run(settled.ctx, [wait.event]);
  assert.equal(again.ctx.state, 'OPENING');
  assert.deepEqual(types(again.effects), ['PERSIST', 'OPEN_DIRECT']);
  // Refused while opening (the usual case: the open is the first thing signed): the same wait.
  const atOpen = run(run(ready(), [{ type: 'USE_MY_FLOP' }]).ctx, [{ type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'stale_head', message: 'x' }]);
  assert.equal(atOpen.ctx.state, 'MINER_UNAVAILABLE');
  assert.equal(atOpen.ctx.error.code, 'STALE_HEAD');
  assert.ok(types(atOpen.effects).includes('SCHEDULE'));
  // "Stop" still ends the wait.
  assert.equal(run(atOpen.ctx, [{ type: 'STOP' }]).ctx.state, 'READY');
});

// ── Opening failures ───────────────────────────────────────────────────────────────────────
test('no ready miner → waits of 1, 2, 5, 5, 5 minutes, re-opening after each; the 6th → PAUSED', () => {
  let ctx = run(ready(), [{ type: 'USE_MY_FLOP' }]).ctx;
  const waits = [];
  for (let i = 0; i < 5; i += 1) {
    const failed = run(ctx, [{ type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'no_miner', message: 'not ready' }]);
    assert.equal(failed.ctx.state, 'MINER_UNAVAILABLE');
    const sched = failed.effects.find((e) => e.type === 'SCHEDULE');
    waits.push((sched.at - T0) / 1000);
    const again = run(failed.ctx, [sched.event]);
    assert.equal(again.ctx.state, 'OPENING');
    assert.deepEqual(types(again.effects), ['PERSIST', 'OPEN_DIRECT']);
    ctx = again.ctx;
  }
  assert.deepEqual(waits, [60, 120, 300, 300, 300]);
  const sixth = run(ctx, [{ type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'no_miner', message: 'not ready' }]);
  assert.equal(sixth.ctx.state, 'PAUSED');
  assert.ok(types(sixth.effects).includes('HEALTH_CHECK'));
});

test('an answer does not start the 1, 2, 5, 5, 5-minute waits over; only a tap does', () => {
  const base = opened();
  const r = run({ ...base, spend: { ...base.spend, failures: 3 } }, [{ type: 'TURN_DONE', delegate: key1.delegate, taskId: 'a', answer: 'A', channelId: '0xc1', gn: '1' }]);
  assert.equal(r.ctx.spend.failures, 3);
  const idle = ready();
  assert.equal(run({ ...idle, spend: { ...idle.spend, failures: 3 } }, [{ type: 'USE_MY_FLOP' }]).ctx.spend.failures, 0);
});

test('a wait cut short by "Stop" cannot end a later wait early', () => {
  const first = run(run(ready(), [{ type: 'USE_MY_FLOP' }]).ctx, [{ type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'no_miner' }]);
  const oldTimer = first.effects.find((e) => e.type === 'SCHEDULE').event;
  const stopped = run(first.ctx, [{ type: 'STOP' }]);
  assert.equal(stopped.ctx.state, 'READY');
  const second = run(stopped.ctx, [{ type: 'USE_MY_FLOP' }, { type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'no_miner' }], T0 + 1000);
  assert.equal(run(second.ctx, [oldTimer]).ctx.state, 'MINER_UNAVAILABLE');
});

test('an open refused because the session ended, the cap is used, or fees are missing sends nothing', () => {
  const base = run(ready(), [{ type: 'USE_MY_FLOP' }]).ctx;
  const ended = run(base, [{ type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'session_ended' }]);
  assert.equal(ended.ctx.state, 'GRANT_SESSION');
  assert.equal(ended.ctx.session.status, 'revoked');
  assert.equal(run(base, [{ type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'budget' }]).ctx.state, 'DONE_THIS_WEEK');
  assert.equal(run(base, [{ type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'fees' }]).ctx.state, 'NEEDS_FEES');
  for (const kind of ['frozen', 'locked']) {
    const r = run(base, [{ type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind }]);
    assert.equal(r.ctx.state, 'CHAIN_PENDING', kind);
    assert.ok(types(r.effects).includes('RECOVER_JOURNAL'), kind);
  }
  for (const kind of ['network', 'refused']) assert.equal(run(base, [{ type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind }]).ctx.state, 'PAUSED', kind);
  assert.equal(run(base, [{ type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'unknown' }]).ctx.state, 'MINER_UNAVAILABLE');
  for (const r of [ended]) assert.ok(!types(r.effects).includes('OPEN_DIRECT'));
});

// ── CHAIN_PENDING, NEEDS_FEES, refunds ──────────────────────────────────────────────────────
test('CHAIN_PENDING re-checks every 30 s (with refunds) until nothing is unresolved, then READY', () => {
  const pending = at('CHAIN_PENDING', { session: session({ fee: feeDone }), tasks: [task('a')] });
  const still = run(pending, [{ type: 'RECOVERED', delegate: key1.delegate, unresolved: 1 }]);
  assert.equal(still.ctx.state, 'CHAIN_PENDING');
  const sched = still.effects.find((e) => e.type === 'SCHEDULE');
  assert.equal(sched.at, T0 + 30_000);
  assert.deepEqual(types(run(still.ctx, [sched.event]).effects), ['RECOVER_JOURNAL', 'REFUND_ORPHANS']);
  const done = run(pending, [{ type: 'RECOVERED', delegate: key1.delegate, unresolved: 0 }]);
  assert.equal(done.ctx.state, 'READY');
  // The check may have found channels the miner never settled: their refund is asked for at once.
  assert.ok(types(done.effects).includes('REFUND_ORPHANS'));
});

test('a state saved mid-check still reaches "Top up fees", whichever marker the build that saved it wrote (review of 93cf2fc)', () => {
  // The live build wrote the reason as `direct.after: 'NEEDS_FEES'`; this branch renamed the marker to
  // `direct.afterCheck`. A reload from either saved shape must land on NEEDS_FEES with its reason, not on
  // READY and silent — the two writers are the same fact recorded twice (merge of 24 Nov).
  const reload = (direct) => resume(at('CHAIN_PENDING', /** @type {any} */ ({ session: session({ fee: feeDone }), tasks: [task('a')], direct })), T0).ctx;
  const liveBuild = { after: 'NEEDS_FEES' };
  const thisBuild = { afterCheck: { state: 'NEEDS_FEES', error: { code: 'NEEDS_FEES' } } };
  for (const [name, marker] of /** @type {[string, any][]} */ ([['the live build', liveBuild], ['this build', thisBuild]])) {
    const ended = run(reload(marker), [{ type: 'RECOVERED', delegate: key1.delegate, unresolved: 0 }]);
    assert.equal(ended.ctx.state, 'NEEDS_FEES', name);
    assert.equal(ended.ctx.error.code, 'NEEDS_FEES', name);
  }
  // The other way in: a reload during the settling turn of a batch that ran out of fee money shows the
  // reason DURING the check, exactly as it would have without the reload.
  const mid = resume(at('SETTLING', /** @type {any} */ ({ session: session({ fee: feeDone }), tasks: [task('a')], direct: liveBuild })), T0);
  assert.equal(mid.ctx.state, 'CHAIN_PENDING');
  assert.equal(mid.ctx.error.code, 'NEEDS_FEES');
});

test('every page load with a session (active or revoked) asks for orphan refunds; none without one', () => {
  for (const state of ['READY', 'GRANT_SESSION', 'CHAIN_PENDING', 'DONE_THIS_WEEK', 'VERIFY_HUMAN']) {
    assert.ok(types(resume(at(state, { session: session({ fee: feeDone }) }), T0).effects).includes('REFUND_ORPHANS'), state);
  }
  assert.ok(types(resume(at('GRANT_SESSION', { session: session({ status: 'revoked' }) }), T0).effects).includes('REFUND_ORPHANS'));
  assert.ok(!types(resume(at('VERIFY_HUMAN', { session: null }), T0).effects).includes('REFUND_ORPHANS'));
});

test('NEEDS_FEES → "Top up fees" prepares a transfer; landed → READY', () => {
  const needs = at('NEEDS_FEES', { session: session({ fee: feeDone }), tasks: [task('a')] });
  const tap = run(needs, [{ type: 'TOP_UP_FEES' }]);
  assert.deepEqual(types(tap.effects), ['PREPARE_FEES']);
  const r = run(tap.ctx, [{ type: 'FEE_PREPARED', delegate: key1.delegate, txHash: '0xtop', eraBirth: 5, eraPeriod: 64 }, { type: 'FEE_RESULT', delegate: key1.delegate, outcome: 'ok' }]);
  assert.equal(r.ctx.state, 'READY');
});

test('a refund tick, from any state, asks for the orphan refunds; results with a "not yet" re-schedule', () => {
  assert.deepEqual(types(run(ready(), [{ type: 'REFUND_TICK' }]).effects), ['REFUND_ORPHANS']);
  const r = run(ready(), [{ type: 'REFUNDS_DONE', delegate: key1.delegate, results: [{ channel: '0xc1', outcome: 'not_yet' }] }]);
  assert.equal(r.effects.find((e) => e.type === 'SCHEDULE').event.type, 'REFUND_TICK');
  assert.equal(run(ready(), [{ type: 'REFUNDS_DONE', delegate: key1.delegate, results: [{ channel: '0xc1', outcome: 'refunded' }] }]).ctx.notice, 'CHANNEL_REFUNDED');
});

// ── Revoke and sweep ────────────────────────────────────────────────────────────────────────
const key2 = { delegate: '5DelegateTwo', seed: '0x02' };
const sweeps = (r) => r.effects.filter((e) => e.type === 'SWEEP_FEES').map((e) => e.delegate);

test('a session that ended on-chain sweeps its key\'s fee money too', () => {
  const r = run(opened(), [{ type: 'SPEND_BLOCKED', delegate: key1.delegate, kind: 'session_ended' }]);
  const settled = run(r.ctx, [{ type: 'SETTLED', delegate: key1.delegate, closed: [], orphaned: [], unresolved: [] }]);
  assert.equal(settled.ctx.state, 'GRANT_SESSION');
  assert.deepEqual(sweeps(settled), [key1.delegate]);
});

test('a new session keeps the replaced, unswept key in retiredKeys and sweeps it; a swept one is dropped', () => {
  const revoked = at('GRANT_SESSION', { session: session({ status: 'revoked', fee: feeDone }) });
  const r = run(revoked, [{ type: 'SIGN_SESSION', capPlanck: String(5n * FLOP), newKey: key2 }]);
  assert.equal(r.ctx.session.delegate, key2.delegate);
  assert.deepEqual(r.ctx.retiredKeys, [{ delegate: key1.delegate, seed: key1.seed }]);
  assert.deepEqual(sweeps(r), [key1.delegate]);
  const swept = run(at('GRANT_SESSION', { session: session({ status: 'revoked', fee: feeDone, swept: true }) }), [{ type: 'SIGN_SESSION', capPlanck: String(5n * FLOP), newKey: key2 }]);
  assert.deepEqual(swept.ctx.retiredKeys, []);
  assert.deepEqual(sweeps(swept), []);
});

test('a sweep that landed marks the key swept (current) or drops it (retired); "waiting" changes nothing', () => {
  const current = run(at('GRANT_SESSION', { session: session({ status: 'revoked' }) }), [{ type: 'SWEEP_RESULT', delegate: key1.delegate, outcome: 'ok' }]);
  assert.equal(current.ctx.session.swept, true);
  assert.ok(types(current.effects).includes('PERSIST'));
  const retired = run(at('READY', { session: session({ delegate: key2.delegate, seed: key2.seed }), retiredKeys: [{ delegate: key1.delegate, seed: key1.seed }] }), [{ type: 'SWEEP_RESULT', delegate: key1.delegate, outcome: 'ok' }]);
  assert.deepEqual(retired.ctx.retiredKeys, []);
  const waiting = at('GRANT_SESSION', { session: session({ status: 'revoked' }) });
  assert.equal(run(waiting, [{ type: 'SWEEP_RESULT', delegate: key1.delegate, outcome: 'waiting' }]).ctx, waiting);
});

test('an unknown sweep is looked at again after a minute before telling the user anything', () => {
  const revoked = at('GRANT_SESSION', { session: session({ status: 'revoked' }) });
  const first = run(revoked, [{ type: 'SWEEP_RESULT', delegate: key1.delegate, outcome: 'unknown', message: 'Transaction outcome unconfirmed (Timeout)' }]);
  assert.equal(first.ctx.notice, null);
  const tick = first.effects.find((e) => e.type === 'SCHEDULE');
  assert.equal(tick.at, T0 + 60_000);
  const again = run(first.ctx, [tick.event]);
  assert.deepEqual(again.effects, [{ type: 'SWEEP_FEES', delegate: key1.delegate, retry: true }]);
  // Still unknown on the second look: now it is news. A definite failure is news at once.
  assert.equal(run(revoked, [{ type: 'SWEEP_RESULT', delegate: key1.delegate, outcome: 'unknown', retry: true }]).ctx.notice, 'SWEEP_FAILED');
  assert.equal(run(revoked, [{ type: 'SWEEP_RESULT', delegate: key1.delegate, outcome: 'failed' }]).ctx.notice, 'SWEEP_FAILED');
  // A tick for a key no longer owed (swept meanwhile) does nothing.
  assert.deepEqual(run(at('GRANT_SESSION', { session: session({ status: 'revoked', swept: true }) }), [tick.event]).effects, []);
});

test('every page load and every refund result retries the sweeps still owed', () => {
  const owed = at('GRANT_SESSION', { session: session({ status: 'revoked' }), retiredKeys: [{ delegate: key2.delegate, seed: key2.seed }] });
  assert.deepEqual(sweeps(resume(owed, T0)).sort(), [key1.delegate, key2.delegate].sort());
  const done = at('READY', { session: session({ fee: feeDone }) });
  assert.deepEqual(sweeps(resume(done, T0)), []); // an active key keeps its fee money
  assert.deepEqual(sweeps(resume(at('GRANT_SESSION', { session: session({ status: 'revoked', swept: true }) }), T0)), []);
  const refunds = run(owed, [{ type: 'REFUNDS_DONE', delegate: key1.delegate, results: [{ channel: '0xc1', outcome: 'refunded' }] }]);
  assert.deepEqual(sweeps(refunds).sort(), [key1.delegate, key2.delegate].sort());
});

test('a revoke that landed sweeps the session key\'s leftover fee money back', () => {
  const revoking = run(ready(), [{ type: 'REVOKE' }]).ctx;
  const r = run(revoking, [{ type: 'REVOKE_RESULT', delegate: key1.delegate, ok: true }]);
  assert.equal(r.ctx.state, 'GRANT_SESSION');
  const sweep = r.effects.find((e) => e.type === 'SWEEP_FEES');
  assert.equal(sweep.delegate, key1.delegate);
});

test('Revoke waits while the fee transfer to the session key is unconfirmed (its sweep would miss money still landing)', () => {
  for (const status of ['sent', 'unknown']) {
    const inFlight = at('GRANT_SESSION', { session: session({ fee: { status, txHash: '0xfee', eraBirth: 1, eraPeriod: 64, amountPlanck: '1', at: T0 } }) });
    assert.deepEqual(run(inFlight, [{ type: 'REVOKE' }]).effects, [], status);
  }
});

test('no fee transfer starts while a revoke is on its way; fee money landing on a revoked key is swept back at once', () => {
  const revoking = { ...at('NEEDS_FEES', { session: session({ fee: feeDone }) }), revoking: true };
  assert.deepEqual(run(revoking, [{ type: 'TOP_UP_FEES' }]).effects, []);
  const signing = { ...at('GRANT_SESSION', { session: session({ fee: { status: 'none', amountPlanck: '1', at: T0 } }) }), revoking: true };
  assert.deepEqual(run(signing, [{ type: 'SIGN_SESSION', capPlanck: '1', newKey: key2 }]).effects, []);
  // The transfer was already out when the revoke landed: when it lands, it is swept, never READY.
  const sent = { status: 'sent', txHash: '0xfee', eraBirth: 1, eraPeriod: 64, amountPlanck: '1', at: T0 };
  for (const e of [{ type: 'FEE_RESULT', delegate: key1.delegate, outcome: 'ok' }, { type: 'FEE_RECONCILED', delegate: key1.delegate, balancePlanck: String(DIRECT.feeFloatPlanck), eraPassed: false }]) {
    const r = run(at('GRANT_SESSION', { session: session({ status: 'revoked', fee: sent }) }), [e]);
    assert.equal(r.ctx.state, 'GRANT_SESSION', e.type);
    assert.equal(r.ctx.session.fee.status, 'done', e.type);
    assert.deepEqual(sweeps(r), [key1.delegate], e.type);
  }
});

test('every page load with a session re-checks the journal (a revoke from CHAIN_PENDING must not end the check), before any sweep', () => {
  const r = resume(at('GRANT_SESSION', { session: session({ status: 'revoked' }) }), T0);
  const kinds = types(r.effects);
  assert.ok(kinds.includes('RECOVER_JOURNAL'));
  assert.ok(kinds.indexOf('RECOVER_JOURNAL') < kinds.indexOf('SWEEP_FEES'));
  assert.equal(types(resume(at('CHAIN_PENDING', { session: session({ fee: feeDone }) }), T0).effects).filter((t) => t === 'RECOVER_JOURNAL').length, 1);
});

test('Revoke is offered in every resting state, including NEEDS_FEES and CHAIN_PENDING, never mid-batch', () => {
  for (const state of ['READY', 'GRANT_SESSION', 'PAUSED', 'DONE_THIS_WEEK', 'NEEDS_FEES', 'CHAIN_PENDING']) {
    assert.ok(types(run(at(state, { session: session({ fee: feeDone }) }), [{ type: 'REVOKE' }]).effects).includes('REVOKE_SESSION'), state);
  }
  for (const state of ['OPENING', 'SPENDING', 'SETTLING']) {
    assert.deepEqual(run(at(state, { session: session({ fee: feeDone }) }), [{ type: 'REVOKE' }]).effects, [], state);
  }
});

// ── Results for something this device no longer holds ─────────────────────────────────────
test('direct-pay results naming another session key are ignored in every state', () => {
  const o = opened();
  for (const e of [
    { type: 'DIRECT_OPENED', delegate: '5Other', miner: 'x' },
    { type: 'TURN_DONE', delegate: '5Other', taskId: 'a', answer: 'x', channelId: '0x', gn: '1' },
    { type: 'TURN_UNKNOWN', delegate: '5Other', taskId: 'a', message: 'x' },
    { type: 'SPEND_BLOCKED', delegate: '5Other', kind: 'fees' },
    { type: 'SETTLED', delegate: '5Other', closed: [], orphaned: [], unresolved: [] },
  ]) assert.equal(run(o, [e]).ctx, o, e.type);
});

// ── Reload ──────────────────────────────────────────────────────────────────────────────────
test('reload in OPENING, SPENDING or SETTLING → CHAIN_PENDING (the journal is reconciled first); a running task is "unknown"', () => {
  for (const state of ['OPENING', 'SPENDING', 'SETTLING']) {
    const saved = at(state, { session: session({ fee: feeDone }), tasks: [task('a', 'running'), task('b')] });
    const r = resume(saved, T0);
    assert.equal(r.ctx.state, 'CHAIN_PENDING', state);
    assert.equal(r.ctx.tasks[0].status, 'unknown', state);
    assert.equal(r.ctx.tasks[1].status, 'queued', state);
    assert.ok(types(r.effects).includes('RECOVER_JOURNAL'), state);
  }
});

test('reload while waiting for a miner → READY without the wait\'s reason (nothing keeps checking there)', () => {
  const waiting = at('MINER_UNAVAILABLE', { session: session({ fee: feeDone }), error: { code: 'STALE_HEAD' }, tasks: [task('a')] });
  const r = resume(waiting, T0);
  assert.equal(r.ctx.state, 'READY');
  assert.equal(r.ctx.error, null);
});

test('"escrow comes back" goes away once no unsettled channel is left (closed by the miner, or refunded)', () => {
  const noticed = at('READY', { session: session({ fee: feeDone }), notice: 'CHANNEL_NOT_SETTLED' });
  assert.equal(run(noticed, [{ type: 'REFUNDS_DONE', delegate: key1.delegate, results: [{ channel: '0xc1', outcome: 'closed' }] }]).ctx.notice, null);
  assert.equal(run(noticed, [{ type: 'REFUNDS_DONE', delegate: key1.delegate, results: [{ channel: '0xc1', outcome: 'not_yet' }] }]).ctx.notice, 'CHANNEL_NOT_SETTLED');
});

test('reload with a sent fee transfer reconciles it; never signs again', () => {
  const saved = at('GRANT_SESSION', { session: session({ fee: { status: 'sent', txHash: '0xfee', eraBirth: 1, eraPeriod: 64, amountPlanck: '1', at: T0 } }) });
  const r = resume(saved, T0);
  assert.equal(r.ctx.session.fee.status, 'unknown');
  assert.ok(types(r.effects).includes('RECONCILE_FEES'));
  assert.ok(!types(r.effects).includes('PREPARE_FEES'));
});

test('reload in CHAIN_PENDING reconciles again; in NEEDS_FEES nothing is sent', () => {
  assert.ok(types(resume(at('CHAIN_PENDING', { session: session({ fee: feeDone }) }), T0).effects).includes('RECOVER_JOURNAL'));
  const nf = resume(at('NEEDS_FEES', { session: session({ fee: feeDone }) }), T0);
  assert.ok(!types(nf.effects).includes('PREPARE_FEES'));
});

test('a balance read also records what the session has spent on-chain (for "spent so far")', () => {
  const r = run(ready(), [{ type: 'BALANCE', address: wallet.address, planck: String(19n * FLOP), delegate: key1.delegate, sessionSpentPlanck: String(89n * FLOP / 100n) }]);
  assert.equal(r.ctx.session.spentPlanck, String(89n * FLOP / 100n));
  const other = run(ready(), [{ type: 'BALANCE', address: wallet.address, planck: '1', delegate: '5Other', sessionSpentPlanck: '5' }]);
  assert.equal(other.ctx.session.spentPlanck, undefined);
});

test('SETTLED: an older orphan still gets its refund timer, but no "not settled" notice; this batch\'s orphan gets both', () => {
  const r = settleHeld(run(opened(), [{ type: 'TURN_DONE', delegate: key1.delegate, taskId: 'a', answer: 'A', channelId: '0xc1', gn: '1' }, { type: 'TURN_DONE', delegate: key1.delegate, taskId: 'b', answer: 'B', channelId: '0xc1', gn: '1' }]).ctx);
  const oldOnly = run(r, [{ type: 'SETTLED', delegate: key1.delegate, closed: ['0xc1'], orphaned: [{ channel: '0xold', endsAt: T0 + 60_000 }], orphanedNew: [], unresolved: [] }]);
  assert.equal(oldOnly.ctx.notice, null);
  assert.ok(oldOnly.effects.some((e) => e.type === 'SCHEDULE' && e.event.type === 'REFUND_TICK'));
  const ours = run(r, [{ type: 'SETTLED', delegate: key1.delegate, closed: [], orphaned: [{ channel: '0xc1', endsAt: T0 + 900_000 }], orphanedNew: ['0xc1'], unresolved: [] }]);
  assert.equal(ours.ctx.notice, 'CHANNEL_NOT_SETTLED');
});

test('a batch that answered 64 tasks (the channel\'s turn limit) settles and the next opens by itself, without a wait', () => {
  // Review of the review fixes (24 Nov): at the channel's turn limit the batch settles, and the next batch
  // buys its own channel.
  const tasks = Array.from({ length: DIRECT.maxTurns + 2 }, (_, i) => task(`t${i}`));
  let ctx = opened({ tasks });
  for (let i = 0; i < DIRECT.maxTurns; i += 1) {
    const running = ctx.tasks.find((t) => t.status === 'running');
    ctx = run(ctx, [{ type: 'TURN_DONE', delegate: key1.delegate, taskId: running.id, answer: 'A', channelId: '0xc1', gn: '1' }]).ctx;
  }
  assert.equal(ctx.state, 'SETTLING');
  assert.ok(!ctx.tasks.some((t) => t.status === 'running'));
  const next = run(ctx, [{ type: 'SETTLED', delegate: key1.delegate, closed: ['0xc1'], orphaned: [], orphanedNew: [], unresolved: [] }]);
  assert.equal(next.ctx.state, 'OPENING');
  assert.ok(!next.effects.some((e) => e.type === 'SCHEDULE'));
});

test('a batch ended on missing fee money whose purchase the chain must settle first: CHAIN_PENDING, then NEEDS_FEES (not READY)', () => {
  const blocked = run(opened(), [{ type: 'SPEND_BLOCKED', delegate: key1.delegate, kind: 'fees', message: 'Transaction outcome unconfirmed' }]).ctx;
  const pending = run(blocked, [{ type: 'SETTLED', delegate: key1.delegate, closed: [], orphaned: [], orphanedNew: [], unresolved: ['0xopen'] }]);
  assert.equal(pending.ctx.state, 'CHAIN_PENDING');
  const clear = run(pending.ctx, [{ type: 'RECOVERED', delegate: key1.delegate, unresolved: 0 }]);
  assert.equal(clear.ctx.state, 'NEEDS_FEES');
  assert.equal(clear.ctx.error?.code, 'NEEDS_FEES');
  assert.ok(clear.effects.some((e) => e.type === 'REFUND_ORPHANS'));
  assert.equal(clear.ctx.tasks[0].status, 'queued');
  // Another CHAIN_PENDING (not after missing fees) still ends in READY.
  const frozen = run(run(opened(), [{ type: 'SPEND_BLOCKED', delegate: key1.delegate, kind: 'frozen', message: 'x' }]).ctx, [{ type: 'SETTLED', delegate: key1.delegate, closed: [], orphaned: [], orphanedNew: [], unresolved: ['0x1'] }]).ctx;
  assert.equal(run(frozen, [{ type: 'RECOVERED', delegate: key1.delegate, unresolved: 0 }]).ctx.state, 'READY');
});

// ── Automated review of the hosting branch (24 Nov): the twelve findings, machine side ──
const D = key1.delegate;

test('review 24 Nov (1): a question the miner refused before serving it fails alone; the next task runs in the same channel', () => {
  const r = run(opened(), [{ type: 'TURN_FAILED', delegate: D, taskId: 'a', kind: 'turn_refused', message: 'miner rejected the turn before serving it (HTTP 400): bad input' }]);
  assert.equal(r.ctx.state, 'SPENDING');
  assert.deepEqual(r.ctx.tasks.map((t) => [t.id, t.status]), [['a', 'failed'], ['b', 'running']]);
  assert.ok(!types(r.all).includes('CLOSE_DIRECT') && !types(r.all).includes('OPEN_DIRECT'), types(r.all).join());
});

test('review 24 Nov (3): Stop while OPENING ends the batch before any purchase', () => {
  const opening = run(ready(), [{ type: 'USE_MY_FLOP' }]).ctx;
  const stopped = run(opening, [{ type: 'STOP' }]);
  assert.equal(stopped.ctx.state, 'OPENING');
  assert.equal(stopped.ctx.direct.stopping, true);
  const landed = run(stopped.ctx, [{ type: 'DIRECT_OPENED', delegate: D, miner: 'ecamli' }]);
  assert.equal(landed.ctx.state, 'SETTLING');
  assert.ok(!types(landed.effects).includes('RUN_TURN'));
  assert.deepEqual(landed.ctx.tasks.map((t) => t.status), ['queued', 'queued']);
  assert.equal(run(landed.ctx, [{ type: 'SETTLED', delegate: D, closed: [], orphaned: [], unresolved: [] }]).ctx.state, 'READY');
  // No miner was ready: back to READY, not a wait that would open a new paid batch.
  const none = run(stopped.ctx, [{ type: 'DIRECT_OPEN_FAILED', delegate: D, kind: 'no_miner' }]);
  assert.equal(none.ctx.state, 'READY');
  assert.ok(!types(none.effects).includes('SCHEDULE'));
});

test('review 24 Nov (3): Stop while SETTLING a batch cut by the time limit: no next batch opens by itself', () => {
  const late = T0 + MAX_BATCH_SECONDS * 1000;
  const cut = run(opened(), [{ type: 'TURN_DONE', delegate: D, taskId: 'a', answer: 'x', channelId: '0xc1', gn: '1' }], late).ctx;
  assert.equal(cut.state, 'SETTLING');
  assert.equal(cut.direct.continue, true);
  const stopped = run(cut, [{ type: 'STOP' }], late).ctx;
  const r = run(stopped, [{ type: 'SETTLED', delegate: D, closed: ['0xc1'], orphaned: [], unresolved: [] }], late);
  assert.equal(r.ctx.state, 'READY');
  assert.ok(!types(r.effects).includes('OPEN_DIRECT'));
  assert.equal(r.ctx.tasks.find((t) => t.id === 'b').status, 'queued');
});

test('review 24 Nov (6): "the miner did not settle" is said only for a channel this batch left; an older orphan only re-arms the refund timer', () => {
  const settling = settleHeld(run(opened(), [
    { type: 'TURN_DONE', delegate: D, taskId: 'a', answer: 'x', channelId: '0xc1', gn: '1' },
    { type: 'TURN_DONE', delegate: D, taskId: 'b', answer: 'y', channelId: '0xc1', gn: '1' },
  ]).ctx);
  assert.equal(settling.state, 'SETTLING');
  const older = run(settling, [{ type: 'SETTLED', delegate: D, closed: ['0xc1'], orphaned: [{ channel: '0xold', endsAt: T0 + 60_000 }], orphanedNew: [], unresolved: [] }]);
  assert.equal(older.ctx.state, 'READY');
  assert.notEqual(older.ctx.notice, 'CHANNEL_NOT_SETTLED');
  assert.ok(types(older.effects).includes('SCHEDULE'), 'the older orphan still gets its refund timer');
  const own = run(settling, [{ type: 'SETTLED', delegate: D, closed: [], orphaned: [{ channel: '0xc1', endsAt: T0 + 60_000 }], orphanedNew: ['0xc1'], unresolved: [] }]);
  assert.equal(own.ctx.notice, 'CHANNEL_NOT_SETTLED');
});

test('review 24 Nov (7): the balance is read again after every batch and on every entry to GRANT_SESSION', () => {
  const settling = run(opened(), [{ type: 'STOP' }]).ctx;
  const done = run(settling, [{ type: 'TURN_DONE', delegate: D, taskId: 'a', answer: 'x', channelId: '0xc1', gn: '1' }]).ctx;
  assert.equal(done.state, 'SETTLING');
  assert.ok(types(run(done, [{ type: 'SETTLED', delegate: D, closed: ['0xc1'], orphaned: [], unresolved: [] }]).effects).includes('READ_BALANCE'));
  const opening = run(ready(), [{ type: 'USE_MY_FLOP' }]).ctx;
  const ended = run(opening, [{ type: 'DIRECT_OPEN_FAILED', delegate: D, kind: 'session_ended' }]);
  assert.equal(ended.ctx.state, 'GRANT_SESSION');
  assert.ok(types(ended.effects).includes('READ_BALANCE'), types(ended.effects).join());
});

test('review 24 Nov (9): a reload asks the journal for the verified answers of "unknown" tasks; a restored answer marks the task done', () => {
  const saved = ready({ state: 'SPENDING', tasks: [{ ...task('a', 'running'), requestId: 'a-1', attempts: 1 }, task('b')] });
  const r = resume(saved, T0);
  assert.ok(types(r.effects).includes('RESTORE_ANSWERS'), types(r.effects).join());
  assert.ok(types(r.effects).indexOf('RESTORE_ANSWERS') > types(r.effects).indexOf('RECOVER_JOURNAL'));
  assert.ok(!types(resume(ready(), T0).effects).includes('RESTORE_ANSWERS'), 'nothing to restore, nothing asked');
  const restored = run(r.ctx, [{ type: 'ANSWER_RESTORED', delegate: D, taskId: 'a', requestId: 'a-1', answer: 'verified', channelId: '0xc1', gn: '438' }]);
  const a = restored.ctx.tasks.find((t) => t.id === 'a');
  assert.deepEqual([a.status, a.answer, a.channelId, a.gn, a.error], ['done', 'verified', '0xc1', '438', undefined]);
  assert.ok(types(restored.effects).includes('PERSIST'));
  // An older attempt's answer, or one for another session key, changes nothing.
  assert.equal(run(r.ctx, [{ type: 'ANSWER_RESTORED', delegate: D, taskId: 'a', requestId: 'a-0', answer: 'old', channelId: '0xc0', gn: '1' }]).ctx.tasks[0].status, 'unknown');
  assert.equal(run(r.ctx, [{ type: 'ANSWER_RESTORED', delegate: '5Other', taskId: 'a', requestId: 'a-1', answer: 'x', channelId: '0xc1', gn: '1' }]).ctx.tasks[0].status, 'unknown');
});

test('review 24 Nov (11): fee money being prepared counts as in flight: no Revoke (shared nonce); a reload makes it unsent', () => {
  const needs = at('NEEDS_FEES', { session: session({ fee: { status: 'none', amountPlanck: String(DIRECT.feeFloatPlanck), at: T0 } }), tasks: [] });
  const prep = run(needs, [{ type: 'TOP_UP_FEES' }]);
  assert.ok(types(prep.effects).includes('PREPARE_FEES'));
  assert.equal(prep.ctx.session.fee.status, 'preparing');
  const rev = run(prep.ctx, [{ type: 'REVOKE' }]);
  assert.ok(!rev.ctx.revoking);
  assert.ok(!types(rev.effects).includes('REVOKE_SESSION'));
  assert.equal(resume(prep.ctx, T0).ctx.session.fee.status, 'none');
  // The same right after the session lands in GRANT_SESSION.
  const signing = run(at('GRANT_SESSION'), [{ type: 'SIGN_SESSION', capPlanck: String(10n * FLOP), newKey: key1 }]).ctx;
  const landed = run(signing, [{ type: 'SESSION_RESULT', delegate: D, outcome: 'ok', txHash: '0x1' }]).ctx;
  assert.equal(landed.session.fee.status, 'preparing');
  assert.ok(!types(run(landed, [{ type: 'REVOKE' }]).effects).includes('REVOKE_SESSION'));
  // A failure before signing makes it unsent again (Revoke possible); signed and saved → "sent".
  assert.equal(run(prep.ctx, [{ type: 'FEE_RESULT', delegate: D, outcome: 'failed', message: 'locked' }]).ctx.session.fee.status, 'none');
  assert.equal(run(prep.ctx, [{ type: 'FEE_PREPARED', delegate: D, txHash: '0xfee', eraBirth: 1, eraPeriod: 64 }]).ctx.session.fee.status, 'sent');
});

test('review 24 Nov (12): a reload in CLAIM_FAUCET still runs every load\'s checks (journal, refunds, sweeps, balance)', () => {
  const saved = at('CLAIM_FAUCET', {
    session: session({ fee: feeDone, status: 'revoked' }),
    faucet: { ...initialContext().faucet, attempt: { id: 'f1', at: T0, status: 'pending', balanceBefore: String(2n * FLOP) } },
  });
  const r = resume(saved, T0);
  assert.equal(r.ctx.state, 'WAIT_FOR_BALANCE');
  assert.equal(r.ctx.faucet.attempt.status, 'unknown');
  for (const t of ['WAIT_FOR_BALANCE', 'RECOVER_JOURNAL', 'REFUND_ORPHANS', 'SWEEP_FEES', 'READ_BALANCE']) assert.ok(types(r.effects).includes(t), `${t} in ${types(r.effects).join()}`);
});

test('review of 45b5e89: the reconcile path that finds the session active also marks the fee money "preparing" (no Revoke meanwhile)', () => {
  const unknown = at('GRANT_SESSION', { session: session({ status: 'unknown' }) });
  const r = run(unknown, [{ type: 'RECONCILE_RESULT', delegate: D, found: true, active: true, capPlanck: String(10n * FLOP), perTxPlanck: String(5n * FLOP), dailyPlanck: String(10n * FLOP) }]);
  if (types(r.effects).includes('PREPARE_FEES')) {
    assert.equal(r.ctx.session.fee.status, 'preparing');
    assert.ok(!types(run(r.ctx, [{ type: 'REVOKE' }]).effects).includes('REVOKE_SESSION'));
  }
  assert.ok(types(r.effects).includes('PREPARE_FEES'), types(r.effects).join());
});

test('review of 45b5e89: a restored answer keeps what the screen is saying (error, notice)', () => {
  const saved = ready({ tasks: [{ ...task('a', 'unknown'), requestId: 'a-1', attempts: 1, error: 'the page closed before the answer arrived' }], notice: 'CHANNEL_NOT_SETTLED', error: { code: 'NETWORK_DOWN' } });
  const r = run(saved, [{ type: 'ANSWER_RESTORED', delegate: D, taskId: 'a', requestId: 'a-1', answer: 'verified', channelId: '0xc1', gn: '1' }]);
  assert.equal(r.ctx.tasks[0].status, 'done');
  assert.equal(r.ctx.notice, 'CHANNEL_NOT_SETTLED');
  assert.deepEqual(r.ctx.error, { code: 'NETWORK_DOWN' });
});

test('review of 8098f50 (1): a batch that ended because the session key cannot pay a fee lands on NEEDS_FEES after the chain check, not on READY', () => {
  const blocked = run(opened(), [{ type: 'SPEND_BLOCKED', delegate: D, kind: 'fees', message: '1010: Invalid Transaction: Inability to pay some fees' }]).ctx;
  assert.equal(blocked.state, 'SETTLING');
  // The SDK journaled the refused purchase as unresolved: the chain is asked first.
  const pending = run(blocked, [{ type: 'SETTLED', delegate: D, closed: [], orphaned: [], unresolved: ['0xtx'] }]);
  assert.equal(pending.ctx.state, 'CHAIN_PENDING');
  assert.equal(pending.ctx.error?.code, 'NEEDS_FEES');
  const cleared = run(pending.ctx, [{ type: 'RECOVERED', delegate: D, unresolved: 0 }]);
  assert.equal(cleared.ctx.state, 'NEEDS_FEES');
  assert.ok(types(cleared.effects).includes('REFUND_ORPHANS'));
  // A chain check without that reason still ends on READY.
  const plain = run(at('CHAIN_PENDING', { session: session({ fee: feeDone }), tasks: [] }), [{ type: 'RECOVERED', delegate: D, unresolved: 0 }]);
  assert.equal(plain.ctx.state, 'READY');
});

test('review of 8098f50 (2): a channel left unsettled in an automatic follow-on run is still reported when the run ends', () => {
  const late = T0 + MAX_BATCH_SECONDS * 1000;
  const o = opened({ tasks: [task('a'), task('b'), task('c')] });
  const cut = run(o, [{ type: 'TURN_DONE', delegate: D, taskId: 'a', answer: 'A', channelId: '0xc1', gn: '1' }], late).ctx;
  assert.equal(cut.direct.continue, true);
  const second = run(cut, [{ type: 'SETTLED', delegate: D, closed: [], orphaned: [{ channel: '0xc1', endsAt: late + 600_000 }], orphanedNew: ['0xc1'], unresolved: [] }], late).ctx;
  assert.equal(second.state, 'OPENING');
  const ran = run(second, [
    { type: 'DIRECT_OPENED', delegate: D, miner: 'ecamli' },
    { type: 'TURN_DONE', delegate: D, taskId: 'b', answer: 'B', channelId: '0xc2', gn: '1' },
    { type: 'TURN_DONE', delegate: D, taskId: 'c', answer: 'C', channelId: '0xc2', gn: '1' },
    { type: 'HOLD_ENDED', tag: late + 10_000 },
  ], late + 10_000).ctx;
  assert.equal(ran.state, 'SETTLING');
  // The second batch's open saw 0xc1 as already unsettled, so its report names no new orphan.
  const end = run(ran, [{ type: 'SETTLED', delegate: D, closed: ['0xc2'], orphaned: [{ channel: '0xc1', endsAt: late + 600_000 }], orphanedNew: [], unresolved: [] }], late + 20_000);
  assert.equal(end.ctx.state, 'READY');
  assert.equal(end.ctx.notice, 'CHANNEL_NOT_SETTLED');
  // A new tap starts a new run: the report is judged afresh.
  const fresh = run(end.ctx, [{ type: 'ADD_TASK', kind: 'ask', title: 'd', prompt: 'd' }]).ctx;
  assert.equal(run(fresh, [{ type: 'USE_MY_FLOP' }]).ctx.direct.runOrphans, undefined);
});

test('review of dd622b7 (1): a reload while a fee-blocked batch settles still lands on NEEDS_FEES after the chain check', () => {
  const settling = run(opened(), [{ type: 'SPEND_BLOCKED', delegate: D, kind: 'fees', message: '1010: Invalid Transaction: Inability to pay some fees' }]).ctx;
  assert.equal(settling.state, 'SETTLING');
  const r = resume(settling, T0);
  assert.equal(r.ctx.state, 'CHAIN_PENDING');
  assert.equal(run(r.ctx, [{ type: 'RECOVERED', delegate: D, unresolved: 0 }]).ctx.state, 'NEEDS_FEES');
});

test('review of dd622b7 (2): the run keeps its unsettled-channel notice through a miner wait before the follow-on batch', () => {
  const late = T0 + MAX_BATCH_SECONDS * 1000;
  const cut = run(opened({ tasks: [task('a'), task('b')] }), [{ type: 'TURN_DONE', delegate: D, taskId: 'a', answer: 'A', channelId: '0xc1', gn: '1' }], late).ctx;
  const second = run(cut, [{ type: 'SETTLED', delegate: D, closed: [], orphaned: [{ channel: '0xc1', endsAt: late + 600_000 }], orphanedNew: ['0xc1'], unresolved: [] }], late).ctx;
  assert.equal(second.state, 'OPENING');
  const waiting = run(second, [{ type: 'DIRECT_OPEN_FAILED', delegate: D, kind: 'no_miner' }], late);
  assert.equal(waiting.ctx.state, 'MINER_UNAVAILABLE');
  assert.equal(waiting.ctx.notice, 'CHANNEL_NOT_SETTLED', 'still said while waiting');
  const tag = waiting.ctx.spend.wait;
  const reopened = run(waiting.ctx, [{ type: 'BACKOFF_ELAPSED', tag }], late + 60_000).ctx;
  assert.equal(reopened.state, 'OPENING');
  const end = run(reopened, [
    { type: 'DIRECT_OPENED', delegate: D, miner: 'ecamli' },
    { type: 'TURN_DONE', delegate: D, taskId: 'b', answer: 'B', channelId: '0xc2', gn: '1' },
    { type: 'HOLD_ENDED', tag: late + 70_000 },
    { type: 'SETTLED', delegate: D, closed: ['0xc2'], orphaned: [{ channel: '0xc1', endsAt: late + 600_000 }], orphanedNew: [], unresolved: [] },
  ], late + 70_000);
  assert.equal(end.ctx.state, 'READY');
  assert.equal(end.ctx.notice, 'CHANNEL_NOT_SETTLED');
});

// A run whose first batch left 0xc1 unsettled and whose follow-on batch waits for a miner.
function waitingAfterOrphan() {
  const late = T0 + MAX_BATCH_SECONDS * 1000;
  const cut = run(opened({ tasks: [task('a'), task('b')] }), [{ type: 'TURN_DONE', delegate: D, taskId: 'a', answer: 'A', channelId: '0xc1', gn: '1' }], late).ctx;
  const second = run(cut, [{ type: 'SETTLED', delegate: D, closed: [], orphaned: [{ channel: '0xc1', endsAt: late + 600_000 }], orphanedNew: ['0xc1'], unresolved: [] }], late).ctx;
  const waiting = run(second, [{ type: 'DIRECT_OPEN_FAILED', delegate: D, kind: 'no_miner' }], late).ctx;
  assert.equal(waiting.state, 'MINER_UNAVAILABLE');
  return { waiting, late };
}

test('review of 2183b37 (1): an orphan refunded during the run is no longer said as "not settled" when the run ends', () => {
  const { waiting, late } = waitingAfterOrphan();
  const refunded = run(waiting, [{ type: 'REFUNDS_DONE', delegate: D, results: [{ channel: '0xc1', outcome: 'refunded' }] }], late + 700_000).ctx;
  assert.equal(refunded.notice, 'CHANNEL_REFUNDED');
  assert.deepEqual(refunded.direct.runOrphans ?? [], [], 'nothing of this run is left waiting');
  // Stop during the wait, and a wait that ends with nothing queued: neither says "not settled".
  const stopped = run(refunded, [{ type: 'STOP' }], late + 700_000).ctx;
  assert.equal(stopped.state, 'READY');
  assert.equal(stopped.notice, null);
  const emptied = run(refunded, [{ type: 'REMOVE_TASK', taskId: 'b' }], late + 700_000).ctx;
  const ended = run(emptied, [{ type: 'BACKOFF_ELAPSED', tag: emptied.spend.wait }], late + 700_000).ctx;
  assert.equal(ended.state, 'READY');
  assert.notEqual(ended.notice, 'CHANNEL_NOT_SETTLED');
  // A refund not due yet keeps the run's report.
  assert.deepEqual(run(waiting, [{ type: 'REFUNDS_DONE', delegate: D, results: [{ channel: '0xc1', outcome: 'not_yet' }] }], late).ctx.direct.runOrphans, ['0xc1']);
});

test('review of 2183b37: Stop during a miner wait, and a wait that ends with nothing queued, still say the run\'s unsettled channel', () => {
  const { waiting, late } = waitingAfterOrphan();
  const stopped = run(waiting, [{ type: 'STOP' }], late + 1_000).ctx;
  assert.equal(stopped.state, 'READY');
  assert.equal(stopped.notice, 'CHANNEL_NOT_SETTLED');
  const emptied = run(waiting, [{ type: 'REMOVE_TASK', taskId: 'b' }], late + 1_000).ctx;
  const ended = run(emptied, [{ type: 'BACKOFF_ELAPSED', tag: emptied.spend.wait }], late + 60_000).ctx;
  assert.equal(ended.state, 'READY');
  assert.equal(ended.notice, 'CHANNEL_NOT_SETTLED');
});

test('review of 2183b37 (2): a batch that settles straight into a miner wait carries its unsettled channel to the run\'s end', () => {
  const o = opened({ tasks: [task('a'), task('b')] });
  const refused = run(o, [
    { type: 'TURN_DONE', delegate: D, taskId: 'a', answer: 'A', channelId: '0xc1', gn: '1' },
    { type: 'TURN_FAILED', delegate: D, taskId: 'b', kind: 'miner_rejected' },
  ]).ctx;
  assert.equal(refused.state, 'SETTLING');
  const waiting = run(refused, [{ type: 'SETTLED', delegate: D, closed: [], orphaned: [{ channel: '0xc1', endsAt: T0 + 600_000 }], orphanedNew: ['0xc1'], unresolved: [] }]).ctx;
  assert.equal(waiting.state, 'MINER_UNAVAILABLE');
  assert.equal(waiting.notice, 'CHANNEL_NOT_SETTLED');
  const reopened = run(waiting, [{ type: 'BACKOFF_ELAPSED', tag: waiting.spend.wait }], T0 + 60_000).ctx;
  assert.equal(reopened.state, 'OPENING');
  const end = run(reopened, [
    { type: 'DIRECT_OPENED', delegate: D, miner: 'ecamli' },
    { type: 'TURN_DONE', delegate: D, taskId: 'b', answer: 'B', channelId: '0xc2', gn: '1' },
    { type: 'HOLD_ENDED', tag: T0 + 70_000 },
    { type: 'SETTLED', delegate: D, closed: ['0xc2'], orphaned: [{ channel: '0xc1', endsAt: T0 + 600_000 }], orphanedNew: [], unresolved: [] },
  ], T0 + 70_000);
  assert.equal(end.ctx.state, 'READY');
  assert.equal(end.ctx.notice, 'CHANNEL_NOT_SETTLED');
});

test('review of 2183b37 (4): a reload while a fee-blocked batch settles shows the fee reason during the chain check', () => {
  const settling = run(opened(), [{ type: 'SPEND_BLOCKED', delegate: D, kind: 'fees', message: '1010: Invalid Transaction: Inability to pay some fees' }]).ctx;
  const r = resume(settling, T0);
  assert.equal(r.ctx.state, 'CHAIN_PENDING');
  assert.equal(r.ctx.error?.code, 'NEEDS_FEES');
});

// Review of 5ad6486: the run keeps the ids of its own unsettled channels, not a yes/no flag.
const lateAt = T0 + MAX_BATCH_SECONDS * 1000;
/** Batch 1 hits the time limit leaving 0xc1 unsettled; batch 2 opens (0xc1's refund not due yet) and answers b in 0xc2. */
function secondBatchRunning(tasks) {
  const cut = run(opened({ tasks }), [{ type: 'TURN_DONE', delegate: D, taskId: 'a', answer: 'A', channelId: '0xc1', gn: '1' }], lateAt).ctx;
  const opening = run(cut, [{ type: 'SETTLED', delegate: D, closed: [], orphaned: [{ channel: '0xc1', endsAt: lateAt + 600_000 }], orphanedNew: ['0xc1'], unresolved: [] }], lateAt).ctx;
  assert.equal(opening.state, 'OPENING');
  assert.deepEqual(opening.direct.runOrphans, ['0xc1']);
  return run(opening, [
    { type: 'REFUNDS_DONE', delegate: D, results: [{ channel: '0xc1', outcome: 'not_yet' }] },
    { type: 'DIRECT_OPENED', delegate: D, miner: 'ecamli' },
    { type: 'TURN_DONE', delegate: D, taskId: 'b', answer: 'B', channelId: '0xc2', gn: '1' },
  ], lateAt + 10_000).ctx;
}

test('review of dc57463: a reload while PAUSED drops a channel the page-load check found settled late, so READY stops saying "not settled"', () => {
  // The page-load journal check runs in every state (resume pushes RECOVER_JOURNAL), but only CHAIN_PENDING
  // read its closed list. A channel the miner settled late therefore stayed on the run's list, and the wait's
  // end repeated the message about a channel that was settled.
  const late = T0 + MAX_BATCH_SECONDS * 1000;
  const cut = run(opened({ tasks: [task('a'), task('b'), task('c')] }), [{ type: 'TURN_DONE', delegate: D, taskId: 'a', answer: 'A', channelId: '0xc1', gn: '1' }], late).ctx;
  const second = run(cut, [{ type: 'SETTLED', delegate: D, closed: [], orphaned: [{ channel: '0xc1', endsAt: late + 600_000 }], orphanedNew: ['0xc1'], unresolved: [] }], late).ctx;
  assert.equal(second.state, 'OPENING');
  const paused = run(second, [{ type: 'DIRECT_OPEN_FAILED', delegate: D, kind: 'network' }], late + 1_000).ctx;
  assert.equal(paused.state, 'PAUSED');
  assert.deepEqual(paused.direct.runOrphans, ['0xc1']);
  // The reload's check: the chain now shows 0xc1 closed (the miner settled it late).
  const checked = run(paused, [{ type: 'RECOVERED', delegate: D, unresolved: 0, closed: ['0xc1'] }]).ctx;
  assert.equal(checked.state, 'PAUSED', 'the state is unchanged: only the list and the message move');
  assert.equal(checked.direct.runOrphans, undefined, 'the chain said it closed');
  const back = run(checked, [{ type: 'HEALTH_RESULT', ok: true }], late + 900_000).ctx;
  assert.equal(back.state, 'READY');
  assert.notEqual(back.notice, 'CHANNEL_NOT_SETTLED');
  // A check that names nothing closed changes nothing at all (no state copied, no save).
  const untouched = run(paused, [{ type: 'RECOVERED', delegate: D, unresolved: 0, closed: [] }]);
  assert.deepEqual(untouched.ctx.direct.runOrphans, ['0xc1']);
  assert.deepEqual(types(untouched.effects), []);
});

test('review of a69f0f6 (1): a settle report that lists nothing (the chain could not be read) never wipes an earlier batch\'s unsettled channel', () => {
  // CLOSE_DIRECT sends a placeholder with every list empty when close() failed and the chain could not be
  // read. Treating "not in e.orphaned" as "it settled" dropped the run's channel and lost the message.
  const late = T0 + MAX_BATCH_SECONDS * 1000;
  const cut = run(opened({ tasks: [task('a'), task('b'), task('c')] }), [{ type: 'TURN_DONE', delegate: D, taskId: 'a', answer: 'A', channelId: '0xc1', gn: '1' }], late).ctx;
  const second = run(cut, [{ type: 'SETTLED', delegate: D, closed: [], orphaned: [{ channel: '0xc1', endsAt: late + 600_000 }], orphanedNew: ['0xc1'], unresolved: [] }], late).ctx;
  assert.equal(second.state, 'OPENING');
  const ran = run(second, [
    { type: 'DIRECT_OPENED', delegate: D, miner: 'ecamli' },
    { type: 'TURN_DONE', delegate: D, taskId: 'b', answer: 'B', channelId: '0xc2', gn: '1' },
    { type: 'TURN_DONE', delegate: D, taskId: 'c', answer: 'C', channelId: '0xc2', gn: '1' },
    { type: 'HOLD_ENDED', tag: late + 10_000 },
  ], late + 10_000).ctx;
  assert.equal(ran.state, 'SETTLING');
  const end = run(ran, [{ type: 'SETTLED', delegate: D, closed: [], orphaned: [], orphanedNew: [], unresolved: [] }], late + 20_000).ctx;
  assert.deepEqual(end.direct.runOrphans, ['0xc1'], 'the earlier channel is still unsettled: the placeholder says nothing');
  assert.equal(end.state, 'READY');
  assert.equal(end.notice, 'CHANNEL_NOT_SETTLED');
});

test('review of a69f0f6 (2): a channel the chain check finds settled late stops being reported as "not settled"', () => {
  // RECOVER_JOURNAL's report carries `closed` now. The SDK's reconcile can mark a channel closed when the
  // miner settled it late, and the refund pass then skips it, so nothing else would ever drop it.
  const settling = run(opened(), [{ type: 'TURN_UNKNOWN', delegate: D, taskId: 'a', message: 'lost' }]).ctx;
  const pending = run(settling, [{ type: 'SETTLED', delegate: D, closed: [], orphaned: [{ channel: '0xc1', endsAt: T0 + 600_000 }], orphanedNew: ['0xc1'], unresolved: ['0xtx'] }]).ctx;
  assert.equal(pending.state, 'CHAIN_PENDING');
  assert.deepEqual(pending.direct.runOrphans, ['0xc1']);
  const done = run(pending, [{ type: 'RECOVERED', delegate: D, unresolved: 0, closed: ['0xc1'] }]).ctx;
  assert.equal(done.state, 'READY');
  assert.equal(done.direct.runOrphans, undefined, 'the chain said it closed');
  assert.notEqual(done.notice, 'CHANNEL_NOT_SETTLED');
  // A chain check that names nothing closed keeps the channel on the list, as before.
  const kept = run(pending, [{ type: 'RECOVERED', delegate: D, unresolved: 0, closed: [] }]).ctx;
  assert.deepEqual(kept.direct.runOrphans, ['0xc1']);
  assert.equal(kept.notice, 'CHANNEL_NOT_SETTLED');
});

test('review of 5ad6486 (1): a run channel the miner settled late leaves the run\'s list: no "not settled" at Stop, an emptied queue, or a follow-on with no miner', () => {
  // The SDK's close re-checks the whole journal: 0xc1, settled late, is reported closed.
  const settling = run(secondBatchRunning([task('a'), task('b'), task('c')]), [{ type: 'TURN_FAILED', delegate: D, taskId: 'c', kind: 'miner_rejected' }], lateAt + 20_000).ctx;
  const waiting = run(settling, [{ type: 'SETTLED', delegate: D, closed: ['0xc1', '0xc2'], orphaned: [], orphanedNew: [], unresolved: [] }], lateAt + 30_000).ctx;
  assert.equal(waiting.state, 'MINER_UNAVAILABLE');
  assert.equal(waiting.direct.runOrphans, undefined);
  const stopped = run(waiting, [{ type: 'STOP' }], lateAt + 40_000).ctx;
  assert.equal(stopped.state, 'READY');
  assert.equal(stopped.notice, null);
  const emptied = run(waiting, [{ type: 'REMOVE_TASK', taskId: 'c' }], lateAt + 31_000).ctx;
  const ended = run(emptied, [{ type: 'BACKOFF_ELAPSED', tag: emptied.spend.wait }], lateAt + 90_000).ctx;
  assert.equal(ended.state, 'READY');
  assert.equal(ended.notice, null);
  // A follow-on batch (time limit again) that finds no miner.
  const late2 = lateAt + 10_000 + MAX_BATCH_SECONDS * 1000;
  const cut = run(secondBatchRunning([task('a'), task('b'), task('c'), task('d')]), [{ type: 'TURN_DONE', delegate: D, taskId: 'c', answer: 'C', channelId: '0xc2', gn: '2' }], late2).ctx;
  const opening = run(cut, [{ type: 'SETTLED', delegate: D, closed: ['0xc1', '0xc2'], orphaned: [], orphanedNew: [], unresolved: [] }], late2).ctx;
  assert.equal(opening.state, 'OPENING');
  const noMiner = run(opening, [{ type: 'DIRECT_OPEN_FAILED', delegate: D, kind: 'no_miner' }], late2).ctx;
  assert.equal(noMiner.state, 'MINER_UNAVAILABLE');
  assert.notEqual(noMiner.notice, 'CHANNEL_NOT_SETTLED');
});

test('review of 5ad6486 (1): an older run\'s orphan never makes this run say "not settled", at its end or after a refund', () => {
  const end = run(settleHeld(secondBatchRunning([task('a'), task('b')])), [{ type: 'SETTLED', delegate: D, closed: ['0xc1', '0xc2'], orphaned: [{ channel: '0xold', endsAt: lateAt + 999_000 }], orphanedNew: [], unresolved: [] }], lateAt + 30_000);
  assert.equal(end.ctx.state, 'READY');
  assert.notEqual(end.ctx.notice, 'CHANNEL_NOT_SETTLED');
  assert.ok(end.effects.some((x) => x.type === 'SCHEDULE' && x.event.type === 'REFUND_TICK'), 'the older orphan keeps its refund timer');
  // This run's channel refunded while an older one's refund is still unknown.
  const cut = run(opened({ tasks: [task('a'), task('b')] }), [{ type: 'TURN_DONE', delegate: D, taskId: 'a', answer: 'A', channelId: '0xc1', gn: '1' }], lateAt).ctx;
  const second = run(cut, [{ type: 'SETTLED', delegate: D, closed: [], orphaned: [{ channel: '0xold', endsAt: lateAt }, { channel: '0xc1', endsAt: lateAt + 600_000 }], orphanedNew: ['0xc1'], unresolved: [] }], lateAt).ctx;
  assert.deepEqual(second.direct.runOrphans, ['0xc1']);
  const waiting = run(second, [{ type: 'DIRECT_OPEN_FAILED', delegate: D, kind: 'no_miner' }], lateAt).ctx;
  const refunded = run(waiting, [{ type: 'REFUNDS_DONE', delegate: D, results: [{ channel: '0xold', outcome: 'unknown' }, { channel: '0xc1', outcome: 'refunded' }] }], lateAt + 700_000).ctx;
  assert.equal(refunded.notice, 'CHANNEL_REFUNDED');
  const stopped = run(refunded, [{ type: 'STOP' }], lateAt + 700_000).ctx;
  assert.equal(stopped.state, 'READY');
  assert.notEqual(stopped.notice, 'CHANNEL_NOT_SETTLED');
});

test('review of 5ad6486 (2): every refund result is saved: a reload during the wait never brings back an answered "not settled"', () => {
  const cut = run(opened({ tasks: [task('a'), task('b')] }), [{ type: 'TURN_DONE', delegate: D, taskId: 'a', answer: 'A', channelId: '0xc1', gn: '1' }], lateAt).ctx;
  const second = run(cut, [{ type: 'SETTLED', delegate: D, closed: [], orphaned: [{ channel: '0xc1', endsAt: lateAt + 600_000 }], orphanedNew: ['0xc1'], unresolved: [] }], lateAt).ctx;
  const waiting = run(second, [{ type: 'DIRECT_OPEN_FAILED', delegate: D, kind: 'no_miner' }], lateAt).ctx;
  const refund = run(waiting, [{ type: 'REFUNDS_DONE', delegate: D, results: [{ channel: '0xc1', outcome: 'refunded' }] }], lateAt + 700_000);
  assert.ok(types(refund.effects).includes('PERSIST'));
  const r = resume(refund.ctx, lateAt + 710_000);
  assert.equal(r.ctx.state, 'READY');
  assert.notEqual(r.ctx.notice, 'CHANNEL_NOT_SETTLED');
});

test('review of 5ad6486 (3): a run that ends on the tap limit or through the chain check still says its unsettled channel', () => {
  const cut = run(opened({ tasks: [task('a'), task('b')] }), [{ type: 'TURN_DONE', delegate: D, taskId: 'a', answer: 'A', channelId: '0xc1', gn: '1' }], lateAt).ctx;
  let ctx = run(cut, [{ type: 'SETTLED', delegate: D, closed: [], orphaned: [{ channel: '0xc1', endsAt: lateAt + 600_000 }], orphanedNew: ['0xc1'], unresolved: [] }], lateAt).ctx;
  ctx = run(ctx, [{ type: 'DIRECT_OPEN_FAILED', delegate: D, kind: 'no_miner' }], lateAt).ctx;
  // Under the per-tap limit (security audit's merge, 24 Nov) five failed openings reach the tap's last
  // batch before the failure count could reach PAUSED, so this run ends on the tap limit. The unsettled
  // channel must still be said there: a new tap clears the run's list, so a message dropped here is lost.
  for (let i = 0; i < 5; i += 1) ctx = run(ctx, [{ type: 'BACKOFF_ELAPSED', tag: ctx.spend.wait }, { type: 'DIRECT_OPEN_FAILED', delegate: D, kind: 'no_miner' }], lateAt + (i + 1) * 60_000).ctx;
  assert.equal(ctx.state, 'READY');
  assert.equal(ctx.notice, 'CHANNEL_NOT_SETTLED');
  assert.deepEqual(ctx.direct.runOrphans, ['0xc1']);
  // A batch that ends with its own orphan and an unresolved purchase: the chain check, then READY.
  const settling = run(opened(), [{ type: 'TURN_UNKNOWN', delegate: D, taskId: 'a', message: 'lost' }]).ctx;
  const pending = run(settling, [{ type: 'SETTLED', delegate: D, closed: [], orphaned: [{ channel: '0xc1', endsAt: T0 + 600_000 }], orphanedNew: ['0xc1'], unresolved: ['0xtx'] }]).ctx;
  assert.equal(pending.state, 'CHAIN_PENDING');
  assert.equal(pending.notice, 'CHANNEL_NOT_SETTLED');
  const done = run(pending, [{ type: 'RECOVERED', delegate: D, unresolved: 0 }]).ctx;
  assert.equal(done.state, 'READY');
  assert.equal(done.notice, 'CHANNEL_NOT_SETTLED');
  // ...but not once that channel came back.
  const back2 = run(pending, [{ type: 'REFUNDS_DONE', delegate: D, results: [{ channel: '0xc1', outcome: 'closed' }] }, { type: 'RECOVERED', delegate: D, unresolved: 0 }]).ctx;
  assert.notEqual(back2.notice, 'CHANNEL_NOT_SETTLED');
});

test('review of 5ad6486: the run\'s list never reaches the next tap, whatever way the run ended', () => {
  const exitOf = (kind) => {
    const s = run(opened(), [{ type: 'SPEND_BLOCKED', delegate: D, kind, message: kind }]).ctx;
    return run(s, [{ type: 'SETTLED', delegate: D, closed: [], orphaned: [{ channel: '0xc1', endsAt: T0 + 600_000 }], orphanedNew: ['0xc1'], unresolved: [] }]).ctx;
  };
  const toReady = {
    NEEDS_FEES: (c) => run(c, [{ type: 'TOP_UP_FEES' }, { type: 'FEE_RESULT', delegate: D, outcome: 'ok' }]).ctx,
    PAUSED: (c) => run(c, [{ type: 'HEALTH_RESULT', ok: true }]).ctx,
    READY: (c) => c,
    MINER_UNAVAILABLE: (c) => run(c, [{ type: 'STOP' }]).ctx,
  };
  for (const kind of ['fees', 'network', 'limits', 'stale_head']) {
    const exit = exitOf(kind);
    assert.deepEqual(exit.direct.runOrphans, ['0xc1'], `${kind}: kept on ${exit.state}`);
    const back = toReady[exit.state](exit);
    assert.equal(back.state, 'READY', `${kind}: ${back.state}`);
    const next = run(back, [{ type: 'ADD_TASK', task: task('z') }, { type: 'USE_MY_FLOP' }, { type: 'DIRECT_OPEN_FAILED', delegate: D, kind: 'no_miner' }], T0 + 1_000_000).ctx;
    assert.equal(next.state, 'MINER_UNAVAILABLE', kind);
    assert.notEqual(next.notice, 'CHANNEL_NOT_SETTLED', `${kind}: leaked into the next run`);
  }
});
test('a batch with a refused question goes to the counted waits: 6 channels a tap at most', () => {
  // Review of the merge (24 Nov): a refusal fails just that question and the batch goes on; when the batch
  // reaches its limit, it goes to the counted waits.
  const tasks = Array.from({ length: 40 }, (_, i) => task(`t${i}`));
  let ctx = run(ready({ tasks }), [{ type: 'USE_MY_FLOP' }]).ctx;
  let opens = 1;
  let now = T0;
  for (let guard = 0; guard < 40 && ctx.state === 'OPENING'; guard += 1) {
    ctx = run(ctx, [{ type: 'DIRECT_OPENED', delegate: key1.delegate, miner: 'ecamli' }], now).ctx;
    const startedAt = now;
    for (let k = 1; ctx.state === 'SPENDING' && k <= 6; k += 1) {
      const running = ctx.tasks.find((t) => t.status === 'running');
      now = startedAt + k * 60_000;
      ctx = run(ctx, [{ type: 'TURN_FAILED', delegate: key1.delegate, taskId: running.id, kind: 'turn_refused', message: 'The miner refused this question.' }], now).ctx;
    }
    const settled = run(ctx, [{ type: 'SETTLED', delegate: key1.delegate, closed: [], orphaned: [], orphanedNew: [], unresolved: [] }], now);
    ctx = settled.ctx;
    if (ctx.state === 'OPENING') { opens += 1; continue; }
    const wait = settled.effects.find((e) => e.type === 'SCHEDULE' && e.event.type === 'BACKOFF_ELAPSED');
    if (!wait) break;
    now = wait.at;
    const again = run(ctx, [wait.event], now);
    ctx = again.ctx;
    if (again.effects.some((e) => e.type === 'OPEN_DIRECT')) opens += 1;
  }
  assert.ok(opens <= 1 + APP.backoffSeconds.length, `${opens} channels opened in one tap`);
  assert.equal(ctx.state, 'PAUSED');
});

test('a batch that answered everything up to the 330 s limit goes on to the next batch', () => {
  const tasks = Array.from({ length: 5 }, (_, i) => task(`t${i}`));
  let ctx = opened({ tasks });
  for (let k = 1; k <= 3; k += 1) {
    const running = ctx.tasks.find((t) => t.status === 'running');
    ctx = run(ctx, [{ type: 'TURN_DONE', delegate: key1.delegate, taskId: running.id, answer: 'A', channelId: '0xc1', gn: '1' }], T0 + k * 115_000).ctx;
  }
  assert.equal(ctx.state, 'SETTLING');
  assert.equal(run(ctx, [{ type: 'SETTLED', delegate: key1.delegate, closed: ['0xc1'], orphaned: [], orphanedNew: [], unresolved: [] }], T0 + 400_000).ctx.state, 'OPENING');
});

test('follow-on batches stop at 6 a tap, then READY', () => {
  // Review of a28c8d9 (24 Nov): the per-tap limit ends a run of follow-on batches.
  const tasks = Array.from({ length: 8 }, (_, i) => task(`t${i}`));
  let ctx = run(ready({ tasks }), [{ type: 'USE_MY_FLOP' }]).ctx;
  let opens = 1;
  let now = T0;
  for (let guard = 0; guard < 20 && ctx.state === 'OPENING'; guard += 1) {
    ctx = run(ctx, [{ type: 'DIRECT_OPENED', delegate: key1.delegate, miner: 'ecamli' }], now).ctx;
    const running = ctx.tasks.find((t) => t.status === 'running');
    now += 340_000;
    ctx = run(ctx, [{ type: 'TURN_DONE', delegate: key1.delegate, taskId: running.id, answer: 'A', channelId: `0xc${opens}`, gn: '1' }], now).ctx;
    const settled = run(ctx, [{ type: 'SETTLED', delegate: key1.delegate, closed: [`0xc${opens}`], orphaned: [], orphanedNew: [], unresolved: [] }], now);
    ctx = settled.ctx;
    if (settled.effects.some((e) => e.type === 'OPEN_DIRECT')) opens += 1;
  }
  assert.equal(opens, APP.maxBatchesPerTap, `${opens} batches in one tap`);
  assert.equal(ctx.state, 'READY');
  assert.equal(ctx.notice, 'TAP_LIMIT');
  assert.equal(ctx.tasks.filter((t) => t.status === 'queued').length, 8 - APP.maxBatchesPerTap);
  // A new tap starts a new count.
  const again = run(ctx, [{ type: 'USE_MY_FLOP' }]);
  assert.equal(again.ctx.state, 'OPENING');
  assert.equal(again.ctx.spend.batches, 1);
});

test('the per-tap batch count includes the retries after a miner wait (the 6th opening is the last)', () => {
  let ctx = run(ready(), [{ type: 'USE_MY_FLOP' }]).ctx;
  let opens = 1;
  for (let i = 0; i < 10; i += 1) {
    const failed = run(ctx, [{ type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'no_miner' }]);
    ctx = failed.ctx;
    const wait = failed.effects.find((e) => e.type === 'SCHEDULE' && e.event.type === 'BACKOFF_ELAPSED');
    if (!wait) break;
    const again = run(ctx, [wait.event]);
    ctx = again.ctx;
    if (again.effects.some((e) => e.type === 'OPEN_DIRECT')) opens += 1;
  }
  assert.ok(opens <= APP.maxBatchesPerTap, `${opens} openings`);
  assert.equal(ctx.state, 'PAUSED');
});

test('the tap limit after a follow-up batch and failed openings: READY with "tap again" (not PAUSED), the 6th opening the last', () => {
  // Review of the round-3 fixes (24 Nov): this branch (BACKOFF_ELAPSED at the limit) had no test.
  const tasks = Array.from({ length: 4 }, (_, i) => task(`t${i}`));
  let ctx = opened({ tasks });
  ctx = run(ctx, [{ type: 'TURN_DONE', delegate: key1.delegate, taskId: 't0', answer: 'A', channelId: '0xc1', gn: '1' }], T0 + 331_000).ctx;
  let r = run(ctx, [{ type: 'SETTLED', delegate: key1.delegate, closed: ['0xc1'], orphaned: [], orphanedNew: [], unresolved: [] }], T0 + 400_000);
  assert.equal(r.ctx.state, 'OPENING');
  let opens = 2;
  ctx = r.ctx;
  for (let i = 0; i < 10 && ctx.state === 'OPENING'; i += 1) {
    const failed = run(ctx, [{ type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'no_miner' }]);
    const wait = failed.effects.find((e) => e.type === 'SCHEDULE' && e.event.type === 'BACKOFF_ELAPSED');
    if (!wait) { ctx = failed.ctx; break; }
    r = run(failed.ctx, [wait.event]);
    ctx = r.ctx;
    if (r.effects.some((e) => e.type === 'OPEN_DIRECT')) opens += 1;
  }
  assert.equal(opens, APP.maxBatchesPerTap);
  assert.equal(ctx.state, 'READY');
  assert.equal(ctx.notice, 'TAP_LIMIT');
});

test('review of e6330ca (2): a failure in the tap\'s last batch goes straight to READY with "tap again", never a wait that could only end there', () => {
  // Reproduced by the reviewer: after the 6th batch a failure still showed "Trying again (wait n of 5)" for
  // 1–5 minutes, offering only Stop, then went to READY having tried nothing.
  const last = (ctx) => ({ ...ctx, spend: { ...ctx.spend, batches: APP.maxBatchesPerTap } });
  // An opening that fails (nothing bought).
  const openingFail = run(last(run(ready(), [{ type: 'USE_MY_FLOP' }]).ctx), [{ type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'no_miner' }]);
  assert.equal(openingFail.ctx.state, 'READY');
  assert.equal(openingFail.ctx.notice, 'TAP_LIMIT');
  assert.equal(openingFail.ctx.error, null);
  assert.ok(!openingFail.all.some((e) => e.type === 'SCHEDULE'), JSON.stringify(openingFail.all));
  assert.deepEqual(openingFail.ctx.tasks.map((t) => t.status), ['queued', 'queued']);
  // A miner refusing a question in the last batch: the batch settles, then READY, the question queued again.
  const refused = run(last(opened()), [
    { type: 'TURN_FAILED', delegate: key1.delegate, taskId: 'a', kind: 'miner_rejected', message: 'busy' },
    { type: 'SETTLED', delegate: key1.delegate, closed: ['0xc1'], orphaned: [], orphanedNew: [], unresolved: [] },
  ]);
  assert.equal(refused.ctx.state, 'READY');
  assert.equal(refused.ctx.notice, 'TAP_LIMIT');
  assert.ok(!refused.all.some((e) => e.type === 'SCHEDULE' && e.event.type === 'BACKOFF_ELAPSED'));
  assert.equal(refused.ctx.tasks.find((t) => t.id === 'a').status, 'queued');
  // A channel left unsettled: its notice (money) is the one shown, and its refund timer still runs.
  const orphan = run(last(opened()), [
    { type: 'TURN_FAILED', delegate: key1.delegate, taskId: 'a', kind: 'miner_rejected', message: 'busy' },
    { type: 'SETTLED', delegate: key1.delegate, closed: [], orphaned: [{ channel: '0xc1', endsAt: T0 + 900_000 }], orphanedNew: ['0xc1'], unresolved: [] },
  ]);
  assert.deepEqual([orphan.ctx.state, orphan.ctx.notice], ['READY', 'CHANNEL_NOT_SETTLED']);
  assert.ok(orphan.all.some((e) => e.type === 'SCHEDULE' && e.event.type === 'REFUND_TICK'));
  // One batch earlier, the wait still runs (and its retry is the last batch).
  const before = run(run(ready(), [{ type: 'USE_MY_FLOP' }]).ctx, [{ type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'no_miner' }]);
  assert.equal(before.ctx.state, 'MINER_UNAVAILABLE');
});

// ── NEXT MINER (26 Nov): a miner that refuses before anything is bought does not block the others ────
const ids = NETWORK.miners.map((m) => m.id);
const settledNothing = { type: 'SETTLED', delegate: key1.delegate, closed: [], orphaned: [], orphanedNew: [], unresolved: [] };
const refusedBeforeBuying = (bought) => ({ type: 'TURN_FAILED', delegate: key1.delegate, taskId: 'a', kind: 'miner_rejected', message: 'miner has no finalized calibrated capacity', ...(bought === undefined ? {} : { bought }) });
const openedOn = (miner, extra = {}) => run(ready(extra), [{ type: 'USE_MY_FLOP' }, { type: 'DIRECT_OPENED', delegate: key1.delegate, miner }]).ctx;

test('NEXT MINER: devnet lists more than one miner, each id once', () => {
  assert.ok(ids.length >= 2, 'the fallback needs a second miner');
  assert.equal(new Set(ids).size, ids.length);
});

test('NEXT MINER: a first purchase refused before anything was bought → settle (lets the lock go), then OPENING at once on the next miner', () => {
  const r = run(openedOn(ids[0]), [refusedBeforeBuying(false)]);
  assert.equal(r.ctx.state, 'SETTLING');
  assert.equal(r.ctx.direct.after, 'NEXT_MINER');
  assert.deepEqual(r.ctx.spend.passedOver, [ids[0]]);
  assert.equal(r.ctx.tasks[0].status, 'queued', 'never answered: back in the queue');
  const next = run(r.ctx, [settledNothing]);
  assert.equal(next.ctx.state, 'OPENING');
  assert.ok(types(next.effects).includes('OPEN_DIRECT'));
  assert.ok(!next.effects.some((e) => e.type === 'SCHEDULE' && e.event.type === 'BACKOFF_ELAPSED'), 'no wait');
  assert.equal(next.ctx.spend.failures, 0, 'not a counted wait');
  assert.equal(next.ctx.spend.batches, 1, 'not a new batch: nothing was bought');
  assert.deepEqual(next.ctx.spend.passedOver, [ids[0]], 'the refusing miner sits out the round');
  assert.equal(next.ctx.direct.miner, null);
});

test('NEXT MINER never after a purchase: a refusal that may follow one (no "bought: false") keeps the counted waits', () => {
  for (const bought of [undefined, true]) {
    const r = run(openedOn(ids[0]), [refusedBeforeBuying(bought), settledNothing]);
    assert.equal(r.ctx.state, 'MINER_UNAVAILABLE', String(bought));
    assert.equal(r.ctx.spend.failures, 1);
    assert.equal(r.ctx.spend.passedOver, undefined);
  }
  // The batch already has an answer, so it bought a channel, whatever the event says.
  let ctx = openedOn(ids[0]);
  ctx = run(ctx, [{ type: 'TURN_DONE', delegate: key1.delegate, taskId: 'a', answer: 'x', channelId: '0xc1', gn: '1' }]).ctx;
  const after = run(ctx, [{ ...refusedBeforeBuying(false), taskId: 'b' }, settledNothing]);
  assert.equal(after.ctx.state, 'MINER_UNAVAILABLE');
  // "allowance" refused before signing (a worst-case turn priced above the channel ceiling) moves on too.
  const priced = run(openedOn(ids[0]), [{ ...refusedBeforeBuying(false), kind: 'allowance' }, settledNothing]);
  assert.equal(priced.ctx.state, 'OPENING');
});

test('NEXT MINER: "Stop" pressed during the refused turn or while it settles ends the run: READY, no next miner', () => {
  const during = run(openedOn(ids[0]), [{ type: 'STOP' }, refusedBeforeBuying(false), settledNothing]);
  assert.equal(during.ctx.state, 'READY');
  assert.ok(!types(during.all).includes('OPEN_DIRECT'));
  const settling = run(openedOn(ids[0]), [refusedBeforeBuying(false), { type: 'STOP' }, settledNothing]);
  assert.equal(settling.ctx.state, 'READY');
  assert.ok(!types(settling.effects).includes('OPEN_DIRECT'));
});

test('NEXT MINER: an unresolved purchase in the settle report still goes to CHAIN_PENDING first', () => {
  const r = run(openedOn(ids[0]), [refusedBeforeBuying(false), { ...settledNothing, unresolved: ['0xtx'] }]);
  assert.equal(r.ctx.state, 'CHAIN_PENDING');
});

test('NEXT MINER: when every listed miner has refused before buying, the round ends in the counted wait, and the wait starts a new round', () => {
  let ctx = openedOn(ids[0]);
  for (let i = 0; i < ids.length; i += 1) {
    const r = run(ctx, [refusedBeforeBuying(false), settledNothing]);
    if (i < ids.length - 1) {
      assert.equal(r.ctx.state, 'OPENING', `after ${ids[i]}`);
      ctx = run(r.ctx, [{ type: 'DIRECT_OPENED', delegate: key1.delegate, miner: ids[i + 1] }]).ctx;
    } else {
      assert.equal(r.ctx.state, 'MINER_UNAVAILABLE', 'all have sat out: the 1-minute wait');
      assert.equal(r.ctx.spend.failures, 1);
      assert.equal(r.ctx.spend.passedOver, undefined, 'the next round tries every miner again');
      const sched = r.effects.find((e) => e.type === 'SCHEDULE' && e.event.type === 'BACKOFF_ELAPSED');
      const again = run(r.ctx, [sched.event]);
      assert.equal(again.ctx.state, 'OPENING');
      assert.equal(again.ctx.spend.passedOver, undefined);
    }
  }
});

test('NEXT MINER: the open itself refusing the miner it picked → the next miner at once; no miner named, a chain error, or Stop keep their edges', () => {
  const opening = run(ready(), [{ type: 'USE_MY_FLOP' }]).ctx;
  const refused = run(opening, [{ type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'unknown', message: 'miner is not registered at finality', miner: ids[0] }]);
  assert.equal(refused.ctx.state, 'OPENING');
  assert.deepEqual(types(refused.effects), ['PERSIST', 'OPEN_DIRECT']);
  assert.deepEqual(refused.ctx.spend.passedOver, [ids[0]]);
  assert.equal(refused.ctx.spend.failures, 0);
  // Nobody ready (no miner named): the counted wait, as before.
  assert.equal(run(opening, [{ type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'no_miner' }]).ctx.state, 'MINER_UNAVAILABLE');
  // A chain error keeps its own edge even with a miner named.
  assert.equal(run(opening, [{ type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'network', message: 'x', miner: ids[0] }]).ctx.state, 'PAUSED');
  assert.equal(run(opening, [{ type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'stale_head', message: 'x', miner: ids[0] }]).ctx.state, 'MINER_UNAVAILABLE');
  // Stop pressed while it opened: READY.
  assert.equal(run(opening, [{ type: 'STOP' }, { type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'unknown', miner: ids[0] }]).ctx.state, 'READY');
  // The last miner refusing ends the round in the wait.
  const lastOne = run({ ...opening, spend: { ...opening.spend, passedOver: ids.slice(0, -1) } }, [{ type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'unknown', miner: ids.at(-1) }]);
  assert.equal(lastOne.ctx.state, 'MINER_UNAVAILABLE');
  assert.equal(lastOne.ctx.spend.passedOver, undefined);
});

test('NEXT MINER: a new tap starts with every miner; a follow-on batch in the same round keeps the ones that sat out', () => {
  const r = run(openedOn(ids[0]), [refusedBeforeBuying(false), settledNothing]);
  const back = run(r.ctx, [{ type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'locked', message: 'x' }]);
  assert.equal(back.ctx.state, 'CHAIN_PENDING');
  const tapped = run({ ...back.ctx, state: 'READY' }, [{ type: 'USE_MY_FLOP' }]);
  assert.equal(tapped.ctx.spend.passedOver, undefined);
  // The second miner's batch reaches its time limit; the follow-on batch still skips the first miner.
  let ctx = run(r.ctx, [{ type: 'DIRECT_OPENED', delegate: key1.delegate, miner: ids[1] }]).ctx;
  ctx = run(ctx, [{ type: 'TURN_DONE', delegate: key1.delegate, taskId: 'a', answer: 'x', channelId: '0xc2', gn: '1' }], T0 + (MAX_BATCH_SECONDS + 1) * 1000).ctx;
  const follow = run(ctx, [{ type: 'SETTLED', delegate: key1.delegate, closed: ['0xc2'], orphaned: [], orphanedNew: [], unresolved: [] }]);
  assert.equal(follow.ctx.state, 'OPENING');
  assert.deepEqual(follow.ctx.spend.passedOver, [ids[0]]);
});

test('NEXT MINER: a miner whose escrow would pass what is left of the limit (refused before signing) → the next miner; with none left, "used up" (review of 9c79a77)', () => {
  const overLimit = (bought) => ({ type: 'TURN_FAILED', delegate: key1.delegate, taskId: 'a', kind: 'budget', message: 'opening escrow 890699404740813000 would pass the lifetime budget', ...(bought === undefined ? {} : { bought }) });
  // A cheaper miner may fit what is left: it gets the batch at once.
  const moved = run(openedOn(ids[0]), [overLimit(false), settledNothing]);
  assert.equal(moved.ctx.state, 'OPENING');
  assert.deepEqual(moved.ctx.spend.passedOver, [ids[0]]);
  assert.equal(moved.ctx.tasks[0].status, 'queued');
  // Every other miner already refused for the limit and the last one does too: used up, as before this change.
  const last = run({ ...openedOn(ids.at(-1)), spend: { failures: 0, batches: 1, passedOver: ids.slice(0, -1), overLimit: ids.slice(0, -1) } }, [overLimit(false), settledNothing]);
  assert.equal(last.ctx.state, 'DONE_THIS_WEEK');
  assert.equal(last.ctx.error?.code, 'BUDGET_USED');
  assert.equal(last.ctx.tasks[0].status, 'queued');
  // Not known to be before a purchase: "used up" at once, never another miner.
  for (const bought of [undefined, true]) {
    const r = run(openedOn(ids[0]), [overLimit(bought), settledNothing]);
    assert.equal(r.ctx.state, 'DONE_THIS_WEEK', String(bought));
    assert.equal(r.ctx.error?.code, 'BUDGET_USED');
  }
});

test('NEXT MINER: "used up" only when every listed miner refused for the limit in the round; a round with other refusals waits (review of 0ff8d5d)', () => {
  const overLimit = { type: 'TURN_FAILED', delegate: key1.delegate, taskId: 'a', kind: 'budget', message: 'opening escrow 890699404740813000 would pass the lifetime budget', bought: false };
  const busy = { ...refusedBeforeBuying(false), message: 'miner capacity still full at finality' };
  // First miner refuses for capacity, the last for the limit: not "used up", the counted wait.
  let ctx = openedOn(ids[0]);
  for (let i = 0; i < ids.length - 1; i += 1) {
    ctx = run(ctx, [busy, settledNothing]).ctx;
    assert.equal(ctx.state, 'OPENING');
    ctx = run(ctx, [{ type: 'DIRECT_OPENED', delegate: key1.delegate, miner: ids[i + 1] }]).ctx;
  }
  const mixed = run(ctx, [overLimit, settledNothing]);
  assert.equal(mixed.ctx.state, 'MINER_UNAVAILABLE');
  assert.equal(mixed.ctx.spend.overLimit, undefined, 'the wait starts a new round');
  // Stop pressed during the FIRST miner's turn, which then refuses for the limit: READY with the tasks
  // waiting, not "used up" (another miner may fit; review of e517eae).
  const firstStopped = run(openedOn(ids[0]), [{ type: 'STOP' }, overLimit, settledNothing]);
  assert.equal(firstStopped.ctx.state, 'READY');
  assert.equal(firstStopped.ctx.error, null);
  assert.deepEqual(firstStopped.ctx.tasks.map((t) => t.status), ['queued', 'queued']);
  // The same round with Stop pressed during the last turn: READY, not "used up".
  const stopped = run(run(ctx, [{ type: 'STOP' }]).ctx, [overLimit, settledNothing]);
  assert.equal(stopped.ctx.state, 'READY');
  // Every miner refused for the limit: used up, Stop or not.
  let dear = openedOn(ids[0]);
  for (let i = 0; i < ids.length - 1; i += 1) dear = run(run(dear, [overLimit, settledNothing]).ctx, [{ type: 'DIRECT_OPENED', delegate: key1.delegate, miner: ids[i + 1] }]).ctx;
  assert.equal(run(dear, [overLimit, settledNothing]).ctx.state, 'DONE_THIS_WEEK');
  assert.equal(run(run(dear, [{ type: 'STOP' }]).ctx, [overLimit, settledNothing]).ctx.state, 'DONE_THIS_WEEK');
  // A new tap forgets the round's refusals.
  const tapped = run(ready({ spend: { failures: 0, batches: 1, passedOver: [ids[0]], overLimit: [ids[0]] } }), [{ type: 'USE_MY_FLOP' }]);
  assert.equal(tapped.ctx.state, 'OPENING');
  assert.equal(tapped.ctx.spend.overLimit, undefined);
});
