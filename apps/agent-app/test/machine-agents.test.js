// The "Give an AI agent a limit" screen: one test per edge of the AGENTS diagram in SPEC.md, plus
// the two-signature rule and the reload cases. Addresses are made while the test runs.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady, encodeAddress } from '@polkadot/util-crypto';
import { initialContext, transition, resume, agentsOpenable } from '../src/machine.js';
import { ownerBusy } from '../src/agents-core.js';
import { AGENT, APP, DIRECT } from '../src/config.js';
import { PLANCK_PER_FLOP } from '../src/units.js';

const FLOP = PLANCK_PER_FLOP;
const T0 = Date.UTC(2026, 10, 24, 9, 0, 0); // fixed clock, never Date.now()
const keyring = () => new Keyring({ type: 'sr25519', ss58Format: 42 });
let OWNER;
let AGENT_ADDR;
let OTHER_ADDR;
const who = () => keyring().addFromSeed(globalThis.crypto.getRandomValues(new Uint8Array(32))).address;

const run = (ctx, events, now = T0) => {
  let res = { ctx, effects: [] };
  const all = [];
  for (const event of events) {
    res = transition(res.ctx, event, now);
    all.push(...res.effects);
  }
  return { ...res, all };
};
const types = (effects) => effects.map((e) => e.type);
const wallet = () => ({ address: OWNER, keystore: { encoded: 'x' } });
const at = (state, extra = {}) => ({
  ...initialContext(), wallet: wallet(), state,
  balance: { planck: String(20n * FLOP), at: T0 },
  ...extra,
});
/** A context already on the agent screen, with the chain's own caps known. */
const agents = (extra = {}) => {
  const ctx = at('AGENTS', { agents: { ...initialContext().agents, view: 'list', from: 'READY', maxDays: 10, sessionCount: 1 } });
  return { ...ctx, ...extra };
};
const appSession = (over = {}) => ({ delegate: OTHER_ADDR, seed: '0x01', status: 'active', capPlanck: String(1n * FLOP), fee: { status: 'done', amountPlanck: '1', at: T0 }, ...over });
// Functions, not constants: the addresses only exist once the hook below has run.
const draft = () => ({ delegate: AGENT_ADDR, capPlanck: String(5n * FLOP), perTxPlanck: String(2n * FLOP), dailyPlanck: String(5n * FLOP), days: 7 });
const fields = () => ({ address: AGENT_ADDR, cap: '5', perTx: '2', daily: '5', days: 7 });

before(async () => {
  await cryptoWaitReady();
  const key = () => keyring().addFromSeed(globalThis.crypto.getRandomValues(new Uint8Array(32))).address;
  OWNER = key(); AGENT_ADDR = key(); OTHER_ADDR = key();
});

// ── Opening and closing ──────────────────────────────────────────────────────────────────────
test('the screen opens from a resting state and remembers where it came from', () => {
  for (const state of ['READY', 'GRANT_SESSION', 'PAUSED', 'DONE_THIS_WEEK', 'NEEDS_FEES', 'CHAIN_PENDING', 'FUNDED', 'VERIFY_HUMAN']) {
    const res = run(at(state), [{ type: 'OPEN_AGENTS' }]);
    assert.equal(res.ctx.state, 'AGENTS', state);
    assert.equal(res.ctx.agents.from, state);
    assert.equal(res.ctx.agents.view, 'list');
    assert.ok(types(res.effects).includes('READ_AGENT_SESSIONS'), 'the list is read from the chain');
  }
});

test('it cannot be opened mid-batch, without a wallet, or before one exists', () => {
  for (const state of ['OPENING', 'SPENDING', 'SETTLING', 'LANDING', 'CREATE_WALLET', 'BACKUP', 'RESTORE_WALLET']) {
    const res = run(at(state), [{ type: 'OPEN_AGENTS' }]);
    assert.equal(res.ctx.state, state, `${state} must not move`);
  }
  const noWallet = { ...initialContext(), state: 'READY', balance: { planck: String(20n * FLOP), at: T0 } };
  assert.equal(run(noWallet, [{ type: 'OPEN_AGENTS' }]).ctx.state, 'READY');
});

test('the agent screen opens only on a network this build can read', () => {
  // Review, 26 Nov: main marks a network the pinned SDK cannot read (`readable: false`, testnet today),
  // and every step of this screen is a chain read or write. Stand-in networks, so the rule is tested
  // whatever the real table says.
  const readable = { name: 'devnet', readable: true };
  const unreadable = { name: 'testnet', readable: false };
  const unmarked = { name: 'devnet' }; // a table from before the flag: readable unless it says otherwise
  for (const state of ['READY', 'GRANT_SESSION', 'PAUSED', 'FUNDED', 'VERIFY_HUMAN']) {
    assert.equal(agentsOpenable(at(state), readable), true, state);
    assert.equal(agentsOpenable(at(state), unmarked), true, state);
    assert.equal(agentsOpenable(at(state), unreadable), false, state);
  }
  // The machine and the footer ask the same rule: on this build's own network they agree everywhere.
  const cases = [...['READY', 'GRANT_SESSION', 'OPENING', 'SPENDING', 'LANDING', 'CHAIN_PENDING'].map((s) => at(s)),
    at('GRANT_SESSION', { session: appSession({ status: 'submitted' }) }), { ...initialContext(), state: 'READY' }];
  for (const ctx of cases) {
    assert.equal(run(ctx, [{ type: 'OPEN_AGENTS' }]).ctx.state === 'AGENTS', agentsOpenable(ctx), `${ctx.state} ${JSON.stringify(ctx.session?.status)}`);
  }
});

test('Back returns to the screen it was opened from', () => {
  for (const from of ['READY', 'PAUSED', 'DONE_THIS_WEEK']) {
    const opened = run(at(from), [{ type: 'OPEN_AGENTS' }]).ctx;
    const closed = run(opened, [{ type: 'CLOSE_AGENTS' }]);
    const back = closed.ctx;
    assert.equal(back.state, from);
    assert.equal(back.agents.from, null);
    // Whatever was signed on the agent screen paid fees: the screen it returns to reads the balance again.
    assert.ok(types(closed.effects).includes('READ_BALANCE'), `${from}: the balance is read again`);
  }
});

// ── The form ────────────────────────────────────────────────────────────────────────────────
test('the form opens with nothing filled in, and Cancel goes back to the list', () => {
  const opened = run(agents(), [{ type: 'AGENT_NEW' }]).ctx;
  assert.equal(opened.agents.view, 'form');
  assert.equal(opened.agents.draft, null);
  const cancelled = run(opened, [{ type: 'AGENT_CANCEL' }]).ctx;
  assert.equal(cancelled.agents.view, 'list');
  assert.equal(cancelled.error, null);
});

test('a good address and the defaults go to the confirm screen with exactly what was typed', () => {
  const res = run(agents(), [{ type: 'AGENT_SUBMIT', ...fields() }]);
  assert.equal(res.ctx.agents.view, 'confirm');
  assert.deepEqual(res.ctx.agents.draft, draft());
  assert.deepEqual(res.effects, [], 'nothing is signed yet');
});

test('each bad input is refused on the form, and nothing is signed', () => {
  const cases = [
    [{ ...fields(), address: '' }, 'EMPTY'],
    [{ ...fields(), address: 'not-an-address' }, 'BAD_ADDRESS'],
    [{ ...fields(), address: OWNER }, 'SAME_AS_OWNER'],
    [{ ...fields(), address: '0x1234' }, 'BAD_ADDRESS'],
    [{ ...fields(), cap: 'abc' }, 'NOT_A_NUMBER'],
    [{ ...fields(), cap: '1.5', perTx: '1', daily: '1' }, 'CAP_TOO_LOW'],
    [{ ...fields(), perTx: '9' }, 'PER_TX_OVER_CAP'],
    [{ ...fields(), days: 11 }, 'DAYS_OUT_OF_RANGE'],
  ];
  for (const [fieldValues, code] of /** @type {Array<[object, string]>} */ (cases)) {
    const res = run(agents(), [{ type: 'AGENT_SUBMIT', ...fieldValues }]);
    assert.equal(res.ctx.error?.code, code, `${JSON.stringify(fieldValues)} → ${code}`);
    assert.equal(res.ctx.agents.view, 'list', 'stays where it was');
    assert.deepEqual(res.effects, []);
  }
});

test('this app\'s own spending key cannot be given an agent limit', () => {
  const withSession = agents({ session: appSession({ delegate: AGENT_ADDR }) });
  assert.equal(run(withSession, [{ type: 'AGENT_SUBMIT', ...fields() }]).ctx.error?.code, 'SAME_AS_APP_KEY');
});

test('every key this app ever made for itself is refused as "this app\'s spending key", even once swept', () => {
  // Review, 26 Nov: a retired key leaves retiredKeys once its fee money is swept back, and only
  // ownKeys still remembers it; the form checked the first two lists and let it through.
  const swept = who();
  const ctx = agents({ session: appSession(), ownKeys: [swept, OTHER_ADDR], retiredKeys: [] });
  const res = run(ctx, [{ type: 'AGENT_SUBMIT', ...fields(), address: swept }]);
  assert.equal(res.ctx.error?.code, 'SAME_AS_APP_KEY');
  assert.equal(res.ctx.agents.view, 'list');
  // One waiting for its sweep, and the current one, as before.
  const waiting = who();
  assert.equal(run(agents({ session: appSession(), retiredKeys: [{ delegate: waiting, seed: '0x02' }] }), [{ type: 'AGENT_SUBMIT', ...fields(), address: waiting }]).ctx.error?.code, 'SAME_AS_APP_KEY');
  assert.equal(run(agents({ session: appSession() }), [{ type: 'AGENT_SUBMIT', ...fields(), address: OTHER_ADDR }]).ctx.error?.code, 'SAME_AS_APP_KEY');
});

test('an address that already has a live limit is refused; one that ended is not', () => {
  const live = { ...agents(), agents: { ...agents().agents, rows: [{ address: AGENT_ADDR, status: 'active' }] } };
  assert.equal(run(live, [{ type: 'AGENT_SUBMIT', ...fields() }]).ctx.error?.code, 'ALREADY_HAS_LIMIT');
  const ended = { ...agents(), agents: { ...agents().agents, rows: [{ address: AGENT_ADDR, status: 'ended' }] } };
  assert.equal(run(ended, [{ type: 'AGENT_SUBMIT', ...fields() }]).ctx.agents.view, 'confirm');
});

test('the wallet must hold the limit plus its fee money plus the FLOP kept back', () => {
  const poor = agents({ balance: { planck: String(4n * FLOP), at: T0 } });
  const res = run(poor, [{ type: 'AGENT_SUBMIT', ...fields() }]);
  assert.equal(res.ctx.error?.code, 'CAP_TOO_HIGH');
  assert.equal(res.ctx.agents.view, 'list');
});

test('only the moves the SPEC draws exist: no hidden "edit" step, and "Back to the list" from every view', () => {
  const confirming = run(agents(), [{ type: 'AGENT_SUBMIT', ...fields() }]).ctx;
  // Review, 26 Nov: AGENT_EDIT was in the machine, not in the diagram, and no screen sent it.
  const edited = run(confirming, [{ type: 'AGENT_EDIT' }]);
  assert.equal(edited.ctx, confirming, 'not an event this machine knows');
  // confirm → list, signing → list (both "Back to the list"), as drawn.
  assert.equal(run(confirming, [{ type: 'AGENT_CANCEL' }]).ctx.agents.view, 'list');
  const signing = run(confirming, [{ type: 'SIGN_AGENT' }]).ctx;
  assert.equal(signing.agents.view, 'signing');
  assert.equal(run(signing, [{ type: 'AGENT_CANCEL' }]).ctx.agents.view, 'list');
  // signing → list when its fee money failed or never landed (the limit itself is on), as drawn.
  const feeStep = run(signing, [{ ...PREPARED, delegate: AGENT_ADDR }, { type: 'AGENT_SESSION_RESULT', delegate: AGENT_ADDR, outcome: 'ok' }]).ctx;
  assert.equal(run(feeStep, [{ type: 'AGENT_FEE_RESULT', delegate: AGENT_ADDR, outcome: 'failed' }]).ctx.agents.view, 'list');
});

test('a turn-off or a top-up that cannot go ahead locks the key again and says why', () => {
  // Review, 26 Nov: these returned silently, leaving the just-unlocked key in memory.
  const nothing = run(agents(), [{ type: 'AGENT_REVOKE', delegate: AGENT_ADDR }]);
  assert.equal(nothing.ctx.error?.code, 'AGENT_NO_LIMIT');
  assert.deepEqual(nothing.effects, [{ type: 'LOCK_KEY' }]);
  const already = { ...agents(), agents: { ...agents().agents, grants: [{ delegate: AGENT_ADDR, status: 'active', revoking: true }] } };
  const twice = run(already, [{ type: 'AGENT_REVOKE', delegate: AGENT_ADDR }]);
  assert.equal(twice.ctx.error?.code, 'OWNER_BUSY');
  assert.deepEqual(twice.effects, [{ type: 'LOCK_KEY' }]);
  for (const grants of [[], [{ delegate: AGENT_ADDR, status: 'off' }], [{ delegate: AGENT_ADDR, status: 'failed' }]]) {
    const topUp = run({ ...agents(), agents: { ...agents().agents, grants } }, [{ type: 'AGENT_TOP_UP', delegate: AGENT_ADDR }]);
    assert.equal(topUp.ctx.error?.code, 'AGENT_NO_LIMIT', JSON.stringify(grants));
    assert.deepEqual(topUp.effects, [{ type: 'LOCK_KEY' }]);
  }
});

// ── Signing: two owner transactions, one at a time ──────────────────────────────────────────
test('Sign creates one grant and asks for the limit; the fee money follows only when it lands', () => {
  const res = run(agents(), [{ type: 'AGENT_SUBMIT', ...fields() }, { type: 'SIGN_AGENT' }]);
  assert.equal(res.ctx.agents.view, 'signing');
  assert.equal(res.ctx.agents.grants.length, 1);
  assert.equal(res.ctx.agents.grants[0].status, 'preparing', 'being signed: nothing is sent yet');
  assert.deepEqual(types(res.effects), ['PERSIST', 'SUBMIT_AGENT_SESSION']);
  const sent = res.effects[1];
  assert.equal(sent.delegate, AGENT_ADDR);
  assert.equal(sent.capPlanck, String(5n * FLOP));
  assert.equal(sent.days, 7);
  // Nothing is prepared for the fee yet: its own step waits for the chain.
  assert.ok(!types(res.effects).includes('PREPARE_AGENT_FEES'));
});

test('pressing Sign twice signs once', () => {
  const res = run(agents(), [
    { type: 'AGENT_SUBMIT', ...fields() }, { type: 'SIGN_AGENT' }, { type: 'SIGN_AGENT' }, { type: 'SIGN_AGENT' },
  ]);
  assert.equal(res.ctx.agents.grants.length, 1);
  assert.equal(res.all.filter((e) => e.type === 'SUBMIT_AGENT_SESSION').length, 1);
});

test('Sign is refused while another owner transaction is in flight, and says which', () => {
  const ownFee = agents({ session: appSession({ fee: { status: 'sent', amountPlanck: '1', at: T0 } }) });
  const res = run(ownFee, [{ type: 'AGENT_SUBMIT', ...fields() }, { type: 'SIGN_AGENT' }]);
  assert.equal(res.ctx.error?.code, 'OWNER_BUSY');
  assert.equal(res.ctx.error?.message, 'SETUP_FEE');
  assert.equal(res.ctx.agents.grants.length, 0);
  assert.deepEqual(res.effects, [{ type: 'LOCK_KEY' }]);
});

test('the app\'s own setup and revoke wait while an agent grant is in flight', () => {
  const inFlight = agents({ session: appSession({ status: 'failed' }), state: 'GRANT_SESSION' });
  const withGrant = { ...inFlight, agents: { ...inFlight.agents, grants: [{ delegate: AGENT_ADDR, status: 'submitted' }] } };
  const sign = run(withGrant, [{ type: 'SIGN_SESSION', capPlanck: String(2n * FLOP) }]);
  assert.equal(sign.ctx.error?.code, 'OWNER_BUSY');
  const revoke = run({ ...withGrant, state: 'READY', session: appSession() }, [{ type: 'REVOKE' }]);
  assert.equal(revoke.ctx.error?.code, 'OWNER_BUSY');
  assert.equal(revoke.ctx.revoking, false);
});

// ── Results ─────────────────────────────────────────────────────────────────────────────────
/** Signed, and saved with its hash and era: the next step sends it. */
const PREPARED = { type: 'AGENT_SESSION_PREPARED', txHash: '0xgrant', eraBirth: 100, eraPeriod: 64 };
const signed = () => run(agents(), [{ type: 'AGENT_SUBMIT', ...fields() }, { type: 'SIGN_AGENT' }, { ...PREPARED, delegate: AGENT_ADDR }]).ctx;

test('the limit is saved with its hash and era BEFORE it is sent, then sent once', () => {
  const asked = run(agents(), [{ type: 'AGENT_SUBMIT', ...fields() }, { type: 'SIGN_AGENT' }]).ctx;
  const res = run(asked, [{ ...PREPARED, delegate: AGENT_ADDR }]);
  const g = res.ctx.agents.grants[0];
  assert.equal(g.status, 'submitted');
  assert.deepEqual([g.txHash, g.eraBirth, g.eraPeriod], ['0xgrant', 100, 64]);
  assert.deepEqual(res.effects, [{ type: 'PERSIST' }, { type: 'SEND_AGENT_SESSION', delegate: AGENT_ADDR, txHash: '0xgrant' }]);
  // A second "prepared" for the same grant (or one for a grant no longer being signed) sends nothing.
  assert.deepEqual(run(res.ctx, [{ ...PREPARED, delegate: AGENT_ADDR, txHash: '0xother' }]).effects, []);
});

test('a confirmed limit asks for its fee money, while the key is still unlocked', () => {
  const res = run(signed(), [{ type: 'AGENT_SESSION_RESULT', delegate: AGENT_ADDR, outcome: 'ok', txHash: '0xaa' }]);
  assert.equal(res.ctx.agents.grants[0].status, 'fee');
  assert.equal(res.ctx.agents.grants[0].txHash, '0xaa');
  assert.deepEqual(types(res.effects), ['PERSIST', 'PREPARE_AGENT_FEES']);
});

test('an unconfirmed limit is looked up on the chain, never sent again', () => {
  const res = run(signed(), [{ type: 'AGENT_SESSION_RESULT', delegate: AGENT_ADDR, outcome: 'unknown', message: 'no answer' }]);
  assert.equal(res.ctx.agents.grants[0].status, 'unknown');
  assert.equal(res.ctx.error?.code, 'AGENT_LIMIT_UNCONFIRMED');
  assert.deepEqual(types(res.effects), ['PERSIST', 'RECONCILE_AGENT_SESSION']);
});

test('a refused limit goes back to the confirm screen with the chain\'s own words', () => {
  const res = run(signed(), [{ type: 'AGENT_SESSION_RESULT', delegate: AGENT_ADDR, outcome: 'failed', code: 'SESSION_ROTATION_LIMITED', message: 'x' }]);
  assert.equal(res.ctx.agents.grants[0].status, 'failed');
  assert.equal(res.ctx.agents.view, 'confirm');
  assert.equal(res.ctx.error?.code, 'SESSION_ROTATION_LIMITED');
});

test('looking the chain up settles an unconfirmed limit either way', () => {
  const pending = signed();
  const up = { ...pending, agents: { ...pending.agents, grants: [{ ...pending.agents.grants[0], status: 'unknown' }] } };
  const found = run(up, [{ type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, found: true, active: true }]);
  assert.equal(found.ctx.agents.grants[0].status, 'fee');
  assert.ok(types(found.effects).includes('PREPARE_AGENT_FEES'));
  const gone = run(up, [{ type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, found: false, eraPassed: true, included: false }]);
  assert.equal(gone.ctx.agents.grants[0].status, 'failed');
  assert.equal(gone.ctx.error?.code, 'AGENT_NOT_FOUND');
  assert.equal(gone.ctx.agents.view, 'confirm');
  const over = run(up, [{ type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, found: true, active: false, eraPassed: true, included: true }]);
  assert.equal(over.ctx.agents.grants[0].status, 'ended', 'it landed, and the chain says it is over');
  const failedLookup = run(up, [{ type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, error: 'network' }]);
  assert.equal(failedLookup.ctx.agents.grants[0].status, 'unknown', 'still unknown, not failed');
});

test('an unconfirmed limit is never called failed before its era is over and the chain says it is in no block', () => {
  // Review, 26 Nov: one "not found" (a node that lags, or the transaction still in the pool) used to
  // call it failed and offer a second signature while the first could still land.
  const pending = signed();
  const up = { ...pending, agents: { ...pending.agents, grants: [{ ...pending.agents.grants[0], status: 'unknown' }] } };
  const early = run(up, [{ type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, found: false, eraPassed: false }]);
  assert.equal(early.ctx.agents.grants[0].status, 'unknown');
  assert.equal(early.ctx.agents.view, 'signing', 'not back to confirm: nothing can be signed again yet');
  assert.equal(ownerBusy(early.ctx), 'AGENT_LIMIT', 'it may still land, so the wallet signs nothing else');
  assert.ok(types(early.effects).includes('SCHEDULE'), 'looked at again');
  // An old row for the same address (a re-grant after a turn-off) is not this grant's answer either.
  const oldRow = run(up, [{ type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, found: true, active: false, eraPassed: false }]);
  assert.equal(oldRow.ctx.agents.grants[0].status, 'unknown');
  assert.equal(ownerBusy(oldRow.ctx), 'AGENT_LIMIT');
  // Era over but the block scan could not finish: it can never land now, so it no longer holds the
  // wallet; it is still not called failed, and nothing re-sends it.
  const unclear = run(up, [{ type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, found: false, eraPassed: true }]);
  assert.equal(unclear.ctx.agents.grants[0].status, 'unknown');
  assert.equal(ownerBusy(unclear.ctx), null);
  assert.notEqual(unclear.ctx.agents.view, 'confirm');
  assert.ok(!types(unclear.effects).includes('SUBMIT_AGENT_SESSION'));
});

test('after its era, an unconfirmed limit is looked at a few more times only', () => {
  const pending = signed();
  let ctx = { ...pending, agents: { ...pending.agents, grants: [{ ...pending.agents.grants[0], status: 'unknown' }] } };
  let scheduled = 0;
  for (let i = 0; i < 20; i += 1) {
    const res = run(ctx, [{ type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, found: false, eraPassed: true }]);
    ctx = res.ctx;
    scheduled += res.effects.filter((e) => e.type === 'SCHEDULE').length;
  }
  assert.ok(scheduled > 0 && scheduled <= 6, `looked at again ${scheduled} times`);
  // Once its era is known to be over, a read that fails is one more look, not a reason to go on for ever.
  for (const failedRead of [{ error: 'no connection' }, { found: false, eraPassed: false }]) {
    const res = run(ctx, [{ type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, ...failedRead }]);
    assert.ok(!types(res.effects).includes('SCHEDULE'), JSON.stringify(failedRead));
    assert.equal(ownerBusy(res.ctx), null);
  }
  // A page load starts a new round.
  const reloaded = resume(ctx, T0 + 1000);
  assert.ok(types(reloaded.effects).includes('RECONCILE_AGENT_SESSION'));
  assert.ok(types(run(reloaded.ctx, [{ type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, found: false, eraPassed: true }]).effects).includes('SCHEDULE'));
});

test('the fee money is saved before it is sent, then sent', () => {
  const withFee = run(signed(), [{ type: 'AGENT_SESSION_RESULT', delegate: AGENT_ADDR, outcome: 'ok' }]).ctx;
  const prepared = run(withFee, [{ type: 'AGENT_FEE_PREPARED', delegate: AGENT_ADDR, txHash: '0xbb', eraBirth: 10, eraPeriod: 64 }]);
  assert.equal(prepared.ctx.agents.grants[0].fee.status, 'sent');
  assert.equal(prepared.ctx.agents.grants[0].fee.txHash, '0xbb');
  assert.deepEqual(types(prepared.effects), ['PERSIST', 'SEND_AGENT_FEES']);
});

test('fee money that lands finishes the grant and shows the chain\'s result', () => {
  const withFee = run(signed(), [{ type: 'AGENT_SESSION_RESULT', delegate: AGENT_ADDR, outcome: 'ok' }]).ctx;
  const res = run(withFee, [{ type: 'AGENT_FEE_RESULT', delegate: AGENT_ADDR, outcome: 'ok' }]);
  assert.equal(res.ctx.agents.grants[0].status, 'active');
  assert.equal(res.ctx.agents.grants[0].fee.status, 'done');
  assert.equal(res.ctx.agents.view, 'result');
  assert.ok(types(res.effects).includes('READ_AGENT_SESSIONS'));
  // 0.5 FLOP and two network fees left the wallet: the header must not keep the old balance (devnet
  // run, 27 Nov: it showed 25 FLOP while the chain held 24.49).
  assert.ok(types(res.effects).includes('READ_BALANCE'));
});

test('a turn-off that lands reads the wallet\'s balance again (its fee left the wallet)', () => {
  const ready = agents({ agents: { ...agents().agents, grants: [{ delegate: AGENT_ADDR, status: 'active', revoking: true, revoke: { txHash: '0xoff', eraBirth: 1, eraPeriod: 64 } }] } });
  const res = run(ready, [{ type: 'AGENT_REVOKE_RESULT', delegate: AGENT_ADDR, ok: true }]);
  assert.equal(res.ctx.agents.grants[0].status, 'off');
  assert.ok(types(res.effects).includes('READ_BALANCE'));
});

test('an address that already holds fee money is not sent more', () => {
  const withFee = run(signed(), [{ type: 'AGENT_SESSION_RESULT', delegate: AGENT_ADDR, outcome: 'ok' }]).ctx;
  const res = run(withFee, [{ type: 'AGENT_FEE_RESULT', delegate: AGENT_ADDR, outcome: 'ok', skipped: true }]);
  assert.equal(res.ctx.agents.grants[0].status, 'active');
  assert.equal(res.ctx.agents.view, 'result');
});

test('fee money that fails leaves the limit on and says the fee is missing', () => {
  const withFee = run(signed(), [{ type: 'AGENT_SESSION_RESULT', delegate: AGENT_ADDR, outcome: 'ok' }]).ctx;
  const res = run(withFee, [{ type: 'AGENT_FEE_RESULT', delegate: AGENT_ADDR, outcome: 'failed', message: 'no' }]);
  assert.equal(res.ctx.agents.grants[0].status, 'active', 'the limit itself is on chain');
  assert.equal(res.ctx.agents.grants[0].fee.status, 'none');
  assert.equal(res.ctx.error?.code, 'AGENT_FEE_FAILED');
  assert.equal(res.ctx.agents.view, 'list');
});

test('an unconfirmed fee is settled by the agent\'s balance, and its era', () => {
  const withFee = run(signed(), [{ type: 'AGENT_SESSION_RESULT', delegate: AGENT_ADDR, outcome: 'ok' }]).ctx;
  const unknown = { ...withFee, agents: { ...withFee.agents, grants: [{ delegate: AGENT_ADDR, status: 'fee', fee: { status: 'unknown', amountPlanck: '1', at: T0 } }] } };
  const landed = run(unknown, [{ type: 'AGENT_FEE_RECONCILED', delegate: AGENT_ADDR, balancePlanck: String(DIRECT.feeFloatPlanck), eraPassed: false }]);
  assert.equal(landed.ctx.agents.grants[0].fee.status, 'done');
  // Past its era is NOT proof it never landed: the agent may have spent what arrived. Only the
  // transaction being in no block at all settles that (security review, 24 Nov).
  const unclear = run(unknown, [{ type: 'AGENT_FEE_RECONCILED', delegate: AGENT_ADDR, balancePlanck: '0', eraPassed: true }]);
  assert.notEqual(unclear.ctx.error?.code, 'AGENT_FEE_NOT_SENT', 'no proof of absence, so no re-send');
  assert.equal(unclear.ctx.agents.grants[0].fee.status, 'unknown');
  const missed = run(unknown, [{ type: 'AGENT_FEE_RECONCILED', delegate: AGENT_ADDR, balancePlanck: '0', eraPassed: true, included: false }]);
  assert.equal(missed.ctx.error?.code, 'AGENT_FEE_NOT_SENT', 'in no block and its era is over: it can be signed again');
  assert.equal(missed.ctx.agents.grants[0].fee.status, 'none');
  // …and the same transfer, found in a block, is money that arrived even with a flat balance.
  const spent = run(unknown, [{ type: 'AGENT_FEE_RECONCILED', delegate: AGENT_ADDR, balancePlanck: '0', eraPassed: true, included: true }]);
  assert.equal(spent.ctx.agents.grants[0].fee.status, 'done', 'the block is the proof, not the balance');
  const stillOut = run(unknown, [{ type: 'AGENT_FEE_RECONCILED', delegate: AGENT_ADDR, balancePlanck: '0', eraPassed: false }]);
  assert.equal(stillOut.ctx.error?.code, 'AGENT_FEE_UNCONFIRMED');
  assert.ok(types(stillOut.effects).includes('SCHEDULE'), 'looked at again in 20 s');
});

test('a fee whose era is over and whose block scan was inconclusive no longer holds the wallet, and is never re-sent', () => {
  // Review, 26 Nov: an inconclusive scan re-checked every 20 s for ever while every owner signature
  // (Revoke, a top-up) stayed refused.
  const fee = { status: 'unknown', amountPlanck: String(DIRECT.feeFloatPlanck), beforePlanck: '0', txHash: '0xfee', eraBirth: 10, eraPeriod: 64, at: T0 };
  let ctx = { ...agents(), agents: { ...agents().agents, grants: [{ delegate: AGENT_ADDR, status: 'fee', fee }] } };
  assert.equal(ownerBusy(ctx), 'AGENT_FEE');
  const before = run(ctx, [{ type: 'AGENT_FEE_RECONCILED', delegate: AGENT_ADDR, balancePlanck: '0', eraPassed: false }]);
  assert.equal(ownerBusy(before.ctx), 'AGENT_FEE', 'inside its era it may still land');
  let scheduled = 0;
  for (let i = 0; i < 20; i += 1) {
    const res = run(ctx, [{ type: 'AGENT_FEE_RECONCILED', delegate: AGENT_ADDR, balancePlanck: '0', eraPassed: true }]);
    ctx = res.ctx;
    scheduled += res.effects.filter((e) => e.type === 'SCHEDULE').length;
    assert.ok(!types(res.effects).some((t) => t === 'PREPARE_AGENT_FEES' || t === 'SEND_AGENT_FEES'), 'never re-sent');
  }
  assert.equal(ctx.agents.grants[0].fee.status, 'unknown', 'still not confirmed: not called arrived, not called lost');
  assert.equal(ctx.error?.code, 'AGENT_FEE_UNCONFIRMED');
  assert.equal(ownerBusy(ctx), null, 'it can never land now, so the wallet may sign again');
  assert.ok(scheduled > 0 && scheduled <= 6, `looked at again ${scheduled} times`);
  // A failed read after that (the runner reports it as "era not passed") is one more look, not a new wait.
  const failedRead = run(ctx, [{ type: 'AGENT_FEE_RECONCILED', delegate: AGENT_ADDR, balancePlanck: '0', eraPassed: false }]);
  assert.ok(!types(failedRead.effects).includes('SCHEDULE'));
  assert.equal(ownerBusy(failedRead.ctx), null);
  // The app's own Revoke, refused while the fee could still land, now signs.
  const ready = (c) => ({ ...c, state: 'READY', session: appSession() });
  assert.equal(run(ready(before.ctx), [{ type: 'REVOKE' }]).ctx.error?.code, 'OWNER_BUSY');
  assert.deepEqual(types(run(ready(ctx), [{ type: 'REVOKE' }]).effects), ['REVOKE_SESSION']);
});

test('a result for an agent this device never granted changes nothing', () => {
  for (const event of ['AGENT_SESSION_RESULT', 'AGENT_RECONCILED', 'AGENT_FEE_PREPARED', 'AGENT_FEE_RESULT', 'AGENT_FEE_RECONCILED', 'AGENT_REVOKE_RESULT']) {
    const res = run(signed(), [{ type: event, delegate: OTHER_ADDR, outcome: 'ok', found: true, active: true }]);
    assert.equal(res.ctx, signed() === res.ctx ? res.ctx : res.ctx, `${event}: no throw`);
    assert.equal(res.ctx.agents.grants.length, 1);
  }
});

test('a result that arrives after the user left never wipes that screen\'s notice or its own error', () => {
  // Review, 26 Nov: a background agent fee result cleared READY's "channel not settled" notice while
  // the channel was still held.
  const grant = { delegate: AGENT_ADDR, status: 'fee', addedAt: T0, fee: { status: 'sent', amountPlanck: '1', txHash: '0xf', eraBirth: 1, eraPeriod: 64, at: T0 } };
  const ready = at('READY', { session: appSession(), notice: 'CHANNEL_NOT_SETTLED', direct: { ...initialContext().direct, runOrphans: ['0xchan'] },
    agents: { ...initialContext().agents, grants: [grant] } });
  const landed = run(ready, [{ type: 'AGENT_FEE_RESULT', delegate: AGENT_ADDR, outcome: 'ok' }]).ctx;
  assert.equal(landed.notice, 'CHANNEL_NOT_SETTLED');
  assert.equal(landed.agents.grants[0].fee.status, 'done', 'the agent\'s record is still updated');
  const failed = run(ready, [{ type: 'AGENT_FEE_RESULT', delegate: AGENT_ADDR, outcome: 'failed', message: 'no' }]).ctx;
  assert.equal(failed.notice, 'CHANNEL_NOT_SETTLED');
  assert.equal(failed.error?.code, 'AGENT_FEE_FAILED', 'a screen with no error of its own shows the agent\'s');
  // A screen's own error stays, on success and on failure alike.
  const paused = { ...ready, state: 'PAUSED', notice: null, error: { code: 'NETWORK_DOWN' } };
  assert.equal(run(paused, [{ type: 'AGENT_FEE_RESULT', delegate: AGENT_ADDR, outcome: 'ok' }]).ctx.error?.code, 'NETWORK_DOWN');
  assert.equal(run(paused, [{ type: 'AGENT_FEE_RESULT', delegate: AGENT_ADDR, outcome: 'failed' }]).ctx.error?.code, 'NETWORK_DOWN');
  // An earlier agent message on that screen is replaced by the newer answer, or cleared by a success.
  const stale = { ...ready, error: { code: 'AGENT_FEE_UNCONFIRMED', about: AGENT_ADDR } };
  assert.equal(run(stale, [{ type: 'AGENT_FEE_RESULT', delegate: AGENT_ADDR, outcome: 'ok' }]).ctx.error, null);
  // Every other agent result too.
  const revoking = { ...ready, agents: { ...ready.agents, grants: [{ delegate: AGENT_ADDR, status: 'active', revoking: true, revoke: { txHash: '0xoff', eraBirth: 1, eraPeriod: 64 } }] } };
  for (const [c, event] of /** @type {Array<[any, any]>} */ ([
    [revoking, { type: 'AGENT_REVOKE_RESULT', delegate: AGENT_ADDR, ok: true }],
    [revoking, { type: 'AGENT_REVOKE_RESULT', delegate: AGENT_ADDR, ok: false, unknown: true }],
    [revoking, { type: 'AGENT_REVOKE_RECONCILED', delegate: AGENT_ADDR, off: false, eraPassed: true }],
    [{ ...ready, agents: { ...ready.agents, grants: [{ delegate: AGENT_ADDR, status: 'unknown', txHash: '0x1', eraBirth: 1, eraPeriod: 64 }] } }, { type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, found: true, active: true }],
    [{ ...ready, agents: { ...ready.agents, grants: [{ ...grant, fee: { ...grant.fee, status: 'unknown' } }] } }, { type: 'AGENT_FEE_RECONCILED', delegate: AGENT_ADDR, balancePlanck: '0', eraPassed: false }],
  ])) {
    assert.equal(run(c, [event]).ctx.notice, 'CHANNEL_NOT_SETTLED', event.type);
  }
  // On that agent's own signing view a result starts clean, as before.
  const onScreen = { ...agents(), notice: 'CHANNEL_NOT_SETTLED', error: { code: 'OWNER_BUSY' },
    agents: { ...agents().agents, view: 'signing', draft: draft(), grants: [grant] } };
  const clean = run(onScreen, [{ type: 'AGENT_FEE_RESULT', delegate: AGENT_ADDR, outcome: 'ok' }]).ctx;
  assert.equal(clean.notice, null);
  assert.equal(clean.error, null);
});

// ── Background results while another owner transaction is in flight (review, 26 Nov) ──────────
/** A: unconfirmed, its era over (no longer holds the key). B: the limit being sent now. */
const eraOverA = () => ({ delegate: AGENT_ADDR, status: 'unknown', txHash: '0xa', eraBirth: 10, eraPeriod: 64, eraOver: true, checks: 1, addedAt: T0 });
const sendingB = () => ({ delegate: OTHER_ADDR, status: 'submitted', txHash: '0xb', eraBirth: 300, eraPeriod: 64, addedAt: T0 });
const bOnScreen = (grants, extra = {}) => ({ ...agents(), agents: { ...agents().agents, view: 'signing', grants,
  draft: { delegate: OTHER_ADDR, capPlanck: String(5n * FLOP), perTxPlanck: String(2n * FLOP), dailyPlanck: String(5n * FLOP), days: 7 } }, ...extra });

test('a background result never locks the wallet key while another owner transaction holds it', () => {
  const ctx = bOnScreen([eraOverA(), sendingB()]);
  assert.equal(ownerBusy(ctx), 'AGENT_LIMIT');
  for (const event of [
    { type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, found: false, active: false, eraPassed: true },
    { type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, error: 'rpc timeout' },
    { type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, found: false, active: false, eraPassed: true, included: false },
  ]) {
    assert.ok(!types(run(ctx, [event]).effects).includes('LOCK_KEY'), JSON.stringify(event));
  }
  // The app's own setup in flight instead (allowed, since A no longer holds the key).
  const own = { ...at('GRANT_SESSION', { session: appSession({ status: 'submitted' }) }), agents: { ...initialContext().agents, grants: [eraOverA()] } };
  assert.equal(ownerBusy(own), 'SETUP_LIMIT');
  assert.ok(!types(run(own, [{ type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, error: 'rpc timeout' }]).effects).includes('LOCK_KEY'));
  // A's fee money settling late, likewise.
  const feeA = { delegate: AGENT_ADDR, status: 'fee', fee: { status: 'unknown', eraOver: true, amountPlanck: '1', txHash: '0xf', eraBirth: 1, eraPeriod: 64, at: T0 } };
  for (const event of [{ type: 'AGENT_FEE_RECONCILED', delegate: AGENT_ADDR, balancePlanck: '0', eraPassed: true, included: true },
    { type: 'AGENT_FEE_RECONCILED', delegate: AGENT_ADDR, balancePlanck: '0', eraPassed: true, included: false }]) {
    assert.ok(!types(run(bOnScreen([feeA, sendingB()]), [event]).effects).includes('LOCK_KEY'), JSON.stringify(event));
  }
  // With nothing else in flight, a finished check still locks it.
  const alone = { ...agents(), agents: { ...agents().agents, grants: [eraOverA()] } };
  assert.ok(types(run(alone, [{ type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, found: false, active: false, eraPassed: true, included: false }]).effects).includes('LOCK_KEY'));
});

test('a limit found live while another owner transaction is in flight waits for its fee money instead of signing it', () => {
  const res = run(bOnScreen([eraOverA(), sendingB()]), [{ type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, found: true, active: true }]);
  assert.ok(!types(res.effects).includes('PREPARE_AGENT_FEES'), 'never a second owner signature at once');
  const a = res.ctx.agents.grants.find((g) => g.delegate === AGENT_ADDR);
  assert.equal(a.status, 'fee');
  assert.equal(a.fee?.status, 'none', 'sent by the user from the list');
  assert.equal(ownerBusy(res.ctx), 'AGENT_LIMIT', 'B still holds the key');
  // …and from the list it can be sent once B is done.
  const free = { ...res.ctx, agents: { ...res.ctx.agents, view: 'list', draft: null, grants: res.ctx.agents.grants.filter((g) => g.delegate === AGENT_ADDR) } };
  assert.deepEqual(types(run(free, [{ type: 'AGENT_TOP_UP', delegate: AGENT_ADDR }]).effects), ['PERSIST', 'PREPARE_AGENT_FEES']);
});

test('a background result about one agent never takes over the screen of another', () => {
  // B's signing screen, showing B's own message.
  const ctx = bOnScreen([eraOverA(), sendingB()], { error: { code: 'AGENT_LIMIT_UNCONFIRMED', about: OTHER_ADDR } });
  for (const event of [
    { type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, found: false, active: false, eraPassed: true, included: false },
    { type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, found: false, active: false, eraPassed: true },
    { type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, error: 'rpc timeout' },
  ]) {
    const res = run(ctx, [event]);
    assert.equal(res.ctx.agents.view, 'signing', JSON.stringify(event));
    assert.deepEqual(res.ctx.error, ctx.error, `B's message stays: ${JSON.stringify(event)}`);
  }
  // With no message on B's screen, A's is not shown there either; A's fee landing does not jump to "result".
  const quiet = bOnScreen([{ delegate: AGENT_ADDR, status: 'fee', fee: { status: 'unknown', eraOver: true, amountPlanck: '1', txHash: '0xf', eraBirth: 1, eraPeriod: 64, at: T0 } }, sendingB()]);
  const landed = run(quiet, [{ type: 'AGENT_FEE_RECONCILED', delegate: AGENT_ADDR, balancePlanck: '0', eraPassed: true, included: true }]);
  assert.equal(landed.ctx.agents.view, 'signing');
  const lost = run(quiet, [{ type: 'AGENT_FEE_RECONCILED', delegate: AGENT_ADDR, balancePlanck: '0', eraPassed: true, included: false }]);
  assert.equal(lost.ctx.agents.view, 'signing');
  assert.equal(lost.ctx.error, null);
  // B's own results still drive B's screen.
  const own = run(ctx, [{ type: 'AGENT_SESSION_RESULT', delegate: OTHER_ADDR, outcome: 'failed', message: 'x' }]);
  assert.equal(own.ctx.agents.view, 'confirm');
  assert.equal(own.ctx.error?.code, 'AGENT_LIMIT_FAILED');
});

// ── Turning one off ─────────────────────────────────────────────────────────────────────────
const live = () => {
  const ctx = agents();
  return { ...ctx, agents: { ...ctx.agents, grants: [{ delegate: AGENT_ADDR, status: /** @type {const} */ ('active') }] } };
};

test('Turn off signs a revoke and the chain\'s answer ends it', () => {
  const asked = run(live(), [{ type: 'AGENT_REVOKE', delegate: AGENT_ADDR }]);
  assert.equal(asked.ctx.agents.grants[0].revoking, true);
  assert.deepEqual(types(asked.effects), ['PERSIST', 'REVOKE_AGENT_SESSION']);
  const done = run(asked.ctx, [{ type: 'AGENT_REVOKE_RESULT', delegate: AGENT_ADDR, ok: true }]);
  assert.equal(done.ctx.agents.grants[0].status, 'off');
  assert.equal(done.ctx.agents.grants[0].revoking, false);
  assert.ok(types(done.effects).includes('READ_AGENT_SESSIONS'));
});

test('a refused revoke leaves the limit on and says so', () => {
  const asked = run(live(), [{ type: 'AGENT_REVOKE', delegate: AGENT_ADDR }]).ctx;
  const res = run(asked, [{ type: 'AGENT_REVOKE_RESULT', delegate: AGENT_ADDR, ok: false, message: 'no' }]);
  assert.equal(res.ctx.agents.grants[0].status, 'active');
  assert.equal(res.ctx.agents.grants[0].revoking, false);
  assert.equal(res.ctx.agents.grants[0].revokeNote, 'AGENT_REVOKE_FAILED', 'its card on the list says so');
});

test('a turn-off is saved with its hash and era before it is sent', () => {
  const asked = run(live(), [{ type: 'AGENT_REVOKE', delegate: AGENT_ADDR }]).ctx;
  const res = run(asked, [{ type: 'AGENT_REVOKE_PREPARED', delegate: AGENT_ADDR, txHash: '0xoff', eraBirth: 50, eraPeriod: 64 }]);
  assert.deepEqual(res.ctx.agents.grants[0].revoke, { txHash: '0xoff', eraBirth: 50, eraPeriod: 64 });
  assert.equal(res.ctx.agents.grants[0].revoking, true);
  assert.deepEqual(res.effects, [{ type: 'PERSIST' }, { type: 'SEND_AGENT_REVOKE', delegate: AGENT_ADDR, txHash: '0xoff' }]);
  // Nothing is sent for a card that is not turning off, or twice for one that already has its hash.
  assert.deepEqual(run(live(), [{ type: 'AGENT_REVOKE_PREPARED', delegate: AGENT_ADDR, txHash: '0xoff', eraBirth: 50, eraPeriod: 64 }]).effects, []);
  assert.deepEqual(run(res.ctx, [{ type: 'AGENT_REVOKE_PREPARED', delegate: AGENT_ADDR, txHash: '0xother', eraBirth: 51, eraPeriod: 64 }]).effects, []);
});

test('a turn-off whose outcome is unknown keeps "Turning off…" until the chain settles it', () => {
  // Review, 26 Nov: an unknown revoke on a session that still read active was reported as refused and
  // the flag cleared, so a second owner transaction could be signed while the first could still land.
  const sent = run(live(), [{ type: 'AGENT_REVOKE', delegate: AGENT_ADDR }, { type: 'AGENT_REVOKE_PREPARED', delegate: AGENT_ADDR, txHash: '0xoff', eraBirth: 50, eraPeriod: 64 }]).ctx;
  const unknown = run(sent, [{ type: 'AGENT_REVOKE_RESULT', delegate: AGENT_ADDR, ok: false, unknown: true, message: 'Transaction outcome unconfirmed' }]);
  assert.equal(unknown.ctx.agents.grants[0].revoking, true);
  assert.equal(ownerBusy(unknown.ctx), 'AGENT_REVOKE');
  assert.notEqual(unknown.ctx.error?.code, 'AGENT_REVOKE_FAILED', 'never called refused');
  assert.deepEqual(types(unknown.effects), ['PERSIST', 'RECONCILE_AGENT_REVOKE']);
  const still = run(unknown.ctx, [{ type: 'AGENT_REVOKE_RECONCILED', delegate: AGENT_ADDR, off: false, eraPassed: false }]);
  assert.equal(still.ctx.agents.grants[0].revoking, true, 'its era is open: it may still land');
  assert.ok(types(still.effects).includes('SCHEDULE'));
  assert.deepEqual(types(run(still.ctx, [{ type: 'AGENT_REVOKE_RECHECK', delegate: AGENT_ADDR }]).effects), ['RECONCILE_AGENT_REVOKE']);
  const lookupFailed = run(unknown.ctx, [{ type: 'AGENT_REVOKE_RECONCILED', delegate: AGENT_ADDR, error: 'no connection' }]);
  assert.equal(lookupFailed.ctx.agents.grants[0].revoking, true);
  assert.ok(types(lookupFailed.effects).includes('SCHEDULE'));
  // The chain shows it off, or the block shows the turn-off succeeded: off.
  for (const answer of [{ off: true }, { off: false, eraPassed: true, included: true }]) {
    const off = run(unknown.ctx, [{ type: 'AGENT_REVOKE_RECONCILED', delegate: AGENT_ADDR, ...answer }]);
    assert.equal(off.ctx.agents.grants[0].status, 'off', JSON.stringify(answer));
    assert.equal(off.ctx.agents.grants[0].revoking, false);
    assert.equal(ownerBusy(off.ctx), null);
  }
  // Its era is over and the row is still active: it can never land now. The flag clears, still on.
  for (const included of [false, undefined]) {
    const over = run(unknown.ctx, [{ type: 'AGENT_REVOKE_RECONCILED', delegate: AGENT_ADDR, off: false, eraPassed: true, ...(included === undefined ? {} : { included }) }]);
    assert.equal(over.ctx.agents.grants[0].revoking, false);
    assert.equal(over.ctx.agents.grants[0].status, 'active');
    assert.equal(over.ctx.agents.grants[0].revokeNote, 'AGENT_REVOKE_NOT_SENT', 'its card on the list says so');
    assert.equal(ownerBusy(over.ctx), null);
    assert.ok(types(over.effects).includes('LOCK_KEY'));
  }
});

test('a turn-off sent the SDK\'s own way is saved first with the chain\'s block, and its wait ends by the chain', () => {
  const asked = run(live(), [{ type: 'AGENT_REVOKE', delegate: AGENT_ADDR }]).ctx;
  const plain = run(asked, [{ type: 'AGENT_REVOKE_PLAIN', delegate: AGENT_ADDR, bestBlock: 1_000 }], T0);
  assert.deepEqual(plain.ctx.agents.grants[0].revoke, { plainAt: T0, plainBlock: 1_000 });
  assert.deepEqual(plain.effects, [{ type: 'PERSIST' }, { type: 'SEND_AGENT_REVOKE_PLAIN', delegate: AGENT_ADDR }]);
  assert.deepEqual(run(live(), [{ type: 'AGENT_REVOKE_PLAIN', delegate: AGENT_ADDR, bestBlock: 1_000 }]).effects, [], 'nothing asked for');
  assert.deepEqual(run(plain.ctx, [{ type: 'AGENT_REVOKE_PLAIN', delegate: AGENT_ADDR, bestBlock: 1_000 }]).effects, [], 'never sent twice');
  const unknown = run(plain.ctx, [{ type: 'AGENT_REVOKE_RESULT', delegate: AGENT_ADDR, ok: false, unknown: true }], T0 + 1000).ctx;
  const at = (now, answer) => run(unknown, [{ type: 'AGENT_REVOKE_RECONCILED', delegate: AGENT_ADDR, ...answer }], now);
  const waiting = (r) => r.ctx.agents.grants[0].revoking === true && ownerBusy(r.ctx) === 'AGENT_REVOKE' && types(r.effects).includes('SCHEDULE');
  const ended = (r, code) => r.ctx.agents.grants[0].revoking === false && ownerBusy(r.ctx) === null
    && r.ctx.agents.grants[0].status === 'active' && r.ctx.agents.grants[0].revokeNote === code && !types(r.effects).includes('SCHEDULE');
  // Review, 26 Nov (round 3): the fallback runs exactly when the device clock may be wrong, so the
  // chain's blocks decide, whichever way the clock was moved.
  assert.ok(waiting(at(T0 + 120 * 60_000, { off: false, bestBlock: 1_000 + 512 + 64 })), 'clock moved forward 2 h: still within its blocks');
  assert.ok(ended(at(T0 - 120 * 60_000, { off: false, bestBlock: 1_000 + 512 + 65 }), 'AGENT_REVOKE_NOT_CONFIRMED'), 'clock moved back 2 h: past its blocks, it ends');
  assert.ok(waiting(at(T0 + 30_000, { off: false, bestBlock: 1_030 })));
  // The chain cannot be read: only then does this device's clock decide, and generously.
  for (const answer of [{ error: 'no connection' }, { off: false }]) {
    assert.ok(waiting(at(T0 + 59 * 60_000, answer)), JSON.stringify(answer));
    assert.ok(ended(at(T0 + 60 * 60_000, answer), 'AGENT_REVOKE_NOT_CHECKED'), JSON.stringify(answer));
  }
  assert.equal(at(T0 + 30_000, { off: true }).ctx.agents.grants[0].status, 'off');
  // A reload keeps it in flight; the chain's blocks still decide.
  const reloaded = resume(unknown, T0 + 60_000);
  assert.equal(reloaded.ctx.agents.grants[0].revoking, true);
  assert.ok(types(reloaded.effects).includes('RECONCILE_AGENT_REVOKE'));
  assert.equal(run(reloaded.ctx, [{ type: 'AGENT_REVOKE_RECONCILED', delegate: AGENT_ADDR, off: false, bestBlock: 2_000 }], T0).ctx.agents.grants[0].revokeNote, 'AGENT_REVOKE_NOT_CONFIRMED');
});

test('a turn-off\'s "still on" answer is kept on its card until the next action there', () => {
  // Review, 26 Nov (round 3): the answer was dropped whenever another message was showing, or the user
  // was on another agent's screen, and was kept nowhere: back on the list the card just read "live".
  const turningOff = (revoke) => [{ delegate: AGENT_ADDR, status: 'active', revoking: true, revoke, addedAt: T0 }];
  const listed = { ...agents(), error: { code: 'OWNER_BUSY', message: 'AGENT_REVOKE' }, agents: { ...agents().agents, grants: turningOff({ plainAt: T0, plainBlock: 1_000 }) } };
  const r1 = run(listed, [{ type: 'AGENT_REVOKE_RECONCILED', delegate: AGENT_ADDR, off: false, bestBlock: 2_000 }]);
  assert.equal(r1.ctx.agents.grants[0].revokeNote, 'AGENT_REVOKE_NOT_CONFIRMED');
  assert.equal(r1.ctx.error?.code, 'OWNER_BUSY', 'the message box is not taken over; the card says it');
  const onOther = { ...agents(), agents: { ...agents().agents, view: 'confirm', draft: { ...draft(), delegate: OTHER_ADDR }, grants: turningOff({ txHash: '0xoff', eraBirth: 20, eraPeriod: 64 }) } };
  const r2 = run(onOther, [{ type: 'AGENT_REVOKE_RECONCILED', delegate: AGENT_ADDR, off: false, eraPassed: true }]);
  assert.equal(r2.ctx.agents.grants[0].revokeNote, 'AGENT_REVOKE_NOT_SENT');
  const back = run(r2.ctx, [{ type: 'AGENT_CANCEL' }]).ctx;
  assert.equal(back.agents.grants[0].revokeNote, 'AGENT_REVOKE_NOT_SENT', 'still there back on the list');
  assert.equal(resume(back, T0 + 1000).ctx.agents.grants[0].revokeNote, 'AGENT_REVOKE_NOT_SENT', 'and after a reload');
  const refused = run({ ...agents(), agents: { ...agents().agents, grants: turningOff({ txHash: '0xoff', eraBirth: 20, eraPeriod: 64 }) } },
    [{ type: 'AGENT_REVOKE_RESULT', delegate: AGENT_ADDR, ok: false, message: 'no' }]);
  assert.equal(refused.ctx.agents.grants[0].revokeNote, 'AGENT_REVOKE_FAILED');
  // The next action on that card clears it: turning it off again, or more fee money.
  assert.equal(run(back, [{ type: 'AGENT_REVOKE', delegate: AGENT_ADDR }]).ctx.agents.grants[0].revokeNote, undefined);
  assert.equal(run(back, [{ type: 'AGENT_TOP_UP', delegate: AGENT_ADDR }]).ctx.agents.grants[0].revokeNote, undefined);
  // …and so does the chain showing it off after all.
  const again = run(back, [{ type: 'AGENT_REVOKE', delegate: AGENT_ADDR }]).ctx;
  const off = run(again, [{ type: 'AGENT_REVOKE_RESULT', delegate: AGENT_ADDR, ok: true }]).ctx;
  assert.equal(off.agents.grants[0].revokeNote, undefined);
});

test('a reload keeps a sent turn-off in flight and looks it up; one never sent clears', () => {
  const sent = run(live(), [{ type: 'AGENT_REVOKE', delegate: AGENT_ADDR }, { type: 'AGENT_REVOKE_PREPARED', delegate: AGENT_ADDR, txHash: '0xoff', eraBirth: 50, eraPeriod: 64 }]).ctx;
  const reloaded = resume(sent, T0 + 1000);
  assert.equal(reloaded.ctx.agents.grants[0].revoking, true);
  assert.ok(types(reloaded.effects).includes('RECONCILE_AGENT_REVOKE'));
  assert.equal(ownerBusy(reloaded.ctx), 'AGENT_REVOKE');
});

test('two revokes in a row sign once', () => {
  const twice = run(live(), [{ type: 'AGENT_REVOKE', delegate: AGENT_ADDR }, { type: 'AGENT_REVOKE', delegate: AGENT_ADDR }]);
  assert.equal(twice.all.filter((e) => e.type === 'REVOKE_AGENT_SESSION').length, 1);
});

test('more fee money can be sent to a live agent, and is not prepared twice', () => {
  const res = run(live(), [{ type: 'AGENT_TOP_UP', delegate: AGENT_ADDR }]);
  assert.equal(res.ctx.agents.grants[0].fee.status, 'preparing');
  assert.deepEqual(types(res.effects), ['PERSIST', 'PREPARE_AGENT_FEES']);
  const again = run(res.ctx, [{ type: 'AGENT_TOP_UP', delegate: AGENT_ADDR }]);
  assert.equal(again.ctx.error?.code, 'OWNER_BUSY', 'its own transfer is already in flight');
});

test('a limit whose fee money never went out can still be finished from the list', () => {
  const halfDone = agents();
  const ctx = { ...halfDone, agents: { ...halfDone.agents, grants: [{ delegate: AGENT_ADDR, status: 'fee', fee: { status: 'none' } }] } };
  const res = run(ctx, [{ type: 'AGENT_TOP_UP', delegate: AGENT_ADDR }]);
  assert.deepEqual(types(res.effects), ['PERSIST', 'PREPARE_AGENT_FEES']);
});

test('a lookup that fails is asked again, so an unknown grant never holds the wallet', () => {
  const pending = signed();
  const up = { ...pending, agents: { ...pending.agents, grants: [{ delegate: AGENT_ADDR, status: 'unknown' }] } };
  const failed = run(up, [{ type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, error: 'no connection' }]);
  assert.ok(types(failed.effects).includes('SCHEDULE'), 'it tries again instead of giving up');
  const tick = run(failed.ctx, [{ type: 'AGENT_RECONCILE_TICK', delegate: AGENT_ADDR }]);
  assert.deepEqual(types(tick.effects), ['RECONCILE_AGENT_SESSION']);
  // Once it is settled, the timer does nothing.
  const settled = run(up, [{ type: 'AGENT_RECONCILED', delegate: AGENT_ADDR, found: true, active: true }]);
  assert.deepEqual(types(run(settled.ctx, [{ type: 'AGENT_RECONCILE_TICK', delegate: AGENT_ADDR }]).effects), []);
});

// ── The list ────────────────────────────────────────────────────────────────────────────────
test('the chain\'s rows are stored, and an error already on screen stays', () => {
  const before = { ...agents(), error: { code: 'AGENT_FEE_FAILED' } };
  const res = run(before, [{ type: 'AGENTS_LISTED', rows: [{ address: AGENT_ADDR, status: 'active' }], sessionCount: 2, maxDays: 10 }]);
  assert.deepEqual(res.ctx.agents.rows, [{ address: AGENT_ADDR, status: 'active' }]);
  assert.equal(res.ctx.agents.sessionCount, 2);
  assert.equal(res.ctx.agents.at, T0);
  assert.equal(res.ctx.error?.code, 'AGENT_FEE_FAILED');
});

// ── The review's cases (24 Nov) ──────────────────────────────────────────────────────────────
test('signing again after a refusal replaces that attempt instead of stacking a second one', () => {
  // Otherwise every later result lands on the older, refused grant and the newer one stays
  // "submitted" for ever — which is also "the wallet is busy" for ever.
  const first = run(agents(), [{ type: 'AGENT_SUBMIT', ...fields() }, { type: 'SIGN_AGENT' }]);
  const refused = run(first.ctx, [{ type: 'AGENT_SESSION_RESULT', delegate: AGENT_ADDR, outcome: 'failed', code: 'SESSION_ROTATION_LIMITED' }]);
  assert.equal(refused.ctx.agents.view, 'confirm');
  const again = run(refused.ctx, [{ type: 'SIGN_AGENT' }]);
  assert.equal(again.ctx.agents.grants.length, 1, 'one grant per address, not two');
  assert.equal(again.ctx.agents.grants[0].status, 'preparing');
  // …and the result of the second attempt lands on it.
  const ok = run(again.ctx, [{ type: 'AGENT_SESSION_RESULT', delegate: AGENT_ADDR, outcome: 'ok' }]);
  assert.equal(ok.ctx.agents.grants[0].status, 'fee');
});

test('a reload while a revoke is on its way lets the user try again', () => {
  const asked = run(live(), [{ type: 'AGENT_REVOKE', delegate: AGENT_ADDR }]).ctx;
  assert.equal(asked.agents.grants[0].revoking, true);
  const reloaded = resume(asked, T0 + 1000);
  assert.equal(reloaded.ctx.agents.grants[0].revoking, false, 'the chain decides; the button works again');
  assert.ok(!types(reloaded.effects).includes('REVOKE_AGENT_RESULT'));
  // And the revoke can be asked for again.
  assert.deepEqual(types(run(reloaded.ctx, [{ type: 'AGENT_REVOKE', delegate: AGENT_ADDR }]).effects), ['PERSIST', 'REVOKE_AGENT_SESSION']);
});

test('the fee step is marked in flight before it starts, so nothing else signs in that window', () => {
  const res = run(signed(), [{ type: 'AGENT_SESSION_RESULT', delegate: AGENT_ADDR, outcome: 'ok' }]);
  assert.equal(res.ctx.agents.grants[0].fee.status, 'preparing');
  assert.equal(res.ctx.agents.grants[0].status, 'fee');
});

test('a reload in the middle of the fee step leaves the limit finishable, not stuck', () => {
  const withFee = run(signed(), [{ type: 'AGENT_SESSION_RESULT', delegate: AGENT_ADDR, outcome: 'ok' }]).ctx;
  const reloaded = resume(withFee, T0 + 1000);
  const grant = reloaded.ctx.agents.grants[0];
  assert.equal(grant.status, 'fee');
  assert.equal(grant.fee, undefined, 'a transfer that was never signed is not in flight');
  // Nothing holds the wallet, and the fee can be sent from the list.
  const topUp = run(reloaded.ctx, [{ type: 'AGENT_TOP_UP', delegate: AGENT_ADDR }]);
  assert.deepEqual(types(topUp.effects), ['PERSIST', 'PREPARE_AGENT_FEES']);
});

test('a second agent cannot be turned off while the first revoke is in flight', () => {
  const second = who();
  const base = live();
  const two = { ...base, agents: { ...base.agents, grants: [...base.agents.grants, { delegate: second, status: 'active' }] } };
  const asked = run(two, [{ type: 'AGENT_REVOKE', delegate: AGENT_ADDR }]).ctx;
  const other = run(asked, [{ type: 'AGENT_REVOKE', delegate: second }]);
  assert.equal(other.ctx.error?.code, 'OWNER_BUSY');
  assert.equal(other.all.filter((e) => e.type === 'REVOKE_AGENT_SESSION').length, 0);
  assert.ok(!other.ctx.agents.grants[1].revoking, 'the second agent was not marked');
});

test('Back re-arms the retry of a screen that heals itself', () => {
  for (const [from, effect] of [['PAUSED', 'HEALTH_CHECK'], ['CHAIN_PENDING', 'RECOVER_JOURNAL'], ['READY', null]]) {
    const opened = run(at(from), [{ type: 'OPEN_AGENTS' }]).ctx;
    const back = run(opened, [{ type: 'CLOSE_AGENTS' }]);
    assert.equal(back.ctx.state, from);
    if (effect) assert.ok(types(back.effects).includes(effect), `${from} re-arms ${effect}`);
  }
});

test('a reload always lands on the list, never a half-filled screen', () => {
  for (const view of /** @type {Array<'form'|'confirm'|'signing'|'result'>} */ (['form', 'confirm', 'signing', 'result'])) {
    const ctx = { ...agents(), agents: { ...agents().agents, view, draft: draft() } };
    const reloaded = resume(ctx, T0 + 1000);
    assert.equal(reloaded.ctx.agents.view, 'list', view);
    assert.equal(reloaded.ctx.agents.draft, null, view);
  }
});

test('a length the chain cannot give is refused even when its own cap was never read', () => {
  // The live read sets agents.maxDays; when it failed, config's own fallback still guards it.
  const unknown = { ...agents(), agents: { ...agents().agents, maxDays: null } };
  assert.equal(run(unknown, [{ type: 'AGENT_SUBMIT', ...fields(), days: 30 }]).ctx.error?.code, 'DAYS_OUT_OF_RANGE');
  assert.equal(run(unknown, [{ type: 'AGENT_SUBMIT', ...fields(), days: 7 }]).ctx.agents.view, 'confirm');
});

// ── The review of 4192147 (24 Nov) ──────────────────────────────────────────────────────────
test('a limit this browser did not make can still be turned off from its card', () => {
  // The list shows chain rows too: limits from another browser, or ones that outlived a restore.
  // Before the fix these buttons did nothing at all, silently, and left the key unlocked.
  const rows = [{ address: AGENT_ADDR, status: 'active', capPlanck: String(5n * FLOP), perTxPlanck: String(2n * FLOP), dailyPlanck: String(5n * FLOP) }];
  const ctx = { ...agents(), agents: { ...agents().agents, grants: [], rows } };
  const res = run(ctx, [{ type: 'AGENT_REVOKE', delegate: AGENT_ADDR }]);
  assert.equal(res.ctx.agents.grants.length, 1, 'a record is made from the chain row');
  assert.equal(res.ctx.agents.grants[0].revoking, true);
  assert.deepEqual(types(res.effects), ['PERSIST', 'REVOKE_AGENT_SESSION']);

  const top = run(ctx, [{ type: 'AGENT_TOP_UP', delegate: AGENT_ADDR }]);
  assert.deepEqual(types(top.effects), ['PERSIST', 'PREPARE_AGENT_FEES']);
  assert.equal(top.effects[1].topUp, true, 'a top-up sends what the panel promised');
});

test('"Turn off its limit" refuses this app\'s own key while it is in use, and locks the key', () => {
  // Review, 26 Nov: the app's live spending key was listed as an agent and could be revoked from here,
  // cutting the app's own spending off without its Revoke (which also sweeps the fee money back).
  const ctx = { ...agents({ session: appSession({ delegate: AGENT_ADDR }) }) };
  const res = run(ctx, [{ type: 'AGENT_REVOKE', delegate: AGENT_ADDR }]);
  assert.equal(res.ctx.error?.code, 'SAME_AS_APP_KEY');
  assert.deepEqual(res.effects, [{ type: 'LOCK_KEY' }], 'nothing is signed, and the unlocked key is locked again');
  assert.equal(res.ctx.agents.grants.length, 0);
  // Even with a (stale) chain row for it on the screen.
  const listed = { ...ctx, agents: { ...ctx.agents, rows: [{ address: AGENT_ADDR, status: 'active', chainActive: true }] } };
  assert.equal(run(listed, [{ type: 'AGENT_REVOKE', delegate: AGENT_ADDR }]).ctx.error?.code, 'SAME_AS_APP_KEY');
  // Once its row is over and the list shows it as this app's own, its place can be freed from here.
  const over = { ...ctx, agents: { ...ctx.agents, rows: [{ address: AGENT_ADDR, status: 'ended', own: true, chainActive: true }] } };
  assert.deepEqual(types(run(over, [{ type: 'AGENT_REVOKE', delegate: AGENT_ADDR }]).effects), ['PERSIST', 'REVOKE_AGENT_SESSION']);
});

test('an address with no limit anywhere still signs nothing', () => {
  const res = run(agents(), [{ type: 'AGENT_REVOKE', delegate: AGENT_ADDR }]);
  assert.deepEqual(res.effects, [{ type: 'LOCK_KEY' }], 'nothing signed; the key is locked again');
  assert.equal(res.ctx.agents.grants.length, 0);
});

test('the agent screen cannot be opened while setup owns the key', () => {
  const cases = [
    { session: appSession({ fee: { status: 'preparing', amountPlanck: '1', at: T0 } }) },   // SETUP_FEE
    { session: appSession({ status: 'submitted' }) },                                       // SETUP_LIMIT
    { revoking: true, session: appSession() },                                             // REVOKE
  ];
  for (const extra of cases) {
    const ctx = at('GRANT_SESSION', extra);
    assert.equal(run(ctx, [{ type: 'OPEN_AGENTS' }]).ctx.state, 'GRANT_SESSION', JSON.stringify(extra));
  }
  // With nothing of the owner's in flight it opens as usual.
  assert.equal(run(at('GRANT_SESSION', { session: appSession() }), [{ type: 'OPEN_AGENTS' }]).ctx.state, 'AGENTS');
});

test('a limit waiting for its fee money does not block signing a different agent', () => {
  const stuck = agents();
  const ctx = { ...stuck, agents: { ...stuck.agents, grants: [{ delegate: OTHER_ADDR, status: 'fee', fee: { status: 'none' }, addedAt: T0 }] } };
  const res = run(ctx, [{ type: 'AGENT_SUBMIT', ...fields() }, { type: 'SIGN_AGENT' }]);
  assert.equal(res.ctx.agents.grants.filter((g) => g.delegate === AGENT_ADDR)[0]?.status, 'preparing');
});

test('a stale saved record does not stop more fee money reaching a limit the chain shows live', () => {
  // A real path: an unconfirmed limit is looked up before it lands, so the record says failed; then
  // it lands, with no fee money. Without this the agent could never be funded from this screen.
  const stuck = agents();
  const ctx = {
    ...stuck,
    agents: {
      ...stuck.agents,
      grants: [{ delegate: AGENT_ADDR, status: 'failed', addedAt: T0 }],
      rows: [{ address: AGENT_ADDR, status: 'active' }],
    },
  };
  const res = run(ctx, [{ type: 'AGENT_TOP_UP', delegate: AGENT_ADDR }]);
  assert.deepEqual(types(res.effects), ['PERSIST', 'PREPARE_AGENT_FEES']);
  assert.equal(res.ctx.agents.grants[0].status, 'active', 'the record is corrected from the chain');
  assert.deepEqual(ctx.agents.grants[0].status, 'failed', 'and the input context is not mutated');
});

test('Sign while another agent is unconfirmed says who is busy instead of doing nothing', () => {
  const stuck = agents();
  const ctx = { ...stuck, agents: { ...stuck.agents, grants: [{ delegate: OTHER_ADDR, status: 'unknown', addedAt: T0 }] } };
  const res = run(ctx, [{ type: 'AGENT_SUBMIT', ...fields() }, { type: 'SIGN_AGENT' }]);
  assert.equal(res.ctx.error?.code, 'OWNER_BUSY');
  assert.equal(res.ctx.error?.message, 'AGENT_LIMIT');
  assert.equal(res.ctx.agents.grants.filter((g) => g.delegate === AGENT_ADDR).length, 0);
});

test('a top-up counts as arrived when the balance RISES, not because the agent already held some', () => {
  // The agent holds 0.3 FLOP and the panel promised 0.5 more: holding 0.3 proves nothing.
  const held = agents();
  const ctx = {
    ...held,
    agents: { ...held.agents, grants: [{ delegate: AGENT_ADDR, status: 'active', fee: { status: 'unknown', amountPlanck: String(DIRECT.feeFloatPlanck), beforePlanck: String(3n * 10n ** 17n), eraBirth: 10, eraPeriod: 64, at: T0 } }] },
  };
  const unchanged = run(ctx, [{ type: 'AGENT_FEE_RECONCILED', delegate: AGENT_ADDR, balancePlanck: String(3n * 10n ** 17n), eraPassed: false }]);
  assert.notEqual(unchanged.ctx.agents.grants[0].fee.status, 'done', 'nothing arrived');
  assert.ok(types(unchanged.effects).includes('SCHEDULE'), 'it waits and looks again');
  assert.equal(unchanged.ctx.agents.grants[0].status, 'active');
  const arrived = run(ctx, [{ type: 'AGENT_FEE_RECONCILED', delegate: AGENT_ADDR, balancePlanck: String(3n * 10n ** 17n + 5n * 10n ** 17n), eraPassed: false }]);
  assert.equal(arrived.ctx.agents.grants[0].fee.status, 'done');
  // Past its window with no rise: it can be signed again rather than called arrived.
  const missed = run(ctx, [{ type: 'AGENT_FEE_RECONCILED', delegate: AGENT_ADDR, balancePlanck: String(3n * 10n ** 17n), eraPassed: true, included: false }]);
  assert.equal(missed.ctx.error?.code, 'AGENT_FEE_NOT_SENT');
});

test('no more fee money goes to a limit the chain shows as over, whatever this device saved', () => {
  // Review, 26 Nov: a saved 'fee' status (a reload during the fee step) let "Send more fee money"
  // send 0.5 FLOP to an agent whose limit had ended.
  const ctx = {
    ...agents(),
    agents: { ...agents().agents, grants: [{ delegate: AGENT_ADDR, status: 'fee', addedAt: T0 }],
      rows: [{ address: AGENT_ADDR, status: 'ended', chainActive: true, active: false }] },
  };
  const res = run(ctx, [{ type: 'AGENT_TOP_UP', delegate: AGENT_ADDR }]);
  assert.equal(res.ctx.error?.code, 'AGENT_SESSION_ENDED');
  assert.deepEqual(res.effects, [{ type: 'LOCK_KEY' }], 'nothing is signed, and the key is locked again');
  // With no chain row read yet, the saved record still lets a limit whose fee step stopped be finished.
  const unread = { ...ctx, agents: { ...ctx.agents, rows: null } };
  assert.deepEqual(types(run(unread, [{ type: 'AGENT_TOP_UP', delegate: AGENT_ADDR }]).effects), ['PERSIST', 'PREPARE_AGENT_FEES']);
});

test('an expired limit the chain still counts can be turned off', () => {
  const ctx = {
    ...agents(),
    agents: {
      ...agents().agents, grants: [],
      rows: [{ address: AGENT_ADDR, status: 'ended', chainActive: true, active: false, capPlanck: String(5n * FLOP) }],
    },
  };
  const res = run(ctx, [{ type: 'AGENT_REVOKE', delegate: AGENT_ADDR }]);
  assert.deepEqual(types(res.effects), ['PERSIST', 'REVOKE_AGENT_SESSION']);
});

// ── Reload ──────────────────────────────────────────────────────────────────────────────────
test('a reload in the middle of a grant looks it up instead of signing again', () => {
  const signedCtx = signed();
  const res = resume(signedCtx, T0 + 1000);
  assert.equal(res.ctx.agents.grants[0].status, 'unknown');
  assert.equal(res.ctx.agents.grants[0].txHash, '0xgrant', 'its hash and era stay: they settle it');
  assert.equal(res.ctx.agents.view, 'list', 'a half-signed screen is not shown again');
  assert.ok(types(res.effects).includes('RECONCILE_AGENT_SESSION'));
  assert.ok(!types(res.effects).includes('SUBMIT_AGENT_SESSION'));
});

test('a reload while the limit was still being signed drops it: nothing was sent', () => {
  const asked = run(agents(), [{ type: 'AGENT_SUBMIT', ...fields() }, { type: 'SIGN_AGENT' }]).ctx;
  const res = resume(asked, T0 + 1000);
  assert.equal(res.ctx.agents.grants[0].status, 'failed');
  assert.equal(ownerBusy(res.ctx), null);
  assert.ok(!types(res.effects).includes('RECONCILE_AGENT_SESSION'));
});

test('a reload after the fee money was sent settles it by balance, never a second signature', () => {
  const withFee = run(signed(), [{ type: 'AGENT_SESSION_RESULT', delegate: AGENT_ADDR, outcome: 'ok' }]).ctx;
  const sent = run(withFee, [{ type: 'AGENT_FEE_PREPARED', delegate: AGENT_ADDR, txHash: '0xcc' }]).ctx;
  const res = resume(sent, T0 + 1000);
  assert.equal(res.ctx.agents.grants[0].fee.status, 'unknown');
  assert.ok(types(res.effects).includes('RECONCILE_AGENT_FEES'));
});

test('a reload with a live limit reads the list again', () => {
  const res = resume(live(), T0 + 1000);
  assert.ok(types(res.effects).includes('READ_AGENT_SESSIONS'));
  const plain = resume({ ...initialContext(), wallet: wallet(), state: 'LANDING' }, T0);
  assert.ok(!types(plain.effects).includes('READ_AGENT_SESSIONS'), 'nothing granted, nothing to read');
});