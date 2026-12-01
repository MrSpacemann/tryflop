// The agent screen's words: every code it can show has plain-English text, and no text promises
// something the chain does not enforce. The screens themselves are checked in a real browser
// (e2e/agents.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentErrorText, agentScreen } from '../src/ui-agents.js';
import { initialContext } from '../src/machine.js';

const T0 = Date.UTC(2026, 10, 24, 9, 0, 0);
const AGENT = 'agent-address-for-the-screen';
/** A stand-in for ui.js's drawing kit: collects every id and every piece of text the screen draws. */
function render(ctx, view = { drafts: {}, busy: [] }, busy = (_type) => false) {
  const ids = [];
  const texts = [];
  const h = (tag, props, ...kids) => {
    if (props?.id) ids.push(props.id);
    for (const k of kids.flat(Infinity)) if (typeof k === 'string') texts.push(k);
    return { tag, props, kids };
  };
  agentScreen(ctx, view, {
    h, input: (id) => h('input', { id }), field: (...a) => h('label', {}, ...a), button: (t, _f, p = {}) => h('button', p, t),
    act: () => {}, draft: () => '', clearSecrets: () => {}, app: { dispatch: () => {}, unlockFor: () => {}, now: () => T0 },
    busy, render: () => {},
  });
  return { ids, texts, all: texts.join(' | ') };
}
const onScreen = (agents) => ({ ...initialContext(), state: 'AGENTS', wallet: { address: 'owner', keystore: {} }, agents: { ...initialContext().agents, ...agents } });

const CODES = [
  'EMPTY', 'BAD_ADDRESS', 'SAME_AS_OWNER', 'SAME_AS_APP_KEY', 'ALREADY_HAS_LIMIT', 'NOT_A_NUMBER',
  'PER_TX_OVER_CAP', 'DAILY_UNDER_PER_TX', 'CAP_TOO_LOW', 'CAP_TOO_HIGH', 'DAYS_OUT_OF_RANGE',
  'TOO_MANY_SESSIONS', 'BALANCE_UNKNOWN', 'AGENT_LIMIT_FAILED', 'AGENT_LIMIT_UNCONFIRMED',
  'AGENT_SESSION_ENDED', 'AGENT_NOT_FOUND', 'SESSION_ROTATION_LIMITED', 'AGENT_FEE_FAILED',
  'AGENT_FEE_UNCONFIRMED', 'AGENT_FEE_NOT_SENT', 'AGENT_REVOKE_FAILED', 'AGENT_REVOKE_UNCONFIRMED',
  'AGENT_REVOKE_NOT_SENT', 'AGENT_REVOKE_NOT_CONFIRMED', 'AGENT_REVOKE_NOT_CHECKED', 'AGENT_REVOKE_LOCKED', 'AGENT_REVOKE_OFFLINE',
  'AGENT_REVOKE_NOT_SIGNED', 'AGENT_REVOKE_NOT_ACCEPTED', 'AGENT_STALE_HEAD', 'AGENT_NO_LIMIT', 'OWNER_BUSY',
];

test('every code the agent screen can show has its own sentence', () => {
  for (const code of CODES) {
    const text = agentErrorText({ code });
    assert.ok(text && text.length > 10, code);
    assert.ok(!/undefined|null|NaN/.test(text), `${code}: ${text}`);
    assert.notEqual(text, 'Something went wrong.', `${code} has no copy of its own`);
  }
});

test('a message the chain wrote is never shown raw on its own', () => {
  // Codes carry the app's words; an unknown code falls back to whatever the caller passed.
  assert.equal(agentErrorText({ code: 'NOT_A_CODE', message: 'its own words' }), 'its own words');
  assert.equal(agentErrorText(null), null);
});

test('no sentence promises that the fee money comes back by itself', () => {
  // Only the agent can send its float back; the copy says so where it matters.
  assert.match(agentErrorText({ code: 'AGENT_FEE_FAILED' }), /limit is on/i);
  assert.match(agentErrorText({ code: 'AGENT_REVOKE_FAILED' }), /still on/i);
});

test('a refusal that sent nothing says so, and the hourly cap is named in plain words', () => {
  assert.match(agentErrorText({ code: 'AGENT_LIMIT_FAILED' }), /nothing was sent/i);
  assert.match(agentErrorText({ code: 'SESSION_ROTATION_LIMITED' }), /3 new limits per wallet per hour/i);
  assert.match(agentErrorText({ code: 'AGENT_LIMIT_UNCONFIRMED' }), /not confirmed|nothing is sent twice/i);
});

test('the caps shown are the app\'s own constants, not typed-in numbers', () => {
  const text = agentErrorText({ code: 'CAP_TOO_LOW' });
  assert.match(text, /2 FLOP/, 'the chain floor comes from DIRECT.maxChannelPlanck');
  const high = agentErrorText({ code: 'CAP_TOO_HIGH' });
  assert.match(high, /0\.5 FLOP/, 'the fee money comes from DIRECT.feeFloatPlanck');
});
test('once nothing checks any more, the screen says "not confirmed", never "checking"', () => {
  // Review, 26 Nov: after the era is over the checks end; a screen still saying "checking" would lie.
  const grant = { delegate: AGENT, status: 'unknown', eraOver: true, txHash: '0x1', eraBirth: 1, eraPeriod: 64 };
  const signing = render(onScreen({ view: 'signing', draft: { delegate: AGENT, capPlanck: '1', perTxPlanck: '1', dailyPlanck: '1', days: 7 }, grants: [grant] }));
  assert.doesNotMatch(signing.all, /checking/i);
  assert.match(signing.all, /not confirmed/i);
  const row = { address: AGENT, status: 'pending', pending: 'limit', active: false, chainActive: false, own: false };
  const list = render(onScreen({ view: 'list', grants: [grant], rows: [row] }));
  assert.doesNotMatch(list.all, /Waiting for Flop/);
  assert.match(list.all, /not confirmed/i);
  // The fee money, the same way.
  const feeGrant = { delegate: AGENT, status: 'fee', fee: { status: 'unknown', eraOver: true, amountPlanck: '1', at: T0 } };
  const feeSigning = render(onScreen({ view: 'signing', draft: { delegate: AGENT, capPlanck: '1', perTxPlanck: '1', dailyPlanck: '1', days: 7 }, grants: [feeGrant] }));
  assert.doesNotMatch(feeSigning.all, /checking/i);
  const feeList = render(onScreen({ view: 'list', grants: [feeGrant], rows: [{ ...row, pending: 'fee' }] }));
  assert.doesNotMatch(feeList.all, /waiting for its fee money/);
  assert.match(feeList.all, /not confirmed/i);
});

test('the confirm screen shows exactly what is signed, every decimal', () => {
  // Review, 26 Nov: amounts were rounded to 4 decimals while up to 18 are signed, so "5.00009" read
  // as "5 FLOP in total".
  const F = 10n ** 18n;
  const draft = { delegate: AGENT, capPlanck: String(5n * F + 9n * 10n ** 13n), perTxPlanck: String(2n * F + 9n * 10n ** 13n), dailyPlanck: String(5n * F + 1n), days: 7 };
  const screen = render(onScreen({ view: 'confirm', draft }));
  const spend = screen.texts.find((t) => /in total/.test(t)) ?? '';
  assert.match(spend, /^5\.00009 FLOP in total, at most 2\.00009 FLOP per payment and 5\.000000000000000001 FLOP every 24 hours$/, spend);
});

test('"Back to the list" is offered on the signing screen only while nothing is being sent', () => {
  // Review, 26 Nov: it showed while the limit itself was waiting for finality (SEND_AGENT_SESSION).
  const ctx = onScreen({ view: 'signing', draft: { delegate: AGENT, capPlanck: '1', perTxPlanck: '1', dailyPlanck: '1', days: 7 },
    grants: [{ delegate: AGENT, status: 'submitted', txHash: '0x1', eraBirth: 1, eraPeriod: 64 }] });
  for (const effect of ['SUBMIT_AGENT_SESSION', 'SEND_AGENT_SESSION', 'RECONCILE_AGENT_SESSION', 'PREPARE_AGENT_FEES', 'SEND_AGENT_FEES', 'RECONCILE_AGENT_FEES']) {
    assert.ok(!render(ctx, undefined, (t) => t === effect).ids.includes('agent-cancel'), effect);
  }
  assert.ok(render(ctx).ids.includes('agent-cancel'), 'nothing in flight: the way back is there');
});

test('a stale finalized head reads as the clock or the network, never as the chain refusing', () => {
  const text = agentErrorText({ code: 'AGENT_STALE_HEAD', message: 'Refusing to sign a spend' });
  assert.match(text, /clock/);
  assert.match(text, /nothing was signed/i);
  assert.doesNotMatch(text, /refused|Refusing/i);
});

test('an agent\'s card says its last turn-off did not work, until it is being turned off again', () => {
  const row = { address: AGENT, status: 'active', pending: null, active: true, chainActive: true, own: false, capPlanck: '1', capLeftPlanck: '1', dayLeftPlanck: '1' };
  const note = agentErrorText({ code: 'AGENT_REVOKE_NOT_SENT' });
  const shown = render(onScreen({ view: 'list', rows: [row], grants: [{ delegate: AGENT, status: 'active', revokeNote: 'AGENT_REVOKE_NOT_SENT' }] }));
  assert.ok(shown.texts.includes(note), shown.all);
  const turning = render(onScreen({ view: 'list', rows: [row], grants: [{ delegate: AGENT, status: 'active', revoking: true, revokeNote: 'AGENT_REVOKE_NOT_SENT' }] }));
  assert.ok(!turning.texts.includes(note));
  // It landed after all (the chain no longer counts the row): the card never says "still on" beside "Over".
  const landedLate = render(onScreen({ view: 'list', rows: [{ ...row, status: 'ended', active: false, chainActive: false }],
    grants: [{ delegate: AGENT, status: 'active', revokeNote: 'AGENT_REVOKE_NOT_SENT' }] }));
  assert.ok(!landedLate.texts.includes(note), landedLate.all);
});

test('only a refusal the chain gave says the chain refused; the others say nothing was sent, and why', () => {
  assert.match(agentErrorText({ code: 'AGENT_REVOKE_FAILED' }), /chain refused/);
  for (const [code, why] of /** @type {Array<[string, RegExp]>} */ ([['AGENT_REVOKE_LOCKED', /wallet locked/i], ['AGENT_REVOKE_OFFLINE', /could not be reached/i], ['AGENT_REVOKE_NOT_SIGNED', /could not prepare/i]])) {
    const text = agentErrorText({ code });
    assert.match(text, /nothing was sent/i, code);
    assert.match(text, why, code);
    assert.match(text, /still on/, code);
    assert.doesNotMatch(text, /refused/i, code);
  }
  const away = agentErrorText({ code: 'AGENT_REVOKE_NOT_ACCEPTED' });
  assert.match(away, /before it reached the chain/);
  assert.match(away, /still on/);
  assert.doesNotMatch(away, /chain refused/);
});
