// tryflop's claim for its own wallet (SPEC.md "tryflop daily", CLAIM): the claim diagram's decision, claim and wait,
// and NOTHING after it: the wallet that claims is the wallet that pays, so no transfer is ever prepared or sent.
// Stand-ins for the chain and the faucet; a real claim.json in a temporary folder; sleeps pass at once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLAIM, decidedClaim, nextClaimAt, runClaimFlow } from '../src/claim.js';

const FLOP = 10n ** 18n;
const T0 = Date.UTC(2026, 10, 27, 18, 31, 0);
const WALLET = '5TheAgentsOwnWallet';
const testnet = { name: 'testnet', faucet: 'https://faucet.flop.network', quickGrant: { flop: 10, signed: true } };

async function run(o = /** @type {any} */ ({})) {
  const dir = mkdtempSync(join(tmpdir(), 'tryflop-claim-'));
  const recordFile = join(dir, 'claim.json');
  if (o.record) writeFileSync(recordFile, JSON.stringify({ version: 1, ...o.record }), { mode: 0o600 });
  let now = o.start ?? T0;
  const seen = { claims: 0, transfers: 0, locks: 0, lines: [], results: [] };
  const chain = {
    async freeBalance(address) { assert.equal(address, WALLET); return (o.balance ?? (() => 0n))(now); },
    async finalizedNumber() { return 10_000n; },
    async findExtrinsic() { return null; },
    async transferFee() { seen.transfers += 1; return 0n; },
    async prepareTransfer() { seen.transfers += 1; throw new Error('the wallet route never prepares a transfer'); },
    async lock() { seen.locks += 1; return async () => {}; },
  };
  const faucet = {
    async ready() { return o.ready ?? { open: true, status: 'open' }; },
    async claim() { seen.claims += 1; return o.faucet ?? { status: 'unknown', httpStatus: 200 }; },
  };
  const code = await runClaimFlow({
    network: testnet, keyAddress: WALLET, owner: WALLET, recordFile, chain, faucet, yes: false, own: true,
    clock: { now: () => now, sleep: async (ms) => { now += ms; } },
    confirm: async () => { throw new Error('the wallet route never asks to send anything'); },
    say: (line) => { seen.lines.push(line); },
    onResult: (result) => { seen.results.push(result); },
  });
  return { code, ...seen, text: seen.lines.join('\n'), record: existsSync(recordFile) ? JSON.parse(readFileSync(recordFile, 'utf8')) : null };
}

test('a grant lands: exit 0, outcome granted_now, and no transfer is ever prepared, asked about or locked for', async () => {
  const r = await run({ balance: (now) => (now >= T0 + 120_000 ? 10n * FLOP : 0n) });
  assert.equal(r.code, 0);
  assert.equal(r.claims, 1);
  assert.deepEqual(r.results.map((x) => x.outcome), ['granted_now']);
  assert.equal(r.record.claim.status, 'granted');
  assert.equal(r.transfers, 0);
  assert.equal(r.locks, 0);
  assert.match(r.text, /this wallet/);
  assert.doesNotMatch(r.text, /spending limit|send .* to your wallet/i);
});

test('the faucet refuses (ip_cooldown): exit 1, outcome refused with the reason code, retry time recorded, nothing else', async () => {
  const r = await run({ faucet: { status: 'refused', httpStatus: 429, reason: 'ip_cooldown', retryAfterSeconds: 3600 } });
  assert.equal(r.code, 1);
  assert.deepEqual(r.results.map((x) => [x.outcome, x.claim?.reason]), [['refused', 'ip_cooldown']]);
  assert.equal(r.record.claim.retryAt, T0 + 3_600_000);
  assert.equal(r.transfers, 0);
});

test('a refusal whose retry time is still ahead is never re-sent (refused_earlier); a grant under 24 h old is granted_earlier', async () => {
  const refused = await run({ record: { claim: { status: 'refused', at: T0 - 60_000, nonce: '1', beforePlanck: '0', reason: 'rollover_requires_spend', retryAt: T0 + 3_600_000 } } });
  assert.equal(refused.claims, 0);
  assert.deepEqual(refused.results.map((x) => [x.outcome, x.claim?.reason]), [['refused_earlier', 'rollover_requires_spend']]);
  const granted = await run({ record: { claim: { status: 'granted', at: T0 - 3_600_000, nonce: '1', beforePlanck: '0', grantedPlanck: String(10n * FLOP), grantedAt: T0 - 3_000_000 } } });
  assert.equal(granted.code, 0);
  assert.equal(granted.claims, 0);
  assert.deepEqual(granted.results.map((x) => x.outcome), ['granted_earlier']);
});

test('an unclear claim that never shows on chain: held, then not_arrived after the wait; it is never sent again', async () => {
  const r = await run({ faucet: { status: 'unknown', httpStatus: 503 } });
  assert.equal(r.code, 1);
  assert.equal(r.claims, 1);
  assert.deepEqual(r.results.map((x) => x.outcome), ['not_arrived']);
  const again = await run({ record: { claim: { ...r.record.claim, at: T0 } }, start: T0 + CLAIM.grantWaitMs + 60_000, balance: () => 10n * FLOP });
  assert.equal(again.claims, 0, 'the held claim is judged from the balance, never re-sent');
  assert.deepEqual(again.results.map((x) => x.outcome), ['granted_now']);
});

test('a faucet whose /limits does not say open: not_sent, nothing recorded as sent', async () => {
  const r = await run({ ready: { open: false, status: 'open, but at its balance floor (it refuses grants until refilled)' } });
  assert.equal(r.claims, 0);
  assert.deepEqual(r.results.map((x) => x.outcome), ['not_sent']);
  assert.equal(r.record, null, 'nothing was recorded: nothing left');
});

test('the wallet route refuses an owner other than the wallet itself (it never pays for someone else)', async () => {
  await assert.rejects(runClaimFlow(/** @type {any} */ ({ network: testnet, keyAddress: WALLET, owner: '5Someone', own: true })), /owner must be the wallet/);
});

test('503 faucet_busy ("nothing was reserved", 27 Nov 2026 18:31 UTC): refused with a 30-minute retry, never held for a day', async () => {
  const answer = { status: 'unknown', httpStatus: 503, reason: 'faucet_busy', error: 'Faucet request failed: HTTP 503 - The faucet has more grants queued than it can send within this request\'s wait; nothing was reserved. Retry later' };
  const r = await run({ faucet: answer });
  assert.equal(r.code, 1);
  assert.deepEqual(r.results.map((x) => [x.outcome, x.claim?.reason]), [['refused', 'faucet_busy']]);
  assert.equal(r.record.claim.status, 'refused');
  assert.equal(r.record.claim.retryAt, T0 + 30 * 60_000);
  assert.match(r.text, /nothing was reserved/);
  // A record written BEFORE this rule ("unknown", faucet_busy) is read as that refusal: 31 minutes later a new claim goes.
  const old = { claim: { status: 'unknown', at: T0, nonce: '1', beforePlanck: '0', httpStatus: 503, reason: 'faucet_busy' } };
  const tooSoon = await run({ record: old, start: T0 + 10 * 60_000 });
  assert.equal(tooSoon.claims, 0);
  assert.deepEqual(tooSoon.results.map((x) => x.outcome), ['refused_earlier']);
  const later = await run({ record: old, start: T0 + 31 * 60_000, balance: (now) => (now > T0 + 33 * 60_000 ? 10n * FLOP : 0n) });
  assert.equal(later.claims, 1);
  assert.deepEqual(later.results.map((x) => x.outcome), ['granted_now']);
});

test('503 grant_pending (26 Nov: "Grant queued while signing is held", it landed 13 min later) stays unknown and is never re-sent', async () => {
  const r = await run({ faucet: { status: 'unknown', httpStatus: 503, reason: 'grant_pending' } });
  assert.deepEqual(r.results.map((x) => x.outcome), ['not_arrived']);
  assert.equal(r.record.claim.status, 'unknown');
});

test('proof run, 28 Nov 03:45 UTC: an old faucet_busy record is read the same way wherever the next claim time is worked out', () => {
  // The live record (27 Nov 18:31 UTC, "unknown", faucet_busy): the decision asked the faucet again at 03:45, while the
  // daily run saved "next claim at 18:31 UTC" (+24 h) from the raw record.
  const old = { status: 'unknown', at: T0, nonce: '1', beforePlanck: '0', httpStatus: 503, reason: 'faucet_busy' };
  assert.deepEqual(decidedClaim(old), { ...old, status: 'refused', retryAt: T0 + 30 * 60_000 });
  // Every other record is left as it is (grant_pending stays unknown: never re-sent).
  const pending = { status: 'unknown', at: T0, nonce: '2', beforePlanck: '0', httpStatus: 503, reason: 'grant_pending' };
  assert.equal(decidedClaim(pending), pending);
  assert.equal(decidedClaim(undefined), undefined);
});

test('nextClaimAt: the one formula the daily run saves (a refusal\'s retry, at once when never sent, else 24 h), with old faucet_busy records read as refusals', () => {
  const base = { at: T0, nonce: '1', beforePlanck: '0' };
  assert.equal(nextClaimAt(undefined), undefined);
  assert.equal(nextClaimAt({ ...base, status: 'refused', retryAt: T0 + 5 * 3_600_000, reason: 'ip_cooldown' }), T0 + 5 * 3_600_000);
  assert.equal(nextClaimAt({ ...base, status: 'unavailable' }), T0);
  assert.equal(nextClaimAt({ ...base, status: 'granted' }), T0 + CLAIM.windowMs);
  assert.equal(nextClaimAt({ ...base, status: 'unknown', reason: 'grant_pending' }), T0 + CLAIM.windowMs, 'a claim that may have landed: never re-sent, 24 h');
  assert.equal(nextClaimAt({ ...base, status: 'unknown', reason: 'faucet_busy' }), T0 + 30 * 60_000, 'the live record of 27 Nov 18:31 UTC: 30 min, not 24 h');
  assert.equal(nextClaimAt({ ...base, status: 'sending' }), T0 + CLAIM.windowMs, 'recorded before sending, outcome not known: 24 h');
  assert.equal(nextClaimAt({ ...base, status: 'refused', reason: 'other' }), undefined, 'a refusal without a retry time: no time to wait for');
});
