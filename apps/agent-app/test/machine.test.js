// One test per edge of the SPEC.md state diagram, plus the double-tap, reload and retry cases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STATES, initialContext, transition, resume, startFromLink, SETUP_MIN_PLANCK } from '../src/machine.js';
import { APP, DIRECT } from '../src/config.js';
import { PLANCK_PER_FLOP } from '../src/units.js';

const FLOP = PLANCK_PER_FLOP;
const T0 = Date.UTC(2026, 10, 20, 12, 0, 0); // fixed clock, never Date.now()
const wallet = { address: '5FakeOwnerAddressForTests', keystore: { encoded: 'x' } };
const key1 = { delegate: '5DelegateOne', seed: '0x01' };
const key2 = { delegate: '5DelegateTwo', seed: '0x02' };

/** Apply events in order; returns the final {ctx, effects} plus every effect emitted. */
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
const at = (state, extra = {}) => ({ ...initialContext(), wallet, state, ...extra });
const withBalance = (state, flop, extra = {}) => at(state, { balance: { planck: String(BigInt(flop) * FLOP), at: T0 }, ...extra });
const task = (id, status = 'queued') => ({ id, kind: 'ask', title: id, prompt: `prompt ${id}`, status, attempts: 0, createdAt: T0 });
const ready = (extra = {}) => withBalance('READY', 20, {
  session: { delegate: key1.delegate, seed: key1.seed, status: 'active', capPlanck: String(19n * FLOP), fee: { status: 'done', amountPlanck: '1', at: T0 } },
  tasks: [task('a'), task('b')],
  ...extra,
});

test('an event that is not allowed in the current state changes nothing', () => {
  const ctx = initialContext();
  const res = transition(ctx, { type: 'USE_ALLOWANCE' }, T0);
  assert.equal(res.ctx, ctx);
  assert.deepEqual(res.effects, []);
});

// ── Wallet: create, backup, restore ───────────────────────────────────────────────────────
test('LANDING → CREATE_WALLET → BACKUP', () => {
  const r = run(initialContext(), [{ type: 'START' }, { type: 'WALLET_CREATED', address: wallet.address, keystore: wallet.keystore, checkPositions: [2, 7, 11] }]);
  assert.equal(r.ctx.state, 'BACKUP');
  assert.equal(r.ctx.wallet.address, wallet.address);
  assert.deepEqual(r.ctx.backup, { downloaded: false, checkOk: false, checkPositions: [2, 7, 11] });
  assert.ok(types(r.all).includes('PERSIST'));
});

test('BACKUP → VERIFY_HUMAN needs BOTH the download and the check words', () => {
  const base = at('BACKUP', { backup: { downloaded: false, checkOk: false, checkPositions: [1, 2, 3] } });
  assert.equal(run(base, [{ type: 'BACKUP_DONE' }]).ctx.state, 'BACKUP');
  assert.equal(run(base, [{ type: 'BACKUP_DOWNLOADED' }, { type: 'BACKUP_DONE' }]).ctx.state, 'BACKUP');
  assert.equal(run(base, [{ type: 'CHECK_WORDS', ok: true }, { type: 'BACKUP_DONE' }]).ctx.state, 'BACKUP');
  const wrong = run(base, [{ type: 'BACKUP_DOWNLOADED' }, { type: 'CHECK_WORDS', ok: false }, { type: 'BACKUP_DONE' }]);
  assert.equal(wrong.ctx.state, 'BACKUP');
  assert.equal(wrong.ctx.error.code, 'CHECK_WORDS_WRONG');
  const done = run(base, [{ type: 'BACKUP_DOWNLOADED' }, { type: 'CHECK_WORDS', ok: true }, { type: 'BACKUP_DONE' }]);
  assert.equal(done.ctx.state, 'VERIFY_HUMAN');
  assert.equal(done.ctx.backup, null);
  assert.ok(types(done.effects).includes('READ_BALANCE'));
});

test('LANDING → RESTORE_WALLET; failure stays with an error; Back → LANDING; success → VERIFY_HUMAN', () => {
  const r = run(initialContext(), [{ type: 'HAVE_BACKUP' }]);
  assert.equal(r.ctx.state, 'RESTORE_WALLET');
  const failed = run(r.ctx, [{ type: 'RESTORE_FAILED', reason: 'WRONG_PASSPHRASE' }]);
  assert.equal(failed.ctx.state, 'RESTORE_WALLET');
  assert.equal(failed.ctx.error.code, 'WRONG_PASSPHRASE');
  assert.equal(run(r.ctx, [{ type: 'BACK' }]).ctx.state, 'LANDING');
  const ok = run(r.ctx, [{ type: 'RESTORED', address: wallet.address, keystore: wallet.keystore }]);
  assert.equal(ok.ctx.state, 'VERIFY_HUMAN');
  assert.equal(ok.ctx.wallet.address, wallet.address);
  assert.deepEqual(types(ok.effects), ['PERSIST', 'READ_BALANCE']);
});

// ── Getting FLOP ───────────────────────────────────────────────────────────────────────────
test('VERIFY_HUMAN → FUNDED with "Use my FLOP" only when the balance is at least 1 FLOP', () => {
  assert.equal(run(withBalance('VERIFY_HUMAN', 0), [{ type: 'USE_MY_FLOP' }]).ctx.state, 'VERIFY_HUMAN');
  assert.equal(run(at('VERIFY_HUMAN'), [{ type: 'USE_MY_FLOP' }]).ctx.state, 'VERIFY_HUMAN');
  assert.equal(run(withBalance('VERIFY_HUMAN', 1), [{ type: 'USE_MY_FLOP' }]).ctx.state, 'FUNDED');
  // Enough for a spending limit and none set yet: FUNDED would only say "set up spending", so it is skipped.
  const enough = run(withBalance('VERIFY_HUMAN', 25), [{ type: 'USE_MY_FLOP' }]);
  assert.equal(enough.ctx.state, 'GRANT_SESSION');
  assert.ok(types(enough.effects).includes('PERSIST'));
});

// FUNDED carries news only when something is unusual (too little FLOP, a limit already set or used up);
// on the first run it was a screen you only tapped through (27 Nov 2026).
test('FUNDED is skipped exactly when it would only say "set up spending"', () => {
  const setupMin = DIRECT.maxChannelPlanck + DIRECT.feeFloatPlanck + APP.feeReservePlanck;
  assert.equal(SETUP_MIN_PLANCK, setupMin);
  const waiting = at('WAIT_FOR_BALANCE', { faucet: { attempt: { id: 'f', at: T0, status: 'unknown', balanceBefore: '0' }, nextClaimAt: T0 + 1, waitTarget: String(FLOP) } });
  const arrive = (planck, extra = {}) => run({ ...waiting, ...extra }, [{ type: 'BALANCE_ARRIVED', planck: String(planck), address: wallet.address }]).ctx.state;
  assert.equal(arrive(setupMin), 'GRANT_SESSION', 'exactly enough');
  assert.equal(arrive(setupMin - 1n), 'FUNDED', 'one planck short: FUNDED says how much is missing');
  const activeSession = { delegate: key1.delegate, seed: key1.seed, status: 'active', capPlanck: String(10n * FLOP) };
  assert.equal(arrive(25n * FLOP, { session: activeSession }), 'FUNDED', 'a limit already set: FUNDED says so');
  // A revoked or failed limit is no limit: a new one is set up.
  assert.equal(arrive(25n * FLOP, { session: { ...activeSession, status: 'revoked' } }), 'GRANT_SESSION');
});

// The home page's "Start for free" links to /app#start: a first visit skips the app's own start page.
test('a page opened from /app#start with no wallet starts at "Make your wallet"; anything else does not', () => {
  assert.deepEqual(startFromLink(initialContext(), '#start'), { type: 'START' });
  assert.equal(startFromLink(initialContext(), ''), null);
  assert.equal(startFromLink(initialContext(), '#agents'), null);
  assert.equal(startFromLink(at('LANDING'), '#start'), null, 'a wallet already here: never start a new one');
  assert.equal(startFromLink({ ...initialContext(), state: 'RESTORE_WALLET' }, '#start'), null);
  assert.equal(run(initialContext(), [startFromLink(initialContext(), '#start')]).ctx.state, 'CREATE_WALLET');
});

test('VERIFY_HUMAN → CLAIM_FAUCET saves the attempt as pending BEFORE the request effect', () => {
  const r = run(withBalance('VERIFY_HUMAN', 0), [{ type: 'QUICK_GRANT' }]);
  assert.equal(r.ctx.state, 'CLAIM_FAUCET');
  assert.equal(r.ctx.faucet.attempt.status, 'pending');
  assert.deepEqual(types(r.effects), ['PERSIST', 'CLAIM_FAUCET']);
  assert.equal(r.ctx.faucet.nextClaimAt, T0 + APP.quickGrantCooldownMs);
});

test('a double tap on "Quick grant" sends one request', () => {
  const r = run(withBalance('VERIFY_HUMAN', 0), [{ type: 'QUICK_GRANT' }, { type: 'QUICK_GRANT' }]);
  assert.equal(types(r.all).filter((t) => t === 'CLAIM_FAUCET').length, 1);
});

test('the faucet baseline balance is saved as soon as it is read', () => {
  const r = run(withBalance('VERIFY_HUMAN', 0), [{ type: 'QUICK_GRANT' }, { type: 'FAUCET_BASELINE', attemptId: `faucet-${T0}`, planck: String(3n * FLOP) }]);
  assert.equal(r.ctx.faucet.attempt.balanceBefore, String(3n * FLOP));
  assert.deepEqual(types(r.effects), ['PERSIST']);
});

test('CLAIM_FAUCET refused → FAUCET_REFUSED with the reason and the faucet\'s retry time', () => {
  const claiming = run(withBalance('VERIFY_HUMAN', 0), [{ type: 'QUICK_GRANT' }]).ctx;
  const r = run(claiming, [{ type: 'FAUCET_RESULT', attemptId: `faucet-${T0}`, status: 'refused', reason: 'address_cooldown', retryAfterSeconds: 3600 }]);
  assert.equal(r.ctx.state, 'FAUCET_REFUSED');
  assert.equal(r.ctx.faucet.attempt.status, 'refused');
  assert.equal(r.ctx.faucet.attempt.reason, 'address_cooldown');
  assert.equal(r.ctx.faucet.nextClaimAt, T0 + 3600e3);
  assert.equal(run(r.ctx, [{ type: 'BACK' }]).ctx.state, 'VERIFY_HUMAN');
});

test('CLAIM_FAUCET unavailable → FAUCET_UNAVAILABLE; no request was sent, so Retry is allowed at once', () => {
  const claiming = run(withBalance('VERIFY_HUMAN', 0), [{ type: 'QUICK_GRANT' }]).ctx;
  const r = run(claiming, [{ type: 'FAUCET_RESULT', attemptId: `faucet-${T0}`, status: 'unavailable', error: 'identity differs' }]);
  assert.equal(r.ctx.state, 'FAUCET_UNAVAILABLE');
  assert.equal(r.ctx.faucet.nextClaimAt, null);
  const retry = run(r.ctx, [{ type: 'RETRY' }]);
  assert.equal(retry.ctx.state, 'CLAIM_FAUCET');
  assert.ok(types(retry.effects).includes('CLAIM_FAUCET'));
  assert.equal(run(r.ctx, [{ type: 'BACK' }]).ctx.state, 'VERIFY_HUMAN');
});

test('CLAIM_FAUCET unknown → WAIT_FOR_BALANCE with target = balance before + 1 FLOP', () => {
  const claiming = run(withBalance('VERIFY_HUMAN', 0), [{ type: 'QUICK_GRANT' }, { type: 'FAUCET_BASELINE', attemptId: `faucet-${T0}`, planck: String(2n * FLOP) }]).ctx;
  const r = run(claiming, [{ type: 'FAUCET_RESULT', attemptId: `faucet-${T0}`, status: 'unknown', httpStatus: 200, txHash: '0xabc' }]);
  assert.equal(r.ctx.state, 'WAIT_FOR_BALANCE');
  assert.equal(r.ctx.faucet.attempt.status, 'unknown');
  assert.deepEqual(r.effects.find((e) => e.type === 'WAIT_FOR_BALANCE'), { type: 'WAIT_FOR_BALANCE', targetPlanck: String(3n * FLOP) });
});

test('WAIT_FOR_BALANCE → FUNDED when the target is reached; → FAUCET_UNCONFIRMED when not', () => {
  const waiting = at('WAIT_FOR_BALANCE', { faucet: { attempt: { id: 'f', at: T0, status: 'unknown', balanceBefore: '0' }, nextClaimAt: T0 + 1, waitTarget: String(FLOP) } });
  const funded = run(waiting, [{ type: 'BALANCE_ARRIVED', planck: String(2n * FLOP), address: wallet.address }]);
  assert.equal(funded.ctx.state, 'FUNDED');
  assert.equal(funded.ctx.balance.planck, String(2n * FLOP));
  assert.equal(funded.ctx.faucet.attempt.status, 'arrived');
  const notYet = run(waiting, [{ type: 'BALANCE_TIMEOUT', planck: '0', address: wallet.address }]);
  assert.equal(notYet.ctx.state, 'FAUCET_UNCONFIRMED');
  const again = run(notYet.ctx, [{ type: 'CHECK_AGAIN' }]);
  assert.equal(again.ctx.state, 'WAIT_FOR_BALANCE');
  assert.deepEqual(again.effects.find((e) => e.type === 'WAIT_FOR_BALANCE'), { type: 'WAIT_FOR_BALANCE', targetPlanck: String(FLOP) });
  assert.equal(run(notYet.ctx, [{ type: 'BACK' }]).ctx.state, 'VERIFY_HUMAN');
});

test('after an unknown outcome the quick grant stays off until the next claim time, then turns on', () => {
  const claiming = run(withBalance('VERIFY_HUMAN', 0), [{ type: 'QUICK_GRANT' }]).ctx;
  const unconfirmed = run(claiming, [{ type: 'FAUCET_RESULT', attemptId: `faucet-${T0}`, status: 'unknown' }, { type: 'BALANCE_TIMEOUT', planck: '0', address: wallet.address }, { type: 'BACK' }]);
  assert.equal(unconfirmed.ctx.state, 'VERIFY_HUMAN');
  const early = transition(unconfirmed.ctx, { type: 'QUICK_GRANT' }, T0 + APP.quickGrantCooldownMs - 1);
  assert.equal(early.ctx.state, 'VERIFY_HUMAN');
  assert.ok(!types(early.effects).includes('CLAIM_FAUCET'));
  const onTime = transition(unconfirmed.ctx, { type: 'QUICK_GRANT' }, T0 + APP.quickGrantCooldownMs);
  assert.equal(onTime.ctx.state, 'CLAIM_FAUCET');
});

test('the wallet key is locked as soon as the faucet answers, whatever it answered (a signed claim unlocked it)', () => {
  // Testnet's agent lane is signed by the wallet's own key, unlocked on the screen for that one request
  // (SPEC: "The wallet key is locked again as soon as the faucet answers"). Saved first, as everywhere.
  const claiming = run(withBalance('VERIFY_HUMAN', 0), [{ type: 'QUICK_GRANT' }, { type: 'FAUCET_BASELINE', attemptId: `faucet-${T0}`, planck: '0' }]).ctx;
  const answers = {
    refused: ['PERSIST', 'LOCK_KEY'],
    unavailable: ['PERSIST', 'LOCK_KEY'],
    unknown: ['PERSIST', 'LOCK_KEY', 'WAIT_FOR_BALANCE'],
  };
  for (const [status, effects] of Object.entries(answers)) {
    const r = run(claiming, [{ type: 'FAUCET_RESULT', attemptId: `faucet-${T0}`, status }]);
    assert.deepEqual(types(r.effects), effects, status);
  }
  // A result for an attempt no longer held changes nothing (the key keeps its own 5-minute lock).
  assert.deepEqual(run(claiming, [{ type: 'FAUCET_RESULT', attemptId: 'faucet-old', status: 'refused' }]).all, []);
});

test('FUNDED → "Back" → VERIFY_HUMAN, reading the balance again (offered where no miner can be paid)', () => {
  const r = run(withBalance('FUNDED', 10), [{ type: 'BACK' }]);
  assert.equal(r.ctx.state, 'VERIFY_HUMAN');
  assert.deepEqual(types(r.effects), ['PERSIST', 'READ_BALANCE']);
});

test('the verified route (link out) → WAIT_FOR_BALANCE without touching the quick-grant clock', () => {
  const r = run(withBalance('VERIFY_HUMAN', 4), [{ type: 'VERIFIED_CLAIMED' }]);
  assert.equal(r.ctx.state, 'WAIT_FOR_BALANCE');
  assert.equal(r.ctx.faucet.nextClaimAt, null);
  assert.deepEqual(r.effects.find((e) => e.type === 'WAIT_FOR_BALANCE'), { type: 'WAIT_FOR_BALANCE', targetPlanck: String(5n * FLOP) });
});

test('devnet (the app claims in-app): opening the faucet link saves nothing, and "I\'ve claimed it" waits for the last read + 1 FLOP as before', () => {
  const opened = run(withBalance('VERIFY_HUMAN', 0), [{ type: 'FAUCET_PAGE_OPENED' }]);
  assert.equal(opened.ctx.faucet.routeBaseline ?? null, null);
  assert.deepEqual(opened.effects, []);
  // Even a saved value (from a testnet-style trip) never lowers devnet's target (review of c8df222: 25 read, verified grant pending).
  const stale = withBalance('VERIFY_HUMAN', 25);
  stale.faucet = { ...stale.faucet, routeBaseline: '0', routeBaselineAt: T0 };
  const r = run(stale, [{ type: 'VERIFIED_CLAIMED' }]);
  assert.deepEqual(r.effects.find((e) => e.type === 'WAIT_FOR_BALANCE'), { type: 'WAIT_FOR_BALANCE', targetPlanck: String(26n * FLOP) });
});

// ── Session ────────────────────────────────────────────────────────────────────────────────
test('FUNDED → GRANT_SESSION; signing saves the session key BEFORE submitting', () => {
  const r = run(withBalance('FUNDED', 25), [{ type: 'SET_UP_SPENDING' }, { type: 'SIGN_SESSION', capPlanck: String(23n * FLOP), newKey: key1 }]);
  assert.equal(r.ctx.state, 'GRANT_SESSION');
  assert.equal(r.ctx.session.delegate, key1.delegate);
  assert.equal(r.ctx.session.status, 'submitted');
  assert.equal(r.ctx.session.perTxPlanck, String(APP.perTxLimitPlanck));
  assert.equal(r.ctx.session.dailyPlanck, String(23n * FLOP));
  assert.deepEqual(types(r.effects), ['PERSIST', 'SUBMIT_SESSION']);
});

test('the session cap must be above 0 and at most balance − 1 FLOP − the session key\'s fee money', () => {
  const funded = run(withBalance('FUNDED', 25), [{ type: 'SET_UP_SPENDING' }]).ctx;
  const tooBig = run(funded, [{ type: 'SIGN_SESSION', capPlanck: String(24n * FLOP), newKey: key1 }]);
  assert.equal(tooBig.ctx.session, null);
  assert.equal(tooBig.ctx.error.code, 'CAP_TOO_HIGH');
  assert.deepEqual(types(tooBig.effects), ['LOCK_KEY']);
  assert.equal(run(funded, [{ type: 'SIGN_SESSION', capPlanck: '0', newKey: key1 }]).ctx.error.code, 'CAP_TOO_LOW');
  assert.equal(run(funded, [{ type: 'SIGN_SESSION', capPlanck: String(23n * FLOP), newKey: key1 }]).ctx.session.status, 'submitted');
});

test('an unknown session outcome is looked up on-chain before anything is sent again', () => {
  const signing = run(withBalance('GRANT_SESSION', 25), [{ type: 'SIGN_SESSION', capPlanck: String(23n * FLOP), newKey: key1 }]).ctx;
  const unknown = run(signing, [{ type: 'SESSION_RESULT', delegate: key1.delegate, outcome: 'unknown', message: 'Timeout' }]);
  assert.equal(unknown.ctx.session.status, 'unknown');
  assert.deepEqual(types(unknown.effects), ['PERSIST', 'RECONCILE_SESSION']);
  // Signing again while unknown: reconcile, never SUBMIT, never a new key.
  const again = run(unknown.ctx, [{ type: 'SIGN_SESSION', capPlanck: String(23n * FLOP), newKey: key2 }]);
  assert.deepEqual(types(again.effects), ['RECONCILE_SESSION']);
  assert.equal(again.ctx.session.delegate, key1.delegate);
  // Found on-chain → active → the session key's fee money next.
  const found = run(unknown.ctx, [{ type: 'RECONCILE_RESULT', delegate: key1.delegate, found: true, active: true, expiresAtBlock: 5 }]);
  assert.equal(found.ctx.session.status, 'active');
  assert.deepEqual(types(found.effects), ['PERSIST', 'PREPARE_FEES', 'REGISTER_STATS', 'READ_BALANCE']);
  // Not found → may be resent, but with the SAME key.
  const missing = run(unknown.ctx, [{ type: 'RECONCILE_RESULT', delegate: key1.delegate, found: false }]);
  assert.equal(missing.ctx.session.status, 'failed');
  const resend = run(missing.ctx, [{ type: 'SIGN_SESSION', capPlanck: String(23n * FLOP), newKey: key2 }]);
  assert.equal(resend.ctx.session.delegate, key1.delegate);
  assert.deepEqual(types(resend.effects), ['PERSIST', 'SUBMIT_SESSION']);
});

test('a definite session failure stays in GRANT_SESSION with the reason', () => {
  const signing = run(withBalance('GRANT_SESSION', 25), [{ type: 'SIGN_SESSION', capPlanck: String(23n * FLOP), newKey: key1 }]).ctx;
  const r = run(signing, [{ type: 'SESSION_RESULT', delegate: key1.delegate, outcome: 'failed', message: 'balances.InsufficientBalance' }]);
  assert.equal(r.ctx.state, 'GRANT_SESSION');
  assert.equal(r.ctx.session.status, 'failed');
  assert.equal(r.ctx.error.code, 'SESSION_FAILED');
  assert.deepEqual(types(r.effects), ['PERSIST', 'LOCK_KEY']);
});

// ── Spending ───────────────────────────────────────────────────────────────────────────────
test('"Use my allowance" with an empty queue does nothing', () => {
  const r = run(ready({ tasks: [] }), [{ type: 'USE_ALLOWANCE' }]);
  assert.equal(r.ctx.state, 'READY');
  assert.deepEqual(r.effects, []);
});

test('PAUSED re-checks health every 30 s until it is OK', () => {
  const paused = ready({ state: 'PAUSED' });
  const r = transition(paused, { type: 'HEALTH_RESULT', ok: false }, T0);
  assert.equal(r.ctx.state, 'PAUSED');
  assert.deepEqual(r.effects, [{ type: 'SCHEDULE', at: T0 + APP.healthRetryMs, event: { type: 'HEALTH_TICK' } }]);
  assert.deepEqual(transition(r.ctx, { type: 'HEALTH_TICK' }, T0).effects, [{ type: 'HEALTH_CHECK' }]);
});

test('Forget this device works from any state with a wallet and wipes everything', () => {
  for (const state of STATES) {
    if (state === 'LANDING') continue;
    const r = run(ready({ state }), [{ type: 'FORGET_DEVICE' }]);
    assert.equal(r.ctx.state, 'LANDING', state);
    assert.equal(r.ctx.wallet, null);
    assert.deepEqual(types(r.effects), ['WIPE'], state);
  }
});

test('adding a task works in READY and does not start spending', () => {
  const r = run(ready({ tasks: [] }), [{ type: 'ADD_TASK', task: task('z') }]);
  assert.equal(r.ctx.state, 'READY');
  assert.equal(r.ctx.tasks.length, 1);
  assert.deepEqual(types(r.effects), ['PERSIST']);
});

// ── Page reload ────────────────────────────────────────────────────────────────────────────
test('reload during CLAIM_FAUCET → WAIT_FOR_BALANCE, never a second request', () => {
  const claiming = run(withBalance('VERIFY_HUMAN', 0), [{ type: 'QUICK_GRANT' }]).ctx;
  const r = resume(claiming, T0 + 5000);
  assert.equal(r.ctx.state, 'WAIT_FOR_BALANCE');
  assert.equal(r.ctx.faucet.attempt.status, 'unknown');
  assert.ok(!types(r.effects).includes('CLAIM_FAUCET'));
  assert.deepEqual(r.effects.find((e) => e.type === 'WAIT_FOR_BALANCE'), { type: 'WAIT_FOR_BALANCE', targetPlanck: String(FLOP) });
});

test('reload during BACKUP starts over: the phrase was never saved', () => {
  const r = resume(at('BACKUP', { backup: { downloaded: true, checkOk: false, checkPositions: [1, 2, 3] } }), T0);
  assert.equal(r.ctx.state, 'CREATE_WALLET');
  assert.equal(r.ctx.wallet, null);
  assert.equal(r.ctx.notice, 'BACKUP_RESTARTED');
});

test('reload with a sent-but-unconfirmed session looks it up on-chain', () => {
  const signing = run(withBalance('GRANT_SESSION', 25), [{ type: 'SIGN_SESSION', capPlanck: String(23n * FLOP), newKey: key1 }]).ctx;
  const r = resume(signing, T0);
  assert.equal(r.ctx.session.status, 'unknown');
  assert.ok(types(r.effects).includes('RECONCILE_SESSION'));
  assert.ok(!types(r.effects).includes('SUBMIT_SESSION'));
});

test('reload in WAIT_FOR_BALANCE keeps waiting; reload in PAUSED checks health', () => {
  const waiting = at('WAIT_FOR_BALANCE', { faucet: { attempt: { id: 'f', at: T0, status: 'unknown', balanceBefore: '0' }, nextClaimAt: T0 + 1, waitTarget: String(FLOP) } });
  assert.deepEqual(resume(waiting, T0).effects.find((e) => e.type === 'WAIT_FOR_BALANCE'), { type: 'WAIT_FOR_BALANCE', targetPlanck: String(FLOP) });
  assert.ok(types(resume(ready({ state: 'PAUSED' }), T0).effects).includes('HEALTH_CHECK'));
});

// ── Security review follow-ups (13 Nov) ───────────────────────────────────────────────────
test('Revoke works from every resting state with an active session, not while a task runs', () => {
  for (const state of ['READY', 'GRANT_SESSION', 'PAUSED', 'DONE_THIS_WEEK']) {
    const r = run(ready({ state }), [{ type: 'REVOKE' }]);
    assert.deepEqual(types(r.effects), ['REVOKE_SESSION'], state);
    const done = run(r.ctx, [{ type: 'REVOKE_RESULT', ok: true, delegate: key1.delegate }]);
    assert.equal(done.ctx.state, 'GRANT_SESSION', state);
    assert.equal(done.ctx.session.status, 'revoked', state);
  }
  for (const state of ['SPENDING', 'MINER_UNAVAILABLE']) {
    assert.deepEqual(run(ready({ state }), [{ type: 'REVOKE' }]).effects, [], state);
  }
  const noSession = ready({ state: 'GRANT_SESSION', session: null });
  assert.deepEqual(run(noSession, [{ type: 'REVOKE' }]).effects, []);
});

test('opting out of the public stats: the session is never registered', () => {
  const signing = run(withBalance('GRANT_SESSION', 25), [{ type: 'SIGN_SESSION', capPlanck: String(5n * FLOP), newKey: key1, listOnStats: false }]).ctx;
  assert.equal(signing.session.listOnStats, false);
  const ok = run(signing, [{ type: 'SESSION_RESULT', delegate: key1.delegate, outcome: 'ok', txHash: '0x1' }]);
  assert.ok(!types(ok.effects).includes('REGISTER_STATS'));
  const optedIn = run(withBalance('GRANT_SESSION', 25), [{ type: 'SIGN_SESSION', capPlanck: String(5n * FLOP), newKey: key1, listOnStats: true }, { type: 'SESSION_RESULT', delegate: key1.delegate, outcome: 'ok', txHash: '0x1' }]);
  assert.ok(types(optedIn.effects).includes('REGISTER_STATS'));
});

test('a stats registration that did not go through is retried on the next page load, once it did it is not', () => {
  const active = ready({ session: { delegate: key1.delegate, seed: key1.seed, status: 'active', listOnStats: true } });
  assert.ok(types(resume(active, T0).effects).includes('REGISTER_STATS'));
  const registered = run(active, [{ type: 'STATS_REGISTERED', delegate: key1.delegate }]).ctx;
  assert.equal(registered.session.registered, true);
  assert.ok(!types(resume(registered, T0).effects).includes('REGISTER_STATS'));
  const optedOut = ready({ session: { delegate: key1.delegate, seed: key1.seed, status: 'active', listOnStats: false } });
  assert.ok(!types(resume(optedOut, T0).effects).includes('REGISTER_STATS'));
});

// ── Review follow-ups (13 Nov) ──────────────────────────────────────────────────
test('after a PAUSED, the next tap gets the full no-capacity waits again (the count starts over)', () => {
  let ctx = run(ready(), [{ type: 'USE_MY_FLOP' }]).ctx;
  for (let i = 0; i < 6; i += 1) {
    const failed = transition(ctx, { type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'no_miner' }, T0);
    ctx = failed.ctx;
    if (ctx.state === 'MINER_UNAVAILABLE') ctx = transition(ctx, failed.effects.find((e) => e.type === 'SCHEDULE').event, T0).ctx;
  }
  assert.equal(ctx.state, 'PAUSED');
  ctx = transition(ctx, { type: 'HEALTH_RESULT', ok: true }, T0).ctx;
  assert.equal(ctx.state, 'READY');
  ctx = transition(ctx, { type: 'USE_MY_FLOP' }, T0).ctx;
  assert.equal(ctx.spend.failures, 0);
  const r = transition(ctx, { type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'no_miner' }, T0);
  assert.equal(r.ctx.state, 'MINER_UNAVAILABLE');
  assert.equal(r.effects.find((e) => e.type === 'SCHEDULE').at, T0 + 60_000);
});

// "Ask" with nothing waiting adds the task and starts the batch in one step (27 Nov 2026); with tasks waiting
// or a batch running the composer still says "Add to the list", which only queues.
test('"Ask" with nothing queued adds the task and opens the batch in one step', () => {
  const r = run(ready({ tasks: [] }), [{ type: 'ASK', task: task('q') }]);
  assert.equal(r.ctx.state, 'OPENING');
  assert.deepEqual(r.ctx.tasks.map((t) => [t.id, t.status]), [['q', 'queued']]);
  assert.ok(types(r.effects).includes('OPEN_DIRECT'));
  // The same tap twice: the second question joins the batch that is opening, never a second open.
  const twice = run(r.ctx, [{ type: 'ASK', task: task('q2') }]);
  assert.equal(twice.ctx.state, 'OPENING');
  assert.ok(!types(twice.effects).includes('OPEN_DIRECT'));
  assert.equal(twice.ctx.tasks.length, 2);
});

test('"Ask" where a batch cannot start keeps the task queued and goes where "Use my FLOP" would', () => {
  const revoking = run(ready({ tasks: [] }), [{ type: 'REVOKE' }]).ctx;
  const r = run(revoking, [{ type: 'ASK', task: task('q') }]);
  assert.equal(r.ctx.state, 'READY');
  assert.equal(r.ctx.tasks[0].status, 'queued');
  assert.ok(!types(r.effects).includes('OPEN_DIRECT'));
  const noSession = run(withBalance('READY', 20, { tasks: [] }), [{ type: 'ASK', task: task('q') }]);
  assert.equal(noSession.ctx.state, 'GRANT_SESSION');
  assert.equal(noSession.ctx.error.code, 'SESSION_NEEDED');
  assert.equal(noSession.ctx.tasks[0].status, 'queued');
  // No wallet: nothing is added at all, as with "Add to the list".
  assert.deepEqual(run(initialContext(), [{ type: 'ASK', task: task('q') }]).ctx.tasks, []);
});

test('while a revoke is in flight no task can start, and its result is recorded wherever the app is', () => {
  const revoking = run(ready(), [{ type: 'REVOKE' }]).ctx;
  assert.equal(revoking.revoking, true);
  assert.deepEqual(run(revoking, [{ type: 'USE_MY_FLOP' }]).effects, []);
  // The user moved on (DONE_THIS_WEEK → VERIFY_HUMAN) before the chain answered.
  const moved = { ...revoking, state: 'VERIFY_HUMAN' };
  const r = run(moved, [{ type: 'REVOKE_RESULT', ok: true, delegate: key1.delegate }]);
  assert.equal(r.ctx.state, 'VERIFY_HUMAN');
  assert.equal(r.ctx.session.status, 'revoked');
  assert.equal(r.ctx.revoking, false);
  const failed = run(revoking, [{ type: 'REVOKE_RESULT', ok: false, message: 'no', delegate: key1.delegate }]);
  assert.equal(failed.ctx.revoking, false);
});

// ── Re-review follow-ups (13 Nov, evening) ────────────────────────────────────────────────
test('a revoke result for a session this device no longer holds changes nothing', () => {
  const revoking = run(ready(), [{ type: 'REVOKE' }]).ctx;
  // "Forget this device" while the revoke was on its way: no wallet, no session here any more.
  const forgotten = run(revoking, [{ type: 'FORGET_DEVICE' }]).ctx;
  const late = run(forgotten, [{ type: 'REVOKE_RESULT', ok: true, delegate: key1.delegate }]);
  assert.equal(late.ctx, forgotten);
  assert.deepEqual(late.effects, []);
  // Restored and set up again with a NEW session before the old revoke answered.
  const again = ready({ session: { delegate: key2.delegate, seed: key2.seed, status: 'active', capPlanck: String(19n * FLOP) } });
  for (const result of [{ ok: true }, { ok: false, message: 'no' }]) {
    const r = run(again, [{ type: 'REVOKE_RESULT', ...result, delegate: key1.delegate }]);
    assert.equal(r.ctx, again, JSON.stringify(result));
    assert.deepEqual(r.effects, [], JSON.stringify(result));
  }
});

test('a no-miner wait still ends when tasks were removed meanwhile (the next batch opens, or READY)', () => {
  const failed = run(ready(), [{ type: 'USE_MY_FLOP' }, { type: 'DIRECT_OPEN_FAILED', delegate: key1.delegate, kind: 'no_miner' }]);
  const event = failed.effects.find((e) => e.type === 'SCHEDULE').event;
  const removed = run(failed.ctx, [{ type: 'REMOVE_TASK', taskId: 'a' }]).ctx;
  const next = transition(removed, event, T0 + 60_000);
  assert.equal(next.ctx.state, 'OPENING');
  assert.deepEqual(types(next.effects), ['PERSIST', 'OPEN_DIRECT']);
  const none = run(removed, [{ type: 'REMOVE_TASK', taskId: 'b' }]).ctx;
  assert.equal(transition(none, event, T0 + 60_000).ctx.state, 'READY');
});

test('"Back" from CREATE_WALLET and "Start again" in BACKUP never wipe the browser (kept copies survive)', () => {
  const back = run(initialContext(), [{ type: 'START' }, { type: 'BACK' }]);
  assert.equal(back.ctx.state, 'LANDING');
  assert.ok(!types(back.all).includes('WIPE'));
  assert.deepEqual(types(back.effects), ['PERSIST'], 'saved, so a reload does not reopen "Make your wallet"');
  assert.deepEqual(types(run(initialContext(), [{ type: 'FORGET_DEVICE' }]).effects), ['WIPE'], 'Forget acts on LANDING too');
  const backup = at('BACKUP', { backup: { downloaded: false, checkOk: false, checkPositions: [1, 2, 3] } });
  const again = run(backup, [{ type: 'START_OVER' }]);
  assert.equal(again.ctx.state, 'CREATE_WALLET');
  assert.equal(again.ctx.wallet, null);
  assert.equal(again.ctx.backup, null);
  assert.deepEqual(types(again.effects), ['PERSIST']);
});

test('a balance answer for another wallet (one forgotten meanwhile) is ignored', () => {
  const restored = withBalance('VERIFY_HUMAN', 0);
  const stale = run(restored, [{ type: 'BALANCE', planck: String(30n * FLOP), address: '5SomeForgottenWallet' }]);
  assert.equal(stale.ctx, restored);
  const mine = run(restored, [{ type: 'BALANCE', planck: String(30n * FLOP), address: wallet.address }]);
  assert.equal(mine.ctx.balance.planck, String(30n * FLOP));
  const waiting = at('WAIT_FOR_BALANCE', { faucet: { attempt: null, nextClaimAt: null, waitTarget: String(FLOP) } });
  for (const type of ['BALANCE_ARRIVED', 'BALANCE_TIMEOUT']) {
    assert.equal(run(waiting, [{ type, planck: String(30n * FLOP), address: '5SomeForgottenWallet' }]).ctx, waiting, type);
    assert.notEqual(run(waiting, [{ type, planck: String(30n * FLOP), address: wallet.address }]).ctx.state, 'WAIT_FOR_BALANCE', type);
  }
});

test('re-signing a session whose key was saved earlier first asks the chain whether it already landed', () => {
  const failed = withBalance('GRANT_SESSION', 25, { session: { delegate: key1.delegate, seed: key1.seed, status: 'failed', capPlanck: String(5n * FLOP) } });
  const r = run(failed, [{ type: 'SIGN_SESSION', capPlanck: String(5n * FLOP), newKey: key2 }]);
  assert.equal(r.ctx.session.delegate, key1.delegate);
  assert.deepEqual(r.effects.find((e) => e.type === 'SUBMIT_SESSION'), { type: 'SUBMIT_SESSION', reused: true });
  const fresh = run(withBalance('GRANT_SESSION', 25), [{ type: 'SIGN_SESSION', capPlanck: String(5n * FLOP), newKey: key1 }]);
  assert.deepEqual(fresh.effects.find((e) => e.type === 'SUBMIT_SESSION'), { type: 'SUBMIT_SESSION' });
});

test('a session adopted from the chain keeps the chain\'s limits, not what was typed on the retry', () => {
  const signing = run(withBalance('GRANT_SESSION', 25, { session: { delegate: key1.delegate, seed: key1.seed, status: 'failed', capPlanck: String(5n * FLOP) } }),
    [{ type: 'SIGN_SESSION', capPlanck: String(10n * FLOP), newKey: key2 }]).ctx;
  assert.equal(signing.session.capPlanck, String(10n * FLOP));
  const chain = { capPlanck: String(5n * FLOP), perTxPlanck: String(5n * FLOP), dailyPlanck: String(5n * FLOP), expiresAtBlock: 99 };
  for (const event of [{ type: 'SESSION_RESULT', delegate: key1.delegate, outcome: 'ok', ...chain }, { type: 'RECONCILE_RESULT', delegate: key1.delegate, found: true, active: true, ...chain }]) {
    const s = run(signing, [event]).ctx.session;
    assert.equal(s.status, 'active', event.type);
    assert.equal(s.capPlanck, String(5n * FLOP), event.type);
    assert.equal(s.perTxPlanck, String(5n * FLOP), event.type);
  }
});

test('a saved key whose session landed but already ended is retired: the next signing uses a fresh key', () => {
  const failed = withBalance('GRANT_SESSION', 25, { session: { delegate: key1.delegate, seed: key1.seed, status: 'failed', capPlanck: String(5n * FLOP) } });
  for (const event of [{ type: 'SESSION_RESULT', delegate: key1.delegate, outcome: 'ended' }, { type: 'RECONCILE_RESULT', delegate: key1.delegate, found: true, active: false }]) {
    const ended = run(failed, [event]).ctx;
    assert.equal(ended.session.status, 'revoked', event.type);
    assert.equal(ended.error.code, 'SESSION_ENDED', event.type);
    const again = run(ended, [{ type: 'SIGN_SESSION', capPlanck: String(5n * FLOP), newKey: key2 }]);
    assert.equal(again.ctx.session.delegate, key2.delegate, event.type);
    assert.deepEqual(again.effects.find((e) => e.type === 'SUBMIT_SESSION'), { type: 'SUBMIT_SESSION' }, event.type);
  }
});

test('faucet, session and stats results for something no longer held are ignored', () => {
  const claiming = run(withBalance('VERIFY_HUMAN', 0), [{ type: 'QUICK_GRANT' }]).ctx;
  for (const e of [{ type: 'FAUCET_BASELINE', attemptId: 'faucet-old', planck: '5' }, { type: 'FAUCET_RESULT', attemptId: 'faucet-old', status: 'refused' }]) {
    assert.equal(run(claiming, [e]).ctx, claiming, e.type);
  }
  const signing = run(withBalance('GRANT_SESSION', 25), [{ type: 'SIGN_SESSION', capPlanck: String(5n * FLOP), newKey: key1 }]).ctx;
  for (const e of [{ type: 'SESSION_RESULT', delegate: key2.delegate, outcome: 'ok' }, { type: 'RECONCILE_RESULT', delegate: key2.delegate, found: true, active: true }]) {
    assert.equal(run(signing, [e]).ctx, signing, e.type);
  }
  const active = ready({ session: { delegate: key1.delegate, seed: key1.seed, status: 'active', listOnStats: true } });
  assert.equal(run(active, [{ type: 'STATS_REGISTERED', delegate: key2.delegate }]).ctx, active);
});
