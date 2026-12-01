// How a failed turn ends (SPEC.md, "One ask_flop call", PAYING_TURN): anything not provably "nothing was
// sent" is unknown and never re-run. Errors are built the way SDK 0.9.0 throws them (names, codes and
// message starts as quoted in src/shared/direct-core.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { turnOutcome, userMessage } from '../src/outcome.js';
import { LimitError } from '../src/guard.js';

const FLOP = 10n ** 18n;
const ctx = (over = {}) => ({ started: false, unresolvedSpend: false, journalDone: false, staleRetriesLeft: 3, ...over });
/** @param {string} message @param {Record<string, unknown>} [fields] */
const err = (message, fields = {}) => Object.assign(new Error(message), fields);
const STALE = 'the RPC node\'s finalized head is 17.4 s old (limit 16.0 s); Refusing to sign a spend';

test('journalDone → answered, whatever the error says', () => {
  assert.deepEqual(turnOutcome(err('https://m/session/ack → 502 gateway'), ctx({ started: true, journalDone: true })), { kind: 'answered', reason: 'replayed' });
});

test('a per-answer limit before the turn started → failed, not charged', () => {
  assert.deepEqual(turnOutcome(new LimitError('per_ask', 'too much'), ctx()), { kind: 'failed', reason: 'per_ask' });
});

test('stale head before the turn started, retries left → retry; none left → failed stale_head', () => {
  assert.deepEqual(turnOutcome(err(STALE), ctx()), { kind: 'retry', reason: 'stale_head' });
  assert.deepEqual(turnOutcome(err(STALE), ctx({ staleRetriesLeft: 0 })), { kind: 'failed', reason: 'stale_head' });
});

test('stale head after the turn started → unknown (never retried once the miner may have it)', () => {
  assert.equal(turnOutcome(err(STALE), ctx({ started: true })).kind, 'unknown');
});

test('SPENDING_FROZEN → failed frozen; with a spend of this request unresolved → unknown', () => {
  const frozen = err('spending is frozen until finalized evidence resolves 0x99', { name: 'SpendingFrozenError', code: 'SPENDING_FROZEN' });
  assert.deepEqual(turnOutcome(frozen, ctx()), { kind: 'failed', reason: 'frozen' });
  assert.equal(turnOutcome(frozen, ctx({ unresolvedSpend: true })).kind, 'unknown');
});

test('chain refusals before the turn → failed with their reason', () => {
  assert.deepEqual(turnOutcome(err('flopSessionKeys.SessionExpired: the session has expired'), ctx()), { kind: 'failed', reason: 'session_ended' });
  assert.deepEqual(turnOutcome(err('1010: Invalid Transaction: Inability to pay some fees (e.g. account balance too low)'), ctx()), { kind: 'failed', reason: 'fees' });
  assert.deepEqual(turnOutcome(err('flopSessionKeys.SpendingCapExceeded: over the cap'), ctx()), { kind: 'failed', reason: 'budget' });
});

test('TURN_TOO_LARGE → failed too_large', () => {
  assert.deepEqual(turnOutcome(err('turn body too large', { name: 'TurnTooLargeError', code: 'TURN_TOO_LARGE' }), ctx()), { kind: 'failed', reason: 'too_large' });
});

test('MinerTurnRejectedError after the turn started → failed turn_refused (the miner refused before serving)', () => {
  // The shared classifier (agent-app/src/direct-core.js, copied byte for byte) grew this class on 24 Nov:
  // a clean 400/413 before serving keeps the channel, so it is refused-not-charged, never "unknown".
  assert.deepEqual(turnOutcome(err('miner rejected the turn', { name: 'MinerTurnRejectedError' }), ctx({ started: true })), { kind: 'failed', reason: 'turn_refused' });
});

test('a miner\'s own text inside an SDK error is never trusted: unknown once the turn started', () => {
  assert.equal(turnOutcome(err(`https://miner.example/session/turn → 502 ${STALE}`), ctx({ started: true })).kind, 'unknown');
  assert.equal(turnOutcome(err('flopSessionKeys.SessionExpired: x', { name: 'FenceBreachError' }), ctx({ started: true })).kind, 'unknown');
});

test('before the turn started, with nothing of this request unresolved, any error means nothing was sent for it → failed', () => {
  assert.deepEqual(turnOutcome(err(`https://miner.example/session/info-proof → 502 ${STALE}`), ctx()), { kind: 'failed', reason: 'not_sent' });
  assert.deepEqual(turnOutcome(err('No response received from RPC endpoint in 60s'), ctx()), { kind: 'failed', reason: 'not_sent' });
  assert.equal(turnOutcome(err('No response received from RPC endpoint in 60s'), ctx({ unresolvedSpend: true })).kind, 'unknown');
});

test('TurnTimeoutError → unknown', () => {
  assert.equal(turnOutcome(err('turn timed out', { name: 'TurnTimeoutError' }), ctx({ started: true })).kind, 'unknown');
});

test('fetch failed: after the turn started → unknown; before it, with nothing unresolved → failed network', () => {
  const fetchFailed = new TypeError('fetch failed');
  assert.equal(turnOutcome(fetchFailed, ctx({ started: true })).kind, 'unknown');
  assert.deepEqual(turnOutcome(fetchFailed, ctx()), { kind: 'failed', reason: 'network' });
});

test('an unrecognised error after the turn started → unknown', () => {
  assert.equal(turnOutcome(err('something nobody has seen'), ctx({ started: true })).kind, 'unknown');
  assert.equal(turnOutcome('not even an Error', ctx({ started: true })).kind, 'unknown');
});

test('a stale head with the computer\'s clock 3 minutes off tells the user to check the clock', () => {
  const text = userMessage({ kind: 'failed', reason: 'stale_head' }, { requestId: 'r_1', clockSkewMs: 180_000 });
  assert.match(text, /clock/);
  assert.match(text, /3 minutes/);
  assert.doesNotMatch(userMessage({ kind: 'failed', reason: 'stale_head' }, { requestId: 'r_1', clockSkewMs: 5_000 }), /clock/);
});

test('L9: a clock 40 s ahead of the chain already earns the clock hint (the SDK refuses at 16 s)', () => {
  assert.match(userMessage({ kind: 'failed', reason: 'stale_head' }, { requestId: 'r_1', clockSkewMs: 40_000 }), /clock/);
});

test('unknown says "not re-sent" and names flop_result with the request id', () => {
  const text = userMessage({ kind: 'unknown', reason: 'turn_unknown' }, { requestId: 'r_abc_12345678' });
  assert.match(text, /not re-sent/);
  assert.match(text, /flop_result/);
  assert.ok(text.includes('r_abc_12345678'));
});

test('failed says "not charged for this answer"', () => {
  for (const reason of ['per_ask', 'per_day', 'budget', 'fees', 'session_ended', 'miner_rejected', 'turn_refused', 'too_large', 'network', 'frozen', 'locked']) {
    assert.match(userMessage({ kind: 'failed', reason }, { requestId: 'r_1' }), /not charged for this answer/i, reason);
  }
});

test('a channel a refused question bought: both endings are stated, neither is promised', () => {
  // The SDK may keep the channel or not, and records which only later. So no ending may be promised,
  // and the condition is the channel's, not the batch's (SPEC.md).
  const text = userMessage({ kind: 'failed', reason: 'turn_refused' }, { requestId: 'r_1', boughtUnservedPlanck: 890_699_000_000_000_000n });
  assert.match(text, /0\.8906 FLOP/);
  assert.match(text, /if that channel can still serve, a later question is answered on it at no new cost/);
  assert.match(text, /if it cannot, its unused escrow comes back/);
});

test('the same channel sentence, and no promise, when the turn ended unknown', () => {
  const text = userMessage({ kind: 'unknown', reason: 'turn_unknown' }, { requestId: 'r_1', boughtUnservedPlanck: 890_699_000_000_000_000n });
  assert.match(text, /not re-sent/);
  assert.match(text, /if it cannot, its unused escrow comes back/);
});

test('a chain-limit refusal says which limit and what to do, not the generic line', () => {
  for (const [reason, pattern] of /** @type {Array<[string, RegExp]>} */ ([['chain_cap', /less left/], ['chain_per_tx', /per-payment/], ['chain_per_day', /daily/], ['no_chain_check', /could not be checked/]])) {
    const text = userMessage({ kind: 'failed', reason }, { requestId: 'r_1' });
    assert.match(text, pattern, reason);
    assert.doesNotMatch(text, /Flop refused it before anything was sent/, reason);
  }
});

test('messages never repeat an error\'s own text (it can hold a miner\'s words)', () => {
  const text = userMessage({ kind: 'unknown', reason: 'turn_unknown' }, { requestId: 'r_1' });
  assert.doesNotMatch(text, /→/);
  assert.equal(typeof FLOP, 'bigint');
});

// ── Reviews of 26 Nov: the Low findings ──────────────────────────────────────────────────

test('26 Nov (6): the miner\'s price above the per-channel ceiling gets its own words, never "a shorter question"', () => {
  // SDK 0.12.1 long-session.js turnTariff; 0.9.0 had no number. The worst case is the connector's constant
  // DIRECT.worstTurnGn, so a shorter question cannot help.
  const ceiling = err('one worst-case turn (60000000000000000001 atoms) exceeds maxChannelPlanck');
  assert.deepEqual(turnOutcome(ceiling, ctx()), { kind: 'failed', reason: 'price_ceiling' });
  assert.deepEqual(turnOutcome(err('one worst-case turn exceeds maxChannelPlanck'), ctx()), { kind: 'failed', reason: 'price_ceiling' });
  assert.deepEqual(turnOutcome(ceiling, ctx({ started: true })), { kind: 'failed', reason: 'price_ceiling' });
  const m = userMessage({ kind: 'failed', reason: 'price_ceiling' }, { requestId: 'r1' });
  assert.match(m, /Not charged for this answer/);
  assert.match(m, /above the most one channel may hold \(2 FLOP\)/);
  assert.match(m, /nothing more was bought/i);
  assert.match(m, /try again later/i);
  assert.doesNotMatch(m, /shorter/);
  // The other allowance refusals keep their words, and a miner's text never becomes this refusal.
  assert.deepEqual(turnOutcome(err('tariff 9 exceeds escrow 8', { code: 'TARIFF_EXCEEDS_ESCROW' }), ctx()), { kind: 'failed', reason: 'allowance' });
  assert.deepEqual(turnOutcome(err('https://m/session/turn → 400 one worst-case turn exceeds maxChannelPlanck'), ctx({ started: true })), { kind: 'unknown', reason: 'turn_unknown' });
});

test('26 Nov (6): a channel bought for it and already written off: only the refund is said, with a window that fits any open', () => {
  const m = userMessage({ kind: 'failed', reason: 'price_ceiling' }, { requestId: 'r1', boughtUnservedPlanck: 890_699_404_740_813_000n, boughtOrphaned: true });
  assert.match(m, /A channel was bought for it \(0\.89\d* FLOP escrow\)/);
  assert.match(m, /comes back to your wallet once the channel's window ends \(15 to 30 minutes after it was bought\)/);
  assert.doesNotMatch(m, /answered on it at no new cost/);
});

test('26 Nov (7): no user text assumes a bare open (about 0.9 FLOP, about 15 minutes): an offer may lock up to 2 FLOP for up to 30 minutes', () => {
  for (const reason of ['chain_cap', 'not_sent']) {
    const m = userMessage({ kind: 'failed', reason }, { requestId: 'r1' });
    assert.doesNotMatch(m, /about 0\.9/, reason);
    assert.match(m, /up to 2 FLOP/, reason);
  }
  const both = userMessage({ kind: 'failed', reason: 'turn_refused' }, { requestId: 'r1', boughtUnservedPlanck: FLOP });
  assert.doesNotMatch(both, /about 15 minutes/);
  assert.match(both, /15 to 30 minutes/);
});
