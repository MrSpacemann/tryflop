// The Node-side testnet claim of `drive.mjs live testnet --claim-from-node` (e2e/node-claim.mjs), against a
// stand-in faucet, chain and clock: what it does with each faucet answer decides whether a run keeps the day's only
// grant (one per internet address per 24 h), so every answer seen live on 26–28 Nov 2026 is played here.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { u8aWrapBytes, hexToU8a } from '@polkadot/util';
import { sr25519Verify } from '@polkadot/util-crypto';
import { nodeSignedClaimUntilGranted, FAUCET_FULL, QUEUED_WATCH_MS, FULL_REFUSAL_WATCH_MS } from '../e2e/node-claim.mjs';
import { ready as walletReady, newMnemonic, pairFromMnemonic } from '../src/wallet.js';

const FLOP = 10n ** 18n;
const NET = { name: 'testnet', faucet: 'https://faucet.example', genesis: '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800' };
const MIN = 60_000;
before(async () => { await walletReady(); });

const reply = (status, body, headers = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const BUSY = () => reply(503, { success: false, error: 'The faucet has more grants queued than it can send within this request\'s wait; nothing was reserved. Retry later', reason: 'faucet_busy', action: 'retry_later' });
const PENDING = () => reply(503, { success: false, error: 'Grant queued while signing is held; retry the original request later', reason: 'grant_pending' });
const IP_COOLDOWN = () => reply(429, { success: false, error: 'This IP funded recently; retry in 1310 min', reason: 'ip_cooldown', action: 'retry_later', retryAfterSeconds: 78589 }, { 'retry-after': '78589' });
const ACCEPTED = () => reply(200, { success: true, queued: true });

/**
 * A faucet that answers /limits from `limits` (one status per look, the last repeated) and each claim from
 * `claims` (one function per send, the last repeated); a chain whose balance becomes `grant` at `landsAt` ms.
 * `hold`: how long the faucet holds each claim before answering (26 Nov 2026: up to 120 s).
 * @param {{ limits?: string[], claims?: Array<() => Response|Promise<Response>>, grant?: bigint, landsAt?: number, chain?: () => Response, readFails?: boolean, hold?: number }} o
 */
function rig(o = {}) {
  let t = 1_795_800_000_000;
  const start = t;
  const limits = o.limits ?? ['open'];
  const claims = o.claims ?? [ACCEPTED];
  /** @type {string[]} */ const bodies = [];
  /** @type {number[]} */ const sentAt = [];
  /** @type {string[]} */ const lines = [];
  let looks = 0;
  const io = {
    now: () => t,
    sleep: async (ms) => { t += ms; },
    log: (...a) => { lines.push(a.join(' ')); },
    fetch: async (url, init = {}) => {
      const path = new URL(url).pathname;
      if (path === '/chain') return o.chain ? o.chain() : reply(200, { network: 'testnet', genesisHash: NET.genesis });
      if (path === '/limits') return reply(200, { faucet: { status: limits[Math.min(looks++, limits.length - 1)] } });
      if (path === '/v1/testnet/agent-claims' && init.method === 'POST') {
        bodies.push(String(init.body));
        sentAt.push(t - start);
        t += o.hold ?? 0;
        return claims[Math.min(bodies.length - 1, claims.length - 1)]();
      }
      throw new Error(`unexpected ${url}`);
    },
    // Like waitFreeOnChain: back as soon as the balance shows the grant, else after `ms` with the last read.
    waitFree: async (_address, ms) => {
      // A claim that never ends would hang the suite on this clock: fail it instead (review N1).
      if (t - start > 48 * 3600_000) throw new Error('the claim was still running after 48 hours of faucet time');
      if (o.readFails) { t += ms; return null; }
      const landsAt = o.landsAt === undefined ? Infinity : start + o.landsAt;
      if (t + ms >= landsAt) { t = Math.max(t, landsAt); return o.grant ?? 10n * FLOP; }
      t += ms;
      return 0n;
    },
    freeRetrying: async () => { if (o.readFails) throw new Error('refused'); return 0n; },
  };
  return { io, bodies, sentAt, lines, elapsed: () => t - start };
}

const pair = () => pairFromMnemonic(newMnemonic());

test('an open faucet that accepts: one claim, correctly signed, and the grant is read from the chain', async () => {
  const p = pair();
  const r = rig({ landsAt: 3 * MIN });
  assert.equal(await nodeSignedClaimUntilGranted(NET, p, 60 * MIN, r.io), 10n * FLOP);
  assert.equal(r.bodies.length, 1);
  const { address, nonce, signature } = JSON.parse(r.bodies[0]);
  assert.equal(address, p.address);
  const text = ['flop-faucet-agent/v1', NET.genesis, p.address, nonce].join('|');
  assert.ok(sr25519Verify(u8aWrapBytes(new TextEncoder().encode(text)), hexToU8a(signature), p.publicKey), 'the faucet would refuse this signature');
});

test('nothing is signed or sent while /limits says the cap is spent; the claim goes once it says open', async () => {
  const r = rig({ limits: ['daily_cap_reached', 'daily_cap_reached', 'open'], landsAt: 0 });
  assert.equal(await nodeSignedClaimUntilGranted(NET, pair(), 60 * MIN, r.io), 10n * FLOP);
  assert.equal(r.bodies.length, 1);
  assert.ok(r.elapsed() >= 2 * MIN, 'it sent before the faucet opened');
  assert.equal(r.lines.filter((l) => /says daily_cap_reached/.test(l)).length, 1, 'the same status is said once, not every minute');
});

test('review R2: /limits says open only a minute past the deadline: the claim still goes, once', async () => {
  const closed = Array.from({ length: 60 }, () => 'daily_cap_reached');
  const r = rig({ limits: [...closed, 'open'], claims: [ACCEPTED], landsAt: 63 * MIN });
  assert.equal(await nodeSignedClaimUntilGranted(NET, pair(), 60 * MIN, r.io), 10n * FLOP);
  assert.equal(r.bodies.length, 1, 'a claim signed after "open" must be sent');
});

test('a faucet that never opens before the deadline: no claim sent (-2n), so the run is not judged', async () => {
  const r = rig({ limits: ['daily_cap_reached'] });
  assert.equal(await nodeSignedClaimUntilGranted(NET, pair(), 30 * MIN, r.io), -2n);
  assert.equal(r.bodies.length, 0);
});

test('faucet_busy reserved nothing: the SAME body goes again until it is accepted', async () => {
  const r = rig({ claims: [BUSY, BUSY, ACCEPTED], landsAt: 5 * MIN });
  assert.equal(await nodeSignedClaimUntilGranted(NET, pair(), 60 * MIN, r.io), 10n * FLOP);
  assert.deepEqual(r.sentAt, [0, MIN, 2 * MIN], 'a busy faucet is asked again each minute (no Retry-After given)');
  assert.equal(new Set(r.bodies).size, 1, 'a re-send must repeat the address, nonce and signature, never a new claim');
});

test('28 Nov: faucet_busy, then another client on this internet address takes the day\'s grant: a 15-minute look at the chain, then -3n', async () => {
  const r = rig({ claims: [BUSY, IP_COOLDOWN] });
  assert.equal(await nodeSignedClaimUntilGranted(NET, pair(), 180 * MIN, r.io), -3n);
  assert.equal(r.bodies.length, 2);
  assert.ok(r.elapsed() >= MIN + FULL_REFUSAL_WATCH_MS, 'a "no room" answer was trusted without a look at the chain');
  assert.ok(r.elapsed() < MIN + FULL_REFUSAL_WATCH_MS + 5 * MIN, `it held the run open for ${r.elapsed() / MIN} minutes for a grant that cannot come`);
});

test('...and if one of those "no room" sends was queued after all, the 15-minute look finds the grant', async () => {
  const r = rig({ claims: [BUSY, IP_COOLDOWN], landsAt: 9 * MIN });
  assert.equal(await nodeSignedClaimUntilGranted(NET, pair(), 180 * MIN, r.io), 10n * FLOP);
});

test('review H1: the faucet opens near the deadline and queues the claim (held 120 s): the grant is watched past the deadline', async () => {
  // /limits closed for 57 minutes, then open; the faucet holds the claim 120 s and answers grant_pending at 59; the
  // grant lands at 75. A run that stopped at its 60 minutes would strand it (the words die with the process).
  const closed = Array.from({ length: 58 }, () => 'daily_cap_reached');
  const r = rig({ limits: [...closed, 'open'], claims: [PENDING], hold: 2 * MIN, landsAt: 75 * MIN });
  assert.equal(await nodeSignedClaimUntilGranted(NET, pair(), 60 * MIN, r.io), 10n * FLOP);
});

test('review H1: 54 minutes of faucet_busy, then grant_pending: watched until the grant lands', async () => {
  const busy = Array.from({ length: 6 }, () => () => reply(503, { reason: 'faucet_busy' }, { 'retry-after': '540' }));
  const r = rig({ claims: [...busy, PENDING], landsAt: 75 * MIN });
  assert.equal(await nodeSignedClaimUntilGranted(NET, pair(), 60 * MIN, r.io), 10n * FLOP);
});

test('a queued grant that never lands is watched QUEUED_WATCH_MS after the send that may have queued it, then 0n', async () => {
  const r = rig({ claims: [ACCEPTED] });
  assert.equal(await nodeSignedClaimUntilGranted(NET, pair(), 10 * MIN, r.io), 0n);
  assert.ok(r.elapsed() >= QUEUED_WATCH_MS, `it stopped watching after ${r.elapsed() / MIN} minutes`);
  assert.ok(r.lines.some((l) => /may have queued the grant/.test(l)), 'the log must say a grant may be on its way');
});

test('review N1: a faucet answering 503 low_balance for ever: sends stop at the limit, the watch ends 3 h after the first send', async () => {
  const low = () => reply(503, { success: false, error: 'faucet balance is below its floor; retry after it is refilled', reason: 'low_balance' });
  const r = rig({ claims: [low] });
  assert.equal(await nodeSignedClaimUntilGranted(NET, pair(), 60 * MIN, r.io), 0n);
  assert.ok(r.sentAt.every((at) => at < 60 * MIN), `a send went out after the limit: ${r.sentAt.at(-1) / MIN} min`);
  assert.ok(r.elapsed() <= QUEUED_WATCH_MS + MIN, `the watch ran ${r.elapsed() / MIN} minutes, past 3 h after the first send`);
  assert.ok(r.elapsed() >= QUEUED_WATCH_MS, 'a grant the first 503 may have queued was not watched for 3 h');
});

test('review N1: connections refused for ever: the same bounds', async () => {
  const refused = async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
  const r = rig({ claims: [refused] });
  assert.equal(await nodeSignedClaimUntilGranted(NET, pair(), 60 * MIN, r.io), 0n);
  assert.ok(r.sentAt.every((at) => at < 60 * MIN));
  assert.ok(r.elapsed() <= QUEUED_WATCH_MS + MIN, `the watch ran ${r.elapsed() / MIN} minutes`);
});

test('a Retry-After of 1 second holds the next send back 30 seconds', async () => {
  const fast = () => reply(503, { reason: 'faucet_busy' }, { 'retry-after': '1' });
  const r = rig({ claims: [fast, ACCEPTED], landsAt: 2 * MIN });
  await nodeSignedClaimUntilGranted(NET, pair(), 60 * MIN, r.io);
  assert.deepEqual(r.sentAt, [0, 30_000]);
});

test('a first-answer cooldown is "not judged" (-3n); a refused signature is the run\'s own fault (-1n)', async () => {
  assert.equal(await nodeSignedClaimUntilGranted(NET, pair(), 60 * MIN, rig({ claims: [IP_COOLDOWN] }).io), -3n);
  const bad = () => reply(401, { success: false, error: 'claim signature invalid', reason: 'claim_signature_invalid' });
  assert.equal(await nodeSignedClaimUntilGranted(NET, pair(), 60 * MIN, rig({ claims: [bad] }).io), -1n);
});

test('26 Nov: a queued grant (503 grant_pending), then 429 because of it: no more sends, the chain is watched until it lands', async () => {
  const r = rig({ claims: [PENDING, IP_COOLDOWN], landsAt: 13 * MIN });
  assert.equal(await nodeSignedClaimUntilGranted(NET, pair(), 60 * MIN, r.io), 10n * FLOP);
  assert.equal(r.bodies.length, 2, 'it kept sending after the faucet refused');
});

test('a queued grant that never lands: 0n (not judged) once the watch ends, with no third send', async () => {
  const r = rig({ claims: [PENDING, IP_COOLDOWN] });
  assert.equal(await nodeSignedClaimUntilGranted(NET, pair(), 30 * MIN, r.io), 0n);
  assert.equal(r.bodies.length, 2);
});

test('an answer lost in transit may have queued the grant: the same body again, and a 429 after it never ends the wait', async () => {
  let n = 0;
  const lost = async () => { n += 1; throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } }); };
  const r = rig({ claims: [lost, IP_COOLDOWN], landsAt: 20 * MIN });
  assert.equal(await nodeSignedClaimUntilGranted(NET, pair(), 60 * MIN, r.io), 10n * FLOP);
  assert.equal(n, 1);
  assert.equal(new Set(r.bodies).size, 1);
});

test('a spent cap answered as a refusal (429 daily_cap_reached) is not about this client: asked again, not ended', async () => {
  assert.ok(FAUCET_FULL.has('daily_cap_reached') && FAUCET_FULL.has('faucet_busy'));
  const full = () => reply(429, { success: false, error: 'daily cap reached', reason: 'daily_cap_reached' }, { 'retry-after': '120' });
  const r = rig({ claims: [full, ACCEPTED], landsAt: 4 * MIN });
  assert.equal(await nodeSignedClaimUntilGranted(NET, pair(), 60 * MIN, r.io), 10n * FLOP);
  assert.equal(r.bodies.length, 2);
});

test('a Retry-After past 5 minutes holds the next send back at most 5 minutes', async () => {
  const slow = () => reply(503, { reason: 'faucet_busy' }, { 'retry-after': '86400' });
  const r = rig({ claims: [slow, ACCEPTED], landsAt: 6 * MIN });
  assert.equal(await nodeSignedClaimUntilGranted(NET, pair(), 60 * MIN, r.io), 10n * FLOP);
  assert.deepEqual(r.sentAt, [0, 5 * MIN], 'the second send must come 5 minutes after the first');
});

test('the faucet\'s /chain: unreadable → nothing sent (-2n); another network → stop before signing', async () => {
  assert.equal(await nodeSignedClaimUntilGranted(NET, pair(), 60 * MIN, rig({ chain: () => reply(502, 'bad gateway') }).io), -2n);
  const other = rig({ chain: () => reply(200, { network: 'devnet', genesisHash: '0x00' }) });
  await assert.rejects(nodeSignedClaimUntilGranted(NET, pair(), 60 * MIN, other.io), /not testnet/);
  assert.equal(other.bodies.length, 0);
});

test('a chain that cannot be read at the deadline is unknown (null), never "no grant"', async () => {
  const r = rig({ claims: [PENDING, IP_COOLDOWN], readFails: true });
  assert.equal(await nodeSignedClaimUntilGranted(NET, pair(), 20 * MIN, r.io), null);
});
