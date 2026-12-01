// Giving an AI agent a spending limit: pure rules only (no network, no wallet, no browser).
// Every key and address here is made while the test runs; nothing key-shaped is typed in.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady, encodeAddress } from '@polkadot/util-crypto';
import { PLANCK_PER_FLOP } from '../src/units.js';
import { CircuitBreakerTrippedError } from '../node_modules/@flop-labs/sdk/dist/errors.js';
import { FinalizedTransactionError, TransactionUnconfirmedError } from '../node_modules/@flop-labs/sdk/dist/watch-transaction.js';
import {
  AGENT_DEFAULTS, palletName, normaliseAddress, validateAddress, parseFlop, validateLimits,
  daysLeft, agentRow, agentRows, promised, showFlop, ownerBusy, failedBy,
} from '../src/agents-core.js';
// The send rule the agent's limit, turn-off and fee money use (with the owner's own sends): main's copy.
import { sendSucceeded } from '../src/grants-core.js';

const FLOP = PLANCK_PER_FLOP;
const keyring = () => new Keyring({ type: 'sr25519', ss58Format: 42 });
const who = () => keyring().addFromSeed(globalThis.crypto.getRandomValues(new Uint8Array(32))).address;

const owner = who();
const agent = who();
const other = who();
const SESSIONS = [];
const ctx = (over = {}) => ({
  owner, ownDelegates: SESSIONS, activeAddresses: [], sessionCount: 1,
  balancePlanck: String(20n * FLOP), feeReservePlanck: 1n * FLOP, feeFloatPlanck: FLOP / 2n,
  minCapPlanck: 2n * FLOP, maxDays: 10, ...over,
});
const code = (r) => (r.ok ? 'OK' : r.code);

before(async () => { await cryptoWaitReady(); });

// ── Addresses ────────────────────────────────────────────────────────────────────────────────
test('an address is accepted in any SS58 prefix and stored as Flop\'s own (42)', () => {
  const sameKeyDifferentPrefix = encodeAddress(agent, 0);
  const normalised = normaliseAddress(sameKeyDifferentPrefix);
  assert.equal(normalised, normaliseAddress(agent));
  assert.match(normalised, /^5[1-9A-HJ-NP-Za-km-z]{47}$/);
  assert.equal(normaliseAddress(`  ${agent}  `), normaliseAddress(agent));
});

test('anything that is not an address normalises to null', () => {
  for (const bad of ['', '   ', null, undefined, 'hello', '0x1234', agent.slice(0, 40), `${agent}x`]) {
    assert.equal(normaliseAddress(bad), null, `should refuse ${JSON.stringify(bad)}`);
  }
});

test('the address form refuses the obvious mistakes, each with its own code', () => {
  assert.equal(code(validateAddress('', ctx())), 'EMPTY');
  assert.equal(code(validateAddress('not-an-address', ctx())), 'BAD_ADDRESS');
  assert.equal(code(validateAddress(owner, ctx())), 'SAME_AS_OWNER');
  const appKey = who();
  assert.equal(code(validateAddress(appKey, ctx({ ownDelegates: [appKey] }))), 'SAME_AS_APP_KEY');
  assert.equal(code(validateAddress(agent, ctx())), 'OK');
});

test('an address that already has an ACTIVE limit is refused, but an ended one is not', () => {
  assert.equal(code(validateAddress(agent, ctx({ activeAddresses: [agent] }))), 'ALREADY_HAS_LIMIT');
  assert.equal(code(validateAddress(agent, ctx({ activeAddresses: [other] }))), 'OK');
  // …and after the first grant lands, pressing the same thing again is refused by the pure check
  // alone, before any signing: that is what stops "Sign" twice becoming two sessions.
  assert.equal(code(validateAddress(agent, ctx({ activeAddresses: [agent, other] }))), 'ALREADY_HAS_LIMIT');
});

// ── Numbers ──────────────────────────────────────────────────────────────────────────────────
test('a pasted amount is a plain decimal or nothing', () => {
  assert.equal(parseFlop('5'), 5n * FLOP);
  assert.equal(parseFlop('0.5'), FLOP / 2n);
  assert.equal(parseFlop(' 2 '), 2n * FLOP);
  for (const bad of ['', ' ', '1,5', '-1', '1e3', '.5', '5.', 'abc', null]) {
    assert.equal(parseFlop(bad), null, `should refuse ${JSON.stringify(bad)}`);
  }
});

test('the defaults are accepted, and produce exactly what was typed', () => {
  const r = validateLimits(AGENT_DEFAULTS, ctx());
  assert.equal(r.ok, true);
  assert.equal(r.capPlanck, String(5n * FLOP));
  assert.equal(r.perTxPlanck, String(2n * FLOP));
  assert.equal(r.dailyPlanck, String(5n * FLOP));
  assert.equal(r.days, 7);
});

test('each rule refuses with its own code', () => {
  const at = (over) => code(validateLimits({ ...AGENT_DEFAULTS, ...over }, ctx()));
  assert.equal(at({ cap: 'abc' }), 'NOT_A_NUMBER');
  assert.equal(at({ days: 0 }), 'NOT_A_NUMBER');
  assert.equal(at({ days: 2.5 }), 'NOT_A_NUMBER');
  assert.equal(at({ cap: '0' }), 'NOT_A_NUMBER');
  assert.equal(at({ perTx: '6' }), 'PER_TX_OVER_CAP');
  assert.equal(at({ daily: '1' }), 'DAILY_UNDER_PER_TX');
  assert.equal(at({ cap: '1' }), 'PER_TX_OVER_CAP', 'a cap below one payment fails the per-payment rule first');
  assert.equal(at({ cap: '1.5', perTx: '1', daily: '1' }), 'CAP_TOO_LOW', 'below the 2 FLOP floor, which was a chain call');
  assert.equal(at({ days: 11 }), 'DAYS_OUT_OF_RANGE');
  assert.equal(code(validateLimits(AGENT_DEFAULTS, ctx({ sessionCount: 10 }))), 'TOO_MANY_SESSIONS');
  assert.equal(code(validateLimits(AGENT_DEFAULTS, ctx({ balancePlanck: null }))), 'BALANCE_UNKNOWN');
});

test('the cap must fit under the balance after the fee money and the FLOP kept back', () => {
  // 5 cap + 1 kept + 0.5 fee money = 6.5 exactly.
  assert.equal(code(validateLimits({ ...AGENT_DEFAULTS, cap: '5', perTx: '2', daily: '5' }, ctx({ balancePlanck: String(65n * FLOP / 10n) }))), 'OK');
  assert.equal(code(validateLimits({ ...AGENT_DEFAULTS, cap: '5', perTx: '2', daily: '5' }, ctx({ balancePlanck: String(65n * FLOP / 10n - 1n) }))), 'CAP_TOO_HIGH');
});

// ── The list ─────────────────────────────────────────────────────────────────────────────────
const session = (over = {}) => ({ delegate: agent, spendingCap: 5n * FLOP, perTxLimit: 2n * FLOP,
  dailyCap: 5n * FLOP, epochSpent: 0n, spent: 0n, expiresAt: 604_800, active: true,
  allowedPallets: ['ComputeChannel'], ...over });

test('days left comes from the chain\'s own block time, and is unknown rather than guessed', () => {
  assert.equal(daysLeft({ expiresAt: 604_800, bestBlock: 0, blockMs: 1000 }), 7);
  assert.equal(daysLeft({ expiresAt: 302_400, bestBlock: 0, blockMs: 1000 }), 3.5);
  assert.equal(daysLeft({ expiresAt: 100, bestBlock: 200, blockMs: 1000 }), 0);
  assert.equal(daysLeft({ expiresAt: 604_800, bestBlock: null, blockMs: 1000 }), null);
  assert.equal(daysLeft({ expiresAt: 604_800, bestBlock: 0, blockMs: null }), null);
});

test('a row shows what is left of the limit and of today, and when the agent cannot pay fees', () => {
  const r = agentRow({ session: session({ spent: 3n * FLOP, epochSpent: 2n * FLOP, epochStart: 300_000 }), feePlanck: FLOP / 100n,
    feeMinPlanck: FLOP / 20n, bestBlock: 302_400, blockMs: 1000, epochLengthBlocks: 86_400 });
  assert.equal(r.status, 'active');
  assert.equal(r.capLeftPlanck, String(2n * FLOP));
  assert.equal(r.dayLeftPlanck, String(3n * FLOP));
  assert.equal(r.daysLeft, 3.5);
  assert.equal(r.feeLow, true, '0.01 FLOP cannot pay a network fee');
  assert.equal(r.computeOnly, true);
});

test('a session past its end block reads as ended, whatever the stored flag says', () => {
  // Measured on devnet 24 Nov 09:28: at block 4,517,038 a session ending at 4,517,032 still had
  // active: true in storage. The screen must not call that live.
  const stale = agentRow({ session: session({ active: true, expiresAt: 4_517_032 }), bestBlock: 4_517_038,
    blockMs: 1000, feeMinPlanck: FLOP / 20n });
  assert.equal(stale.active, false);
  assert.equal(stale.status, 'ended');
  // With no block height read, the flag is all there is; the screen then shows no "days left".
  const unknown = agentRow({ session: session({ active: true, expiresAt: 4_517_032 }), bestBlock: null,
    blockMs: 1000, feeMinPlanck: FLOP / 20n });
  assert.equal(unknown.active, true);
  assert.equal(unknown.daysLeft, null);
});

test('"left today" is the whole daily cap once the 24 h day is over: the chain keeps the old spend until the next payment', () => {
  // Review, 26 Nov: epochSpent is NOT reset by the clock, only by the session's next payment, so taking
  // it as today's spend showed "0 FLOP left today" for a limit that may spend its whole cap now.
  const day = 86_400;
  const at = (bestBlock, over = {}) => agentRow({
    session: session({ dailyCap: 5n * FLOP, epochSpent: 4n * FLOP, epochStart: 1_000, ...over }),
    feeMinPlanck: FLOP / 20n, bestBlock, blockMs: 1000, epochLengthBlocks: day,
  }).dayLeftPlanck;
  assert.equal(at(1_000 + day - 1), String(1n * FLOP), 'inside the day: the cap less what that day spent');
  assert.equal(at(1_000 + day), String(5n * FLOP), 'the day is over: the whole cap');
  assert.equal(at(1_000 + day + 10), String(5n * FLOP));
  assert.equal(at(5_000, { epochStart: 0 }), String(5n * FLOP), 'never paid: no day has started');
  // The epoch length is the chain's own constant; without it, a fresh day (the chain enforces the cap).
  const noLength = agentRow({ session: session({ dailyCap: 5n * FLOP, epochSpent: 4n * FLOP, epochStart: 1_000 }),
    feeMinPlanck: FLOP / 20n, bestBlock: 1_010, blockMs: 1000 });
  assert.equal(noLength.dayLeftPlanck, String(5n * FLOP));
  // …and agentRows carries the length through to each row.
  const rows = agentRows({ sessions: [session({ dailyCap: 5n * FLOP, epochSpent: 4n * FLOP, epochStart: 1_000 })], grants: [],
    feeMinPlanck: FLOP / 20n, bestBlock: 1_010, blockMs: 1000, epochLengthBlocks: day });
  assert.equal(rows[0].dayLeftPlanck, String(1n * FLOP));
});

test('a spent-up limit reads as nothing left, never as a negative', () => {
  const r = agentRow({ session: session({ spent: 5n * FLOP, epochSpent: 9n * FLOP, epochStart: 1_000 }), feeMinPlanck: FLOP / 20n,
    bestBlock: 1_010, epochLengthBlocks: 86_400 });
  assert.equal(r.capLeftPlanck, '0');
  assert.equal(r.dayLeftPlanck, '0');
});

test('an unconfirmed send shows as pending and is never mistaken for a live limit', () => {
  const r = agentRow({ session: null, stored: { delegate: agent, status: 'unknown', addedAt: 5 },
    feeMinPlanck: FLOP / 20n });
  assert.equal(r.status, 'pending');
  assert.equal(r.pending, 'limit');
  assert.equal(r.active, false);

  const feePending = agentRow({ session: session(), stored: { delegate: agent, status: 'fee', addedAt: 5 },
    feeMinPlanck: FLOP / 20n });
  assert.equal(feePending.status, 'pending');
  assert.equal(feePending.pending, 'fee');
});

test('the list keeps a session this screen never made, and never hides it', () => {
  const rows = agentRows({ sessions: [session()], grants: [], ownAddresses: [], feeMinPlanck: FLOP / 20n });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].grantedHere, false);
  assert.equal(rows[0].status, 'active');
});

test('this app\'s own key is shown only while the chain still counts it, and labelled as ours', () => {
  const appKey = who();
  // Still counted (the chain's flag is set): shown, flagged, so its place can be freed.
  const counting = agentRows({
    sessions: [session({ delegate: appKey }), session({ delegate: agent })],
    grants: [], ownAddresses: [appKey], feeMinPlanck: FLOP / 20n,
  });
  assert.equal(counting.length, 2, 'both are listed');
  assert.equal(counting.filter((r) => r.own).length, 1, 'exactly one is flagged as ours');
  assert.equal(counting.find((r) => r.address === normaliseAddress(appKey))?.own, true);
  // No longer counted by the chain: not a place to free, so not listed at all.
  const gone = agentRows({
    sessions: [session({ delegate: appKey, active: false }), session({ delegate: agent })],
    grants: [], ownAddresses: [appKey], feeMinPlanck: FLOP / 20n,
  });
  assert.deepEqual(gone.map((r) => r.address), [normaliseAddress(agent)]);
});

test('this app\'s key in use is never listed; once its row is over it is, as ours', () => {
  const appKey = who();
  const live = agentRows({
    sessions: [session({ delegate: appKey, expiresAt: 2_000 }), session({ delegate: agent, expiresAt: 2_000 })],
    grants: [], ownAddresses: [appKey], currentKey: appKey, feeMinPlanck: FLOP / 20n, bestBlock: 1_000, blockMs: 1000,
  });
  assert.deepEqual(live.map((r) => r.address), [normaliseAddress(agent)], 'the key the app spends with is not an agent');
  // No block height read: the row cannot be shown to be over, so it stays hidden.
  const unknownBlock = agentRows({
    sessions: [session({ delegate: appKey, expiresAt: 2_000 })],
    grants: [], ownAddresses: [appKey], currentKey: appKey, feeMinPlanck: FLOP / 20n, bestBlock: null, blockMs: 1000,
  });
  assert.equal(unknownBlock.length, 0);
  // Past its end block, the chain still counts it: listed as ours so that place can be freed.
  const over = agentRows({
    sessions: [session({ delegate: appKey, expiresAt: 900 })],
    grants: [], ownAddresses: [appKey], currentKey: appKey, feeMinPlanck: FLOP / 20n, bestBlock: 1_000, blockMs: 1000,
  });
  assert.deepEqual(over.map((r) => [r.address, r.own]), [[normaliseAddress(appKey), true]]);
});

test('one agent appears once, even when the chain and the local record both know it', () => {
  const rows = agentRows({
    sessions: [session()],
    grants: [{ delegate: agent, status: 'active', addedAt: 7, capPlanck: String(5n * FLOP) }],
    feeMinPlanck: FLOP / 20n,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].grantedHere, true);
  // The chain's numbers win over what was typed.
  assert.equal(rows[0].capPlanck, String(5n * FLOP));
});

test('a grant whose session the chain no longer has reads as ended', () => {
  const rows = agentRows({ sessions: [], grants: [{ delegate: agent, status: 'active', addedAt: 1 }], feeMinPlanck: FLOP / 20n });
  assert.equal(rows[0].status, 'ended');
  assert.equal(rows[0].active, false);
});

test('the list is live limits first, then ones still being written, then ended ones', () => {
  const ended = who();
  const rows = agentRows({
    sessions: [session()],
    grants: [
      { delegate: ended, status: 'active', addedAt: 9 },
      { delegate: other, status: 'submitted', addedAt: 8 },
    ],
    feeMinPlanck: FLOP / 20n,
  });
  assert.deepEqual(rows.map((r) => r.status), ['active', 'pending', 'ended']);
});

test('an expired limit still counted by the chain says so, so it can still be turned off', () => {
  const r = agentRow({ session: session({ active: true, expiresAt: 4_517_032 }), bestBlock: 4_517_038, blockMs: 1000, feeMinPlanck: FLOP / 20n });
  assert.equal(r.status, 'ended');
  assert.equal(r.chainActive, true, 'the chain still holds the record');
  // A revoked one is gone from the chain's count and needs no button.
  const gone = agentRow({ session: session({ active: false }), bestBlock: 4_517_038, blockMs: 1000, feeMinPlanck: FLOP / 20n });
  assert.equal(gone.chainActive, false);
});

test('the chain\'s "over" wins over a saved fee step, but not over a limit still being written', () => {
  // Review, 26 Nov: a reload during the fee step left status 'fee' saved, and an EXPIRED limit then
  // read "waiting for its fee money" with "Send more fee money".
  const expired = agentRow({ session: session({ expiresAt: 1_000 }), stored: { delegate: agent, status: 'fee', addedAt: 1 },
    feePlanck: 0n, feeMinPlanck: FLOP / 20n, bestBlock: 5_000, blockMs: 1000 });
  assert.equal(expired.status, 'ended');
  assert.equal(expired.pending, null);
  const revoked = agentRow({ session: session({ active: false }), stored: { delegate: agent, status: 'fee', addedAt: 1 },
    feeMinPlanck: FLOP / 20n, bestBlock: 5_000, blockMs: 1000 });
  assert.equal(revoked.status, 'ended');
  // A live limit still waiting for its fee money stays "waiting".
  const live = agentRow({ session: session(), stored: { delegate: agent, status: 'fee', addedAt: 1 }, feeMinPlanck: FLOP / 20n, bestBlock: 5_000, blockMs: 1000 });
  assert.equal(live.pending, 'fee');
  // A new limit still being written for an address whose OLD row is over: that row is not its answer.
  const rewrite = agentRow({ session: session({ active: false }), stored: { delegate: agent, status: 'unknown', addedAt: 1 },
    feeMinPlanck: FLOP / 20n, bestBlock: 5_000, blockMs: 1000 });
  assert.equal(rewrite.status, 'pending');
  assert.equal(rewrite.pending, 'limit');
});

test('a card can show that its limit is being turned off', () => {
  const r = agentRow({ session: session(), stored: { delegate: agent, status: 'active', revoking: true }, feeMinPlanck: FLOP / 20n });
  assert.equal(r.revoking, true);
});

test('a limit the chain refused, and never had, is not listed as one that ended', () => {
  const rows = agentRows({
    sessions: [], feeMinPlanck: FLOP / 20n,
    grants: [{ delegate: agent, status: 'failed', addedAt: 2 }, { delegate: other, status: 'active', addedAt: 1 }],
  });
  assert.deepEqual(rows.map((r) => r.address), [normaliseAddress(other)]);
});

test('the allowed-pallet list arrives as hex bytes and is decoded, or "AI answers only" is never true', () => {
  // The exact bytes devnet returned on 24 Nov (`0x436f6d707574654368616e6e656c` = "ComputeChannel").
  assert.equal(palletName('0x436f6d707574654368616e6e656c'), 'ComputeChannel');
  assert.equal(palletName('ComputeChannel'), 'ComputeChannel', 'plain text is left alone');
  assert.equal(palletName('0x'), '');
  assert.equal(palletName(''), '');
  assert.equal(palletName(undefined), '');
  // …and a real row decoded this way is seen as compute-only.
  const r = agentRow({ session: session({ allowedPallets: [palletName('0x436f6d707574654368616e6e656c')] }), feeMinPlanck: FLOP / 20n });
  assert.equal(r.computeOnly, true);
  // The old behaviour, kept as the failing case: raw hex is NOT compute-only text.
  assert.equal(agentRow({ session: session({ allowedPallets: ['0x436f6d707574654368616e6e656c'] }), feeMinPlanck: FLOP / 20n }).computeOnly, false);
});

test('what the wallet has promised counts live caps and the fee money actually sent', () => {
  const rows = agentRows({
    sessions: [session({ spent: 1n * FLOP })],
    grants: [],
    fees: { [normaliseAddress(agent)]: FLOP / 2n },
    feeMinPlanck: FLOP / 20n,
  });
  const p = promised({ rows, appCapPlanck: String(3n * FLOP), appFeeSent: true, feeFloatPlanck: FLOP / 2n });
  assert.equal(p.capsPlanck, String(4n * FLOP + 3n * FLOP), '4 left on the agent, plus the app\'s own 3');
  assert.equal(p.feesPlanck, String(FLOP), '0.5 to the agent, 0.5 to this app');
});

test('amounts on the screen carry their unit and never overstate what is there', () => {
  assert.equal(showFlop(5n * FLOP), '5 FLOP');
  assert.equal(showFlop(FLOP / 2n), '0.5 FLOP');
  assert.equal(showFlop(1n), '<0.0001 FLOP');
});

// ── One owner signature at a time ────────────────────────────────────────────────────────────
test('the wallet may sign when nothing of the owner\'s is in flight', () => {
  assert.equal(ownerBusy({}), null);
  assert.equal(ownerBusy({ session: { status: 'active', fee: { status: 'done' } }, agents: { grants: [] } }), null);
  assert.equal(ownerBusy({ agents: { grants: [{ delegate: agent, status: 'active' }] } }), null);
});

test('each in-flight owner transaction blocks the key, and says which one it is', () => {
  assert.equal(ownerBusy({ session: { status: 'active', fee: { status: 'preparing' } } }), 'SETUP_FEE');
  assert.equal(ownerBusy({ session: { status: 'active', fee: { status: 'unknown' } } }), 'SETUP_FEE');
  assert.equal(ownerBusy({ session: { status: 'submitted' } }), 'SETUP_LIMIT');
  assert.equal(ownerBusy({ session: { status: 'unknown' } }), 'SETUP_LIMIT');
  assert.equal(ownerBusy({ revoking: true }), 'REVOKE');
  assert.equal(ownerBusy({ agents: { grants: [{ delegate: agent, status: 'submitted' }] } }), 'AGENT_LIMIT');
  assert.equal(ownerBusy({ agents: { grants: [{ delegate: agent, status: 'unknown' }] } }), 'AGENT_LIMIT');
  assert.equal(ownerBusy({ agents: { grants: [{ delegate: agent, status: 'fee', fee: { status: 'sent' } }] } }), 'AGENT_FEE');
  assert.equal(ownerBusy({ agents: { grants: [{ delegate: agent, status: 'active', fee: { status: 'preparing' } }] } }), 'AGENT_FEE');
  assert.equal(ownerBusy({ agents: { grants: [{ delegate: agent, status: 'active', revoking: true }] } }), 'AGENT_REVOKE');
});

test('a grant whose fee money was never even signed does not hold the wallet', () => {
  // status 'fee' with nothing in flight: the limit landed and the page closed before the fee step.
  // Blocking the wallet here would be a deadlock nobody could clear.
  assert.equal(ownerBusy({ agents: { grants: [{ delegate: agent, status: 'fee' }] } }), null);
  assert.equal(ownerBusy({ agents: { grants: [{ delegate: agent, status: 'fee', fee: { status: 'none' } }] } }), null);
  assert.equal(ownerBusy({ agents: { grants: [{ delegate: agent, status: 'fee', fee: { status: 'sent' } }] } }), 'AGENT_FEE');
});

test('a limit being signed holds the key; one whose era is over no longer does (it can never land)', () => {
  assert.equal(ownerBusy({ agents: { grants: [{ delegate: agent, status: 'preparing' }] } }), 'AGENT_LIMIT');
  assert.equal(ownerBusy({ agents: { grants: [{ delegate: agent, status: 'unknown', eraOver: true }] } }), null);
  assert.equal(ownerBusy({ agents: { grants: [{ delegate: agent, status: 'fee', fee: { status: 'unknown', eraOver: true } }] } }), null);
  assert.equal(ownerBusy({ agents: { grants: [{ delegate: agent, status: 'fee', fee: { status: 'unknown' } }] } }), 'AGENT_FEE');
});

test('a finished agent transaction never keeps the key busy', () => {
  for (const status of ['active', 'failed', 'ended', 'off']) {
    assert.equal(ownerBusy({ agents: { grants: [{ delegate: agent, status, fee: { status: 'done' } }] } }), null, status);
  }
});
test('a send counts as done only when its own events show success', () => {
  // Review, 26 Nov: the SDK's watcher resolves at finality even when @polkadot/api could not fetch that
  // block's events (internalError, no events), so a createSession that FAILED came back as sent and
  // got 0.5 FLOP of fee money. The submitter hands back the events it mapped: { txHash, events }.
  const ok = { section: 'system', method: 'ExtrinsicSuccess', data: {} };
  assert.equal(sendSucceeded({ txHash: '0x1', events: [{ section: 'flopSessionKeys', method: 'SessionCreated', data: {} }, ok] }), true);
  assert.equal(sendSucceeded({ txHash: '0x1', events: [] }), false, 'no events read: unknown, not done');
  assert.equal(sendSucceeded({ txHash: '0x1' }), false);
  assert.equal(sendSucceeded(undefined), false);
  assert.equal(sendSucceeded({ events: [{ section: 'balances', method: 'Transfer', data: {} }] }), false);
  assert.equal(sendSucceeded({ events: [{ section: 'system', method: 'ExtrinsicFailed', data: {} }] }), false);
});

test('a send that failed is told apart only when it is known: the chain refused it, the network turned it away, or it never left', () => {
  // The SDK's own error classes (only these two dist files are loaded: no network, no signing).
  const err = (message, code) => Object.assign(new Error(message), code ? { code } : {});
  const hash = (c) => `0x${c.repeat(64)}`;
  // In a finalized block and failed, or in a block and failed (@polkadot/api's decoded module error).
  assert.equal(failedBy(new FinalizedTransactionError('flopSessionKeys.SessionNotFound: no such session', hash('a'), hash('b'), 'x', hash('c'))), 'chain');
  assert.equal(failedBy(err('flopSessionKeys.SessionNotFound: no such session')), 'chain');
  assert.equal(failedBy(err('Tx failed: {"other":null}')), 'chain');
  // The node's pool turned it away: in no block at all.
  assert.equal(failedBy(new TransactionUnconfirmedError(hash('a'), 'SubmissionError', new Error('1010: Invalid Transaction: Inability to pay some fees'))), 'node');
  assert.equal(failedBy(err('1010: Invalid Transaction: Inability to pay some fees')), 'node');
  // Known to stop before sending: the SDK's own "pallet/method not found" (callTx), and ours.
  assert.equal(failedBy(err('session keys revoke session pallet not found')), 'before');
  assert.equal(failedBy(err('session keys revoke session method not found')), 'before');
  assert.equal(failedBy(err('this chain has no flopSessionKeys.revokeSession, so nothing was signed')), 'before');
  // Anything else is NOT "nothing was sent": review, 26 Nov (round 4). The SDK throws its circuit-breaker
  // error only AFTER the call was included; an unknown error waits for the chain like any unknown.
  assert.equal(failedBy(new CircuitBreakerTrippedError(hash('a'))), 'unknown');
  assert.equal(failedBy(err('something nobody wrote down')), 'unknown');
  // An SDK error of its own kind that happens to read like a module error is not the watcher's.
  assert.equal(failedBy(Object.assign(new Error('flopSessionKeys.SessionNotFound: x'), { name: 'SomeSdkError', code: 'SOME_CODE' })), 'unknown');
  assert.equal(failedBy(undefined), 'unknown');
});
