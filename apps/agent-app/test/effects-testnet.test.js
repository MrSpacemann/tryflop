// The effect runner on TESTNET, whose faucet takes a claim signed by the wallet's own key (the agent lane,
// SDK claimTestnetAgentFunds). config.js picks the network from `location.search` when it is first
// imported, and `node --test` runs every file in its own process, so this file sets the page address
// before importing anything of the app's. Fake adapters, real machine and real wallet keys.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

/** @type {any} */ (globalThis).location = { search: '?network=testnet' };
const { NETWORK } = await import('../src/config.js');
const { createEffectRunner } = await import('../src/effects.js');
const { initialContext, transition, startClaim } = await import('../src/machine.js');
const { ready: walletReady, newMnemonic, pairFromMnemonic } = await import('../src/wallet.js');
const { PLANCK_PER_FLOP } = await import('../src/units.js');
const { StorageError } = await import('../src/storage.js');

const FLOP = PLANCK_PER_FLOP;
const T0 = Date.UTC(2026, 10, 26, 12, 0, 0);
before(async () => { await walletReady(); });

test('this file really runs on testnet, whose faucet takes a signed claim', () => {
  assert.equal(NETWORK.name, 'testnet');
  assert.equal(NETWORK.quickGrant.signed, true);
});

/** Real machine, fake adapters, everything that happened in order. */
function harness(ctx, over = {}) {
  const log = [];
  let current = ctx;
  const flop = {
    freeBalance: async () => { log.push('freeBalance'); return 0n; },
    claimQuickGrant: async () => { log.push('anonymous claim'); return { status: 'unknown' }; },
    claimSignedGrant: async (pair) => { log.push(`signed claim by ${pair.address} (${pair.isLocked ? 'locked' : 'unlocked'})`); return { status: 'unknown', httpStatus: 200 }; },
    waitForBalance: async () => ({ arrived: true, planck: 10n * FLOP }),
    ...over.flop,
  };
  const runner = createEffectRunner({
    getCtx: () => current,
    dispatch: async (event) => {
      log.push(`event ${event.type}${event.status ? ` ${event.status}` : ''}`);
      const res = transition(current, event, T0);
      current = res.ctx;
      await runner.run(res.effects);
    },
    persist: (c) => {
      if (over.persistFailsIn === c.state) throw new StorageError('blocked');
      log.push(`persist ${c.state}`);
    },
    flop,
    connectClient: async () => ({ api: {} }),
    direct: /** @type {any} */ ({}), // no payments on testnet: nothing here may be called
    journals: { open: async () => ({}), summary: async () => ({ unresolved: 0, openChannels: 0, debitedPlanck: '0' }), wipe: async () => {} },
    registerStats: async () => {},
    store: { length: 0, key: () => null, removeItem: () => {} },
    now: () => T0,
    setTimer: () => 0,
    clearTimer: () => {},
    onFatal: (e) => log.push(`fatal ${e.name}`),
  });
  return { runner, log, get ctx() { return current; }, set ctx(c) { current = c; } };
}

const verifyHuman = (address) => ({ ...initialContext(), state: 'VERIFY_HUMAN', wallet: { address, keystore: {} }, balance: { planck: '0', at: T0 } });
/** Where FLOP that lands leads: FUNDED, or straight to GRANT_SESSION where a miner can be paid and the balance covers a
 * new limit (the shorter first run, 27 Nov 2026; every balance below is at least 9.9 FLOP, over SETUP_MIN_PLANCK). It
 * follows the miner list src/config.js has for testnet. */
const FUNDED_STATE = NETWORK.readable && NETWORK.miners.length > 0 ? 'GRANT_SESSION' : 'FUNDED';

/**
 * The claim as it runs where the faucet takes it from a web page: the machine's own claim step, then its
 * effects. Called directly, because testnet's `browserClaim` is false while its faucet refuses browsers
 * (26 Nov 2026), so QUICK_GRANT itself does nothing here (tested below); these tests keep the signed path
 * that comes back when that flag does.
 */
async function tap(h) {
  const res = startClaim(h.ctx, T0);
  h.ctx = res.ctx;
  await h.runner.run(res.effects);
  await h.runner.idle();
}

// ── While the faucet refuses browsers (26 Nov 2026): no claim ever leaves the app ───────────

test('browserClaim false: the claim button and Retry do nothing, and nothing is read, signed or sent', async () => {
  assert.equal(NETWORK.quickGrant.browserClaim, false, 'this block assumes testnet\'s faucet still refuses browsers');
  const pair = pairFromMnemonic(newMnemonic());
  for (const ctx of [verifyHuman(pair.address), { ...verifyHuman(pair.address), state: 'FAUCET_UNAVAILABLE' }]) {
    const type = ctx.state === 'VERIFY_HUMAN' ? 'QUICK_GRANT' : 'RETRY';
    const h = harness(ctx);
    h.runner.unlocked.set(pair);
    const res = transition(ctx, { type }, T0);
    assert.equal(res.ctx, ctx, `${type} changed the state`);
    assert.deepEqual(res.effects, [], `${type} asked for effects`);
    await h.runner.run(res.effects);
    await h.runner.idle();
    assert.deepEqual(h.log, [], `${type}: ${h.log.join(' | ')}`);
  }
});

test('browserClaim false: "I\'ve sent it" with no trip seen waits for usable FLOP (no guessed rise), and FLOP that lands goes on', async () => {
  const pair = pairFromMnemonic(newMnemonic());
  const start = { ...verifyHuman(pair.address), balance: { planck: String(2n * FLOP), at: T0 } };
  /** @type {bigint[]} */
  const targets = [];
  const h = harness(start, { flop: { waitForBalance: async (_api, _address, target) => { targets.push(target); return { arrived: true, planck: 12n * FLOP }; } } });
  const res = transition(start, { type: 'VERIFIED_CLAIMED' }, T0);
  assert.equal(res.ctx.state, 'WAIT_FOR_BALANCE');
  assert.equal(res.ctx.faucet.waitTarget, String(FLOP));
  assert.ok(!res.effects.some((e) => e.type === 'CLAIM_FAUCET'));
  h.ctx = res.ctx;
  await h.runner.run(res.effects);
  await h.runner.idle();
  assert.ok(!h.log.some((l) => /claim/.test(l)), h.log.join('\n'));
  assert.deepEqual(targets, [FLOP]);
  assert.equal(h.ctx.state, FUNDED_STATE);
  assert.equal(h.ctx.balance.planck, String(12n * FLOP));
});

test('the claim is signed by this wallet\'s own key, saved first, and the key is locked once the faucet answers', async () => {
  const pair = pairFromMnemonic(newMnemonic());
  const h = harness(verifyHuman(pair.address));
  h.runner.unlocked.set(pair); // what the screen does with the passphrase, just before the tap
  await tap(h);
  const iSaved = h.log.indexOf('persist CLAIM_FAUCET');
  const iClaim = h.log.indexOf(`signed claim by ${pair.address} (unlocked)`);
  assert.ok(iSaved >= 0 && h.log.indexOf('freeBalance') > iSaved && iClaim > h.log.indexOf('freeBalance'), h.log.join('\n'));
  assert.ok(!h.log.includes('anonymous claim'), 'testnet has no anonymous lane (POST /fund is a 404 there)');
  assert.equal(h.runner.unlocked.get(), null, 'the key stays unlocked after the faucet answered');
  assert.equal(pair.isLocked, true);
  assert.equal(h.ctx.state, FUNDED_STATE); // unknown → the balance arrived
});

test('no unlocked key: nothing is read or sent, the claim clock goes back, and the screen can ask again', async () => {
  const pair = pairFromMnemonic(newMnemonic());
  const h = harness(verifyHuman(pair.address));
  await tap(h);
  assert.deepEqual(h.log.filter((l) => /claim|freeBalance/.test(l)), [], h.log.join('\n'));
  assert.equal(h.ctx.state, 'FAUCET_UNAVAILABLE');
  assert.equal(h.ctx.faucet.nextClaimAt, null);
  assert.match(h.ctx.faucet.attempt.error, /nothing was sent/);
});

test('another wallet\'s key is never used to claim for this one: nothing sent, and that key is locked too', async () => {
  const mine = pairFromMnemonic(newMnemonic());
  const other = pairFromMnemonic(newMnemonic());
  const h = harness(verifyHuman(mine.address));
  h.runner.unlocked.set(other);
  await tap(h);
  assert.deepEqual(h.log.filter((l) => /claim|freeBalance/.test(l)), [], h.log.join('\n'));
  assert.equal(h.ctx.state, 'FAUCET_UNAVAILABLE');
  assert.equal(h.runner.unlocked.get(), null);
});

test('the faucet\'s own refusal → FAUCET_REFUSED with its retry time, the key locked', async () => {
  const pair = pairFromMnemonic(newMnemonic());
  const h = harness(verifyHuman(pair.address), {
    flop: { claimSignedGrant: async () => ({ status: 'refused', httpStatus: 429, reason: 'address_cooldown', retryAfterSeconds: 3600, error: 'Faucet request failed: HTTP 429 - cooldown' }) },
  });
  h.runner.unlocked.set(pair);
  await tap(h);
  assert.equal(h.ctx.state, 'FAUCET_REFUSED');
  assert.equal(h.ctx.faucet.nextClaimAt, T0 + 3600e3);
  assert.equal(h.runner.unlocked.get(), null);
});

test('a claim whose outcome is lost is never sent again: unknown → the balance decides', async () => {
  const pair = pairFromMnemonic(newMnemonic());
  let claims = 0;
  const h = harness(verifyHuman(pair.address), {
    flop: {
      claimSignedGrant: async () => { claims += 1; throw new Error('socket hang up'); },
      waitForBalance: async () => ({ arrived: false, planck: 0n }),
    },
  });
  h.runner.unlocked.set(pair);
  await tap(h);
  assert.equal(claims, 1);
  assert.equal(h.ctx.state, 'FAUCET_UNCONFIRMED');
  assert.equal(h.ctx.faucet.attempt.status, 'unknown');
  assert.equal(h.runner.unlocked.get(), null);
});

test('review of a93f498: FLOP the page already read before "I\'ve sent it" still counts (the balance before the faucet page is kept)', () => {
  const address = pairFromMnemonic(newMnemonic()).address;
  // The screen read 0, the user opens Flop's faucet page: that 0 is the "before".
  const atZero = verifyHuman(address);
  const opened = transition(atZero, { type: 'FAUCET_PAGE_OPENED' }, T0);
  assert.equal(opened.ctx.faucet.routeBaseline, '0');
  assert.deepEqual(opened.effects.map((e) => e.type), ['PERSIST']);
  // A reload after the transfer landed reads 9.997 FLOP; a second visit to the page does not raise the "before".
  const reloaded = { ...opened.ctx, balance: { planck: String(9997n * FLOP / 1000n), at: T0 + 60_000 } };
  assert.equal(transition(reloaded, { type: 'FAUCET_PAGE_OPENED' }, T0).ctx, reloaded);
  // "I've sent it" now waits for 1 FLOP over the 0, which the wallet already holds: reachable, not 10.997.
  const tapped = transition(reloaded, { type: 'VERIFIED_CLAIMED' }, T0 + 61_000);
  assert.equal(tapped.ctx.faucet.waitTarget, String(FLOP));
  // FLOP arriving ends that trip: the next one starts from a new "before".
  const funded = transition(tapped.ctx, { type: 'BALANCE_ARRIVED', address, planck: String(9997n * FLOP / 1000n) }, T0 + 62_000);
  assert.equal(funded.ctx.state, FUNDED_STATE);
  assert.equal(funded.ctx.faucet.routeBaseline, null);
  assert.equal(funded.ctx.faucet.routeBaselineAt, null);
  // No "before" kept (an unread balance, or the page never opened from here): a balance that may already hold
  // the FLOP is not raised by 1 — any usable FLOP counts (review of c8df222: a reload reading 9.997 waited for 10.997).
  assert.equal(transition({ ...verifyHuman(address), balance: null }, { type: 'FAUCET_PAGE_OPENED' }, T0).ctx.faucet.routeBaseline ?? null, null);
  const noBaseline = { ...verifyHuman(address), balance: { planck: String(9997n * FLOP / 1000n), at: T0 } };
  assert.equal(transition(noBaseline, { type: 'VERIFIED_CLAIMED' }, T0).ctx.faucet.waitTarget, String(FLOP));
  // A "before" above the current read (FLOP left meanwhile) never makes the target unreachable: the lower one counts.
  const dropped = { ...noBaseline, balance: { planck: String(2n * FLOP), at: T0 }, faucet: { ...noBaseline.faucet, routeBaseline: String(5n * FLOP), routeBaselineAt: T0 } };
  assert.equal(transition(dropped, { type: 'VERIFIED_CLAIMED' }, T0).ctx.faucet.waitTarget, String(3n * FLOP));
});

test('review of 5ef90b1: a trip ends after the faucet\'s 24 h wait or when the user goes on; opening the link keeps the screen\'s notice', () => {
  const address = pairFromMnemonic(newMnemonic()).address;
  const H = 3600e3;
  // Trip 1 at 0 FLOP; its FLOP lands unseen (the wait timed out, then "Back"): 9.95 FLOP now.
  const trip1 = transition(verifyHuman(address), { type: 'FAUCET_PAGE_OPENED' }, T0).ctx;
  assert.equal(trip1.faucet.routeBaselineAt, T0);
  const later = { ...trip1, balance: { planck: String(995n * FLOP / 100n), at: T0 + 2 * H } };
  // Within the 24 h wait, opening the page again is the same trip: the 0 is kept.
  assert.equal(transition(later, { type: 'FAUCET_PAGE_OPENED' }, T0 + 2 * H).ctx.faucet.routeBaseline, '0');
  // A day later it is a new trip: 9.95 becomes the "before", so "I've sent it" waits for 10.95, not 1.
  const nextDay = transition(later, { type: 'FAUCET_PAGE_OPENED' }, T0 + 25 * H).ctx;
  assert.equal(nextDay.faucet.routeBaseline, String(995n * FLOP / 100n));
  assert.equal(transition(nextDay, { type: 'VERIFIED_CLAIMED' }, T0 + 25 * H).ctx.faucet.waitTarget, String(1095n * FLOP / 100n));
  // A trip that ended without a new link click (a faucet tab left open, a bookmark) does not count either:
  // a day on, with no trip seen, any usable FLOP counts.
  assert.equal(transition(later, { type: 'VERIFIED_CLAIMED' }, T0 + 25 * H).ctx.faucet.waitTarget, String(FLOP));
  assert.equal(transition(later, { type: 'VERIFIED_CLAIMED' }, T0 + 2 * H).ctx.faucet.waitTarget, String(FLOP));
  // An old "before" with no balance read now is dropped (the last read decides later).
  const unread = { ...later, balance: null };
  assert.equal(transition(unread, { type: 'FAUCET_PAGE_OPENED' }, T0 + 25 * H).ctx.faucet.routeBaseline, null);
  // "Continue with my FLOP" ends the trip too.
  const used = transition({ ...trip1, balance: { planck: String(10n * FLOP), at: T0 } }, { type: 'USE_MY_FLOP' }, T0);
  assert.equal(used.ctx.state, FUNDED_STATE);
  assert.equal(used.ctx.faucet.routeBaseline, null);
  // The click keeps a notice the screen was showing (step() would clear it).
  const withNotice = { ...verifyHuman(address), notice: 'CHANNEL_REFUNDED' };
  assert.equal(transition(withNotice, { type: 'FAUCET_PAGE_OPENED' }, T0).ctx.notice, 'CHANNEL_REFUNDED');
});

// ── Reviews of 26 Nov: the Low findings ──────────────────────────────────────────────────

test('26 Nov (3): the faucet answered and the save failed: the wallet key is locked all the same', async () => {
  /** @type {Array<[string, object]>} */
  const cases = [
    ['FAUCET_REFUSED', { status: 'refused', httpStatus: 429, reason: 'address_cooldown', retryAfterSeconds: 3600 }],
    ['FAUCET_UNAVAILABLE', { status: 'unavailable', error: 'expected a Testnet faucet bound to the D10 genesis' }],
    ['WAIT_FOR_BALANCE', { status: 'unknown', httpStatus: 503, reason: 'low_balance' }],
  ];
  for (const [state, claim] of cases) {
    const pair = pairFromMnemonic(newMnemonic());
    const h = harness(verifyHuman(pair.address), { persistFailsIn: state, flop: { claimSignedGrant: async () => claim } });
    h.runner.unlocked.set(pair);
    await tap(h);
    assert.ok(h.log.includes('fatal StorageError'), `${state}: ${h.log.join(' | ')}`);
    assert.equal(h.runner.unlocked.get(), null, state);
    assert.equal(pair.isLocked, true, state);
  }
});

test('26 Nov (4): FUNDED takes "Set up spending" only where a miner can be paid (refused while testnet listed none)', () => {
  // The machine reads the miner list once, when it loads, so this follows what src/config.js lists for testnet:
  // with no miner the tap is refused (only the button was hidden before); with one it goes on, as on devnet.
  const funded = { ...verifyHuman(pairFromMnemonic(newMnemonic()).address), state: 'FUNDED', balance: { planck: String(10n * FLOP), at: T0 } };
  const r = transition(funded, { type: 'SET_UP_SPENDING' }, T0);
  if (NETWORK.miners.length === 0) {
    assert.equal(r.ctx.state, 'FUNDED');
    assert.deepEqual(r.effects, []);
  } else {
    assert.equal(r.ctx.state, 'GRANT_SESSION');
  }
  // "Back" to the faucet hub still works.
  assert.equal(transition(funded, { type: 'BACK' }, T0).ctx.state, 'VERIFY_HUMAN');
});
