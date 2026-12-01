// The payer (SPEC.md, both diagrams): batches on one LongSession, local limits, never paying twice,
// housekeeping and shutdown. Driven through the fake adapter and a manual clock (test/fakes.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Payer, TIMINGS } from '../src/payer.js';
import { networkHome, ensurePrivateDir } from '../src/home.js';
import { readLedger } from '../src/guard.js';
import { fakeAdapter, fakeWorld, manualClock } from './fakes.js';

const FLOP = 10n ** 18n;
const ESCROW = 890_699_000_000_000_000n;
const QWEN = 'qwen/qwen2.5-0.5b-instruct';
const network = {
  name: 'devnet', genesis: '0xgen',
  miners: [
    { id: 'm1', address: '5M1', endpoint: 'https://m1.example', model: QWEN, modelHash: '0x1a52c1abe781db051e70ae357f72bb70161ca0c092df0b618f22a9292ba63306', source: 's', checked: '2026-11-23' },
    { id: 'm2', address: '5M2', endpoint: 'https://m2.example', model: 'other/model', modelHash: `0x${'cd'.repeat(32)}`, source: 's', checked: '2026-11-23' },
  ],
};
const STALE = 'the RPC node\'s finalized head is 17.4 s old (limit 16.0 s); Refusing to sign a spend';

/** A payer on a fresh data folder (or a shared one, for "two processes"). */
function makePayer({ world = fakeWorld(), script = {}, settings = {}, home, clock = manualClock(), isAlive = () => true, net = network } = /** @type {any} */ ({})) {
  const where = home ?? networkHome(mkdtempSync(join(tmpdir(), 'flop-mcp-payer-')), net.name);
  ensurePrivateDir(where.dir);
  const adapter = fakeAdapter(world, { clock, ...script });
  const payer = new Payer({
    adapter: /** @type {any} */ (adapter), home: where, network: /** @type {any} */ (net), payersRoot: '/unused', clock, log: () => {}, isAlive,
    key: { address: '5Key', pair: /** @type {any} */ ({ address: '5Key' }) },
    settings: { owner: '5Owner', maxFlopPerAsk: 1n * FLOP, maxFlopPerDay: 5n * FLOP, maxFlopTotal: 20n * FLOP, idleSettleSeconds: 60, ...settings },
  });
  return { payer, adapter, clock, home: where, world };
}
const ask = (prompt, over = {}) => ({ prompt, maxTokens: 400, ...over });
const turnsOf = (adapter) => adapter.calls.filter((c) => String(c).startsWith('turn:'));
/** A promise the test resolves by hand. */
function gate() {
  let open;
  const promise = new Promise((resolve) => { open = resolve; });
  return { promise, open: () => open() };
}

test('first ask: preflight, open, buy, answered; paid = the escrow; channel and request id returned', async () => {
  const { payer, adapter, home } = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'Validators check blocks.' }] } });
  await payer.start();
  const r = await payer.ask(ask('What does a validator do?'));
  assert.equal(r.status, 'answered');
  assert.equal(r.answer, 'Validators check blocks.');
  assert.equal(r.paidPlanck, ESCROW);
  assert.match(String(r.channel), /^0xc/);
  assert.match(String(r.requestId), /^r_[0-9a-z]+_[0-9a-f]{8}$/);
  assert.equal(r.model, QWEN);
  assert.equal(r.miner, 'm1');
  assert.equal(adapter.calls.filter((c) => c === 'openBatch').length, 1);
  assert.equal(payer.result(r.requestId)?.status, 'answered');
  assert.equal(readLedger(home.ledgerFile).length, 1, 'the purchase is on the ledger');
});

test('a second ask in the batch reuses the channel; paid 0', async () => {
  const { payer, adapter } = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'A1' }, { answer: 'A2' }] } });
  await payer.start();
  const first = await payer.ask(ask('one'));
  const second = await payer.ask(ask('two'));
  assert.equal(second.status, 'answered');
  assert.equal(second.paidPlanck, 0n);
  assert.equal(second.channel, first.channel);
  assert.equal(adapter.calls.filter((c) => c === 'openBatch').length, 1);
});

test('the same question twice at once: one turn; both calls get the same result', async () => {
  const { payer, adapter } = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'once' }] } });
  await payer.start();
  const [a, b] = await Promise.all([payer.ask(ask('same')), payer.ask(ask('same'))]);
  assert.equal(turnsOf(adapter).length, 1);
  assert.deepEqual(a, b);
});

test('the same question within 15 min after an answer: the stored answer, no turn, paid 0; after 15 min a new paid turn', async () => {
  const { payer, adapter, clock } = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'first' }, { buy: ESCROW, answer: 'second' }] } });
  await payer.start();
  await payer.ask(ask('same'));
  await clock.advance(10 * 60_000);
  const again = await payer.ask(ask('same'));
  assert.equal(again.status, 'answered');
  assert.equal(again.answer, 'first');
  assert.equal(again.paidPlanck, 0n);
  assert.equal(again.replayed, true);
  assert.equal(turnsOf(adapter).length, 1);
  await clock.advance(6 * 60_000);
  const later = await payer.ask(ask('same'));
  assert.equal(later.answer, 'second');
  assert.equal(turnsOf(adapter).length, 2);
});

test('the same question after an unknown outcome: that status comes back; no turn', async () => {
  const timeout = Object.assign(new Error('turn timed out'), { name: 'TurnTimeoutError' });
  const { payer, adapter } = makePayer({ script: { turns: [{ buy: ESCROW, error: timeout }] } });
  await payer.start();
  const first = await payer.ask(ask('lost one'));
  assert.equal(first.status, 'unknown');
  const again = await payer.ask(ask('lost one'));
  assert.equal(again.status, 'unknown');
  assert.equal(again.requestId, first.requestId);
  assert.match(again.message, /not re-sent|not sent again/);
  assert.equal(turnsOf(adapter).length, 1);
});

test('a 9th waiting ask is refused as busy', async () => {
  const { payer } = makePayer({ script: { turns: [{ buy: ESCROW, hang: true }] } });
  await payer.start();
  void payer.ask(ask('running'));
  const waiting = Array.from({ length: TIMINGS.queueMax }, (_, i) => payer.ask(ask(`waiting ${i}`)));
  const ninth = await payer.ask(ask('one too many'));
  assert.equal(ninth.status, 'refused');
  assert.equal(ninth.reason, 'busy');
  assert.equal(waiting.length, 8);
});

test('cancelled while queued: dropped, no turn; cancelled while paying: the turn completes and result(id) returns it', async () => {
  const first = gate();
  const { payer, adapter } = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'kept', until: first.promise }] } });
  await payer.start();
  const paying = new AbortController();
  const running = payer.ask(ask('running'), { signal: paying.signal });
  const { clock } = { clock: /** @type {any} */ (payer).clock };
  await clock.settle(); // the turn is under way (waiting for the miner)
  const queuedAbort = new AbortController();
  const queued = payer.ask(ask('queued'), { signal: queuedAbort.signal });
  queuedAbort.abort();
  paying.abort();
  first.open();
  const [r1, r2] = await Promise.all([running, queued]);
  assert.equal(r1.status, 'answered', 'a paid turn is never abandoned');
  assert.equal(payer.result(r1.requestId)?.answer, 'kept');
  assert.equal(r2.status, 'refused');
  assert.equal(r2.reason, 'cancelled');
  assert.equal(turnsOf(adapter).length, 1);
});

test('preflight refuses before any batch opens, for each missing condition', async () => {
  /** @type {Array<[any, string]>} */
  const cases = [
    [{ session: { found: false } }, 'session_missing'],
    [{ session: { found: true, active: false } }, 'session_inactive'],
    [{ session: { found: true, active: true, allowedPallets: ['ComputeChannel', 'Balances'], capPlanck: 5n * FLOP, spentPlanck: 0n } }, 'session_too_broad'],
    [{ session: { found: true, active: true, allowedPallets: ['ComputeChannel'], capPlanck: 5n * FLOP, spentPlanck: 5n * FLOP - FLOP / 4n } }, 'cap_used'],
    [{ fees: FLOP / 100n }, 'fees'],
    [{ minerReady: false }, 'no_miner'],
  ];
  for (const [over, reason] of cases) {
    const script = { ...over, turns: [{ buy: ESCROW, answer: 'never' }] };
    if (script.session) script.session = { found: true, active: true, expiresAtBlock: 9e6, capPlanck: 5n * FLOP, spentPlanck: 0n, perTxPlanck: 2n * FLOP, dailyPlanck: 5n * FLOP, epochSpentPlanck: 0n, allowedPallets: ['ComputeChannel'], ...script.session };
    const { payer, adapter } = makePayer({ script });
    await payer.start();
    const r = await payer.ask(ask(`case ${reason}`));
    assert.equal(r.status, 'refused', reason);
    assert.equal(r.reason, reason);
    assert.ok(!adapter.calls.includes('openBatch'), `${reason}: no batch was opened`);
  }
  const { payer, adapter, home, clock } = makePayer({ script: { turns: [] } });
  appendFileSync(home.ledgerFile, `${JSON.stringify({ at: clock.now() - 1000, requestId: 'r_0_00000000', txHash: '0x1', kind: 'open', channel: '0xc', amount: (5n * FLOP).toString() })}\n`);
  await payer.start();
  const r = await payer.ask(ask('over the day'));
  assert.equal(r.reason, 'per_day');
  assert.ok(!adapter.calls.includes('openBatch'));
});

test('a session revoked between preflight and the purchase: beforeSpend refuses; nothing bought; failed, not charged', async () => {
  let reads = 0;
  const good = { found: true, active: true, expiresAtBlock: 9e6, capPlanck: 5n * FLOP, spentPlanck: 0n, perTxPlanck: 2n * FLOP, dailyPlanck: 5n * FLOP, epochSpentPlanck: 0n, allowedPallets: ['ComputeChannel'] };
  const { payer, world } = makePayer({ script: { session: () => { reads += 1; return reads === 1 ? good : { ...good, active: false }; }, turns: [{ buy: ESCROW, answer: 'never' }] } });
  await payer.start();
  const r = await payer.ask(ask('revoked meanwhile'));
  assert.equal(r.status, 'failed');
  assert.equal(r.reason, 'session_ended');
  assert.match(r.message, /not charged/i);
  assert.equal(world.spends.length, 0);
});

test('max_flop above the per-answer ceiling, or a model no allowlisted miner serves, is refused at once', async () => {
  const { payer, adapter } = makePayer({ script: { turns: [] } });
  await payer.start();
  assert.equal((await payer.ask(ask('x', { maxFlop: '1.5' }))).reason, 'max_flop');
  assert.equal((await payer.ask(ask('x', { model: 'gpt-9' }))).reason, 'model_unknown');
  assert.ok(!adapter.calls.includes('openBatch'));
});

test('payer lock busy: retried every 5 s; free at 30 s → proceeds; still busy at 120 s → refused busy, not charged', async () => {
  const world = fakeWorld();
  world.locks.add('5Owner');
  const { payer, clock, adapter } = makePayer({ world, script: { turns: [{ buy: ESCROW, answer: 'after the wait' }] } });
  await payer.start();
  const pending = payer.ask(ask('wait for the lock'));
  await clock.advance(30_000);
  world.locks.delete('5Owner');
  await clock.advance(5_000);
  assert.equal((await pending).status, 'answered');
  assert.ok(adapter.calls.filter((c) => c === 'openBatch').length >= 6, 'retried every 5 s');

  const busyWorld = fakeWorld();
  busyWorld.locks.add('5Owner');
  const second = makePayer({ world: busyWorld, script: { turns: [{ buy: ESCROW, answer: 'never' }] } });
  await second.payer.start();
  const refused = second.payer.ask(ask('never gets the lock'));
  await second.clock.advance(TIMINGS.lockWaitMs + 5_000);
  const r = await refused;
  assert.equal(r.status, 'refused');
  assert.equal(r.reason, 'busy');
  assert.equal(busyWorld.spends.length, 0);
});

test('two payers on one payer lock: one buys, the other waits then refuses busy; the ledger counts once', async () => {
  const world = fakeWorld();
  const clock = manualClock();
  const a = makePayer({ world, clock, settings: { idleSettleSeconds: 300 }, script: { turns: [{ buy: ESCROW, answer: 'A' }] } });
  const b = makePayer({ world, clock, home: a.home, script: { turns: [{ buy: ESCROW, answer: 'B' }] } });
  await a.payer.start();
  await b.payer.start();
  assert.equal((await a.payer.ask(ask('from session A'))).status, 'answered');
  const fromB = b.payer.ask(ask('from session B'));
  await clock.advance(TIMINGS.lockWaitMs + 5_000);
  const r = await fromB;
  assert.equal(r.status, 'refused');
  assert.equal(r.reason, 'busy');
  assert.equal(readLedger(a.home.ledgerFile).length, 1);
  assert.equal(world.spends.length, 1);
});

test('stale head before the turn started: waits 10, 20, 40 s, retries the same request id, then refuses', async () => {
  const stale = () => ({ error: new Error(STALE), begin: false });
  const { payer, adapter, clock } = makePayer({ script: { turns: [stale(), stale(), stale(), stale()] } });
  await payer.start();
  const pending = payer.ask(ask('finality is lagging'));
  await clock.advance(10_000);
  assert.equal(turnsOf(adapter).length, 2);
  await clock.advance(20_000);
  assert.equal(turnsOf(adapter).length, 3);
  await clock.advance(40_000);
  const r = await pending;
  assert.equal(turnsOf(adapter).length, 4);
  assert.equal(new Set(turnsOf(adapter)).size, 1, 'always the same request id');
  assert.equal(r.status, 'failed');
  assert.equal(r.reason, 'stale_head');
});

test('a turn error after the turn started → unknown; the batch settles; the request is never retried', async () => {
  const timeout = Object.assign(new Error('turn timed out'), { name: 'TurnTimeoutError' });
  const { payer, adapter } = makePayer({ script: { turns: [{ buy: ESCROW, error: timeout }], closeResult: { closed: [], orphaned: [{ channel: '0xc1', endBlock: '900' }], unresolved: [] } } });
  await payer.start();
  const r = await payer.ask(ask('times out'));
  assert.equal(r.status, 'unknown');
  await payer.settle();
  assert.ok(adapter.calls.includes('close'));
  assert.equal(turnsOf(adapter).length, 1);
});

test('a turn error but the journal shows the request done → answered from the replay', async () => {
  const ackFailed = new Error('https://m1.example/session/ack → 502 Bad Gateway');
  const { payer } = makePayer({ script: { turns: [{ buy: ESCROW, persist: true, answer: 'verified before the ack failed', error: ackFailed }, {}] } });
  await payer.start();
  const r = await payer.ask(ask('ack fails'));
  assert.equal(r.status, 'answered');
  assert.equal(r.answer, 'verified before the ack failed');
  assert.equal(r.replayed, true);
});

test('the batch settles 60 s after the last answer', async () => {
  const { payer, adapter, clock } = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'A' }] } });
  await payer.start();
  await payer.ask(ask('one'));
  await clock.advance(59_000);
  assert.ok(!adapter.calls.includes('close'));
  await clock.advance(2_000);
  assert.ok(adapter.calls.includes('close'));
});

test('the batch settles 330 s after its channel opened even while asks keep coming', async () => {
  const turns = [{ buy: ESCROW, answer: 'A0' }, ...Array.from({ length: 6 }, (_, i) => ({ answer: `A${i + 1}` }))];
  const { payer, adapter, clock } = makePayer({ settings: { idleSettleSeconds: 300 }, script: { turns } });
  await payer.start();
  await payer.ask(ask('q0'));
  for (let i = 1; i <= 3; i += 1) {
    await clock.advance(100_000);
    await payer.ask(ask(`q${i}`));
  }
  assert.ok(!adapter.calls.includes('close'), 'still open at 300 s');
  await clock.advance(31_000);
  assert.ok(adapter.calls.includes('close'), 'closed at 330 s');
});

test('settle() closes the batch now; a second settle() joins the same close; settle() when idle → nothing', async () => {
  const closing = gate();
  const { payer, adapter } = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'A' }], closeUntil: closing.promise } });
  await payer.start();
  const answered = await payer.ask(ask('one'));
  const s1 = payer.settle();
  const s2 = payer.settle();
  closing.open();
  const [r1, r2] = await Promise.all([s1, s2]);
  assert.equal(adapter.calls.filter((c) => c === 'close').length, 1);
  assert.deepEqual(r1, r2);
  assert.equal(r1.status, 'settled');
  assert.equal(r1.channel, answered.channel);
  assert.equal((await payer.settle()).status, 'nothing');
});

test('another model ends the batch first, then a new batch serves it', async () => {
  const { payer, adapter } = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'qwen says' }, { buy: ESCROW, answer: 'other says' }] } });
  await payer.start();
  await payer.ask(ask('first', { model: QWEN }));
  const r = await payer.ask(ask('second', { model: 'other/model' }));
  assert.equal(r.status, 'answered');
  assert.equal(r.miner, 'm2');
  assert.deepEqual(adapter.calls.filter((c) => c === 'openBatch' || c === 'close'), ['openBatch', 'close', 'openBatch']);
});

test('asks arriving while the batch settles wait and are served by a new batch', async () => {
  const closing = gate();
  const { payer, adapter } = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'A' }, { buy: ESCROW, answer: 'B' }], closeUntil: closing.promise } });
  await payer.start();
  await payer.ask(ask('one'));
  const settling = payer.settle();
  const waiting = payer.ask(ask('two'));
  closing.open();
  await settling;
  const r = await waiting;
  assert.equal(r.answer, 'B');
  assert.equal(adapter.calls.filter((c) => c === 'openBatch').length, 2);
});

test('a batch that never bought a channel closes without a cooperative settle', async () => {
  const rejected = Object.assign(new Error('miner rejected the turn'), { name: 'MinerTurnRejectedError' });
  const { payer, adapter, clock } = makePayer({ script: { turns: [{ error: rejected, begin: false }], closeResult: { closed: [], orphaned: [], unresolved: [] } } });
  await payer.start();
  const r = await payer.ask(ask('turned down'));
  assert.equal(r.status, 'failed');
  await clock.advance(61_000);
  assert.ok(adapter.calls.includes('close'));
  assert.equal((await payer.settle()).status, 'nothing');
});

test('status() calls a channel settled only when the chain shows it Closed and no refund was submitted; refunded only for the connector\'s own timeout', async () => {
  const { payer, adapter } = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'A' }, { buy: ESCROW, answer: 'B' }] } });
  await payer.start();
  const a = await payer.ask(ask('one'));
  await payer.settle();
  adapter.script.closeResult = { closed: [], orphaned: [{ channel: 'later', endBlock: '1' }], unresolved: [] };
  const b = await payer.ask(ask('two'));
  adapter.script.closeResult = { closed: [], orphaned: [{ channel: b.channel, endBlock: '1' }], unresolved: [] };
  await payer.settle();
  adapter.refundOrphans = async () => [{ channel: String(b.channel), outcome: 'refunded' }];
  await payer.housekeep();
  adapter.script.channelStates = { [String(a.channel)]: 'Closed', [String(b.channel)]: 'Closed' };
  const report = await payer.status();
  assert.deepEqual(report.channels.map((c) => [c.channel, c.outcome]).sort(), [[a.channel, 'settled'], [b.channel, 'refunded']].sort());
});

test('housekeeping: at start, every 60 s when idle, every 30 s while frozen, skipped during a batch', async () => {
  const { payer, adapter, clock } = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'A', until: new Promise(() => {}) }], recover: { unresolved: ['0xstuck'], answers: {} } } });
  const recovers = () => adapter.calls.filter((c) => c === 'recoverJournal').length;
  await payer.start();
  assert.equal(recovers(), 1, 'at start');
  await clock.advance(30_000);
  assert.equal(recovers(), 2, 'every 30 s while a payment is unresolved');
  adapter.script.recover = { unresolved: [], answers: {} };
  await clock.advance(30_000);
  assert.equal(recovers(), 3);
  await clock.advance(30_000);
  assert.equal(recovers(), 3, 'every 60 s once nothing is unresolved');
  await clock.advance(30_000);
  assert.equal(recovers(), 4);
  void payer.ask(ask('holds the batch open'));
  await clock.settle();
  await clock.advance(120_000);
  assert.equal(recovers(), 4, 'never while a batch is open');
});

test('housekeeping copies an answer the journal kept into a request the log shows as unknown', async () => {
  const timeout = Object.assign(new Error('turn timed out'), { name: 'TurnTimeoutError' });
  const { payer, adapter } = makePayer({ script: { turns: [{ buy: ESCROW, error: timeout }] } });
  await payer.start();
  const lost = await payer.ask(ask('lost then found'));
  assert.equal(lost.status, 'unknown');
  await payer.settle();
  adapter.script.recover = { unresolved: [], answers: { [String(lost.requestId)]: { answer: 'found it', channelId: '0xc1' } } };
  await payer.housekeep();
  const view = payer.result(lost.requestId);
  assert.equal(view?.status, 'answered');
  assert.equal(view?.answer, 'found it');
});

test('stop(): idle stops at once; queued asks are refused, not charged; an open batch gets its close started within the grace', async () => {
  const idle = makePayer({ script: { turns: [] } });
  await idle.payer.start();
  await idle.payer.stop();
  assert.equal(idle.clock.pending(), 0, 'no timers left behind');

  const running = gate();
  const { payer, adapter, clock } = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'A', until: running.promise }] } });
  await payer.start();
  const inFlight = payer.ask(ask('in flight'));
  const queued = payer.ask(ask('queued at shutdown'));
  await clock.settle();
  const stopped = payer.stop(20_000);
  running.open();
  await clock.advance(1_000);
  assert.equal((await queued).reason, 'stopping');
  assert.equal((await inFlight).status, 'answered');
  await clock.advance(20_000);
  await stopped;
  assert.ok(adapter.calls.includes('close'), 'the open batch began its close');
});

test('stop() during a turn that never returns: it gives up after the grace; the turn is left to the journal', async () => {
  const { payer, clock } = makePayer({ script: { turns: [{ buy: ESCROW, hang: true }] } });
  await payer.start();
  void payer.ask(ask('never returns'));
  await clock.settle();
  let done = false;
  const stopped = payer.stop(20_000).then(() => { done = true; });
  await clock.advance(19_000);
  assert.equal(done, false);
  await clock.advance(2_000);
  await stopped;
  assert.equal(done, true);
});

test('restart after a kill mid-turn: the request reads unknown, the pending spend becomes ambiguous, purchases wait; nothing is re-sent', async () => {
  const world = fakeWorld();
  const clock = manualClock();
  const before = makePayer({ world, clock, script: { turns: [{ buy: ESCROW, spendOutcome: 'pending', hang: true }] } });
  await before.payer.start();
  void before.payer.ask(ask('killed mid-turn'));
  await clock.settle();
  world.locks.clear(); // the process died: the OS frees its lock
  const killedPid = 999_999;
  const lines = readFileSync(before.home.requestsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const killedView = before.payer.requests.get(lines.at(-1).id);
  assert.equal(killedView?.status, 'running');
  assert.equal(killedView?.pid, process.pid);

  const after = makePayer({ world, clock, home: before.home, isAlive: (pid) => pid !== process.pid && pid !== killedPid, script: { turns: [{ buy: ESCROW, answer: 'never' }], recover: { unresolved: ['0xtx-pending'], answers: {} } } });
  await after.payer.start();
  const view = after.payer.result(lines.at(-1).id);
  assert.equal(view?.status, 'unknown', 'a request whose process is gone is unknown, never re-sent');
  const blocked = await after.payer.ask(ask('a new question meanwhile'));
  assert.equal(blocked.status, 'failed');
  assert.equal(blocked.reason, 'frozen');
  assert.equal(world.spends.length, 1, 'only the killed process\'s one purchase');
});

test('every ask ends with exactly one final status in requests.jsonl', async () => {
  const errors = [
    new Error(STALE), Object.assign(new Error('frozen'), { code: 'SPENDING_FROZEN' }), new Error('flopSessionKeys.SessionExpired: x'),
    Object.assign(new Error('t'), { name: 'TurnTimeoutError' }), new Error('https://m/session/turn → 500 oops'), new Error('who knows'),
  ];
  const turns = errors.flatMap((error) => [{ buy: ESCROW, error }, ...(error.message === STALE ? [{ error }, { error }, { error }] : [])]);
  const { payer, home, clock } = makePayer({ script: { turns, closeResult: { closed: [], orphaned: [], unresolved: [] } } });
  await payer.start();
  for (const [i] of errors.entries()) {
    const pending = payer.ask(ask(`q${i}`));
    await clock.advance(120_000);
    await pending;
    await payer.settle();
  }
  const finals = readFileSync(home.requestsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.status !== 'running' && l.status !== 'queued');
  const perId = new Map();
  for (const line of finals) perId.set(line.id, (perId.get(line.id) ?? 0) + 1);
  assert.equal(perId.size, errors.length);
  assert.ok([...perId.values()].every((n) => n === 1));
});

// ── Review fixes (review before the first live spend, 24 Nov) ──────────────────────────

test('H1: settling a batch whose bought channel served no answer says its escrow comes back, never "bought nothing"', async () => {
  const rejected = new Error('No response received from RPC endpoint in 60s');
  const { payer } = makePayer({ script: { turns: [{ buy: ESCROW, error: rejected, begin: false }] } });
  await payer.start();
  const r = await payer.ask(ask('bought, then the connection failed before the turn'));
  assert.equal(r.status, 'failed');
  const settled = await payer.settle();
  assert.equal(settled.status, 'left_for_refund');
  assert.match(settled.message, /comes back|escrow/);
  assert.doesNotMatch(settled.message, /bought nothing/);
});

test('M1: the 330 s clock starts when the purchase is signed, not when the first answer arrives', async () => {
  const turns = [{ buy: ESCROW, answer: 'slow first answer', takesMs: 100_000 }, { answer: 'A1' }, { answer: 'A2' }];
  const { payer, adapter, clock } = makePayer({ settings: { idleSettleSeconds: 300 }, script: { turns } });
  await payer.start();
  const first = payer.ask(ask('q0'));
  await clock.advance(100_000);
  await first;
  await clock.advance(100_000);
  await payer.ask(ask('q1'));
  await clock.advance(100_000);
  await payer.ask(ask('q2'));
  assert.ok(!adapter.calls.includes('close'), 'still open 300 s after the purchase');
  await clock.advance(31_000);
  assert.ok(adapter.calls.includes('close'), 'closed 330 s after the purchase, not 330 s after the slow answer');
});

test('M2: the idle settle happens even when the timer fires a moment early', async () => {
  const base = manualClock();
  const early = { ...base, setTimer: (ms, fn) => base.setTimer(Math.max(0, ms - 1), fn) };
  const { payer, adapter } = makePayer({ clock: /** @type {any} */ (early), script: { clock: early, turns: [{ buy: ESCROW, answer: 'A' }] } });
  await payer.start();
  await payer.ask(ask('one'));
  await base.advance(61_000);
  assert.ok(adapter.calls.includes('close'), 'settled although the timer fired 1 ms early');
});

test('M2: a batch that bought nothing still closes after 60 s idle, releasing the payer lock', async () => {
  const world = fakeWorld();
  const { payer, clock } = makePayer({ world, script: { turns: [{ error: limitErrorLike(), begin: false }] } });
  await payer.start();
  assert.equal((await payer.ask(ask('over the per-answer limit'))).status, 'failed');
  assert.ok(world.locks.has('5Owner'), 'the batch holds the lock');
  await clock.advance(61_000);
  assert.ok(!world.locks.has('5Owner'), 'released after the idle settle');
});

test('M3: a chain read error before the turn started fails the question (not charged) and keeps the batch', async () => {
  const readError = new Error('No response received from RPC endpoint in 60s');
  const { payer, adapter } = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'A' }, { error: readError, begin: false }, { answer: 'B' }] } });
  await payer.start();
  await payer.ask(ask('one'));
  const r = await payer.ask(ask('two'));
  assert.equal(r.status, 'failed');
  assert.match(r.message, /not charged/i);
  const again = await payer.ask(ask('three'));
  assert.equal(again.answer, 'B');
  assert.ok(!adapter.calls.includes('close'), 'the healthy batch was kept');
  assert.equal(adapter.calls.filter((c) => c === 'openBatch').length, 1);
});

test('L1: a chain read error during preflight is refused (nothing bought), and the same question may be asked again at once', async () => {
  let reads = 0;
  const good = { found: true, active: true, expiresAtBlock: 9e6, capPlanck: 5n * FLOP, spentPlanck: 0n, perTxPlanck: 2n * FLOP, dailyPlanck: 5n * FLOP, epochSpentPlanck: 0n, allowedPallets: ['ComputeChannel'] };
  const { payer } = makePayer({ script: { session: () => { reads += 1; if (reads === 1) throw new Error('RPC down'); return good; }, turns: [{ buy: ESCROW, answer: 'second try' }] } });
  await payer.start();
  const r = await payer.ask(ask('same'));
  assert.equal(r.status, 'refused');
  assert.equal(r.reason, 'network');
  assert.equal((await payer.ask(ask('same'))).answer, 'second try');
});

test('L2: questions queued when a turn ends unknown never use that batch; the old batch closes first and the new one stays open', async () => {
  const hold = gate();
  const timeout = Object.assign(new Error('turn timed out'), { name: 'TurnTimeoutError' });
  const { payer, adapter } = makePayer({ script: { turns: [{ buy: ESCROW, error: timeout, until: hold.promise }, { buy: ESCROW, answer: 'B' }, { answer: 'C' }] } });
  await payer.start();
  const first = payer.ask(ask('lost'));
  const second = payer.ask(ask('queued 1'));
  const third = payer.ask(ask('queued 2'));
  hold.open();
  assert.equal((await first).status, 'unknown');
  assert.equal((await second).answer, 'B');
  assert.equal((await third).answer, 'C');
  assert.deepEqual(adapter.calls.filter((c) => c === 'openBatch' || c === 'close'), ['openBatch', 'close', 'openBatch'], 'the new batch is not closed right away');
});

test('L3: flop_settle during an automatic settle joins it and reports its result', async () => {
  const closing = gate();
  const { payer, adapter, clock } = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'A' }], closeUntil: closing.promise } });
  await payer.start();
  const answered = await payer.ask(ask('one'));
  await clock.advance(61_000);
  assert.ok(adapter.calls.includes('close'), 'the idle settle is running');
  const joined = payer.settle();
  closing.open();
  const r = await joined;
  assert.equal(r.status, 'settled');
  assert.equal(r.channel, answered.channel);
  assert.equal(adapter.calls.filter((c) => c === 'close').length, 1);
});

test('L4: a question during the start-up connection shares the one connection', async () => {
  const connecting = gate();
  const { payer, adapter } = makePayer({ script: { connectUntil: connecting.promise, turns: [{ buy: ESCROW, answer: 'A' }] } });
  const started = payer.start();
  const asked = payer.ask(ask('during connect'));
  connecting.open();
  await started;
  await asked;
  assert.equal(adapter.calls.filter((c) => c === 'connect').length, 1);
});

test('L5: a refund whose outcome was unknown is not reported as "settled"', async () => {
  const timeout = Object.assign(new Error('turn timed out'), { name: 'TurnTimeoutError' });
  const { payer, adapter } = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'A' }, { error: timeout }] } });
  await payer.start();
  const a = await payer.ask(ask('one'));
  await payer.ask(ask('two'));
  await payer.settle();
  adapter.refundOrphans = async () => [{ channel: String(a.channel), outcome: 'unknown' }];
  await payer.housekeep();
  adapter.script.channelStates = { [String(a.channel)]: 'Closed' };
  const report = await payer.status();
  assert.notEqual(report.channels.find((c) => c.channel === a.channel)?.outcome, 'settled');
});

test('L6 and L8: after a crash, a question that was only queued is refused (never sent), a running one is unknown; even when another session holds the lock', async () => {
  const world = fakeWorld();
  const clock = manualClock();
  const before = makePayer({ world, clock, script: { turns: [{ buy: ESCROW, hang: true }] } });
  await before.payer.start();
  void before.payer.ask(ask('running at the crash'));
  void before.payer.ask(ask('queued at the crash'));
  await clock.settle();
  world.locks.add('5Owner'); // another session holds the lock now
  const after = makePayer({ world, clock, home: before.home, isAlive: () => false, script: { turns: [] } });
  await after.payer.start();
  const views = [...after.payer.requests.all().values()];
  assert.equal(views.find((v) => v.status === 'unknown')?.promptChars, 'running at the crash'.length);
  assert.equal(views.find((v) => v.status === 'refused')?.promptChars, 'queued at the crash'.length);
});

/** Shaped like the connector's own per-answer refusal (src/guard.js LimitError). */
function limitErrorLike() {
  return Object.assign(new Error('This answer would commit more than its limit.'), { name: 'LimitError', code: 'CONNECTOR_LIMIT', which: 'per_ask' });
}

// ── Final review fixes (24 Nov) ──────────────────────────────────────────

test('M1: cancelled while the old batch settles (another model asked): nothing new is bought', async () => {
  const closing = gate();
  const { payer, adapter, world } = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'qwen says' }, { buy: ESCROW, answer: 'never' }], closeUntil: closing.promise } });
  await payer.start();
  await payer.ask(ask('first', { model: QWEN }));
  const controller = new AbortController();
  const pending = payer.ask(ask('second', { model: 'other/model' }), { signal: controller.signal });
  await /** @type {any} */ (payer).clock.settle();
  controller.abort();
  closing.open();
  const r = await pending;
  assert.equal(r.status, 'refused');
  assert.equal(r.reason, 'cancelled');
  assert.equal(adapter.calls.filter((c) => c === 'openBatch').length, 1, 'no second batch was opened');
  assert.equal(world.spends.length, 1);
});

test('M1: cancelled during the preflight checks: the turn never runs', async () => {
  const controller = new AbortController();
  const good = { found: true, active: true, expiresAtBlock: 9e6, capPlanck: 5n * FLOP, spentPlanck: 0n, perTxPlanck: 2n * FLOP, dailyPlanck: 5n * FLOP, epochSpentPlanck: 0n, allowedPallets: ['ComputeChannel'] };
  const { payer, adapter, world } = makePayer({ script: { session: () => { controller.abort(); return good; }, turns: [{ buy: ESCROW, answer: 'never' }] } });
  await payer.start();
  const r = await payer.ask(ask('cancel me'), { signal: controller.signal });
  assert.equal(r.reason, 'cancelled');
  assert.equal(turnsOf(adapter).length, 0);
  assert.equal(world.spends.length, 0);
});

test('M1: cancelled during a stale-head wait: no retry', async () => {
  const { payer, adapter, clock } = makePayer({ script: { turns: [{ error: new Error(STALE), begin: false }, { buy: ESCROW, answer: 'never' }] } });
  await payer.start();
  const controller = new AbortController();
  const pending = payer.ask(ask('lagging'), { signal: controller.signal });
  await clock.settle();
  controller.abort();
  await clock.advance(10_000);
  const r = await pending;
  assert.equal(r.reason, 'cancelled');
  assert.equal(turnsOf(adapter).length, 1);
});

test('M2: housekeeping still asks for refunds when reading the journal fails', async () => {
  const { payer, adapter } = makePayer({ script: { turns: [] } });
  adapter.recoverJournal = async () => { throw new Error('the saved answer could not be decoded'); };
  await payer.start();
  assert.ok(adapter.calls.includes('refundOrphans'), 'refunds ran although the journal read failed');
});

test('L3: a channel purchase that failed on chain is not reported as bought', async () => {
  const { payer } = makePayer({ script: { turns: [{ buy: ESCROW, spendOutcome: 'failed' }] } });
  await payer.start();
  const r = await payer.ask(ask('over the chain\'s daily cap'));
  assert.equal(r.status, 'failed');
  assert.equal(r.paidPlanck, 0n);
  const settled = await payer.settle();
  assert.equal(settled.status, 'nothing');
});

// ── Review of 3f50b71 (24 Nov): 2 Medium + 3 Low, on the shipped code ───────────

/** A granted session as the chain reports it, with `over` on top (the daily remainder is derived as readSession does). */
const sessionView = (/** @type {any} */ over = {}) => {
  const base = { found: true, active: true, expiresAtBlock: 9_000_000, capPlanck: 5n * FLOP, spentPlanck: 0n,
    perTxPlanck: 2n * FLOP, dailyPlanck: 5n * FLOP, epochSpentPlanck: 0n, epochStartBlock: 1, allowedPallets: ['ComputeChannel'], ...over };
  return { ...base, dailyLeftPlanck: base.dailyLeftPlanck ?? base.dailyPlanck - base.epochSpentPlanck };
};

test('M1: a nearly used spending limit refuses the exact amount before it is broadcast', async () => {
  // 0.5451 FLOP left: above the 0.5 FLOP preflight floor, below the ~0.89 FLOP a channel costs.
  const nearlyUsed = 5n * FLOP - 545_000_000_000_000_000n;
  const cases = /** @type {Array<[any, string]>} */ ([
    [sessionView({ spentPlanck: nearlyUsed }), 'chain_cap'],
    [sessionView({ perTxPlanck: FLOP / 2n }), 'chain_per_tx'],
    [sessionView({ epochSpentPlanck: nearlyUsed }), 'chain_per_day'],
  ]);
  for (const [view, reason] of cases) {
    const { payer, home, world } = makePayer({ script: { session: view, turns: [{ buy: ESCROW, answer: 'never' }] } });
    await payer.start();
    const r = await payer.ask(ask(`case ${reason}`));
    assert.equal(r.status, 'failed', reason);
    assert.equal(r.reason, reason);
    assert.match(r.message, /not charged/i, reason);
    assert.equal(world.spends.length, 0, `${reason}: nothing was broadcast`);
    assert.equal(readLedger(home.ledgerFile).length, 0, `${reason}: no ledger line`);
    assert.equal(world.journals.get('5Owner').debited, '0', `${reason}: the SDK's lifetime debit did not move`);
  }
});

test('M1: asking again and again with a nearly used limit never accumulates debit, ledger lines or the day limit', async () => {
  const view = sessionView({ spentPlanck: 5n * FLOP - 545_000_000_000_000_000n });
  const { payer, home, world } = makePayer({ script: { session: view, turns: [{ buy: ESCROW, answer: 'never' }, { buy: ESCROW, answer: 'never' }, { buy: ESCROW, answer: 'never' }] } });
  await payer.start();
  for (const prompt of ['one', 'two', 'three']) {
    const r = await payer.ask(ask(prompt));
    assert.equal(r.reason, 'chain_cap', prompt);
  }
  assert.equal(world.spends.length, 0);
  assert.equal(readLedger(home.ledgerFile).length, 0);
  assert.equal(world.journals.get('5Owner').debited, '0');
});

test('L3: with no model given, only miners serving the default model are used', async () => {
  // m1 serves the default model and is down; m2 is up but serves another model.
  const { payer, adapter } = makePayer({ script: { minerReady: (m) => m.id !== 'm1', turns: [{ buy: ESCROW, answer: 'never' }] } });
  await payer.start();
  const r = await payer.ask(ask('default model, please'));
  assert.equal(r.status, 'refused');
  assert.equal(r.reason, 'no_miner');
  assert.match(r.message, /qwen\/qwen2\.5-0\.5b-instruct/);
  assert.ok(!adapter.calls.includes('openBatch'), 'no batch opened for another model');
  assert.ok(!adapter.calls.includes('readInfoProof:m2'), 'the other model\'s miner was never even checked');
});

test('L4: a question cancelled while queued is not joined by the next identical ask (which a later one then joins)', async () => {
  const busy = gate();
  const slow = gate();
  const { payer, adapter, clock } = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'first', until: busy.promise }, { answer: 'second', until: slow.promise }] } });
  await payer.start();
  const blocking = payer.ask(ask('blocking'));
  await clock.settle();
  const controller = new AbortController();
  const cancelled = payer.ask(ask('same'), { signal: controller.signal });
  await clock.settle();
  controller.abort();
  const retry = payer.ask(ask('same'));
  busy.open();
  assert.equal((await blocking).answer, 'first');
  const c = await cancelled;
  assert.equal(c.status, 'refused');
  assert.equal(c.reason, 'cancelled');
  // The cancelled call's ending must not remove the retry's in-flight entry: a third identical ask joins it.
  const third = payer.ask(ask('same'));
  await clock.settle();
  assert.equal(turnsOf(adapter).length, 2, 'the retry is the only call asking');
  slow.open();
  const [r, t] = await Promise.all([retry, third]);
  assert.equal(r.status, 'answered', 'the new ask is served, not given the cancelled call\'s ending');
  assert.equal(r.answer, 'second');
  assert.equal(t.answer, 'second', 'the third ask joined the retry, it did not start another turn');
  assert.equal(turnsOf(adapter).length, 2);
});

test('L5: a clean refusal keeps its channel for the next ask, and the message promises neither ending', async () => {
  const rejected = Object.assign(new Error('miner rejected the turn'), { name: 'MinerTurnRejectedError' });
  const { payer } = makePayer({ script: { turns: [{ buy: ESCROW, error: rejected }, { answer: 'served later' }] } });
  await payer.start();
  const r = await payer.ask(ask('turned down'));
  assert.equal(r.status, 'failed');
  assert.equal(r.reason, 'turn_refused');
  const second = await payer.ask(ask('the next one'));
  assert.equal(second.status, 'answered');
  assert.equal(second.answer, 'served later');
  assert.equal(second.paidPlanck, 0n, 'the channel bought by the clean refusal was reused');
  // Neither ending may be promised: the channel may stop serving later, and the idle settle ends it (the
  // two tests below drive those paths).
  assert.match(r.message, /if that channel can still serve, a later question is answered on it at no new cost/);
  assert.match(r.message, /if it cannot, its unused escrow comes back/);
});

test('L5: a batch that can no longer serve buys no second channel; the next batch does', async () => {
  // The connector's one-channel rule refuses any further purchase in a batch, so a batch that can no longer
  // serve ends and the question after it starts a fresh one.
  const rejected = Object.assign(new Error('miner rejected the turn'), { name: 'MinerTurnRejectedError' });
  const { payer, adapter, world } = makePayer({ script: { turns: [{ buy: ESCROW, framesSeen: true, error: rejected }, { buy: ESCROW, answer: 'never bought' }, { buy: ESCROW, answer: 'a new batch bought this' }] } });
  await payer.start();
  const r = await payer.ask(ask('fails after it began'));
  assert.equal(r.status, 'failed');
  assert.equal(adapter.retiredChannels.length, 1, 'the batch can no longer serve');
  assert.match(r.message, /not charged/i);
  const second = await payer.ask(ask('the next one'));
  assert.equal(second.status, 'failed');
  assert.equal(second.reason, 'per_batch', 'a second channel was refused before signing');
  assert.equal(world.spends.length, 1, 'one channel in that batch, as promised');
  const third = await payer.ask(ask('after that batch'));
  assert.equal(third.status, 'answered');
  assert.equal(third.answer, 'a new batch bought this');
  assert.equal(third.paidPlanck, ESCROW);
  assert.equal(adapter.calls.filter((c) => c === 'openBatch').length, 2);
});

test('M1: a top-up in the same answer is checked by its own fresh read (one read, one purchase)', async () => {
  const topUp = FLOP / 10n; // within maxFlopPerAsk (1 FLOP) together with the escrow
  const { payer, world, adapter } = makePayer({ script: { turns: [{ buy: ESCROW, topUp, answer: 'topped up' }] } });
  await payer.start();
  const r = await payer.ask(ask('a longer answer'));
  assert.equal(r.status, 'answered');
  assert.equal(r.paidPlanck, ESCROW + topUp);
  assert.deepEqual(world.spends.map((s) => s.kind), ['open', 'topUp'], 'both purchases were made, each with its own read');
  assert.equal(adapter.calls.filter((c) => c === 'readSession').length >= 2, true);
});

test('a top-up of a channel this batch bought is not held to the 0.5 FLOP floor a NEW channel needs (review, 26 Nov)', async () => {
  // A 1.2 FLOP limit: after the ~0.89 FLOP open, ~0.31 FLOP is left. That is under the floor for a new
  // channel, but enough for a small top-up of the channel just bought. Refusing it would leave that channel
  // unable to serve.
  const topUp = 29_300_000_000_000_000n;
  /** @type {any} */ let world;
  const session = () => ({
    found: true, active: true, expiresAtBlock: 9e6, capPlanck: 1_200_000_000_000_000_000n,
    spentPlanck: world.spends.reduce((sum, s) => sum + BigInt(s.amount), 0n), perTxPlanck: 2n * FLOP,
    dailyPlanck: 5n * FLOP, epochSpentPlanck: 0n, epochStartBlock: 1, dailyLeftPlanck: 5n * FLOP, allowedPallets: ['ComputeChannel'],
  });
  const made = makePayer({ script: { session, turns: [{ buy: ESCROW, topUp, answer: 'topped up' }] } });
  world = made.world;
  await made.payer.start();
  const r = await made.payer.ask(ask('a question'));
  assert.equal(r.status, 'answered', r.message);
  assert.equal(r.paidPlanck, ESCROW + topUp);
  assert.deepEqual(world.spends.map((s) => s.kind), ['open', 'topUp']);
});

test('a NEW channel still needs 0.5 FLOP of the limit left at its own fresh read (review, 26 Nov)', async () => {
  // The ask's early checks see plenty left; by the open's own read only 0.4 FLOP is (another payment used
  // it). Even a small purchase is refused there, before anything is signed.
  /** @type {any} */ let adapter;
  const session = () => ({
    found: true, active: true, expiresAtBlock: 9e6, capPlanck: 5n * FLOP,
    spentPlanck: adapter?.calls.includes('openBatch') ? 5n * FLOP - 4n * FLOP / 10n : 0n, perTxPlanck: 2n * FLOP,
    dailyPlanck: 5n * FLOP, epochSpentPlanck: 0n, epochStartBlock: 1, dailyLeftPlanck: 5n * FLOP, allowedPallets: ['ComputeChannel'],
  });
  const made = makePayer({ script: { session, turns: [{ buy: FLOP / 10n, answer: 'never' }] } });
  adapter = made.adapter;
  await made.payer.start();
  const r = await made.payer.ask(ask('a question asked as the limit ran low'));
  assert.equal(r.reason, 'budget', r.message);
  assert.equal(r.paidPlanck ?? 0n, 0n);
  assert.equal(made.world.spends.length, 0, 'nothing was bought');
});

test('L5: after the idle settle the channel a refused question bought is gone: the next ask buys a new one', async () => {
  const rejected = Object.assign(new Error('miner rejected the turn'), { name: 'MinerTurnRejectedError' });
  const { payer, adapter, clock } = makePayer({ script: { turns: [{ buy: ESCROW, error: rejected }, { buy: ESCROW, answer: 'fresh channel' }] } });
  await payer.start();
  assert.equal((await payer.ask(ask('turned down'))).status, 'failed');
  await clock.advance(61_000); // the idle settle closes the batch and leaves the unserved channel for its refund
  const again = await payer.ask(ask('after the settle'));
  assert.equal(again.status, 'answered');
  assert.equal(again.answer, 'fresh channel');
  assert.equal(again.paidPlanck, ESCROW, 'a second channel was bought: the first one no longer served');
  assert.equal(adapter.calls.filter((c) => c === 'openBatch').length, 2);
});

// ── Review (24 Nov): a retry after a failed ask that already bought a channel ──────────────

test('a failed ask that had bought a channel blocks the same question for a minute; after that it goes ahead', async () => {
  const outage = new Error('disconnected from wss://rpc.devnet.flop.network');
  const { payer, adapter, clock, world } = makePayer({ script: { turns: [{ buy: ESCROW, error: outage, begin: false }, { buy: ESCROW, answer: 'after the wait' }] } });
  await payer.start();
  const first = await payer.ask(ask('same problem'));
  assert.equal(first.status, 'failed');
  assert.equal(first.paidPlanck, ESCROW, 'that attempt had already bought its channel');
  const soon = await payer.ask(ask('same problem'));
  assert.equal(soon.status, 'refused');
  assert.equal(soon.reason, 'retry_soon');
  assert.match(soon.message, /buy another/);
  assert.equal(world.spends.length, 1, 'the refused retry bought nothing');
  await clock.advance(60_000);
  const later = await payer.ask(ask('same problem'));
  assert.equal(later.status, 'answered');
  assert.equal(later.answer, 'after the wait');
  assert.equal(turnsOf(adapter).length, 2);
});

test('a failed ask that bought nothing never makes the same question wait', async () => {
  const outage = new Error('disconnected from wss://rpc.devnet.flop.network');
  const { payer, world } = makePayer({ script: { turns: [{ error: outage, begin: false }, { buy: ESCROW, answer: 'straight away' }] } });
  await payer.start();
  const first = await payer.ask(ask('nothing bought'));
  assert.equal(first.status, 'failed');
  assert.equal(first.paidPlanck, 0n);
  const again = await payer.ask(ask('nothing bought'));
  assert.equal(again.status, 'answered');
  assert.equal(again.answer, 'straight away');
  assert.equal(world.spends.length, 1);
});

test('the retry cooldown measures from when a failure FINISHED, not when it started', async () => {
  // A request that waited 16 minutes for its turn and then failed is outside the 15-minute dedup window by
  // its start time, which would have let the retry through (security review, 24 Nov).
  const outage = new Error('disconnected from wss://rpc.devnet.flop.network');
  const { payer, clock, world } = makePayer({ script: { turns: [{ buy: ESCROW, error: outage, begin: false, takesMs: 16 * 60_000 }, { buy: ESCROW, answer: 'never' }] } });
  await payer.start();
  const first = payer.ask(ask('slow failure'));
  await clock.advance(16 * 60_000);
  assert.equal((await first).status, 'failed');
  await clock.advance(10_000);
  const soon = await payer.ask(ask('slow failure'));
  assert.equal(soon.status, 'refused');
  assert.equal(soon.reason, 'retry_soon');
  assert.equal(world.spends.length, 1, 'the refused retry bought nothing');
});

test('a later failure that spent nothing cannot hide the paid one: the cooldown still applies', async () => {
  const { fingerprint } = await import('../src/requests.js');
  const outage = new Error('disconnected from wss://rpc.devnet.flop.network');
  const { payer, home } = makePayer({ script: { turns: [{ buy: ESCROW, error: outage, begin: false }] } });
  await payer.start();
  const first = await payer.ask(ask('shadowed'));
  assert.equal(first.paidPlanck, ESCROW);
  // A newer record of the same question that ended failed WITHOUT spending (e.g. a preflight refusal in
  // another session): picking the newest record by status-blind finish time would let the retry through.
  const print = fingerprint({ model: QWEN, maxTokens: 400, prompt: 'shadowed' });
  appendFileSync(home.requestsFile, `${JSON.stringify({ id: 'r_zz_00000000', at: Date.now(), finishedAt: Date.now() + 5_000, status: 'failed', reason: 'no_miner', fingerprint: print })}\n`);
  const soon = await payer.ask(ask('shadowed'));
  assert.equal(soon.status, 'refused');
  assert.equal(soon.reason, 'retry_soon');
});

// ── Review of effcd81 (24 Nov): the cooldown's two edge cases ────────────────────

test('after a clean miner refusal the SAME question may be retried at once, on the channel the refusal kept open', async () => {
  const rejected = Object.assign(new Error('miner rejected the turn'), { name: 'MinerTurnRejectedError' });
  const { payer, world } = makePayer({ script: { turns: [{ buy: ESCROW, error: rejected }, { answer: 'served on the same channel' }] } });
  await payer.start();
  const first = await payer.ask(ask('one question'));
  assert.equal(first.reason, 'turn_refused');
  // The wait would end with the batch's own 60 s idle close, so waiting would let the close take the channel
  // first and the retry would buy a second one (reproduced by the review).
  const again = await payer.ask(ask('one question'));
  assert.equal(again.status, 'answered');
  assert.equal(again.answer, 'served on the same channel');
  assert.equal(again.paidPlanck, 0n, 'the retry reused the channel the clean refusal left serving');
  assert.equal(world.spends.length, 1);
});

test('a request that started long before it ended still guards the same question', async () => {
  const timeout = Object.assign(new Error('turn timed out'), { name: 'TurnTimeoutError' });
  const { payer, adapter, clock } = makePayer({ script: { turns: [{ buy: ESCROW, error: timeout, takesMs: 16 * 60_000 }, { buy: ESCROW, answer: 'never' }] } });
  await payer.start();
  const pending = payer.ask(ask('slow and unknown'));
  await clock.advance(16 * 60_000);
  const first = await pending;
  assert.equal(first.status, 'unknown');
  const again = await payer.ask(ask('slow and unknown'));
  assert.equal(again.status, 'unknown', 'that ending comes back; the question was not sent again');
  assert.equal(again.requestId, first.requestId);
  assert.equal(turnsOf(adapter).length, 1);
});

test('another session\'s clean refusal does not let the retry skip the wait, even with a batch open here', async () => {
  const { fingerprint } = await import('../src/requests.js');
  const rejected = Object.assign(new Error('miner rejected the turn'), { name: 'MinerTurnRejectedError' });
  const { payer, home, world, clock } = makePayer({ script: { turns: [{ buy: ESCROW, error: rejected }, { answer: 'never' }] } });
  await payer.start();
  assert.equal((await payer.ask(ask('one question'))).reason, 'turn_refused');
  // The same question, refused the same way 5 s ago by ANOTHER connector process on this computer: this
  // process's open batch is not what would serve the retry if that one had settled, so the wait stands.
  const print = fingerprint({ model: QWEN, maxTokens: 400, prompt: 'one question' });
  appendFileSync(home.requestsFile, `${JSON.stringify({ id: 'r_zz_11111111', at: clock.now(), finishedAt: clock.now() + 5_000, status: 'failed', reason: 'turn_refused', fingerprint: print, pid: 999_999, paidPlanck: ESCROW.toString() })}\n`);
  const again = await payer.ask(ask('one question'));
  assert.equal(again.status, 'refused');
  assert.equal(again.reason, 'retry_soon');
  assert.equal(world.spends.length, 1, 'nothing new was bought');
});

// ── Review of b3f21b5 (24 Nov) ───────────────────────────────────────────────────

test('one batch buys at most one channel: a second purchase in the same batch is refused before signing', async () => {
  const { payer, adapter, world } = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'first' }, { buy: ESCROW, answer: 'never' }, { buy: ESCROW, answer: 'a new batch' }] } });
  await payer.start();
  const first = await payer.ask(ask('one'));
  assert.equal(first.status, 'answered');
  // A second purchase in the same batch: the guard refuses it before signing (the app wires the same rule).
  const second = await payer.ask(ask('two'));
  assert.equal(second.status, 'failed');
  assert.equal(second.reason, 'per_batch');
  assert.match(second.message, /not charged/i);
  assert.equal(world.spends.length, 1, 'no second escrow was signed');
  // That batch has nothing left to serve with, so the next question closes it and starts a new one.
  const third = await payer.ask(ask('three'));
  assert.equal(third.status, 'answered');
  assert.equal(third.answer, 'a new batch');
  assert.equal(world.spends.length, 2);
  assert.equal(adapter.calls.filter((c) => c === 'openBatch').length, 2);
});

test('an ended epoch counts as a fresh day: yesterday\'s spend does not block the purchase', async () => {
  // What readSession reports after the day rolls over: epochSpent still holds yesterday's number, the daily
  // remainder is the full cap (flop-core.dailyLeftPlanck). 4.2 of the 5 FLOP spent leaves less than the ~0.89
  // FLOP escrow, so computing cap - epochSpent (the effcd81 bug) would refuse this purchase: reverting the line
  // now fails this test (a smaller yesterday-spend would still pass it; review of a5b6b74).
  const view = sessionView({ epochSpentPlanck: 4_200_000_000_000_000_000n, dailyLeftPlanck: 5n * FLOP });
  const { payer } = makePayer({ script: { session: view, turns: [{ buy: ESCROW, answer: 'a new day' }] } });
  await payer.start();
  const r = await payer.ask(ask('first of the day'));
  assert.equal(r.status, 'answered');
  assert.equal(r.answer, 'a new day');
});

test('the repeat answer counts from when it finished, not when it was asked', async () => {
  // A question that waited 20 minutes for its answer: the repeat one minute later is "1 minute" old, and only
  // a message timed from the start would say 21 (review of a5b6b74; reverting to earlier.at fails this).
  const { payer, clock } = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'slow but done', takesMs: 20 * 60_000 }] } });
  await payer.start();
  const pending = payer.ask(ask('slow question'));
  await clock.advance(20 * 60_000);
  const first = await pending;
  assert.equal(first.status, 'answered');
  await clock.advance(60_000);
  const again = await payer.ask(ask('slow question'));
  assert.equal(again.reason, 'repeat');
  assert.match(again.message, /answered 1 minute\(s\) ago/);
});

// ── Reviews of 26 Nov: the Low findings ──────────────────────────────────────────────────

test('26 Nov (6): a channel that cannot serve ends the batch; the next question starts a new one', async () => {
  const ceiling = new Error('one worst-case turn (60000000000000000001 atoms) exceeds maxChannelPlanck');
  const { payer, adapter, world } = makePayer({ script: { turns: [{ buy: ESCROW, orphanOpen: true, begin: false, error: ceiling }, { buy: ESCROW, answer: 'a new batch bought this' }] } });
  await payer.start();
  const r = await payer.ask(ask('a question'));
  assert.equal(r.status, 'failed');
  assert.equal(r.reason, 'price_ceiling');
  assert.equal(r.paidPlanck, ESCROW, 'the open landed');
  assert.match(r.message, /comes back to your wallet once the channel's window ends/);
  assert.doesNotMatch(r.message, /answered on it at no new cost/, 'that channel can never serve');
  const second = await payer.ask(ask('the next one'));
  assert.equal(second.status, 'answered', second.message);
  assert.equal(second.answer, 'a new batch bought this');
  assert.equal(adapter.calls.filter((c) => c === 'openBatch').length, 2, 'a new batch, not a per_batch refusal in the dead one');
  assert.equal(world.spends.length, 2);
});

test('26 Nov review of 6a96ce5: a miner whose proof names another model than its listed one is not ready: nothing is bought', async () => {
  // Since SDK 0.10.0 the model sets the price, and the channel pins the model the miner's proof names.
  const { payer, adapter, world } = makePayer({ script: { provesModel: 'meta/llama-3.1-405b-instruct', turns: [{ buy: ESCROW, answer: 'never' }] } });
  await payer.start();
  const r = await payer.ask(ask('default model, please'));
  assert.equal(r.status, 'refused');
  assert.equal(r.reason, 'no_miner');
  assert.match(r.message, /its readiness proof names another model than qwen\/qwen2\.5-0\.5b-instruct/);
  assert.doesNotMatch(r.message, /llama/, 'the name the miner wrote never reaches Claude');
  assert.doesNotMatch(JSON.stringify(await payer.status(), (_k, v) => (typeof v === 'bigint' ? String(v) : v)), /llama/);
  assert.ok(!adapter.calls.includes('openBatch'), 'no batch opened');
  assert.equal(world.spends.length, 0);
  // The listed model still opens and is what every turn asks for.
  const ok = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'fine' }] } });
  await ok.payer.start();
  assert.equal((await ok.payer.ask(ask('again'))).status, 'answered');
  assert.deepEqual(ok.adapter.turnModels, ['qwen/qwen2.5-0.5b-instruct']);
});

test('26 Nov review of 66603e9: the listed model name with another model\'s hash is not ready: nothing is bought, the hash is what the chain prices', async () => {
  const { payer, adapter, world } = makePayer({ script: { provesHash: `0x${'ab'.repeat(32)}`, turns: [{ buy: ESCROW, answer: 'never' }] } });
  await payer.start();
  const r = await payer.ask(ask('default model, please'));
  assert.equal(r.status, 'refused');
  assert.equal(r.reason, 'no_miner');
  assert.match(r.message, /its readiness proof names another model than qwen\/qwen2\.5-0\.5b-instruct/);
  assert.ok(!adapter.calls.includes('openBatch'));
  assert.equal(world.spends.length, 0);
});

// README "On testnet": flop_status walks claim → wallet funded → spending limit → ask, from claim.json and the chain.
test('status() on testnet reads the claim record and the owner\'s balance; a damaged record is reported; devnet has no faucet entry', async () => {
  const testnet = { ...network, name: 'testnet', quickGrant: { flop: 10, signed: true } };
  const { payer, home } = makePayer({ net: testnet, script: { balances: { '5Owner': 9n * FLOP } } });
  const claim = { status: 'granted', at: Date.UTC(2026, 10, 24, 11, 0, 0), nonce: '1', beforePlanck: '0', grantedPlanck: String(10n * FLOP), grantedAt: Date.UTC(2026, 10, 24, 11, 5, 0) };
  writeFileSync(home.claimFile, JSON.stringify({ version: 1, claim }), { mode: 0o600 });
  const report = await payer.status();
  assert.equal(report.faucet.claim.status, 'granted');
  assert.equal(report.faucet.forward, undefined);
  assert.equal(report.ownerBalancePlanck, 9n * FLOP);
  assert.equal(report.feeMoneyPlanck, FLOP / 2n, 'the key\'s own balance stays its fee money');
  writeFileSync(home.claimFile, '{"version":1,"claim":', { mode: 0o600 });
  assert.match(String((await payer.status()).faucet.problem), /damaged/);
  const devnet = makePayer({ script: { balances: { '5Owner': 25n * FLOP } } });
  const plain = await devnet.payer.status();
  assert.equal(plain.faucet, undefined);
  assert.equal(plain.ownerBalancePlanck, 25n * FLOP);
});

test('status() in a fresh process (flop-mcp status) reports the connection it just made, not "not connected yet"', async () => {
  const { payer } = makePayer();
  const report = await payer.status();
  assert.equal(report.connection, 'ok');
  assert.ok(report.session, 'the chain was read');
  const down = makePayer();
  down.adapter.connect = async () => { throw new Error('No answer from wss://rpc.devnet.flop.network within 60 s'); };
  assert.match((await down.payer.status()).connection, /No answer/);
});
