// Local limits, checked inside the SDK journal's reserve(): the SDK calls it with
// the exact amount after signing and BEFORE broadcasting, so a refusal there means nothing was sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GuardedJournal, LimitError, readLedger, dayTotal } from '../src/guard.js';

const FLOP = 10n ** 18n;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 24, 12, 0, 0);

/** A stand-in for the SDK journal that records what it was asked, and what the ledger held at that moment. */
function fakeInner({ reserveError } = /** @type {{ reserveError?: Error }} */ ({})) {
  /** @type {Array<{ method: string, args: any[], ledger?: string }>} */
  const calls = [];
  let ledgerFile = '';
  const state = { version: 1, genesis: '0xgen', owner: '5Owner', debited: '0', entries: [], channels: [], requests: {} };
  const inner = {
    genesis: '0xgen',
    owner: '5Owner',
    setLedger: (file) => { ledgerFile = file; },
    acquire: async () => { calls.push({ method: 'acquire', args: [] }); },
    release: async () => { calls.push({ method: 'release', args: [] }); },
    state: () => state,
    reserve: async (...args) => {
      calls.push({ method: 'reserve', args, ledger: readFileSync(ledgerFile, 'utf8') });
      if (reserveError) throw reserveError;
    },
    resolve: async (...args) => { calls.push({ method: 'resolve', args }); },
    putChannel: async (...args) => { calls.push({ method: 'putChannel', args }); },
    beginRequest: async (...args) => { calls.push({ method: 'beginRequest', args }); },
    dropRequest: async (...args) => { calls.push({ method: 'dropRequest', args }); },
    commitTurn: async (...args) => { calls.push({ method: 'commitTurn', args }); },
    clearTerminal: async () => { calls.push({ method: 'clearTerminal', args: [] }); },
  };
  return { inner, calls };
}

/** @param {{ reserveError?: Error, perDay?: bigint, now?: () => number, chain?: object, noChain?: boolean }} [o] */
function setup(o = {}) {
  const ledgerFile = join(mkdtempSync(join(tmpdir(), 'flop-mcp-guard-')), 'ledger.jsonl');
  const { inner, calls } = fakeInner({ reserveError: o.reserveError });
  inner.setLedger(ledgerFile);
  writeFileSync(ledgerFile, '', { mode: 0o600 });
  const guard = new GuardedJournal(/** @type {any} */ (inner), { ledgerFile, maxPerDayPlanck: o.perDay ?? 5n * FLOP, now: o.now ?? (() => T0) });
  // The payer sets these from the fresh session read before each purchase (beforeSpend); roomy by default.
  if (!o.noChain) guard.setChainLimits({ capLeftPlanck: 5n * FLOP, perTxPlanck: 2n * FLOP, dailyLeftPlanck: 5n * FLOP, ...o.chain });
  return { guard, calls, ledgerFile };
}

/**
 * A spend entry shaped like the SDK's (spend-journal.d.ts SpendEntry, without status).
 * @param {string} txHash @param {bigint} amount @param {'open'|'topUp'} [kind]
 * @returns {Omit<import('@flop-labs/sdk').computeChannel.SpendEntry, 'status'|'reason'>}
 */
const entry = (txHash, amount, kind = 'open') => ({
  kind, genesis: '0xgen', owner: '5Owner', signer: '5Key', channel: '0xchan', accountNonce: '7', amount: amount.toString(), txHash, eraBirth: '100', eraPeriod: '64',
});

test('within limits: the ledger line is written before inner.reserve, with the exact amount', async () => {
  const { guard, calls, ledgerFile } = setup();
  guard.begin('r_1', 1n * FLOP);
  await guard.reserve(entry('0xaa', 890_699_000_000_000_000n), 20n * FLOP);
  const reserve = calls.find((c) => c.method === 'reserve');
  assert.ok(reserve, 'the SDK journal was asked');
  assert.deepEqual(reserve.args[1], 20n * FLOP, 'the budget passes through unchanged');
  const lineAtThatMoment = JSON.parse(reserve.ledger.trim());
  assert.deepEqual(lineAtThatMoment, { at: T0, requestId: 'r_1', txHash: '0xaa', kind: 'open', channel: '0xchan', amount: '890699000000000000' });
  assert.deepEqual(readLedger(ledgerFile), [lineAtThatMoment]);
  assert.deepEqual(guard.end(), { reserved: [{ txHash: '0xaa', amount: 890_699_000_000_000_000n, kind: 'open', channel: '0xchan', at: T0 }], started: false });
});

test('per-answer: a second reserve that would pass maxPlanck throws per_ask; inner.reserve is not called; no ledger line', async () => {
  const { guard, calls, ledgerFile } = setup();
  guard.begin('r_1', 1n * FLOP);
  await guard.reserve(entry('0xaa', 600_000_000_000_000_000n), 20n * FLOP);
  guard.setChainLimits({ capLeftPlanck: 5n * FLOP, perTxPlanck: 2n * FLOP, dailyLeftPlanck: 5n * FLOP }); // the payer's fresh read before the top-up
  await assert.rejects(guard.reserve(entry('0xbb', 500_000_000_000_000_000n, 'topUp'), 20n * FLOP),
    (/** @type {any} */ error) => error instanceof LimitError && error.code === 'CONNECTOR_LIMIT' && error.which === 'per_ask');
  assert.equal(calls.filter((c) => c.method === 'reserve').length, 1);
  assert.equal(readLedger(ledgerFile).length, 1);
});

test('per-day: a line 24 h + 1 ms old no longer counts; one 1 ms inside the day still does', async () => {
  for (const [age, refused] of /** @type {Array<[number, boolean]>} */ ([[DAY + 1, false], [DAY - 1, true]])) {
    const { guard, ledgerFile } = setup({ perDay: 5n * FLOP });
    appendFileSync(ledgerFile, `${JSON.stringify({ at: T0 - age, requestId: 'r_0', txHash: '0x00', kind: 'open', channel: '0xc0', amount: (4n * FLOP).toString() })}\n`);
    guard.begin('r_1', 2n * FLOP);
    const attempt = guard.reserve(entry('0xaa', 2n * FLOP), 20n * FLOP);
    if (refused) await assert.rejects(attempt, (/** @type {any} */ error) => error.which === 'per_day');
    else await attempt;
  }
});

test('inner.reserve throws SPENDING_FROZEN: a void line follows, and the same error object is rethrown', async () => {
  const frozen = Object.assign(new Error('spending is frozen until finalized evidence resolves 0x99'), { name: 'SpendingFrozenError', code: 'SPENDING_FROZEN' });
  const { guard, ledgerFile } = setup({ reserveError: frozen });
  guard.begin('r_1', 1n * FLOP);
  await assert.rejects(guard.reserve(entry('0xaa', FLOP / 2n), 20n * FLOP), (error) => error === frozen);
  const lines = readLedger(ledgerFile);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[1], { at: T0, txHash: '0xaa', void: true });
  assert.equal(dayTotal(lines, T0), 0n, 'a voided spend counts for nothing');
  assert.deepEqual(guard.end().reserved, []);
});

test('no request context: reserve throws no_request (fail closed)', async () => {
  const { guard, calls } = setup();
  await assert.rejects(guard.reserve(entry('0xaa', 1n), 20n * FLOP), (/** @type {any} */ error) => error.which === 'no_request');
  assert.equal(calls.filter((c) => c.method === 'reserve').length, 0);
});

// Review of 3f50b71, Medium 1: the chain's own terms, against the exact amount.
test('the chain terms: an amount above the limit left, the per-payment limit or the day left never reaches inner.reserve', async () => {
  const nearlyUsed = 545_000_000_000_000_000n; // above the 0.5 FLOP preflight floor, below the ~0.89 FLOP channel
  /** @type {Array<[object, string]>} */
  const cases = [
    [{ capLeftPlanck: nearlyUsed }, 'chain_cap'],
    [{ perTxPlanck: FLOP / 2n }, 'chain_per_tx'],
    [{ dailyLeftPlanck: nearlyUsed }, 'chain_per_day'],
  ];
  for (const [chain, which] of cases) {
    const { guard, calls, ledgerFile } = setup({ chain });
    guard.begin('r_1', 1n * FLOP);
    await assert.rejects(guard.reserve(entry('0xaa', 890_699_000_000_000_000n), 20n * FLOP),
      (/** @type {any} */ error) => error instanceof LimitError && error.code === 'CONNECTOR_LIMIT' && error.which === which);
    assert.equal(calls.filter((c) => c.method === 'reserve').length, 0, `${which}: the SDK journal was never asked, so nothing was broadcast`);
    assert.equal(readLedger(ledgerFile).length, 0, `${which}: no ledger line`);
    assert.deepEqual(guard.end().reserved, [], which);
  }
});

test('an amount exactly at the limit left is allowed; one planck more is refused', async () => {
  const exact = 890_699_000_000_000_000n;
  const pass = setup({ chain: { capLeftPlanck: exact, perTxPlanck: exact, dailyLeftPlanck: exact } });
  pass.guard.begin('r_1', 1n * FLOP);
  await pass.guard.reserve(entry('0xaa', exact), 20n * FLOP);
  assert.equal(pass.calls.filter((c) => c.method === 'reserve').length, 1);
  const over = setup({ chain: { capLeftPlanck: exact - 1n, perTxPlanck: exact - 1n, dailyLeftPlanck: exact - 1n } });
  over.guard.begin('r_2', 1n * FLOP);
  await assert.rejects(over.guard.reserve(entry('0xbb', exact), 20n * FLOP), (/** @type {any} */ error) => error.which === 'chain_cap');
});

test('no fresh chain read: reserve refuses, so an unchecked purchase is never broadcast', async () => {
  const { guard, calls, ledgerFile } = setup({ noChain: true });
  guard.begin('r_1', 1n * FLOP);
  await assert.rejects(guard.reserve(entry('0xaa', FLOP / 2n), 20n * FLOP), (/** @type {any} */ error) => error.which === 'no_chain_check');
  assert.equal(calls.filter((c) => c.method === 'reserve').length, 0);
  assert.equal(readLedger(ledgerFile).length, 0);
});

test('one fresh read covers exactly one purchase: a second reserve without its own read is refused', async () => {
  const { guard, calls } = setup();
  guard.begin('r_1', 5n * FLOP);
  await guard.reserve(entry('0xaa', 890_699_000_000_000_000n), 20n * FLOP);
  await assert.rejects(guard.reserve(entry('0xbb', 890_699_000_000_000_000n, 'topUp'), 20n * FLOP), (/** @type {any} */ error) => error.which === 'no_chain_check');
  assert.equal(calls.filter((c) => c.method === 'reserve').length, 1, 'only the purchase with its own fresh read reached the SDK');
});

test('beginRequest marks started only for the current request; end() returns the reserved spends and started, then clears the context', async () => {
  const { guard, calls } = setup();
  guard.begin('r_1', 1n * FLOP);
  await guard.beginRequest('r_other', '0xchan');
  assert.equal(guard.end().started, false);
  guard.begin('r_2', 1n * FLOP);
  await guard.beginRequest('r_2', '0xchan');
  assert.deepEqual(guard.end(), { reserved: [], started: true });
  assert.deepEqual(calls.filter((c) => c.method === 'beginRequest').map((c) => c.args), [['r_other', '0xchan'], ['r_2', '0xchan']]);
  await assert.rejects(guard.reserve(entry('0xcc', 1n), 20n * FLOP), (/** @type {any} */ error) => error.which === 'no_request', 'the context is gone after end()');
});

test('begin() while another request is open is a programming error', () => {
  const { guard } = setup();
  guard.begin('r_1', 1n);
  assert.throws(() => guard.begin('r_2', 1n), /already/);
});

test('a torn last ledger line is ignored; a malformed line anywhere else throws ledger_damaged with the file path', async () => {
  const { ledgerFile } = setup();
  const good = JSON.stringify({ at: T0, requestId: 'r', txHash: '0xa', kind: 'open', channel: '0xc', amount: '5' });
  writeFileSync(ledgerFile, `${good}\n{"at": 17, "txHa`);
  assert.deepEqual(readLedger(ledgerFile).map((l) => l.txHash), ['0xa']);
  writeFileSync(ledgerFile, `{"at": 17, "txHa\n${good}\n`);
  assert.throws(() => readLedger(ledgerFile), (/** @type {any} */ error) => error.which === 'ledger_damaged' && error.message.includes(ledgerFile));
  writeFileSync(ledgerFile, `${JSON.stringify({ at: 'soon', txHash: '0xa', amount: '5' })}\n${good}\n`);
  assert.throws(() => readLedger(ledgerFile), (/** @type {any} */ error) => error.which === 'ledger_damaged');
});

test('a missing ledger file is an empty ledger', () => {
  assert.deepEqual(readLedger(join(mkdtempSync(join(tmpdir(), 'flop-mcp-guard-')), 'none.jsonl')), []);
});

test('genesis, owner and the other journal methods pass through to the inner journal', async () => {
  const { guard, calls } = setup();
  assert.equal(guard.genesis, '0xgen');
  assert.equal(guard.owner, '5Owner');
  assert.equal(guard.state().owner, '5Owner');
  await guard.acquire();
  await guard.resolve('0xaa', 'succeeded');
  await guard.putChannel(/** @type {any} */ ({ channel: '0xchan' }));
  await guard.dropRequest('r_1');
  await guard.commitTurn(/** @type {any} */ ({ channel: '0xchan' }), 'r_1', { ok: true });
  await guard.clearTerminal();
  await guard.release();
  assert.deepEqual(calls.map((c) => c.method), ['acquire', 'resolve', 'putChannel', 'dropRequest', 'commitTurn', 'clearTerminal', 'release']);
  assert.deepEqual(calls[1].args, ['0xaa', 'succeeded']);
});
