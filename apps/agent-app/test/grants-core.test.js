// Pure rules for what the owner's wallet sends and signs: when a send counts as done, how the signed
// testnet faucet claim is signed, and what its answer means. Real sr25519 keys, no network.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { stringToU8a } from '@polkadot/util';
import { sr25519Verify } from '@polkadot/util-crypto';
import { claimSigner, sendSucceeded, settleSend, signedClaimOutcome } from '../src/grants-core.js';
import { ready as walletReady, newMnemonic, pairFromMnemonic } from '../src/wallet.js';

before(async () => { await walletReady(); });

test('sendSucceeded: only system.ExtrinsicSuccess among the send\'s own events counts as done', () => {
  const ok = { section: 'system', method: 'ExtrinsicSuccess', data: {} };
  assert.equal(sendSucceeded({ txHash: '0x1', events: [{ section: 'balances', method: 'Transfer', data: {} }, ok] }), true);
  // @polkadot/api resolves with `internalError` and no events when it cannot read the block's events, and
  // the SDK's watcher then resolves too: a call that failed would look sent.
  assert.equal(sendSucceeded({ txHash: '0x1', events: [] }), false, 'no events read: unknown, not done');
  assert.equal(sendSucceeded({ txHash: '0x1' }), false);
  assert.equal(sendSucceeded(undefined), false);
  assert.equal(sendSucceeded({ events: [{ section: 'balances', method: 'Transfer', data: {} }] }), false);
  assert.equal(sendSucceeded({ events: [{ section: 'system', method: 'ExtrinsicFailed', data: {} }] }), false);
});

test('the signed claim: the wallet key signs the faucet\'s text wrapped as <Bytes>…</Bytes>, never the bare text', async () => {
  const pair = pairFromMnemonic(newMnemonic());
  const text = `flop-faucet-agent/v1|0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800|${pair.address}|1764158400000`;
  // The SDK hands the text over as bytes (TestnetAgentClaimConfig.sign: (message: Uint8Array) => …).
  const signature = await claimSigner(pair)(stringToU8a(text));
  // Built by hand, not with the helper the app uses: the faucet checks exactly these bytes (26 Nov 2026:
  // a signature over them got past its 401 claim_signature_invalid).
  assert.equal(sr25519Verify(stringToU8a(`<Bytes>${text}</Bytes>`), signature, pair.publicKey), true);
  assert.equal(sr25519Verify(stringToU8a(text), signature, pair.publicKey), false, 'a bare signature could be a valid transaction');
});

test('the signed claim\'s answer: "refused" only when the faucet itself said no; nothing sent is "unavailable"; anything else is "unknown"', () => {
  const at = '2026-11-26T11:21:00.000Z';
  // The faucet answered with a 4xx: it refused (the SDK's outcome "refused" with the HTTP status).
  assert.deepEqual(signedClaimOutcome({ success: false, outcome: 'refused', status: 429, reason: 'address_cooldown', retryAfterSeconds: 3600, error: 'HTTP 429', timestamp: at, nonce: '1' }),
    { status: 'refused', httpStatus: 429, reason: 'address_cooldown', retryAfterSeconds: 3600, error: 'HTTP 429' });
  // The SDK refused before posting (its /chain check, the nonce, the signature): no HTTP status, nothing sent.
  assert.deepEqual(signedClaimOutcome({ success: false, outcome: 'refused', error: 'Error: expected a Testnet faucet bound to the D10 genesis', timestamp: at, nonce: '1' }),
    { status: 'unavailable', error: 'Error: expected a Testnet faucet bound to the D10 genesis' });
  // A 503 (the faucet at its floor, 26 Nov): the SDK says "unknown", and so does the app: settled by the balance.
  assert.deepEqual(signedClaimOutcome({ success: false, outcome: 'unknown', status: 503, reason: 'low_balance', retryAfterSeconds: 600, timestamp: at, nonce: '1' }),
    { status: 'unknown', httpStatus: 503, reason: 'low_balance', retryAfterSeconds: 600 });
  // "accepted" cannot prove a grant: unknown, the balance decides. So can no outcome at all.
  assert.deepEqual(signedClaimOutcome({ success: true, outcome: 'accepted', status: 200, txHash: '0xab', timestamp: at, nonce: '1' }),
    { status: 'unknown', httpStatus: 200, txHash: '0xab' });
  assert.equal(signedClaimOutcome({ success: false, outcome: 'unavailable', timestamp: at, nonce: '1' }).status, 'unknown');
  assert.equal(signedClaimOutcome({ success: false, timestamp: at, nonce: '1' }).status, 'unknown');
  // A zero retry time is kept (it says "now"); an absent one is left out.
  assert.equal(signedClaimOutcome({ success: false, outcome: 'refused', status: 400, retryAfterSeconds: 0, timestamp: at, nonce: '1' }).retryAfterSeconds, 0);
});

test('settleSend: an included send is done only with ExtrinsicSuccess; a throw goes to the caller\'s failure rule', async () => {
  const ok = { section: 'system', method: 'ExtrinsicSuccess', data: {} };
  const failure = (error) => ({ outcome: 'failed', message: error.message });
  assert.deepEqual(await settleSend(async () => ({ txHash: '0xa', events: [ok] }), failure, 'balances.transferAll'), { outcome: 'ok', txHash: '0xa' });
  const unread = /** @type {any} */ (await settleSend(async () => ({ txHash: '0xb', events: [] }), failure, 'balances.transferAll'));
  assert.equal(unread.outcome, 'unknown', 'events not read: never "ok"');
  assert.equal(unread.txHash, '0xb');
  assert.match(unread.message, /^balances\.transferAll was sent, but its success is not confirmed yet/);
  assert.deepEqual(await settleSend(async () => { throw new Error('1010: Invalid Transaction'); }, failure, 'x'), { outcome: 'failed', message: '1010: Invalid Transaction' });
});
