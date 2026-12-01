// The SDK-free rules behind src/flop-node.js (the SDK itself only runs inside the sandbox): reading a
// granted session, building a turn, and getting orphaned escrow back (the agent app's refund rules).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { answerText, buildEnvelope, CHANNEL_MAX_TURNS, dailyLeftPlanck, decodePallets, faucetServes, NON_TEXT_ANSWER, refundOrphansWith, requestDone, sendOutcome, sessionProblem } from '../src/flop-core.js';

const FLOP = 10n ** 18n;
const COMPUTE_HEX = '0x436f6d707574654368616e6e656c'; // "ComputeChannel" as getSession returns it (as read from live devnet)

test('allowedPallets arrive as the SDK returns them (0x hex bytes) or as text: both decode to the same names', () => {
  assert.deepEqual(decodePallets([COMPUTE_HEX]), ['ComputeChannel']);
  assert.deepEqual(decodePallets(['ComputeChannel']), ['ComputeChannel']);
  assert.deepEqual(decodePallets([COMPUTE_HEX, '0x42616c616e636573']), ['ComputeChannel', 'Balances']);
  assert.deepEqual(decodePallets([]), []);
});

const session = (over = {}) => ({
  found: true, active: true, expiresAtBlock: 5_000_000, capPlanck: 5n * FLOP, spentPlanck: 0n, perTxPlanck: 2n * FLOP,
  dailyPlanck: 5n * FLOP, epochSpentPlanck: 0n, epochStartBlock: 1, dailyLeftPlanck: 5n * FLOP, allowedPallets: ['ComputeChannel'], ...over,
});

test('sessionProblem: missing, inactive, too broad, empty list, cap used, and a good session', () => {
  const min = { minLeftPlanck: FLOP / 2n };
  assert.equal(sessionProblem(session({ found: false }), min), 'missing');
  assert.equal(sessionProblem(session({ active: false }), min), 'inactive');
  assert.equal(sessionProblem(session({ allowedPallets: ['ComputeChannel', 'Balances'] }), min), 'too_broad');
  assert.equal(sessionProblem(session({ allowedPallets: [] }), min), 'too_broad', 'an empty list is not "compute only"');
  assert.equal(sessionProblem(session({ spentPlanck: 5n * FLOP - FLOP / 2n + 1n }), min), 'cap_used');
  assert.equal(sessionProblem(session({ spentPlanck: 5n * FLOP - FLOP / 2n }), min), null);
  assert.equal(sessionProblem(session(), min), null);
});

test('buildEnvelope adds a system message only when given, passes max_tokens, uses the model slug', () => {
  assert.deepEqual(buildEnvelope({ version: 'flop.chat-turn.v1', model: 'qwen/qwen2.5-0.5b-instruct', prompt: 'Hi', maxTokens: 400 }), {
    version: 'flop.chat-turn.v1', model: 'qwen/qwen2.5-0.5b-instruct', messages: [{ role: 'user', content: 'Hi' }], max_tokens: 400,
  });
  assert.deepEqual(buildEnvelope({ version: 'flop.chat-turn.v1', model: 'm', prompt: 'Hi', system: 'Be brief.', maxTokens: 50 }).messages, [
    { role: 'system', content: 'Be brief.' }, { role: 'user', content: 'Hi' },
  ]);
});

test('requestDone: only a request the journal recorded as done', () => {
  const state = { requests: { r_a: { status: 'done', channel: '0xc', result: {} }, r_b: { status: 'pending', channel: '0xc' } } };
  assert.equal(requestDone(state, 'r_a'), true);
  assert.equal(requestDone(state, 'r_b'), false);
  assert.equal(requestDone(state, 'r_c'), false);
});

/** A journal stand-in with one orphaned channel per case. */
function journalWith(records) {
  const calls = [];
  let held = false;
  return {
    calls,
    journal: {
      acquire: async () => { held = true; calls.push('acquire'); },
      release: async () => { held = false; calls.push('release'); },
      state: () => { if (!held) throw new Error('not locked'); return { channels: records.map((r) => ({ ...r })) }; },
      putChannel: async (record) => { calls.push(['putChannel', record.channel, record.state, record.note]); },
    },
  };
}
const orphan = (channel) => ({ channel, miner: '5M', sessionSeed: '0x00', state: 'orphaned', escrow: '1', maxTurns: 64, turns: 1 });

test('refunds follow the app\'s rules: Closed or gone → closed (never "refunded"), Open inside its window → not yet', async () => {
  const { journal, calls } = journalWith([orphan('0x01'), orphan('0x02'), orphan('0x03')]);
  const chain = {
    '0x01': { block: 100n, channel: { state: 'Closed', openedAt: 0n, maxDuration: 50n } },
    '0x02': { block: 100n, channel: null },
    '0x03': { block: 100n, channel: { state: 'Open', openedAt: 60n, maxDuration: 50n } },
  };
  const submitted = [];
  const results = await refundOrphansWith(/** @type {any} */ (journal), {
    readChannel: async (id) => chain[id], submitTimeout: async (id) => { submitted.push(id); },
  });
  assert.deepEqual(results, [{ channel: '0x01', outcome: 'closed' }, { channel: '0x02', outcome: 'closed' }, { channel: '0x03', outcome: 'not_yet' }]);
  assert.deepEqual(submitted, []);
  assert.deepEqual(calls.filter((c) => Array.isArray(c)).map((c) => [c[1], c[2]]), [['0x01', 'closed'], ['0x02', 'closed']]);
});

test('Open past its window → one timeout submitted → refunded; another state (force-settled) → not yet', async () => {
  const { journal, calls } = journalWith([orphan('0x04'), orphan('0x05')]);
  const chain = {
    '0x04': { block: 200n, channel: { state: 'Open', openedAt: 100n, maxDuration: 50n } },
    '0x05': { block: 200n, channel: { state: 'ForceSettling', openedAt: 100n, maxDuration: 50n } },
  };
  const submitted = [];
  const results = await refundOrphansWith(/** @type {any} */ (journal), { readChannel: async (id) => chain[id], submitTimeout: async (id) => { submitted.push(id); } });
  assert.deepEqual(results, [{ channel: '0x04', outcome: 'refunded' }, { channel: '0x05', outcome: 'not_yet' }]);
  assert.deepEqual(submitted, ['0x04']);
  assert.ok(calls.some((c) => Array.isArray(c) && c[1] === '0x04' && c[2] === 'closed' && /refunded by timeout/.test(c[3])));
});

test('a timeout that fails at finality → failed; any other submit error → unknown (never assumed refunded)', async () => {
  const { journal } = journalWith([orphan('0x06'), orphan('0x07')]);
  const open = { block: 200n, channel: { state: 'Open', openedAt: 100n, maxDuration: 50n } };
  const results = await refundOrphansWith(/** @type {any} */ (journal), {
    readChannel: async () => open,
    submitTimeout: async (id) => { throw Object.assign(new Error('x'), id === '0x06' ? { code: 'TRANSACTION_FINALIZED_FAILED' } : {}); },
  });
  assert.deepEqual(results.map((r) => r.outcome), ['failed', 'unknown']);
});

test('the journal lock is released even when the chain read throws', async () => {
  const { journal, calls } = journalWith([orphan('0x08')]);
  await assert.rejects(refundOrphansWith(/** @type {any} */ (journal), { readChannel: async () => { throw new Error('rpc down'); }, submitTimeout: async () => {} }), /rpc down/);
  assert.deepEqual(calls, ['acquire', 'release']);
});

/** Runtime (non-type) import specifiers of a file: comments (where JSDoc type imports live) are dropped first. @param {string} text */
const runtimeImports = (text) => [...text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').matchAll(/^\s*import\s(?:[^;'"]*?\sfrom\s+)?['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/gm)].map((m) => m[1] ?? m[2]);

test('only src/flop-node.js imports @flop-labs/sdk at runtime', () => {
  const dir = fileURLToPath(new URL('../src/', import.meta.url));
  const files = readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.js'));
  const importers = files.filter((f) => runtimeImports(readFileSync(`${dir}${f}`, 'utf8')).some((spec) => spec.startsWith('@flop-labs/sdk')));
  assert.deepEqual(importers, ['flop-node.js']);
});

test('M2: answerText returns the verified text, or a fixed notice when the output is not text (never throws)', () => {
  assert.equal(answerText((out) => out, new TextEncoder().encode('Validators check blocks.')), 'Validators check blocks.');
  assert.equal(answerText(() => { throw new Error('tool-call frame'); }, new Uint8Array([1, 2])), NON_TEXT_ANSWER);
});

// Review of effcd81 (24 Nov), High 1: the chain clears epoch_spent only on the session's next
// payment, so an ended epoch still stores yesterday's number.
test('dailyLeftPlanck: within the epoch it is cap minus spent; an ended epoch starts over', () => {
  const s = { dailyPlanck: 5n * FLOP, epochSpentPlanck: 4n * FLOP, epochStartBlock: 1_000, epochLengthBlocks: 86_400, block: 2_000 };
  assert.equal(dailyLeftPlanck(s), FLOP);
  assert.equal(dailyLeftPlanck({ ...s, block: 1_000 + 86_400 - 1 }), FLOP, 'the last block of the epoch still counts it');
  assert.equal(dailyLeftPlanck({ ...s, block: 1_000 + 86_400 }), 5n * FLOP, 'the next epoch is a fresh day');
  assert.equal(dailyLeftPlanck({ ...s, block: 90_000 }), 5n * FLOP, 'long after that, still a fresh day');
});

test('dailyLeftPlanck: over-spent (a lowered cap) reads as nothing left, never negative', () => {
  assert.equal(dailyLeftPlanck({ dailyPlanck: FLOP, epochSpentPlanck: 3n * FLOP, epochStartBlock: 10, epochLengthBlocks: 86_400, block: 20 }), 0n);
});

test('dailyLeftPlanck: an unknown epoch length or start counts as a fresh day', () => {
  const s = { dailyPlanck: 5n * FLOP, epochSpentPlanck: 4n * FLOP, epochStartBlock: 0, epochLengthBlocks: 0, block: 9_999_999 };
  assert.equal(dailyLeftPlanck(s), 5n * FLOP);
  assert.equal(dailyLeftPlanck({ ...s, epochStartBlock: 10, epochLengthBlocks: 0 }), 5n * FLOP);
});

// A transfer the connector's key signs (testnet's forward to the owner, retire's sweep): what its error means.
// The shapes mirror SDK 0.12.1's watch-transaction.js: a refusal at submit time is a TransactionUnconfirmedError
// with a fixed message and the node's reason only in `cause`; a call included and failed at finality is a
// FinalizedTransactionError (code TRANSACTION_FINALIZED_FAILED).
const unconfirmed = (status, cause) => Object.assign(
  new Error(`Transaction outcome unconfirmed (${status}, 0x${'ab'.repeat(32)}); reconcile finalized state before retrying the original intent`, cause ? { cause: new Error(cause) } : {}),
  { code: 'TRANSACTION_UNCONFIRMED', status, outcome: 'unconfirmed' },
);

test('sendOutcome: only a sure failure is "failed"; anything that may have landed is "unknown"', () => {
  const finalizedFailed = Object.assign(new Error('balances.KeepAlive: Transfer/payment would kill account.'), { code: 'TRANSACTION_FINALIZED_FAILED' });
  assert.equal(sendOutcome(finalizedFailed).outcome, 'failed', 'included and failed at finality');
  const fees = sendOutcome(unconfirmed('SubmissionError', '1010: Invalid Transaction: Inability to pay some fees , e.g. account balance too low'));
  assert.equal(fees.outcome, 'failed', 'the pool refused it: the signer cannot pay the fee');
  assert.match(fees.message, /Inability to pay some fees/, 'the node\'s own reason, not the SDK\'s fixed text');
  assert.equal(sendOutcome(unconfirmed('SubmissionError', '1010: Invalid Transaction: Transaction is outdated')).outcome, 'unknown', '"outdated" can mean this very transaction already landed');
  assert.equal(sendOutcome(unconfirmed('SubmissionError', '1012: Transaction is temporarily banned')).outcome, 'unknown', '1012 can mean the pool already holds it');
  assert.equal(sendOutcome(unconfirmed('Timeout')).outcome, 'unknown', 'the watch ended without an answer');
  assert.equal(sendOutcome(new Error('disconnected from wss://testnet.flop.network')).outcome, 'unknown');
  assert.equal(sendOutcome(new Error('1010: Invalid Transaction: Inability to pay some fees')).outcome, 'failed', 'the node\'s refusal as a plain error');
  // Latent today (SDK 0.12.1 wraps every send error), but an SDK that stops wrapping must not turn "outdated" into failed.
  assert.equal(sendOutcome(new Error('1010: Invalid Transaction: Transaction is outdated')).outcome, 'unknown', 'a plain "outdated" can mean it landed');
  assert.equal(sendOutcome(new Error('Invalid Transaction: Transaction has a bad signature')).outcome, 'unknown');
});

// Testnet's faucet /limits, captured byte for byte on 26 Nov 2026 21:12:53 UTC (status open, 94,428,297 FLOP against a
// 5,000 floor, 605,960 FLOP left of an 11M daily cap, agent grant 10 FLOP on /v1/testnet/agent-claims).
const LIVE_LIMITS = JSON.parse(readFileSync(new URL('./fixtures/faucet/limits.live.json', import.meta.url), 'utf8'));
const CLAIM_PATH = '/v1/testnet/agent-claims';
const withFaucet = (over) => ({ ...LIVE_LIMITS, faucet: { ...LIVE_LIMITS.faucet, ...over } });
const serves = (limits) => faucetServes(limits, { claimPath: CLAIM_PATH, grantFlop: 10 });

test('faucetServes: the real /limits of 26 Nov serves a 10 FLOP agent claim', () => {
  assert.deepEqual(serves(LIVE_LIMITS), { open: true, status: 'open' });
});

test('faucetServes: a faucet at its balance floor still says "open" but is not serving (26 Nov: 5,004 against 5,000, every claim 503 low_balance)', () => {
  assert.equal(serves(withFaucet({ balanceFlop: '5004', minBalanceFlop: '5000' })).open, false);
  assert.equal(serves(withFaucet({ balanceFlop: '5009', minBalanceFlop: '5000' })).open, false, 'one FLOP short of a grant');
  assert.equal(serves(withFaucet({ balanceFlop: '5010', minBalanceFlop: '5000' })).open, true, 'exactly one grant above the floor');
});

test('faucetServes: a used-up daily cap, a bigger grant than the room left, another status or claim path, or unreadable fields are not serving', () => {
  assert.equal(serves(withFaucet({ dailyCap: { ...LIVE_LIMITS.faucet.dailyCap, remainingFlop: '9' } })).open, false);
  assert.equal(serves(withFaucet({ balanceFlop: '5020', minBalanceFlop: '5000', agent: { ...LIVE_LIMITS.faucet.agent, grantFlop: 25 } })).open, false, 'the faucet\'s own grant size counts');
  assert.equal(serves(withFaucet({ status: 'paused' })).open, false);
  assert.equal(serves(withFaucet({ agent: { ...LIVE_LIMITS.faucet.agent, claimPath: '/v2/claims' } })).open, false);
  assert.equal(serves(withFaucet({ balanceFlop: 'plenty' })).open, false);
  assert.equal(serves(withFaucet({ dailyCap: { limitFlop: '11000000' } })).open, false, 'a cap with no readable room left');
  assert.equal(serves({}).open, false);
  assert.equal(serves(null).open, false);
});

test('28 Nov: channels open with at most 4 turns (antju2 refused a 64-turn open: max_turns_exceeded, maxAllowedTurns 4), and that still covers every run', async () => {
  const { MODES } = await import('../src/daily.js');
  assert.equal(CHANNEL_MAX_TURNS, 4);
  assert.ok(MODES.ON.questionsPerChannel <= CHANNEL_MAX_TURNS && MODES.NOT_STARTED.questionsPerChannel <= CHANNEL_MAX_TURNS, 'no run asks more questions on one channel than it may carry');
  const { readFileSync } = await import('node:fs');
  const node = readFileSync(new URL('../src/flop-node.js', import.meta.url), 'utf8');
  assert.match(node, /maxTurns: Math\.min\(DIRECT\.maxTurns, CHANNEL_MAX_TURNS\)/, 'the open uses it');
});
