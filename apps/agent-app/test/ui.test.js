// Wording and screen rules that must not mislead: titles, the status panel, the one primary action,
// chips and error texts (the screens themselves are drawn in a real browser by e2e/gallery.mjs and
// driven by e2e/drive.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  explain, noticeText, statusError, SCREEN_TITLES, stepOf, statusFor, nextTryAt, taskBadge, SETUP_MIN_PLANCK,
  primaryAction, faucetReason, stopControl, composerMode, secretAutocomplete, answersToAnnounce, noticeFor, forgetNow, leaveScreen, minerShown, networkWords, screenTitle, BACKUP_WARNING,
  firstAnswerId,
} from '../src/ui.js';

// The first-answer note sits under the earliest answer, whatever order the list shows and however many follow.
test('the first answer is the earliest one answered, not the first asked', () => {
  assert.equal(firstAnswerId([]), null);
  assert.equal(firstAnswerId([{ id: 'a', status: 'queued', createdAt: 1 }, { id: 'b', status: 'failed', createdAt: 2 }]), null);
  assert.equal(firstAnswerId([
    { id: 'a', status: 'done', createdAt: 1, doneAt: 50 },
    { id: 'b', status: 'done', createdAt: 2, doneAt: 40 },
    { id: 'c', status: 'unknown', createdAt: 0 },
  ]), 'b');
  // A record without doneAt falls back to when it was asked.
  assert.equal(firstAnswerId([{ id: 'a', status: 'done', createdAt: 30, doneAt: 60 }, { id: 'b', status: 'done', createdAt: 20 }]), 'b');
});
import { NETWORKS } from '../src/config.js';
import { scoringWords } from '../src/scoring.js';
import { STATES, initialContext, transition } from '../src/machine.js';

const T = Date.UTC(2026, 10, 24, 12, 0, 0);
/** FLOP as planck (exact for up to 4 decimals). */
const F = (n) => BigInt(Math.round(n * 10_000)) * 10n ** 14n;
const hhmm = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
const BAD_WORDS = /undefined|NaN|null|\[object/;

/** A context for `state` with every optional part filled in. */
function full(state) {
  const c = initialContext();
  c.state = state;
  c.wallet = { address: 'example-owner', keystore: {} };
  c.balance = { planck: String(F(17.6)), at: T - 60_000 };
  c.faucet = {
    attempt: { id: 'faucet-1', at: T - 60_000, status: 'refused', balanceBefore: '0', prevNextClaimAt: null, error: 'Faucet request failed: HTTP 429 - Address funded recently; retry in 1439 min', reason: 'address_cooldown', httpStatus: 429 },
    nextClaimAt: T + 3_600_000,
    waitTarget: String(F(1)),
  };
  c.session = {
    delegate: 'example-key', seed: 'not a key', status: 'active', capPlanck: String(F(10)), perTxPlanck: String(F(5)), dailyPlanck: String(F(10)),
    submittedAt: T - 1_000_000, fee: { status: 'done', amountPlanck: String(F(0.5)), at: T - 1_000_000 }, spentPlanck: String(F(1.78)),
  };
  c.tasks = [
    { id: 'a', kind: 'ask', title: 'What is a validator?', prompt: 'a', status: 'running', attempts: 1, createdAt: T },
    { id: 'b', kind: 'ask', title: 'What is a miner?', prompt: 'b', status: 'queued', attempts: 0, createdAt: T },
  ];
  c.spend = { failures: 2, wait: `wait-${T - 30_000}` };
  c.direct = { ...c.direct, miner: 'ecamli', batchStartedAt: T - 60_000 };
  c.error = { code: 'NETWORK_DOWN', message: 'RPC connection closed' };
  return c;
}

/** A context on `state` with a wallet and a balance in FLOP (null: not read yet). */
function at(state, balance, extra = {}) {
  return { ...initialContext(), state, wallet: { address: 'example-owner', keystore: {} }, balance: balance == null ? null : { planck: String(F(balance)), at: T }, ...extra };
}
const active = (over = {}) => ({
  delegate: 'example-key', seed: 'not a key', status: 'active', capPlanck: String(F(10)), perTxPlanck: String(F(5)), dailyPlanck: String(F(10)),
  submittedAt: T - 1_000_000, fee: { status: 'done', amountPlanck: String(F(0.5)), at: T - 1_000_000 }, spentPlanck: String(F(0)), ...over,
});
const queued = (n) => Array.from({ length: n }, (_, i) => ({ id: `q${i}`, kind: 'ask', title: `Question ${i}`, prompt: 'q', status: 'queued', attempts: 0, createdAt: T }));
const closed = { revokeOpen: false, wordsShown: true };

// ── Titles and steps ──────────────────────────────────────────────────────────────────────────
test('every machine state has a screen title', () => {
  assert.deepEqual(Object.keys(SCREEN_TITLES).sort(), [...STATES].sort());
  for (const state of ['READY', 'OPENING', 'SPENDING', 'SETTLING', 'MINER_UNAVAILABLE', 'PAUSED', 'CHAIN_PENDING', 'NEEDS_FEES', 'DONE_THIS_WEEK']) assert.equal(SCREEN_TITLES[state], 'Ask the AI', state);
});

// The home page tells visitors devnet FLOP has no value and earns nothing; the app must not then promise
// testnet FLOP or the airdrop on devnet. The airdrop line keeps its own words, on testnet only.
test('devnet words say devnet and never promise the airdrop; testnet keeps its own', () => {
  const dev = networkWords(NETWORKS.devnet);
  assert.equal(dev.landingTitle, 'Try real AI with free devnet FLOP, in one tap');
  assert.equal(dev.honest, 'Devnet FLOP is free test FLOP with no value, and nothing here is earned.');
  assert.equal(dev.flopName, 'devnet FLOP');
  assert.doesNotMatch(Object.values(dev).join(' '), /airdrop|testnet/i);
  assert.equal(dev.pitch, null);
  assert.equal(dev.faucetValue, null);
  assert.equal(dev.firstAnswer, null);
  // Testnet's words follow where Flop's scoring stands (src/scoring.js), never claiming an answer counts.
  // The app shows the fuller line: the home page's short status would leave Flop's open question unsaid on
  // the screen where someone commits to a wallet.
  const words = scoringWords();
  const test_ = networkWords(NETWORKS.testnet);
  assert.equal(test_.honest, words.appStatus);
  assert.match(test_.honest ?? '', /Flop decides who qualifies and how much/);
  assert.equal(test_.pitch, words.pitch);
  assert.equal(test_.faucetValue, words.faucet);
  assert.equal(test_.firstAnswer, words.firstAnswer);
  assert.equal(test_.flopName, 'testnet FLOP');
  // The backup's reason names no airdrop: Flop has not published which account it credits.
  assert.equal(test_.backupIntro, 'This wallet holds your test FLOP and pays for your answers on Flop\'s chain.');
  assert.doesNotMatch(Object.values(test_).filter(Boolean).join(' '), /\bclaim|guarantee/i);
  // Node loads devnet whatever the default network is (testnet since 27 Nov 2026), and the h1 and tab title come from screenTitle.
  assert.equal(screenTitle('LANDING'), dev.landingTitle);
});

// The first screen's title promises an AI answer only where a miner can be paid.
test('testnet\'s first title promises an answer only once a miner is listed', () => {
  assert.equal(networkWords({ ...NETWORKS.testnet, readable: true, miners: [NETWORKS.devnet.miners[0]] }).landingTitle, 'Three steps to your first free AI answer');
  assert.equal(networkWords({ ...NETWORKS.testnet, miners: [] }).landingTitle, 'Get your wallet ready for Flop\'s testnet');
});

// The backup screen asks the user to type 3 words back, so its warning cannot say "never type them into a website".
test('the backup warning agrees with typing the words back', () => {
  assert.equal(BACKUP_WARNING, 'Never share them, and never type them into any other site or app. Only Try Flop asks for them: in step 3 below, and if you restore this wallet.');
  assert.doesNotMatch(BACKUP_WARNING, /into a website/);
});

// A batch whose queue emptied holds its channel open until 330 s after it opened (26 Nov 2026): the screen
// says until when, makes asking the main action, and offers "Finish now" to settle at once.
function heldCtx() {
  const c = full('SPENDING');
  c.tasks = [{ ...c.tasks[0], status: 'done', answer: 'A', doneAt: T }];
  c.error = null;
  c.direct = { ...c.direct, holdUntil: T + 270_000 };
  return c;
}
test('while the payment is held open, asking is the main action and "Finish now" settles', () => {
  const held = heldCtx();
  const panel = statusFor(held, T);
  assert.equal(panel.tone, 'neutral');
  assert.equal(panel.title, `This payment stays open until ${hhmm(T + 270_000)}`);
  assert.match(panel.detail, /answered in this payment, which is already paid for/);
  assert.doesNotMatch(`${panel.title} ${panel.detail}`, BAD_WORDS);
  assert.equal(primaryAction(held, closed, T), 'add-task');
  assert.deepEqual(stopControl(held), { label: 'Finish now', disabled: false });
  // A follow-up running in the held channel: back to the running words.
  const busy = { ...held, tasks: [...held.tasks, { id: 'f', kind: 'ask', title: 'And then?', prompt: 'f', status: 'running', attempts: 1, createdAt: T }], direct: { ...held.direct, holdUntil: null } };
  assert.equal(stopControl(busy)?.label, 'Stop after this answer');
  assert.equal(primaryAction(busy, closed, T), null);  // Its time is up but the (late) timer has not fired: no promise, and asking is no longer the main action.
  const late = statusFor(held, T + 300_000);
  assert.equal(late.tone, 'working');
  assert.doesNotMatch(late.detail, /no extra cost|already paid/);
  assert.match(late.detail, /waits for your next tap/);
  assert.equal(primaryAction(held, closed, T + 300_000), null);
});

// One "Ask" when nothing is waiting (27 Nov 2026): it adds the task and starts the batch. With tasks waiting or a
// batch running, the box only adds to the list; while a batch holds its channel open, "Ask now" runs at once.
test('the question box asks at once when nothing is waiting, else adds to the list', () => {
  assert.deepEqual(composerMode(at('READY', 10, { tasks: [] }), T), { label: 'Ask', event: 'ASK' });
  assert.deepEqual(composerMode(at('READY', 10, { tasks: queued(1) }), T), { label: 'Add to the list', event: 'ADD_TASK' });
  assert.deepEqual(composerMode({ ...at('READY', 10, { tasks: [] }), revoking: true }, T), { label: 'Add to the list', event: 'ADD_TASK' });
  assert.deepEqual(composerMode(heldCtx(), T), { label: 'Ask now', event: 'ADD_TASK' });
  assert.deepEqual(composerMode(full('SPENDING'), T), { label: 'Add to the list', event: 'ADD_TASK' });
  assert.deepEqual(composerMode(full('SETTLING'), T), { label: 'Add to the list', event: 'ADD_TASK' });
  assert.equal(primaryAction(at('READY', 10, { tasks: [] }), closed, T), 'add-task');
});

// Password managers may fill and save the passphrase (27 Nov 2026): a field that SETS one says so, so the
// manager offers a new strong one; every field that UNLOCKS the wallet asks for the saved one.
test('passphrase fields name what a password manager should do', () => {
  for (const id of ['pass1', 'pass2', 'restore-new1', 'restore-new2']) assert.equal(secretAutocomplete(id), 'new-password', id);
  for (const id of ['restore-pass', 'claim-pass', 'retry-pass', 'grant-pass', 'fee-pass', 'revoke-pass', 'agent-pass', 'agent-revoke-pass']) assert.equal(secretAutocomplete(id), 'current-password', id);
});

// A screen reader hears when an answer arrives (27 Nov 2026), once per answer, and never the answers a page
// load finds already there.
test('each new answer is announced once; answers already there when the page loads are not', () => {
  const done = (id, title) => ({ id, kind: 'ask', title, prompt: id, status: 'done', answer: 'x', attempts: 1, createdAt: T });
  const first = answersToAnnounce({ tasks: [done('a', 'Old question')] }, null);
  assert.deepEqual(first.say, []);
  const next = answersToAnnounce({ tasks: [done('a', 'Old question'), done('b', 'What is a miner?'), { ...done('c', 'Still running'), status: 'running' }] }, first.seen);
  assert.deepEqual(next.say, ['Answer ready: What is a miner?']);
  assert.deepEqual(answersToAnnounce({ tasks: [done('a', 'Old question'), done('b', 'What is a miner?')] }, next.seen).say, []);
});

// A passphrase shown with "Show" goes back to dots with its field: leaving the screen hides it again, so an
// empty field never opens as plain text later (review of ed589ae).
test('leaving a screen hides every shown passphrase again', () => {
  const base = { localError: null, copied: false, listOnStats: null, confirmForget: false, forgetJournal: null };
  const view = { ...base, drafts: { pass1: 'secret words', 'task-input': 'kept' }, reveal: { pass1: true, 'revoke-pass': true } };
  leaveScreen(view);
  assert.deepEqual(view.reveal, {});
  assert.deepEqual(view.drafts, { 'task-input': 'kept' });
  const same = { ...base, drafts: { pass1: 'typing' }, reveal: { pass1: true } };
  leaveScreen(same, true);
  assert.deepEqual(same.reveal, { pass1: true }, 'the same screen keeps a field the user is typing in');
});

test('setup screens map to their step', () => {
  const want = {
    CREATE_WALLET: 1, BACKUP: 1, RESTORE_WALLET: 1,
    VERIFY_HUMAN: 2, CLAIM_FAUCET: 2, FAUCET_REFUSED: 2, FAUCET_UNAVAILABLE: 2, WAIT_FOR_BALANCE: 2, FAUCET_UNCONFIRMED: 2, FUNDED: 2,
    GRANT_SESSION: 3,
  };
  for (const state of STATES) assert.equal(stepOf(state), want[state] ?? null, state);
});

// ── The status panel ─────────────────────────────────────────────────────────────────────────
test('every status panel has words, even with data missing', () => {
  const none = ['LANDING', 'CREATE_WALLET', 'BACKUP', 'RESTORE_WALLET', 'GRANT_SESSION'];
  for (const state of STATES) {
    for (const ctx of [{ ...initialContext(), state }, full(state)]) {
      const s = statusFor(ctx, T);
      if (none.includes(state)) { assert.equal(s, null, state); continue; }
      assert.ok(s && typeof s.title === 'string' && s.title.trim(), `${state}: a title`);
      assert.ok(['neutral', 'working', 'success', 'warning', 'danger'].includes(s.tone), `${state}: tone ${s.tone}`);
      assert.ok(!BAD_WORDS.test(s.title) && !BAD_WORDS.test(s.detail ?? ''), `${state}: ${s.title} / ${s.detail}`);
    }
  }
});

test('a miner wait says when it tries again', () => {
  const ctx = { ...at('MINER_UNAVAILABLE', 10), spend: { failures: 2, wait: `wait-${T}` } };
  assert.equal(nextTryAt(ctx), T + 120_000);
  const s = statusFor(ctx, T);
  assert.match(s.detail, /2 of 5/);
  assert.ok(s.detail.includes(hhmm(T + 120_000)), s.detail);
  const odd = { ...ctx, spend: { failures: 2, wait: 'wait-x' } };
  assert.equal(nextTryAt(odd), null);
  assert.match(statusFor(odd, T).detail, /in about 2 minutes/);
  assert.equal(nextTryAt({ ...ctx, spend: { failures: 0, wait: `wait-${T}` } }), null);
});

test('a stale clock says nothing was paid', () => {
  const s = statusFor({ ...at('MINER_UNAVAILABLE', 10), spend: { failures: 1, wait: `wait-${T}` }, error: { code: 'STALE_HEAD' } }, T);
  const words = `${s.title} ${s.detail}`;
  assert.match(words, /nothing was paid/i);
  assert.match(words, /clock/);
});

test('spending names the task being answered', () => {
  const s = statusFor(full('SPENDING'), T);
  assert.ok(s.title.includes('What is a validator?'), s.title);
  assert.ok(s.detail.includes('1 more task waiting'), s.detail);
});

test('ready counts what is waiting', () => {
  assert.equal(statusFor(at('READY', 10, { tasks: queued(0) }), T).title, 'Ask a question to start.');
  // Questions added during a batch ride it only for its time; one still waiting then starts a new batch.
  assert.match(statusFor(at('READY', 10, { tasks: queued(0) }), T).detail, /for up to [0-9.]+ minutes; any still waiting then start a new batch/);
  assert.equal(statusFor(at('READY', 10, { tasks: queued(1) }), T).title, 'Ready. 1 task waiting.');
  assert.equal(statusFor(at('READY', 10, { tasks: queued(2) }), T).title, 'Ready. 2 tasks waiting.');
});

test('task chips', () => {
  assert.deepEqual(taskBadge('queued'), { label: 'Waiting', tone: 'neutral' });
  assert.deepEqual(taskBadge('running'), { label: 'Answering', tone: 'working' });
  assert.deepEqual(taskBadge('done'), { label: 'Answered', tone: 'success' });
  assert.deepEqual(taskBadge('failed'), { label: 'Not charged', tone: 'warning' });
  assert.deepEqual(taskBadge('unknown'), { label: 'Outcome unknown', tone: 'warning' });
});

// ── The one primary action ───────────────────────────────────────────────────────────────────
test('a new limit needs 3.5 FLOP', () => {
  assert.equal(SETUP_MIN_PLANCK, 3_500_000_000_000_000_000n);
});

test('the primary action can always work', () => {
  const locked = { attempt: null, nextClaimAt: T + 3_600_000, waitTarget: null };
  // Get free FLOP: "Continue" only when it leads somewhere that works.
  assert.equal(primaryAction(at('VERIFY_HUMAN', 2), closed, T), 'quick-grant');
  assert.equal(primaryAction(at('VERIFY_HUMAN', 2, { faucet: locked }), closed, T), 'faucet-link');
  assert.equal(primaryAction(at('VERIFY_HUMAN', 2, { session: active() }), closed, T), 'use-my-flop');
  assert.equal(primaryAction(at('VERIFY_HUMAN', 3.5), closed, T), 'use-my-flop');
  assert.equal(primaryAction(at('VERIFY_HUMAN', null), closed, T), 'quick-grant');
  // A used-up limit: more FLOP doesn't raise it.
  assert.equal(primaryAction(at('DONE_THIS_WEEK', 19, { session: active({ spentPlanck: String(F(9.8)) }) }), closed, T), 'revoke-open');
  assert.equal(primaryAction(at('DONE_THIS_WEEK', 2, { session: active({ spentPlanck: String(F(9.8)) }) }), closed, T), 'get-more');
  // The spending-limit screen with a limit already active, used up or not, or no FLOP to set one.
  const capped = (spent) => active({ capPlanck: String(F(5)), dailyPlanck: String(F(5)), spentPlanck: spent == null ? undefined : String(F(spent)) });
  assert.equal(primaryAction(at('GRANT_SESSION', 19, { session: capped(0.89) }), closed, T), 'sign');
  assert.equal(primaryAction(at('GRANT_SESSION', 19, { session: capped(4.45) }), closed, T), 'revoke-open');
  assert.equal(primaryAction(at('GRANT_SESSION', 19, { session: capped(null) }), closed, T), 'sign');
  assert.equal(primaryAction(at('GRANT_SESSION', 2.5), closed, T), 'faucet-link');
  assert.equal(primaryAction(at('GRANT_SESSION', 25), closed, T), 'sign');
  // Ask the AI.
  assert.equal(primaryAction(at('READY', 10, { session: active(), tasks: queued(0) }), closed, T), 'add-task');
  assert.equal(primaryAction(at('READY', 10, { session: active(), tasks: queued(2) }), closed, T), 'use-flop');
  assert.equal(primaryAction(at('READY', 10, { session: active(), tasks: queued(2), revoking: true }), closed, T), 'add-task');
  // The open turn-off panel's own button.
  const open = { ...closed, revokeOpen: true };
  assert.equal(primaryAction(at('READY', 10, { session: active(), tasks: queued(2) }), open, T), 'revoke');
  assert.equal(primaryAction(at('DONE_THIS_WEEK', 19, { session: active({ spentPlanck: String(F(9.8)) }) }), open, T), 'revoke');
  assert.equal(primaryAction(at('GRANT_SESSION', 19, { session: capped(4.45) }), open, T), 'revoke');
  // Backup: the next step, one at a time.
  const backup = (downloaded, checkOk) => at('BACKUP', null, { backup: { downloaded, checkOk, checkPositions: [1, 2, 3] } });
  assert.equal(primaryAction(backup(false, false), closed, T), 'download');
  assert.equal(primaryAction(backup(true, false), closed, T), 'check');
  assert.equal(primaryAction(backup(true, true), closed, T), 'backup-done');
  assert.equal(primaryAction(backup(false, false), { ...closed, wordsShown: false }, T), 'start-over');
  // The rest.
  const fixed = { LANDING: 'start', CREATE_WALLET: 'create', RESTORE_WALLET: 'restore', FAUCET_REFUSED: 'back', FAUCET_UNAVAILABLE: 'retry', FAUCET_UNCONFIRMED: 'check-again', FUNDED: 'set-up', NEEDS_FEES: 'top-up' };
  for (const [state, id] of Object.entries(fixed)) assert.equal(primaryAction(at(state, 10, { session: active() }), closed, T), id, state);
  for (const state of ['CLAIM_FAUCET', 'WAIT_FOR_BALANCE', 'OPENING', 'SPENDING', 'SETTLING', 'MINER_UNAVAILABLE', 'PAUSED', 'CHAIN_PENDING']) {
    assert.equal(primaryAction(full(state), closed, T), null, state);
  }
});

test('a used-up limit being turned off shows progress, not another button', () => {
  const ctx = at('DONE_THIS_WEEK', 19, { session: active({ spentPlanck: String(F(9.8)) }), revoking: true });
  assert.equal(primaryAction(ctx, closed, T), null);
  assert.match(statusFor(ctx, T).title, /Turning off spending/);
});

test('one tap\'s cost says that tasks left over start a new batch', () => {
  const detail = statusFor(at('READY', 10, { tasks: queued(2) }), T).detail;
  assert.match(detail, /up to 2 FLOP/);
  assert.match(detail, /new batch/i);
});

test('a used-up limit is not "already set" on Get free FLOP (automated review, fff4faf)', () => {
  const usedUp = active({ spentPlanck: String(F(9.8)) });
  assert.equal(primaryAction(at('VERIFY_HUMAN', 2, { session: usedUp }), closed, T), 'quick-grant');
  assert.equal(primaryAction(at('VERIFY_HUMAN', 2, { session: usedUp, faucet: { attempt: null, nextClaimAt: T + 3_600_000, waitTarget: null } }), closed, T), 'faucet-link');
  assert.equal(primaryAction(at('VERIFY_HUMAN', 19, { session: usedUp }), closed, T), 'use-my-flop');
  assert.equal(primaryAction(at('VERIFY_HUMAN', 2, { session: active({ spentPlanck: String(F(1)) }) }), closed, T), 'use-my-flop');
});

test('Stop while opening or settling says what it will do', () => {
  const opening = { ...full('OPENING'), direct: { ...full('OPENING').direct, stopping: true } };
  assert.match(statusFor(opening, T).detail, /no task will be asked/i);
  const settling = { ...full('SETTLING'), direct: { ...full('SETTLING').direct, stopping: true } };
  assert.match(statusFor(settling, T).detail, /no new batch/i);
});

test('Stop shows while settling whenever a batch would open by itself, and stays once pressed (review, f049db1)', () => {
  /** SETTLING with tasks waiting, as the machine leaves it after `after`/`continue`. */
  const settling = (direct) => ({ ...full('SETTLING'), error: null, tasks: queued(1), direct: { ...full('SETTLING').direct, ...direct } });
  // A miner refusal settles towards MINER_UNAVAILABLE, whose wait opens a new paid batch by itself.
  const retry = settling({ after: 'MINER_UNAVAILABLE', continue: false });
  assert.deepEqual(stopControl(retry), { label: 'Don\'t start another batch', disabled: false });
  // The machine's answer to that Stop: no new batch, and the button stays, disabled, saying so.
  const stopped = transition(/** @type {any} */ (retry), { type: 'STOP' }, T).ctx;
  assert.equal(stopped.direct.stopping, true);
  assert.deepEqual(stopControl(stopped), { label: 'No new batch after this one', disabled: true });
  const timeLimit = settling({ after: 'READY', continue: true });
  assert.equal(stopControl(timeLimit)?.label, 'Don\'t start another batch');
  assert.deepEqual(stopControl(transition(/** @type {any} */ (timeLimit), { type: 'STOP' }, T).ctx), { label: 'No new batch after this one', disabled: true });
  // Settling before the next miner is tried opens a batch by itself too (NEXT MINER; review of 0bd2678).
  const nextMiner = settling({ after: 'NEXT_MINER', continue: false });
  assert.equal(stopControl(nextMiner)?.label, 'Don\'t start another batch');
  assert.deepEqual(stopControl(transition(/** @type {any} */ (nextMiner), { type: 'STOP' }, T).ctx), { label: 'No new batch after this one', disabled: true });
  // Nothing opens by itself: no Stop that would do nothing.
  assert.equal(stopControl(settling({ after: 'READY', continue: false })), null);
  assert.equal(stopControl({ ...settling({ after: 'MINER_UNAVAILABLE', continue: true }), tasks: [] }), null);
  // The other states keep their words.
  assert.equal(stopControl({ ...full('SPENDING') })?.label, 'Stop after this answer');
  assert.deepEqual(stopControl({ ...full('MINER_UNAVAILABLE'), direct: { ...full('MINER_UNAVAILABLE').direct, stopping: true } }), { label: 'Stop waiting', disabled: false });
  assert.equal(stopControl(full('READY')), null);
});

test('"You have 2 FLOP" with a limit already set says so, not "get more FLOP" (review, f049db1)', () => {
  const set = statusFor(at('FUNDED', 2, { session: active({ spentPlanck: String(F(1)) }) }), T);
  assert.doesNotMatch(`${set.title} ${set.detail ?? ''}`, /needs at least|get a little more/i);
  assert.match(set.title, /already set/i);
  const usedUp = statusFor(at('FUNDED', 19, { session: active({ spentPlanck: String(F(9.8)) }) }), T);
  assert.match(`${usedUp.title} ${usedUp.detail ?? ''}`, /used up/i);
  // No limit yet: the 3.5 FLOP floor still speaks.
  assert.match(statusFor(at('FUNDED', 2), T).title, /needs at least/i);
});

// ── Words ────────────────────────────────────────────────────────────────────────────────────
// A real refusal from devnet's faucet (test/fixtures/faucet/), turned into an attempt the way the SDK and
// machine.js do: the SDK's message is "Faucet request failed: HTTP <status> - <the body's error>".
const REAL_429 = JSON.parse(readFileSync(new URL('./fixtures/faucet/devnet-429-address-cooldown.json', import.meta.url), 'utf8'));
const real429Body = JSON.parse(REAL_429.body);
const real429 = { reason: real429Body.reason, httpStatus: REAL_429.status, error: `Faucet request failed: HTTP ${REAL_429.status} - ${real429Body.error}` };

test('a faucet refusal reads plainly; the codes and the faucet\'s own words go in the details', () => {
  const r = faucetReason(real429);
  assert.equal(r.text, 'Flop\'s faucet already gave this wallet FLOP recently.');
  assert.match(r.details, /HTTP 429/);
  assert.match(r.details, /address_cooldown/);
  assert.match(r.details, /Address funded recently; retry in 1439 min/);
  // Another 429 (a limit we never captured): plain, and claims nothing about this wallet.
  assert.equal(faucetReason({ httpStatus: 429, error: 'Faucet request failed: HTTP 429 - Too many requests' }).text, 'Flop\'s faucet says to wait before asking again.');
  // Any other refusal keeps the faucet's own sentence as the title.
  const other = faucetReason({ httpStatus: 403, reason: 'blocked', error: 'Faucet request failed: HTTP 403 - Not allowed' });
  assert.equal(other.text, 'Not allowed.');
  assert.equal(other.details, 'HTTP 403, reason code blocked');
  assert.deepEqual(faucetReason({ error: 'Something new' }), { text: 'Something new.', details: null });
  assert.deepEqual(faucetReason(null), { text: 'The faucet gave no reason.', details: null });
});

test('a limit that was never sent does not claim the chain refused it', () => {
  const locked = explain({ code: 'SESSION_FAILED', message: 'The wallet locked before signing. Enter your passphrase again.' });
  assert.ok(!/refused/i.test(locked), locked);
  assert.ok(locked.startsWith('The spending limit wasn\'t set up.'), locked);
  assert.ok(locked.includes('The wallet locked before signing'), 'the specific reason is kept');
});

test('every v1.1 error and notice has plain-English text', () => {
  for (const code of ['FEE_FAILED', 'FEE_UNCONFIRMED', 'FEE_NOT_SENT', 'FEE_MISSING', 'NEEDS_FEES', 'BUDGET_USED', 'LIMITS', 'PAYMENT_UNRESOLVED', 'NETWORK_DOWN', 'STALE_HEAD', 'CHAIN_REFUSED', 'SESSION_NEEDED', 'SESSION_ENDED']) {
    const text = explain({ code });
    assert.ok(text && !text.startsWith('Something went wrong'), code);
  }
  assert.match(explain({ code: 'STALE_HEAD' }), /clock/);
  assert.match(explain({ code: 'CHAIN_REFUSED', message: 'flopSessionKeys.SpendExceedsDeclared' }), /SpendExceedsDeclared/);
  for (const code of ['CHANNEL_NOT_SETTLED', 'CHANNEL_REFUNDED', 'SWEEP_FAILED', 'BACKUP_RESTARTED', 'TAP_LIMIT']) assert.ok(noticeText(code), code);
  assert.equal(noticeText(null), null);
});

test('the browser tests\' error fragments are still there', () => {
  assert.ok(explain({ code: 'CAP_TOO_HIGH' }).includes('more than your balance'));
  assert.ok(explain({ code: 'CAP_TOO_LOW' }).includes('at least'));
  assert.ok(explain({ code: 'WRONG_PASSPHRASE' }).includes('passphrase'));
});

test('a spend screen never shows its own status twice (banner and error box)', () => {
  assert.equal(statusError('NEEDS_FEES', { code: 'NEEDS_FEES' }), null);
  assert.equal(statusError('DONE_THIS_WEEK', { code: 'BUDGET_USED' }), null);
  // A different problem on the same screen is still shown.
  assert.deepEqual(statusError('NEEDS_FEES', { code: 'FEE_FAILED', message: 'x' }), { code: 'FEE_FAILED', message: 'x' });
  assert.deepEqual(statusError('PAUSED', { code: 'STALE_HEAD' }), { code: 'STALE_HEAD' });
  assert.equal(statusError('READY', null), null);
});

test('no shouting, no emoji, no hype', () => {
  const codes = ['CHECK_WORDS_WRONG', 'WRONG_PASSPHRASE', 'NOT_A_BACKUP', 'BAD_WORDS', 'TOO_SHORT', 'TOO_SIMPLE', 'TOO_COMMON', 'MISMATCH', 'CAP_TOO_HIGH', 'CAP_TOO_LOW', 'BALANCE_UNKNOWN',
    'SESSION_FAILED', 'SESSION_UNCONFIRMED', 'SESSION_ENDED', 'SESSION_NOT_FOUND', 'SESSION_NEEDED', 'FEE_FAILED', 'FEE_UNCONFIRMED', 'FEE_NOT_SENT', 'FEE_MISSING',
    'NEEDS_FEES', 'BUDGET_USED', 'LIMITS', 'PAYMENT_UNRESOLVED', 'NETWORK_DOWN', 'STALE_HEAD', 'CHAIN_REFUSED', 'locked', 'REVOKE_FAILED', 'TASK'];
  const texts = [...Object.values(SCREEN_TITLES), ...codes.map((code) => explain({ code })),
    ...['CHANNEL_NOT_SETTLED', 'CHANNEL_REFUNDED', 'SWEEP_FAILED', 'BACKUP_RESTARTED', 'TAP_LIMIT'].map(noticeText),
    ...STATES.map((state) => statusFor(full(state), T)).filter(Boolean).flatMap((s) => [s.title, s.detail ?? ''])];
  for (const text of texts) {
    assert.ok(!text.includes('!'), text);
    assert.ok(!/\p{Extended_Pictographic}/u.test(text), text);
    assert.ok(!/\b(unlock|seamless|powerful)\b/i.test(text), text);
  }
});

test('a fee-money sweep that fails after "Forget this device" tells nothing false (automated review, 7ed038f)', () => {
  const owing = { ...full('READY'), error: null, tasks: [], retiredKeys: [{ delegate: 'old-key', seed: 'not a key' }] };
  const failed = { type: 'SWEEP_RESULT', delegate: 'old-key', outcome: 'failed' };
  // While this device still holds the key, "we try again the next time you open the app" is true.
  assert.equal(noticeFor(transition(/** @type {any} */ (owing), failed, T).ctx), 'SWEEP_FAILED');
  // After Forget the key is gone: no retry will happen, so the notice is not shown.
  const forgotten = transition(/** @type {any} */ (owing), { type: 'FORGET_DEVICE' }, T).ctx;
  assert.equal(noticeFor(transition(forgotten, failed, T).ctx), null);
  // Other notices are unchanged.
  assert.equal(noticeFor({ ...full('READY'), notice: 'CHANNEL_REFUNDED' }), 'CHANNEL_REFUNDED');
  assert.equal(noticeFor({ ...full('READY'), notice: 'NO_SUCH_CODE' }), null);
});

test('every passphrase refusal has its own plain-English text (security audit, 24 Nov: TOO_COMMON)', () => {
  for (const code of ['TOO_SHORT', 'TOO_SIMPLE', 'TOO_COMMON']) {
    const text = explain({ code, message: 'That passphrase is too simple.' });
    assert.ok(text && text !== 'That passphrase is too simple.' && !text.startsWith('Something went wrong'), code);
  }
  assert.match(explain({ code: 'TOO_COMMON' }), /common words or patterns/);
});

test('"Forget this device" during a batch asks to Stop first, unless the app is frozen (review of a28c8d9, 24 Nov)', () => {
  // Wiping mid-purchase would lose the journal record the channel's refund needs.
  for (const state of ['OPENING', 'SPENDING', 'SETTLING']) {
    assert.equal(forgetNow(state, false), false, state);
    assert.equal(forgetNow(state, true), true, `${state}, frozen: the only way out`);
  }
  for (const state of ['READY', 'LANDING', 'CHAIN_PENDING', 'MINER_UNAVAILABLE', 'PAUSED', 'GRANT_SESSION']) assert.equal(forgetNow(state, false), true, state);
});

test('review of e6330ca (4): a state change closes the Forget box, so its payment summary is read again before "Yes, forget it"', () => {
  // Opened in READY (nothing unsettled), then "Use my FLOP": a channel the miner leaves unsettled must not
  // come back to a "Yes, forget it" that never warned about it.
  const view = { localError: 'x', copied: true, listOnStats: true, drafts: { 'task-input': 'kept', 'grant-pass': 'secret' }, confirmForget: true, forgetJournal: { unresolved: 0, openChannels: 0 } };
  leaveScreen(view);
  assert.deepEqual(view, { localError: null, copied: false, listOnStats: null, drafts: { 'task-input': 'kept' }, reveal: {}, confirmForget: false, forgetJournal: null });
  // Same screen (PAUSED → READY under "Ask the AI"): the Forget box still closes, the passphrase being typed stays.
  const same = { localError: null, copied: false, listOnStats: null, drafts: { 'revoke-pass': 'typing' }, confirmForget: true, forgetJournal: null };
  leaveScreen(same, true);
  assert.deepEqual(same.drafts, { 'revoke-pass': 'typing' });
  assert.equal(same.confirmForget, false);
});

// ── The "AI agents" screen ──────────────────────────────────────────────────
test('the agent screen\'s own codes never print as bare codes on the main screens', () => {
  // A refused Revoke, or a background agent check that fails, shows on the spend screens too.
  for (const code of ['OWNER_BUSY', 'AGENT_FEE_UNCONFIRMED', 'AGENT_LIMIT_UNCONFIRMED', 'SESSION_ROTATION_LIMITED', 'ALREADY_HAS_LIMIT', 'AGENT_FEE_NOT_SENT', 'AGENT_REVOKE_FAILED']) {
    const text = explain({ code });
    assert.ok(text && !text.startsWith('Something went wrong'), code);
    assert.ok(!text.includes(code), `${code} must not be printed at the user: ${text}`);
  }
  assert.equal(explain({ code: 'NOT_A_REAL_CODE', message: 'its own words' }), 'its own words');
});

test('each AGENTS view names its own main button, and a card\'s panel takes over while it is open', () => {
  const at = (view, view2 = {}) => ({ ...initialContext(), state: 'AGENTS', agents: { ...initialContext().agents, view } });
  assert.equal(primaryAction(at('list'), {}, T), 'agent-new');
  assert.equal(primaryAction(at('form'), {}, T), 'agent-continue');
  assert.equal(primaryAction(at('confirm'), {}, T), 'agent-sign');
  assert.equal(primaryAction(at('result'), {}, T), 'agent-done');
  assert.equal(primaryAction(at('signing'), {}, T), null, 'nothing to press while it signs');
  assert.equal(primaryAction(at('list'), { agentRevoke: 'x' }, T), 'agent-revoke-go', 'the open panel wins');
  assert.equal(primaryAction(at('list'), { agentFee: 'x' }, T), 'agent-fee-go');
});

test('the agent screen gets a status panel of its own, in every view', () => {
  for (const view of ['list', 'form', 'confirm', 'signing', 'result']) {
    const ctx = { ...initialContext(), state: 'AGENTS', agents: { ...initialContext().agents, view, rows: [] } };
    const panel = statusFor(ctx, T);
    assert.ok(panel && panel.title && panel.tone, `${view}: ${JSON.stringify(panel)}`);
    assert.ok(!/undefined|null|NaN/.test(panel.title), view);
  }
  const reading = { ...initialContext(), state: 'AGENTS', agents: { ...initialContext().agents, view: 'list', rows: null } };
  assert.equal(statusFor(reading, T).tone, 'working', 'reading the chain says so');
});

test('the limit summary names the miner that serves (or last served) the batch; with several listed and none yet, none', () => {
  const miners = [{ id: 'one', model: 'm1' }, { id: 'two', model: 'm2' }].map((m) => ({ ...m, address: '', endpoint: '', modelHash: '', source: '', checked: '' }));
  assert.equal(minerShown({ direct: { miner: 'two' } }, miners)?.id, 'two');
  assert.equal(minerShown({ direct: { miner: null } }, miners), null);
  assert.equal(minerShown({ direct: { miner: 'gone' } }, miners), null, 'a miner no longer listed is not named');
  assert.equal(minerShown({ direct: { miner: null } }, miners.slice(0, 1))?.id, 'one', 'the only one listed');
  assert.equal(minerShown({}, miners.slice(0, 1))?.id, 'one');
});
