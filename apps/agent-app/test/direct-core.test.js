// SDK-free helpers of the direct-pay path: reading a miner's signed info proof, and sorting the
// errors a payment can end in. The proof fixture is the live answer of miner.ecamliflop.fyi through
// our relay (23 Nov 2026, 20:09 UTC), saved byte for byte.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hexToU8a, u8aToHex } from '@polkadot/util';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { classifyDirectError, identityFromInfoProof, causeText, onePurchasePerBatch, orphanAction, refusedForFees } from '../src/direct-core.js';

const PROOF = JSON.parse(readFileSync(new URL('./fixtures/miner/info-proof.live.json', import.meta.url), 'utf8'));
const GENESIS = '0x99c172c095340ace980631f9123544c6bebd4839f3437e463533422d8be2d631';
const MINER = '5HdTbhVY9jZCsfJVFENYF89hRfkBvoby2YxPest3XLLRhnrt';
before(async () => { await cryptoWaitReady(); });

test('the live proof maps to the miner\'s enclave key and exact model identity', () => {
  const { enclaveKey, modelIdentity } = identityFromInfoProof(PROOF, { genesis: GENESIS, minerAddress: MINER });
  assert.equal(u8aToHex(enclaveKey), `0x${PROOF.enclave_key}`);
  assert.equal(modelIdentity.requestedSlug, 'qwen/qwen2.5-0.5b-instruct');
  assert.equal(modelIdentity.registryModel, 'Qwen/Qwen2.5-0.5B-Instruct');
  assert.equal(modelIdentity.registryVersion, '1');
  assert.equal(u8aToHex(modelIdentity.modelHash), '0x1a52c1abe781db051e70ae357f72bb70161ca0c092df0b618f22a9292ba63306', 'the hash config.js pins for ecamli');
  assert.equal(modelIdentity.precision, 2);
  assert.equal(modelIdentity.backendModelName, 'Qwen/Qwen2.5-0.5B-Instruct');
  assert.deepEqual(modelIdentity.modelHash, hexToU8a(`0x${PROOF.model_identity.model_hash}`));
  assert.deepEqual(modelIdentity.measuredRoot, hexToU8a(`0x${PROOF.model_identity.measured_root}`));
  assert.deepEqual(modelIdentity.decodePolicyHash, hexToU8a(`0x${PROOF.model_identity.decode_policy_hash}`));
});

test('a proof that is not "ready" is refused', () => {
  assert.throws(() => identityFromInfoProof({ ...PROOF, ready: false }, { genesis: GENESIS, minerAddress: MINER }), /not ready/);
});

test('a proof for another network is refused', () => {
  assert.throws(() => identityFromInfoProof(PROOF, { genesis: `0x${'11'.repeat(32)}`, minerAddress: MINER }), /another network/);
});

test('a proof signed for another miner account is refused', () => {
  assert.throws(() => identityFromInfoProof(PROOF, { genesis: GENESIS, minerAddress: '5EEwCVsYMJa4Sc9J9w3k2Rjwpvd2UghgkJacuT5RRTqyhEiR' }), /another miner/);
});

test('a malformed key or model identity is refused', () => {
  const opts = { genesis: GENESIS, minerAddress: MINER };
  assert.throws(() => identityFromInfoProof({ ...PROOF, enclave_key: 'ab' }, opts), /enclave key/);
  assert.throws(() => identityFromInfoProof({ ...PROOF, model_identity: { ...PROOF.model_identity, precision: 300 } }, opts), /model identity/);
  assert.throws(() => identityFromInfoProof({ ...PROOF, model_identity: { ...PROOF.model_identity, model_hash: 'zz' } }, opts), /model identity/);
  assert.throws(() => identityFromInfoProof(null, opts), /not ready/);
});

const err = (props, message = 'x') => Object.assign(new Error(message), props);

test('journal and SDK refusals are sorted by their code', () => {
  assert.equal(classifyDirectError(err({ code: 'SPENDING_FROZEN' })), 'frozen');
  assert.equal(classifyDirectError(err({ code: 'BUDGET_EXCEEDED' })), 'budget');
  assert.equal(classifyDirectError(err({ code: 'CIRCUIT_BREAKER_TRIPPED', name: 'CircuitBreakerTrippedError' }, 'Session circuit breaker tripped: the delegated call was not executed')), 'budget');
  assert.equal(classifyDirectError(err({ code: 'JOURNAL_LOCKED' })), 'locked');
  assert.equal(classifyDirectError(err({ code: 'TURN_TOO_LARGE' })), 'too_large');
  assert.equal(classifyDirectError(err({ code: 'CALIBRATED_ALLOWANCE_TOO_SMALL' })), 'allowance');
  assert.equal(classifyDirectError(err({ code: 'TARIFF_EXCEEDS_ESCROW' })), 'allowance');
  // The question fails alone; the channel serves on (review 24 Nov).
  assert.equal(classifyDirectError(err({ name: 'MinerTurnRejectedError', status: 400, reason: 'busy' })), 'turn_refused');
});

test('chain refusals from the session module are sorted by the error name in the message', () => {
  for (const name of ['SessionNotFound', 'SessionExpired', 'SessionRevoked', 'NotDelegate', 'SessionNonceExhausted', 'RetiredSessionRecordMissing']) {
    assert.equal(classifyDirectError(err({}, `flopSessionKeys.${name}: something`)), 'session_ended', name);
  }
  for (const name of ['SpendingCapExceeded', 'DailyCapExceeded', 'CircuitBreakerTripped']) {
    assert.equal(classifyDirectError(err({}, `flopSessionKeys.${name}: the docs`)), 'budget', name);
  }
  assert.equal(classifyDirectError(err({}, 'flopSessionKeys.PerTxLimitExceeded')), 'limits');
  assert.equal(classifyDirectError(err({}, 'flopSessionKeys.PalletNotAllowed')), 'limits');
  assert.equal(classifyDirectError(err({}, 'flopSessionKeys.InvalidSessionNonce')), 'refused');
  assert.equal(classifyDirectError(err({}, 'flopSessionKeys.SpendExceedsDeclared')), 'refused');
});

test('the SDK\'s own pre-send refusals about price and budget (verbatim, long-session.js 0.12.1)', () => {
  // Less of the cap left than one channel's escrow: the limit is used up, nothing was sent.
  assert.equal(classifyDirectError(err({}, 'opening escrow 890699404740813000 would pass the lifetime budget')), 'budget');
  // The miner asks more than this app will reserve for one batch: treated like a miner that cannot
  // take a payment now (wait and retry), nothing was sent.
  assert.equal(classifyDirectError(err({}, 'opening escrow 2500000000000000000 exceeds maxChannelPlanck')), 'miner_rejected');
  // The model's chain price, read before an open is signed (channel-price.js readModelPricePerGn, 0.10.0 on).
  assert.equal(classifyDirectError(err({}, 'model has no market price at this block; a channel\'s pinned price cannot be predicted')), 'miner_rejected');
  assert.equal(classifyDirectError(err({}, 'model market price is zero; the chain refuses such a channel')), 'miner_rejected');
});

test('a worst-case turn priced above maxChannelPlanck is "allowance" (SDK 0.12.1)', () => {
  // Task back and batch ends, like the other "allowance" errors; 0.9.0's wording, without the number, is
  // read the same way.
  assert.equal(classifyDirectError(err({}, 'one worst-case turn (2000000000000000001 atoms) exceeds maxChannelPlanck')), 'allowance');
  assert.equal(classifyDirectError(err({}, 'one worst-case turn exceeds maxChannelPlanck')), 'allowance');
  // The same words in a miner's reply or a fence breach still decide nothing.
  for (const message of ['one worst-case turn (5 atoms) exceeds maxChannelPlanck', 'model has no market price at this block; x', 'model market price is zero; x']) {
    assert.equal(classifyDirectError(err({}, `https://miner.example/session/turn → 500 ${message}`)), 'unknown', message);
    assert.equal(classifyDirectError(err({ name: 'FenceBreachError' }, message)), 'unknown', message);
  }
});

test('the SDK\'s checks before it buys a channel (long-session.js buy(), 0.9.0) wait and retry: nothing was sent', () => {
  // Security audit, 24 Nov: these were "unknown", so the task showed "may have been paid" and was never re-run.
  const verbatim = [
    'miner is not registered at finality', 'miner registration is not active at finality',
    'miner has no finalized calibrated capacity', 'miner has no live calibrated capacity',
    'model is not registered at finality', 'model is Deprecated, not Verified', 'registry model name or version differs at finality',
    'model does not support this precision', 'measured root differs at finality', 'decode policy is not allowed at finality',
    'invalid model precision 9', 'miner has no valid ready info proof for its pinned identity', 'info proof is for another miner or key',
  ];
  for (const message of verbatim) {
    assert.equal(classifyDirectError(err({}, message)), 'miner_rejected', message);
    // The same words in a miner's reply or a fence breach decide nothing.
    assert.equal(classifyDirectError(err({}, `https://miner.example/session/turn → 500 ${message}`)), 'unknown', message);
    assert.equal(classifyDirectError(err({ name: 'FenceBreachError' }, message)), 'unknown', message);
  }
});

test('text a miner wrote can never decide what an error means (it could claim "nothing was sent")', () => {
  // The SDK's transport puts the miner's response body after "<url> → <status> " (transport-http.js:437).
  for (const body of ['Refusing to sign a spend', 'finality lags too far behind', 'opening escrow 1 would pass the lifetime budget',
    'flopSessionKeys.SpendingCapExceeded', 'flopSessionKeys.SessionRevoked', 'Inability to pay some fees', 'exceeds maxChannelPlanck']) {
    assert.equal(classifyDirectError(err({}, `https://miner.example/session/ack → 500 ${body}`)), 'unknown', body);
    assert.equal(classifyDirectError(err({}, `/relay/ecamli/session/checkpoint → 502 ${body}`)), 'unknown', body);
  }
  // The SDK's own wording counts only where the SDK puts it: at the start.
  assert.equal(classifyDirectError(err({}, 'turn failed: miner said Refusing to sign a spend')), 'unknown');
});

test('the SDK\'s FenceBreachError carries the miner\'s message word for word: never read', () => {
  // transport-http.js 0.9.0: new FenceBreachError(…, body.message).
  for (const minerText of ['flopSessionKeys.SessionExpired: gone', '1010: Invalid Transaction: Inability to pay some fees', 'flopSessionKeys.SpendingCapExceeded: x', "the RPC node's finalized head is 40 s old"]) {
    assert.equal(classifyDirectError(err({ name: 'FenceBreachError' }, minerText)), 'unknown', minerText);
  }
});

test('the SDK\'s refusals before it signs an open because the miner is busy or not registered: wait and retry', () => {
  for (const sdk of ['miner capacity still fully_reserved at finality', 'miner has no live calibrated capacity', 'miner registration is not active at finality']) {
    assert.equal(classifyDirectError(err({}, sdk)), 'miner_rejected', sdk);
  }
});

test('a fee the session key cannot pay, a stale RPC, and a lost connection', () => {
  assert.equal(classifyDirectError(err({}, '1010: Invalid Transaction: Inability to pay some fees , e.g. account balance too low')), 'fees');
  assert.equal(classifyDirectError(err({}, "the RPC node's finalized head is 40 s old (limit 16 s, a quarter of the spend era); refusing to sign")), 'stale_head');
  // The SDK's own words, verbatim (flop-submitter.js 0.9.0; the first was met live on 23 Nov): every
  // one is thrown while signing, before anything is sent.
  for (const sdk of [
    "the RPC node's finalized head is 17.396 s old (limit 16 s, a quarter of the 64-block spend era); the node lags or this machine's clock is off. Refusing to sign a spend",
    'finality lags too far behind the best block to sign a spend',
    'babe.expectedBlockTime is unreadable; refusing to sign a spend',
    'system.blockHashCount is unreadable or below the spend era; refusing to sign',
  ]) assert.equal(classifyDirectError(err({}, sdk)), 'stale_head', sdk);
  assert.equal(classifyDirectError(new TypeError('Failed to fetch')), 'network');
  assert.equal(classifyDirectError(new TypeError('fetch failed')), 'network');
  assert.equal(classifyDirectError(err({}, 'disconnected from wss://rpc.devnet.flop.network: 1006:: Abnormal Closure')), 'network');
});

test('anything else, including a turn timeout, is an unknown outcome', () => {
  assert.equal(classifyDirectError(err({ name: 'TurnTimeoutError', kind: 'TurnTimeout' }, 'turn 0 timed out')), 'unknown');
  assert.equal(classifyDirectError(err({}, 'something new')), 'unknown');
  assert.equal(classifyDirectError('not an error'), 'unknown');
});

// ── causeText: the node's own reason, which the SDK keeps in error.cause ─────────────────────
test('causeText returns the reasons in error.cause (the SDK\'s TransactionUnconfirmedError message is fixed text)', () => {
  // Shaped like SDK 0.9.0 watch-transaction.js: new TransactionUnconfirmedError(txHash, 'SubmissionError', rpcError).
  const rpc = new Error('1010: Invalid Transaction: Transaction is outdated');
  const top = new Error('Transaction outcome unconfirmed (SubmissionError, 0xab); reconcile finalized state before retrying the original intent', { cause: rpc });
  assert.equal(causeText(top), '1010: Invalid Transaction: Transaction is outdated');
  const deeper = new Error('outer', { cause: new Error('middle', { cause: 'socket hang up' }) });
  assert.equal(causeText(deeper), 'middle ← socket hang up');
});

test('causeText: no cause → empty; a cause loop or a very deep chain stops; odd values do not throw', () => {
  assert.equal(causeText(new Error('alone')), '');
  assert.equal(causeText('a string'), '');
  assert.equal(causeText(null), '');
  const loop = new Error('a');
  loop.cause = loop;
  assert.equal(causeText(loop), '');
  let chain = new Error('level 9');
  for (let i = 8; i >= 0; i -= 1) chain = new Error(`level ${i}`, { cause: chain });
  assert.equal(causeText(chain), 'level 1 ← level 2 ← level 3');
  assert.equal(causeText(new Error('x', { cause: { message: 'plain object' } })), 'plain object');
  assert.equal(causeText(new Error('x', { cause: 42 })), '42');
});

test('causeText never throws (it runs before a send\'s outcome is reported): odd causes give what could be read, or ""', () => {
  const noProto = Object.create(null);
  assert.equal(causeText(new Error('x', { cause: noProto })), '');
  const throwingMessage = { get message() { throw new Error('boom'); } };
  assert.equal(causeText(new Error('x', { cause: throwingMessage })), '');
  const throwingCause = new Error('x');
  Object.defineProperty(throwingCause, 'cause', { get() { throw new Error('boom'); } });
  assert.equal(causeText(throwingCause), '');
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  assert.equal(causeText(new Error('x', { cause: proxy })), '');
  assert.equal(causeText(new Error('x', { cause: new Error('readable', { cause: noProto }) })), 'readable');
});

// ── Automated review of the hosting branch (24 Nov) ─────────────────────────────────────
/** Shaped like SDK 0.9.0's TransactionUnconfirmedError (watch-transaction.js): a fixed message, the node's reason in `cause`. */
const unconfirmed = (cause, status = 'SubmissionError') => Object.assign(
  new Error(`Transaction outcome unconfirmed (${status}, 0xab); reconcile finalized state before retrying the original intent`, { cause: cause == null ? undefined : new Error(cause) }),
  { code: 'TRANSACTION_UNCONFIRMED', status, name: 'TransactionUnconfirmedError' },
);

// ── Automated review of the audit branch (24 Nov): one channel per batch, pre-buy refusals ───
test('one channel per batch: the first open passes, top-ups pass, a second open is refused before the check runs', async () => {
  let checks = 0;
  const guard = onePurchasePerBatch(async () => { checks += 1; });
  await guard('open');
  await guard('topUp');
  await assert.rejects(guard('open'), (e) => /** @type {any} */ (e).code === 'ONE_CHANNEL_PER_BATCH');
  assert.equal(checks, 2, 'the refused open never reaches the session check');
  // The refusal ends the batch into the counted waits, like a miner that cannot take a payment.
  await guard('open').catch((e) => assert.equal(classifyDirectError(e), 'miner_rejected'));
});

test('one channel per batch: an open whose check failed does not count as bought', async () => {
  let active = false;
  const guard = onePurchasePerBatch(async () => { if (!active) throw new Error('flopSessionKeys.SessionExpired: x'); });
  await assert.rejects(guard('open'), /SessionExpired/);
  active = true;
  await guard('open');
});

test('NEXT MINER: the shared record says "bought" only once an open passed its last check; a top-up or a failed check never sets it', async () => {
  const purchases = { opened: false };
  let active = false;
  const guard = onePurchasePerBatch(async () => { if (!active) throw new Error('flopSessionKeys.SessionExpired: x'); }, purchases);
  await guard('topUp').catch(() => {});
  await assert.rejects(guard('open'), /SessionExpired/);
  assert.equal(purchases.opened, false, 'refused before signing: nothing bought');
  active = true;
  await guard('open');
  assert.equal(purchases.opened, true, 'the SDK journals and signs next: counts as bought');
  await assert.rejects(guard('open'), (e) => /** @type {any} */ (e).code === 'ONE_CHANNEL_PER_BATCH');
  assert.equal(purchases.opened, true);
  // The SDK calls the hook after all of its own checks (long-session.js buy(), 0.12.1): pinned here so a
  // bump that moves it is noticed (the record would then say "bought" for refusals that bought nothing,
  // the safe side, or "nothing bought" after a purchase, the unsafe one).
  const buy = readFileSync(new URL('../node_modules/@flop-labs/sdk/dist/compute-channel/long-session.js', import.meta.url), 'utf8');
  const body = buy.slice(buy.indexOf('async buy(worstGn)'), buy.indexOf('async settleAllowed('));
  const hook = body.indexOf('await cfg.beforeSpend?.("open")');
  assert.ok(hook > 0, 'buy() still calls beforeSpend("open")');
  for (const check of ['assertModelIdentity', 'assertMinerAdmitted', 'waitCapacity', 'exceeds maxChannelPlanck', 'would pass the lifetime budget', 'this.rt.infoProof']) {
    assert.ok(body.indexOf(check) > 0 && body.indexOf(check) < hook, `${check} runs before the hook`);
  }
  for (const spend of ['journal.putChannel(record)', 'this.journaled.arm("open"', 'openChannel']) {
    assert.ok(body.indexOf(spend) > hook, `${spend} comes after the hook`);
  }
});

test('SDK 0.13.x changed runDirectSession (a 1200 s default window, calibration checked before a force-open); the app\'s purchase path never goes through it', () => {
  // 0.13.0 (its CHANGELOG): runDirectSession force-opens with a 1200 s lifetime because a testnet worker's close
  // took about 4.5 minutes, and refuses a force-open on a miner with no live calibration. The app buys only
  // through LongSession (src/direct.js openDirect), which never loads that module and never force-opens.
  const sdk = (/** @type {string} */ f) => readFileSync(new URL(`../node_modules/@flop-labs/sdk/dist/compute-channel/${f}`, import.meta.url), 'utf8');
  const longSession = sdk('long-session.js');
  for (const word of ['direct-session', 'runDirectSession', 'forceOpen', 'force_open']) {
    assert.ok(!longSession.includes(word), `long-session.js now mentions ${word}: re-check the 0.13.0 changes against the app`);
  }
  for (const f of ['../src/direct.js', '../src/flop.js']) assert.ok(!readFileSync(new URL(f, import.meta.url), 'utf8').includes('runDirectSession'), f);
  // LongSession checks the miner's calibration itself before buying: assertMinerAdmitted reads the chain's
  // accepted calibration cap at finality (the hook-order test above pins it before beforeSpend("open")).
  const chain = sdk('long-session-chain.js');
  const admitted = chain.slice(chain.indexOf('async assertMinerAdmitted(miner)'), chain.indexOf('async assertModelIdentity('));
  assert.ok(admitted.includes('TrustRootApi_accepted_calibration_cap') && admitted.includes('miner has no finalized calibrated capacity'));
  // An offer shorter than the app's window is never taken: the app sets no minOfferWindowSeconds, so it is windowSeconds.
  assert.ok(longSession.includes('const minOfferWindowSeconds = cfg.minOfferWindowSeconds ?? cfg.windowSeconds;'));
  assert.ok(!readFileSync(new URL('../src/direct.js', import.meta.url), 'utf8').includes('minOfferWindowSeconds'));
});

test('the SDK\'s info-proof refusals before buying (miner-admission.js 0.9.0) wait and retry: nothing was sent', () => {
  for (const message of ['info proof refused: HTTP 530', 'info proof refused: HTTP 404', 'info proof has no body', 'info proof larger than 65536 bytes']) {
    assert.equal(classifyDirectError(err({}, message)), 'miner_rejected', message);
    assert.equal(classifyDirectError(err({}, `https://miner.example/session/turn → 500 ${message}`)), 'unknown', message);
    assert.equal(classifyDirectError(err({ name: 'FenceBreachError' }, message)), 'unknown', message);
  }
});

test('an unconfirmed channel purchase in a turn is never "may have been paid": fees → NEEDS_FEES, else the chain is checked', () => {
  // SDK 0.9.0 keeps the node's 1010 refusal only in `cause`, so a bare "1010: …" message never reaches us.
  assert.equal(classifyDirectError(unconfirmed('1010: Invalid Transaction: Inability to pay some fees , e.g. account balance too low')), 'fees');
  assert.equal(classifyDirectError(unconfirmed('1010: Invalid Transaction: Transaction is outdated')), 'frozen');
  assert.equal(classifyDirectError(unconfirmed('socket hang up')), 'frozen');
  assert.equal(classifyDirectError(unconfirmed(null)), 'frozen');
});

test('review 24 Nov (1): a question the miner refused before serving it is "turn_refused" (the channel serves on), not a reason to wait and buy again', () => {
  const refused = Object.assign(new Error('miner rejected the turn before serving it (HTTP 400): bad input'), { name: 'MinerTurnRejectedError', status: 400 });
  assert.equal(classifyDirectError(refused), 'turn_refused');
  // The SDK's own refusals before buying a channel still mean "wait and retry".
  assert.equal(classifyDirectError(new Error('opening escrow 3000000000000000000 exceeds maxChannelPlanck 2000000000000000000')), 'miner_rejected');
  assert.equal(classifyDirectError(new Error('miner has no live calibrated capacity')), 'miner_rejected');
});

test('review 24 Nov (4): the pool\'s "Inability to pay some fees", kept in the cause of a submission error, is a fee refusal; every other refusal stays unknown', () => {
  const fees = unconfirmed('1010: Invalid Transaction: Inability to pay some fees , e.g. account balance too low');
  assert.equal(refusedForFees(fees), true);
  assert.equal(classifyDirectError(fees), 'fees');
  // "Outdated" can mean this very transaction already landed: never "nothing was sent".
  for (const e of [unconfirmed('1010: Invalid Transaction: Transaction is outdated'), unconfirmed('1012: Transaction is temporarily banned'),
    unconfirmed(null), unconfirmed('1010: Invalid Transaction: Inability to pay some fees', 'Dropped')]) {
    const why = String(/** @type {any} */ (e).cause?.message);
    assert.equal(refusedForFees(e), false, why);
    // The purchase's outcome stays unknown (the SDK journals it as ambiguous: CHAIN_PENDING until the chain
    // settles it), but the question itself was never sent (the SDK throws this in servable(), before
    // beginRequest), so it goes back to the queue (review of the audit branch, 24 Nov; merged with the hosting branch).
    assert.equal(classifyDirectError(e), 'frozen', why);
  }
  // Only the SDK's submission error counts: the same words in a plain error's cause (or from a miner) do not.
  assert.equal(refusedForFees(new Error('x', { cause: new Error('1010: Invalid Transaction: Inability to pay some fees') })), false);
  const odd = { code: 'TRANSACTION_UNCONFIRMED', status: 'SubmissionError', get cause() { throw new Error('boom'); } };
  assert.equal(refusedForFees(odd), false);
});

test('review 24 Nov (2): a channel the node cannot see counts as closed only past its end block (a lagging node does not show it yet)', () => {
  const open = { state: 'Open', openedAt: 100n, maxDuration: 900n };
  assert.equal(orphanAction({ block: 950n, channel: null, endBlock: '1000' }), 'not_yet');
  assert.equal(orphanAction({ block: 1000n, channel: null, endBlock: '1000' }), 'not_yet');
  assert.equal(orphanAction({ block: 1001n, channel: null, endBlock: '1000' }), 'closed');
  assert.equal(orphanAction({ block: 5000n, channel: null }), 'not_yet', 'no end block known: never guess "closed"');
  assert.equal(orphanAction({ block: 500n, channel: { ...open, state: 'Closed' }, endBlock: '1000' }), 'closed');
  assert.equal(orphanAction({ block: 1000n, channel: open, endBlock: '1000' }), 'not_yet');
  assert.equal(orphanAction({ block: 1001n, channel: open, endBlock: '1000' }), 'refund');
  assert.equal(orphanAction({ block: 5000n, channel: { ...open, state: 'ForceSettled' }, endBlock: '1000' }), 'not_yet');
});

test('a channel purchase the chain finalized as failed bought nothing: "refused" (the question goes back), the session\'s own refusals keep theirs', () => {
  // Review of a28c8d9 (24 Nov): SDK 0.9.0's FinalizedTransactionError (watch-transaction.js) was "unknown",
  // so the question read "may have been paid" though the SDK journals the purchase as failed.
  const finalized = (message) => Object.assign(new Error(message), { name: 'FinalizedTransactionError', code: 'TRANSACTION_FINALIZED_FAILED' });
  assert.equal(classifyDirectError(finalized('balances.InsufficientBalance: Balance too low to send value.')), 'refused');
  assert.equal(classifyDirectError(finalized('computeChannel.MinerNotRegistered: Miner is not registered.')), 'refused');
  assert.equal(classifyDirectError(finalized('Tx failed: {"other":null}')), 'refused');
  assert.equal(classifyDirectError(finalized('flopSessionKeys.SpendingCapExceeded: Total spending cap exceeded.')), 'budget');
  assert.equal(classifyDirectError(finalized('flopSessionKeys.SessionExpired: Session has expired.')), 'session_ended');
});
