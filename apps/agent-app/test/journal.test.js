// The spend journal must behave exactly like the SDK's FileSpendJournal (dist/compute-channel/
// spend-journal.js in @flop-labs/sdk 0.9.0), stored in IndexedDB instead of files. These tests
// run against fake-indexeddb; the real browser IndexedDB is exercised by the live e2e run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { IdbSpendJournal, journalSummary, wipeJournals } from '../src/journal.js';

const GEN = `0x${'11'.repeat(32)}`;
const OWNER = '5OwnerAddress';
const FLOP = 10n ** 18n;
const BUDGET = 10n * FLOP;

/** Web Locks stand-in: `ifAvailable` gets null while the name is held; held until the callback settles. */
function memoryLocks() {
  const held = new Set();
  return {
    held,
    async request(name, options, callback) {
      if (held.has(name)) return callback(null);
      held.add(name);
      try { return await callback({ name, mode: 'exclusive' }); } finally { held.delete(name); }
    },
  };
}

/** @returns {any} */
const entry = (txHash, amount = (6n * FLOP / 10n).toString()) => ({
  kind: 'open', genesis: GEN, owner: OWNER, signer: '5SessionKey', channel: `0x${'aa'.repeat(32)}`,
  accountNonce: '0', amount, txHash, eraBirth: '100', eraPeriod: '64',
});
/** @returns {any} */
const channel = (id, state = 'open') => ({ channel: id, miner: '5Miner', sessionSeed: `0x${'22'.repeat(32)}`, state, escrow: '1', maxTurns: 64, turns: 0 });

async function fresh() {
  const idb = new IDBFactory();
  const locks = memoryLocks();
  const journal = await IdbSpendJournal.open({ idb, locks, genesis: GEN, owner: OWNER });
  await journal.acquire();
  return { idb, locks, journal };
}
async function reopen(idb, locks) {
  const journal = await IdbSpendJournal.open({ idb, locks, genesis: GEN, owner: OWNER });
  await journal.acquire();
  return journal;
}
const code = (c) => (/** @type {any} */ error) => { assert.equal(error.code, c); return true; };

test('reserve journals the spend as pending and adds it to the lifetime debit', async () => {
  const { journal } = await fresh();
  await journal.reserve(entry('0x01'), BUDGET);
  const s = journal.state();
  assert.equal(s.debited, (6n * FLOP / 10n).toString());
  assert.equal(s.entries[0].status, 'pending');
  assert.equal(s.version, 1);
  assert.equal(s.genesis, GEN);
  assert.equal(s.owner, OWNER);
});

test('a reopened journal keeps the debit and marks a pending spend ambiguous (it may have been broadcast)', async () => {
  const { idb, locks, journal } = await fresh();
  await journal.reserve(entry('0x01'), BUDGET);
  await journal.release();
  const again = await reopen(idb, locks);
  const s = again.state();
  assert.equal(s.debited, (6n * FLOP / 10n).toString());
  assert.equal(s.entries[0].status, 'ambiguous');
  assert.equal(s.entries[0].reason, 'process ended before the outcome');
});

test('reserve refuses while a spend is pending or ambiguous, and allows it once resolved', async () => {
  const { journal } = await fresh();
  await journal.reserve(entry('0x01'), BUDGET);
  await assert.rejects(journal.reserve(entry('0x02'), BUDGET), (/** @type {any} */ error) => {
    assert.equal(error.code, 'SPENDING_FROZEN');
    assert.equal(error.name, 'SpendingFrozenError');
    assert.deepEqual(error.txHashes, ['0x01']);
    return true;
  });
  await journal.resolve('0x01', 'ambiguous', 'send failed');
  await assert.rejects(journal.reserve(entry('0x02'), BUDGET), code('SPENDING_FROZEN'));
  await journal.resolve('0x01', 'succeeded');
  await journal.reserve(entry('0x02'), BUDGET);
  assert.equal(journal.state().entries.length, 2);
});

test('reserve past the budget is refused and the debit stays', async () => {
  const { journal } = await fresh();
  await journal.reserve(entry('0x01'), FLOP);
  await journal.resolve('0x01', 'succeeded');
  await assert.rejects(journal.reserve(entry('0x02'), FLOP), (/** @type {any} */ error) => {
    assert.equal(error.code, 'BUDGET_EXCEEDED');
    assert.equal(error.debited, 6n * FLOP / 10n);
    assert.equal(error.amount, 6n * FLOP / 10n);
    assert.equal(error.budget, FLOP);
    return true;
  });
  assert.equal(journal.state().debited, (6n * FLOP / 10n).toString());
  assert.equal(journal.state().entries.length, 1);
});

test('reserve rejects another genesis or owner, a non-positive amount, and a hash already journaled', async () => {
  const { journal } = await fresh();
  await assert.rejects(journal.reserve({ ...entry('0x01'), owner: '5Someone' }, BUDGET), /another genesis or owner/);
  await assert.rejects(journal.reserve({ ...entry('0x01'), genesis: `0x${'33'.repeat(32)}` }, BUDGET), /another genesis or owner/);
  await assert.rejects(journal.reserve(entry('0x01', '0'), BUDGET), /must be positive/);
  await journal.reserve(entry('0x01'), BUDGET);
  await journal.resolve('0x01', 'failed');
  await assert.rejects(journal.reserve(entry('0x01'), BUDGET), /already journaled/);
});

test('resolve never lowers the lifetime debit', async () => {
  const { journal } = await fresh();
  await journal.reserve(entry('0x01'), BUDGET);
  await journal.resolve('0x01', 'failed');
  await journal.reserve(entry('0x02'), BUDGET);
  await journal.resolve('0x02', 'dead');
  assert.equal(journal.state().debited, (12n * FLOP / 10n).toString());
});

test('resolve: unknown hash throws; the same outcome twice is a no-op; another outcome throws', async () => {
  const { journal } = await fresh();
  await assert.rejects(journal.resolve('0x99', 'succeeded'), /not journaled/);
  await journal.reserve(entry('0x01'), BUDGET);
  await journal.resolve('0x01', 'succeeded');
  await journal.resolve('0x01', 'succeeded');
  await assert.rejects(journal.resolve('0x01', 'failed'), /already succeeded/);
});

test('an ambiguous spend keeps its send error next to the final reason', async () => {
  const { journal } = await fresh();
  await journal.reserve(entry('0x01'), BUDGET);
  await journal.resolve('0x01', 'ambiguous', 'socket closed');
  await journal.resolve('0x01', 'dead', 'era passed');
  assert.equal(journal.state().entries[0].reason, 'era passed (send error: socket closed)');
});

test('commitTurn stores the channel and the request result together, durably', async () => {
  const { idb, locks, journal } = await fresh();
  await journal.putChannel(channel('0xc1'));
  await journal.beginRequest('req-1', '0xc1');
  await journal.commitTurn({ ...channel('0xc1'), turns: 1 }, 'req-1', { answer: 'hi' });
  await journal.release();
  const s = (await reopen(idb, locks)).state();
  assert.equal(s.channels.length, 1);
  assert.equal(s.channels[0].turns, 1);
  assert.deepEqual(s.requests['req-1'], { status: 'done', channel: '0xc1', result: { answer: 'hi' } });
});

test('beginRequest refuses a done request; dropRequest removes only a pending one', async () => {
  const { journal } = await fresh();
  await journal.beginRequest('a', '0xc1');
  await journal.dropRequest('a');
  assert.equal(journal.state().requests.a, undefined);
  await journal.commitTurn(channel('0xc1'), 'b', 1);
  await assert.rejects(journal.beginRequest('b', '0xc1'), /already done/);
  await journal.dropRequest('b');
  assert.equal(journal.state().requests.b.status, 'done');
});

test('review of e6330ca (3): hasBegun says whether the SDK began a request (just before sending it); a dropped request stays begun', async () => {
  const { journal } = await fresh();
  assert.equal(journal.hasBegun('a-1'), false);
  await journal.beginRequest('a-1', '0xc1');
  assert.equal(journal.hasBegun('a-1'), true);
  await journal.dropRequest('a-1'); // the SDK drops a failed turn's request: it may still have been sent
  assert.equal(journal.hasBegun('a-1'), true);
  assert.equal(journal.hasBegun('a-2'), false, 'each attempt has its own request id');
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function refuse() { throw new DOMException('The quota has been exceeded.', 'QuotaExceededError'); };
  try {
    await assert.rejects(journal.beginRequest('b-1', '0xc1'));
  } finally {
    IDBObjectStore.prototype.put = put;
  }
  assert.equal(journal.hasBegun('b-1'), false, 'a request whose write failed was never sent (the SDK throws first)');
});

test('putChannel replaces the record with the same channel id', async () => {
  const { journal } = await fresh();
  await journal.putChannel(channel('0xc1', 'opening'));
  await journal.putChannel(channel('0xc1', 'open'));
  assert.deepEqual(journal.state().channels.map((c) => c.state), ['open']);
});

test('clearTerminal drops resolved spends and closed channels, keeps the debit and the rest', async () => {
  const { journal } = await fresh();
  await journal.reserve(entry('0x01'), BUDGET);
  await journal.resolve('0x01', 'succeeded');
  await journal.reserve(entry('0x02'), BUDGET);
  await journal.putChannel(channel('0xc1', 'closed'));
  await journal.putChannel(channel('0xc2', 'orphaned'));
  await journal.clearTerminal();
  const s = journal.state();
  assert.deepEqual(s.entries.map((e) => e.txHash), ['0x02']);
  assert.deepEqual(s.channels.map((c) => c.channel), ['0xc2']);
  assert.equal(s.debited, (12n * FLOP / 10n).toString());
});

test('state() is a deep copy', async () => {
  const { journal } = await fresh();
  await journal.reserve(entry('0x01'), BUDGET);
  const s = journal.state();
  s.entries[0].status = 'succeeded';
  s.debited = '0';
  assert.equal(journal.state().entries[0].status, 'pending');
  assert.notEqual(journal.state().debited, '0');
});

test('only one journal per wallet can hold the lock; it frees on release', async () => {
  const { idb, locks, journal } = await fresh();
  const second = await IdbSpendJournal.open({ idb, locks, genesis: GEN, owner: OWNER });
  await assert.rejects(second.acquire(), (/** @type {any} */ error) => {
    assert.equal(error.code, 'JOURNAL_LOCKED');
    assert.equal(error.name, 'JournalLockedError');
    return true;
  });
  await journal.release();
  await second.acquire();
  assert.equal(second.state().owner, OWNER);
});

test('acquire twice on the same journal is fine', async () => {
  const { journal } = await fresh();
  await journal.acquire();
  assert.equal(journal.state().owner, OWNER);
});

test('every method refuses before acquire and after release', async () => {
  const idb = new IDBFactory();
  const journal = await IdbSpendJournal.open({ idb, locks: memoryLocks(), genesis: GEN, owner: OWNER });
  assert.throws(() => journal.state(), /not locked/);
  await assert.rejects(journal.reserve(entry('0x01'), BUDGET), /not locked/);
  await journal.acquire();
  await journal.release();
  await assert.rejects(journal.putChannel(channel('0xc1')), /not locked/);
});

test('a write the browser refuses rejects, and the journal keeps its previous state', async () => {
  const { idb, locks, journal } = await fresh();
  await journal.reserve(entry('0x01'), BUDGET);
  await journal.resolve('0x01', 'succeeded');
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function refuse() { throw new DOMException('The quota has been exceeded.', 'QuotaExceededError'); };
  try {
    await assert.rejects(journal.reserve(entry('0x02'), BUDGET));
  } finally {
    IDBObjectStore.prototype.put = put;
  }
  assert.equal(journal.state().entries.length, 1);
  await journal.release();
  assert.equal((await reopen(idb, locks)).state().entries.length, 1);
});

test('journalSummary counts unresolved spends and open channels without the lock', async () => {
  const { idb, journal } = await fresh();
  assert.deepEqual(await journalSummary({ idb, genesis: GEN, owner: '5Nobody' }), { unresolved: 0, openChannels: 0, debitedPlanck: '0' });
  await journal.reserve(entry('0x01'), BUDGET);
  await journal.putChannel(channel('0xc1', 'open'));
  await journal.putChannel(channel('0xc2', 'orphaned'));
  await journal.putChannel(channel('0xc3', 'closed'));
  assert.deepEqual(await journalSummary({ idb, genesis: GEN, owner: OWNER }), { unresolved: 1, openChannels: 2, debitedPlanck: (6n * FLOP / 10n).toString() });
});

test('wipeJournals deletes this network\'s journals and keeps other networks\' ones', async () => {
  const { idb, locks, journal } = await fresh();
  await journal.reserve(entry('0x01'), BUDGET);
  await journal.release();
  const OTHER = `0x${'44'.repeat(32)}`;
  const other = await IdbSpendJournal.open({ idb, locks, genesis: OTHER, owner: OWNER });
  await other.acquire();
  await other.reserve({ ...entry('0x02'), genesis: OTHER }, BUDGET);
  await other.release();
  await wipeJournals(idb, GEN);
  const again = await reopen(idb, locks);
  assert.deepEqual(again.state().entries, []);
  assert.equal(again.state().debited, '0');
  await again.release();
  assert.deepEqual(await journalSummary({ idb, genesis: OTHER, owner: OWNER }), { unresolved: 1, openChannels: 0, debitedPlanck: (6n * FLOP / 10n).toString() });
});
