// tryflop's route through the payer (SPEC.md "Asking as the wallet itself"): the wallet is the owner and signs its own
// payments; no session is read; the guard's limits come from the wallet's fresh balance, one channel's ceiling and
// what the run may still spend; a daily run's channel cap is checked at the purchase itself (beforeSpend).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Payer, WALLET_FEE_RESERVE_PLANCK, WALLET_MIN_BUY_PLANCK } from '../src/payer.js';
import { ensurePrivateDir, walletHome } from '../src/home.js';
import { readLedger } from '../src/guard.js';
import { fakeAdapter, fakeWorld, manualClock } from './fakes.js';

const FLOP = 10n ** 18n;
const ESCROW = 945_163_690_453_809_000n; // ecamli-testnet's bare open on 27 Nov 2026 (0.945 FLOP)
const Q8 = 'qwen/qwen3-8b';
const WALLET = '5TheWallet';
const network = {
  name: 'testnet', genesis: '0xgen', miners: [],
};
const miners = [
  { id: 'cheap', address: '5M1', endpoint: 'https://m1.example', model: Q8, modelHash: `0x${'2d'.repeat(32)}`, source: 's', checked: '2026-11-27' },
  { id: 'next', address: '5M2', endpoint: 'https://m2.example', model: Q8, modelHash: `0x${'2d'.repeat(32)}`, source: 's', checked: '2026-11-27' },
];

function makePayer({ world = fakeWorld(), script = {}, run, clock = manualClock(), balance = 10n * FLOP } = /** @type {any} */ ({})) {
  const home = walletHome(mkdtempSync(join(tmpdir(), 'tryflop-payer-')), 'testnet');
  ensurePrivateDir(home.dir);
  const adapter = fakeAdapter(world, { clock, balances: { [WALLET]: balance }, ...script });
  const payer = new Payer({
    adapter: /** @type {any} */ (adapter), home, network: /** @type {any} */ (network), payersRoot: '/unused', clock, log: () => {},
    key: { address: WALLET, pair: /** @type {any} */ ({ address: WALLET }) }, own: true, miners, run,
    settings: { owner: WALLET, maxFlopPerAsk: 2n * FLOP, maxFlopPerDay: 10n * FLOP, maxFlopTotal: 10n * FLOP, idleSettleSeconds: 60 },
  });
  return { payer, adapter, clock, home, world };
}
const ask = (prompt, over = {}) => ({ prompt, maxTokens: 300, ...over });

test('the wallet pays as itself: no session is read, the batch opens with own=true, owner = the wallet; answered', async () => {
  const { payer, adapter, home } = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'An answer.' }] } });
  const seen = [];
  const open = adapter.openBatch;
  adapter.openBatch = async (/** @type {any} */ o) => { seen.push({ own: o.own, owner: o.owner, budget: o.budgetPlanck }); return open(o); };
  await payer.start();
  const r = await payer.ask(ask('What is a validator?'));
  assert.equal(r.status, 'answered');
  assert.equal(r.paidPlanck, ESCROW);
  assert.equal(adapter.calls.filter((c) => c === 'readSession').length, 0, 'no session on this route');
  assert.deepEqual(seen.map((s) => [s.own, s.owner]), [[true, WALLET]]);
  assert.equal(readLedger(home.ledgerFile).length, 1);
});

test('a wallet holding less than a channel plus fees is refused before any batch opens (no_flop), nothing bought', async () => {
  const { payer, adapter } = makePayer({ balance: WALLET_MIN_BUY_PLANCK - 1n, script: { turns: [{ buy: ESCROW, answer: 'x' }] } });
  await payer.start();
  const r = await payer.ask(ask('q'));
  assert.equal(r.status, 'refused');
  assert.equal(r.reason, 'no_flop');
  assert.equal(adapter.calls.filter((c) => c === 'openBatch').length, 0);
});

test('a purchase above what the wallet holds beyond its fee reserve is refused AT the purchase (wallet_balance), not charged', async () => {
  const balance = ESCROW + WALLET_FEE_RESERVE_PLANCK - 1n; // enough for the preflight floor, one atom short for this escrow
  const { payer, world } = makePayer({ balance, script: { turns: [{ buy: ESCROW, answer: 'x' }] } });
  await payer.start();
  const r = await payer.ask(ask('q'));
  assert.equal(r.status, 'failed');
  assert.equal(r.reason, 'wallet_balance');
  assert.equal(world.spends.length, 0, 'nothing reached the journal');
});

test('a daily run\'s channel cap is enforced at the purchase: the second batch\'s open is refused (per_run), nothing bought', async () => {
  const clock = manualClock();
  const { payer, world } = makePayer({ clock, run: { maxChannels: 1, budgetPlanck: 10n * FLOP }, script: { turns: [{ buy: ESCROW, answer: 'first' }, { buy: ESCROW, answer: 'second' }] } });
  await payer.start();
  assert.equal((await payer.ask(ask('first q'))).status, 'answered');
  await payer.settle();
  const second = await payer.ask(ask('second q'));
  assert.equal(second.status, 'refused');
  assert.equal(second.reason, 'per_run');
  assert.equal(world.spends.filter((x) => x.kind === 'open').length, 1);
});

test('a run\'s budget below the escrow refuses the purchase (per_run) — the SDK budget and the guard both stop it', async () => {
  const { payer, world } = makePayer({ run: { maxChannels: 3, budgetPlanck: ESCROW - 1n }, script: { turns: [{ buy: ESCROW, answer: 'x' }] } });
  await payer.start();
  const r = await payer.ask(ask('q'));
  assert.equal(r.status, 'failed');
  assert.match(String(r.reason), /^(per_run|budget)$/);
  assert.equal(world.spends.length, 0);
});

test('a named miner is the only one tried, with its own model; an unknown name is refused at once', async () => {
  const { payer, adapter } = makePayer({ script: { turns: [{ buy: ESCROW, answer: 'x' }] } });
  await payer.start();
  const r = await payer.ask(ask('q', { miner: 'next' }));
  assert.equal(r.status, 'answered');
  assert.equal(r.miner, 'next');
  assert.deepEqual(adapter.calls.filter((c) => String(c).startsWith('readInfoProof')), ['readInfoProof:next']);
  const unknown = await payer.ask(ask('q2', { miner: 'nobody' }));
  assert.equal(unknown.reason, 'model_unknown');
});

test('the payer refuses to start on this route with an owner that is not the wallet', () => {
  assert.throws(() => new Payer(/** @type {any} */ ({
    adapter: {}, home: walletHome('/tmp/x', 'testnet'), network, payersRoot: '/u', clock: manualClock(), log: () => {}, own: true,
    key: { address: WALLET, pair: {} }, settings: { owner: '5Other', maxFlopPerAsk: 1n, maxFlopPerDay: 1n, maxFlopTotal: 1n, idleSettleSeconds: 60 },
  })), /owner must be the wallet/);
});

test('moving to the next miner: a batch open on the previous one (it refused before buying) is closed first, never asked again', async () => {
  const first = new Error('one worst-case turn (5 atoms) exceeds maxChannelPlanck'); // refused before any purchase
  const { payer, adapter, world } = makePayer({ script: { turns: [{ begin: false, error: first }, { buy: ESCROW, answer: 'from next' }] } });
  await payer.start();
  const refusedHere = await payer.ask(ask('q', { miner: 'cheap' }));
  assert.equal(refusedHere.status, 'failed');
  assert.equal(refusedHere.paidPlanck ?? 0n, 0n);
  const r = await payer.ask(ask('q', { miner: 'next' }));
  assert.equal(r.status, 'answered');
  assert.equal(r.miner, 'next');
  assert.equal(adapter.calls.filter((c) => c === 'close').length, 1, 'the empty batch on "cheap" was closed before "next" was asked');
  assert.equal(world.spends.length, 1);
});
