// Devnet probe (24 Nov 2026), run once to settle one fact before the "give an AI agent a limit"
// screen is written: after an agent's session is REVOKED, or has EXPIRED, can the owner grant a
// session to the SAME delegate address again? Flop's chain has `flopSessionKeys.SessionAlreadyExists`
// ("Session already exists for this owner-delegate pair"), and an expired row stays in storage, so a
// bare `getSession` is not enough to tell. If a re-grant is refused, the screen may never offer
// "turn it off, then give it a new limit" and the copy must send the user to a fresh connector key.
//
//   node e2e/probe-regrant.mjs            (revoke, expiry, then the same address again)
//   node e2e/probe-regrant.mjs expiry     (the expiry half only: 2 creates, under the hourly cap)
//   node e2e/probe-regrant.mjs revoke-expired   (does revoke_session accept an EXPIRED session?)
//
// Throwaway wallets, made in memory from the OS random source, funded from the devnet faucet, and
// thrown away when it exits: no key is written anywhere, and no seed is printed. It uses
// @polkadot/api only, never @flop-labs/sdk: the repo's rule is that the SDK runs only inside a
// browser tab, and this question is about the chain's behaviour, which the pallet answers directly.
import { ApiPromise, WsProvider } from '@polkadot/api';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { NETWORK } from '../src/config.js';

const FLOP = 10n ** 18n;
const PALLET = ['flopSessionKeys', 'FlopSessionKeys', 'sessionKeys', 'SessionKeys'];
const out = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const planckToFlop = (p) => `${(Number(p) / 1e18).toLocaleString('en', { maximumFractionDigits: 4 })} FLOP`;

const keyring = () => new Keyring({ type: 'sr25519', ss58Format: 42 });
const section = (api) => {
  for (const name of PALLET) if (api.tx[name]) return name;
  throw new Error(`session-keys pallet not found (tried ${PALLET.join(', ')})`);
};
const bytes = (s) => [...new TextEncoder().encode(s)];

/** Read one session, in the shape the SDK's getSession returns (sdks decode: snake_case, else camelCase). */
async function readSession(api, pallet, owner, delegate) {
  const raw = await api.query[pallet].sessions(owner, delegate);
  if (!raw || raw.isNone) return null;
  const d = raw.unwrap().toJSON();
  return {
    active: d.active,
    expiresAt: d.expires_at ?? d.expiresAt,
    spent: String(d.spent),
    spendingCap: String(d.spending_cap ?? d.spendingCap),
    perTxLimit: String(d.per_tx_limit ?? d.perTxLimit),
    dailyCap: String(d.daily_cap ?? d.dailyCap),
    epochSpent: String(d.epoch_spent ?? d.epochSpent),
    allowedPallets: (d.allowed_pallets ?? d.allowedPallets ?? []).map((b) => Buffer.from(b).toString('utf8')),
  };
}

/** Sign and send one extrinsic; resolve on inclusion, with the chain's own error when it fails. */
function send(api, tx, pair) {
  return new Promise((resolve, reject) => {
    let unsub = null;
    const timer = setTimeout(() => { try { unsub?.(); } catch { /* gone */ } reject(new Error('no block in 120 s')); }, 120_000);
    tx.signAndSend(pair, ({ status, dispatchError, txHash }) => {
      if (dispatchError) {
        clearTimeout(timer);
        let detail = dispatchError.toString();
        if (dispatchError.isModule) {
          const { section: s, name } = api.registry.findMetaError(dispatchError.asModule);
          detail = `${s}.${name}`;
        }
        try { unsub?.(); } catch { /* gone */ }
        resolve({ ok: false, txHash: txHash.toHex(), error: detail });
        return;
      }
      if (status.isInBlock || status.isFinalized) {
        clearTimeout(timer);
        try { unsub?.(); } catch { /* gone */ }
        resolve({ ok: true, txHash: txHash.toHex(), at: status.isFinalized ? status.asFinalized.toHuman() : status.asInBlock.toHuman() });
      }
    }).then((u) => { unsub = u; }).catch((e) => { clearTimeout(timer); reject(e); });
  });
}

/** Wait until the chain's best block is past `block`, polling. */
async function waitPast(api, block, ms = 240_000) {
  if (!Number.isFinite(block)) throw new Error(`cannot wait for a block that is not a number (${block}): the session was not read correctly`);
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const best = Number((await api.derive.chain.bestNumber()).toString());
    if (best > block) return best;
    await new Promise((r) => setTimeout(r, 6_000));
  }
  throw new Error(`block ${block} never passed (last best ${await api.derive.chain.bestNumber()})`);
}

/** One faucet grant, as the SDK asks for it: POST {faucet}/fund. */
async function faucet(address) {
  const res = await fetch(`${NETWORK.faucet}/fund`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ address }), signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`faucet HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function main() {
  await cryptoWaitReady();
  const report = { startedAt: new Date().toISOString(), network: NETWORK.name, steps: [] };
  const step = (name, data) => { report.steps.push({ name, ...data }); out(name, JSON.stringify(data)); };

  const provider = new WsProvider(NETWORK.rpc, 2_500);
  const api = await ApiPromise.create({ provider, noInitWarn: true, throwOnConnect: true });
  try {
    if (api.genesisHash.toHex() !== NETWORK.genesis) throw new Error(`genesis mismatch: ${api.genesisHash.toHex()}`);
    const pallet = section(api);
    const blockMs = Number(api.consts.babe.expectedBlockTime.toString());
    const maxBlocks = Number(api.consts.flopSessionKeys.maxSessionDuration.toString());
    const sevenDays = Math.min(Math.floor((7 * 86_400_000) / blockMs), maxBlocks);
    step('chain', { pallet, blockMs, maxSessionDurationBlocks: maxBlocks, sevenDaysBlocks: sevenDays });

    const owner = keyring().addFromSeed(globalThis.crypto.getRandomValues(new Uint8Array(32)));
    const agentA = keyring().addFromSeed(globalThis.crypto.getRandomValues(new Uint8Array(32)));
    const agentB = keyring().addFromSeed(globalThis.crypto.getRandomValues(new Uint8Array(32)));
    step('wallets (throwaway, in memory; no seeds printed)', { owner: owner.address, agentA: agentA.address, agentB: agentB.address });

    // ── Fund the owner ─────────────────────────────────────────────────────────────────────
    let grant;
    try { grant = await faucet(owner.address); } catch (error) { step('faucet', { ok: false, error: String(error) }); throw error; }
    step('faucet', { ok: true, amount: grant.amount, txHash: grant.txHash });
    // The devnet faucet queues requests and clears them in order; at 24 Nov it held ~700, so this
    // waits up to 15 minutes rather than the app's own 90 s.
    let balance = 0n;
    for (let i = 0; i < 300; i += 1) {
      const acc = /** @type {any} */ (await api.query.system.account(owner.address));
      balance = BigInt(acc.data.free.toString());
      if (balance >= 5n * FLOP) break;
      if (i % 20 === 0) out('waiting for the faucet grant…', { planck: String(balance) });
      await new Promise((r) => setTimeout(r, 3_000));
    }
    step('owner balance', { planck: String(balance), flop: planckToFlop(balance) });
    if (balance < 3n * FLOP) throw new Error(`faucet grant did not arrive (balance ${planckToFlop(balance)})`);

    const create = (delegate, durationBlocks) => api.tx[pallet].createSession(
      delegate, 5n * FLOP, 2n * FLOP, 5n * FLOP, durationBlocks, [bytes('ComputeChannel')]);

    // `node e2e/probe-regrant.mjs expiry` runs only the expiry half. Needed because the chain also
    // limits how many new sessions ONE owner may create per hour (`maxSessionRotationsPerHour` 3),
    // which the full run hits by its fourth create. A two-create run isolates the expiry question.
    const mode = process.argv[2] ?? 'all';

    // ── A. revoked, then the same address again ───────────────────────────────────────────
    // Skipped for the two one-question modes: their answer must not depend on the hourly cap of 3
    // creates, which running A first would use up (review of 87248be, 24 Nov).
    if (mode === 'all') {
      const created = await send(api, create(agentA.address, sevenDays), owner);
      step('A1 create (agent A)', created);
      step('A1 session on chain', { session: await readSession(api, pallet, owner.address, agentA.address) });

      const revoked = await send(api, api.tx[pallet].revokeSession(agentA.address), owner);
      step('A2 revoke (agent A)', revoked);
      const afterRevoke = await readSession(api, pallet, owner.address, agentA.address);
      step('A2 session after revoke', { session: afterRevoke });

      const again = await send(api, create(agentA.address, sevenDays), owner);
      step('A3 create again, same address (REVOKED case)', again);
      step('A3 session on chain', { session: await readSession(api, pallet, owner.address, agentA.address) });
      report.answer = report.answer ?? {};
      report.answer.regrantAfterRevoke = again.ok ? 'allowed' : `refused: ${again.error}`;
      report.answer.sessionAfterRevoke = afterRevoke === null ? 'row removed (getSession returns null)' : 'row kept (active: false)';
    }

    // ── C. can an EXPIRED session be revoked? (the chain's cap of 10 counts expired rows too, so
    //       without this the only way past nine of them would be an unturnable button)
    if (mode === 'revoke-expired') {
      const short = await send(api, create(agentA.address, 20), owner);
      step('C1 create (20 blocks)', short);
      const opened = await readSession(api, pallet, owner.address, agentA.address);
      step('C1 session on chain', { session: opened });
      if (opened) {
        const best = await waitPast(api, opened.expiresAt);
        const stale = await readSession(api, pallet, owner.address, agentA.address);
        step('C2 expired', { bestBlock: best, session: stale });
        const revoked = await send(api, api.tx[pallet].revokeSession(agentA.address), owner);
        step('C3 revoke an EXPIRED session', revoked);
        step('C3 session after', { session: await readSession(api, pallet, owner.address, agentA.address) });
        report.answer = { ...(report.answer ?? {}), revokeAfterExpiry: revoked.ok ? 'accepted' : `refused: ${revoked.error}` };
        out('ANSWER', JSON.stringify(report.answer));
      }
      console.log(JSON.stringify(report, null, 1));
      return;
    }

    // ── B. expired, then the same address again ───────────────────────────────────────────
    const shortBlocks = 30;
    const short = await send(api, create(agentB.address, shortBlocks), owner);
    step('B1 create (agent B, 30 blocks)', short);
    const opened = await readSession(api, pallet, owner.address, agentB.address);
    step('B1 session on chain', { session: opened });
    if (opened) {
      const best = await waitPast(api, opened.expiresAt);
      step('B2 expired', { bestBlock: best, expiresAt: opened.expiresAt, session: await readSession(api, pallet, owner.address, agentB.address) });
      const againExpired = await send(api, create(agentB.address, sevenDays), owner);
      step('B3 create again, same address (EXPIRED case)', againExpired);
      step('B3 session on chain', { session: await readSession(api, pallet, owner.address, agentB.address) });
    }

    report.answer = report.answer ?? {};
    report.answer.regrantAfterExpiry = report.steps.find((s) => s.name.startsWith('B3 create'))?.ok ? 'allowed'
      : `refused: ${report.steps.find((s) => s.name.startsWith('B3 create'))?.error ?? 'not reached'}`;
    out('ANSWER', JSON.stringify(report.answer));
    console.log(JSON.stringify(report, null, 1));
  } finally {
    await api.disconnect().catch(() => {});
    await provider.disconnect().catch(() => {});
  }
}

main().then(() => process.exit(0)).catch((error) => {
  console.error('PROBE FAILED:', error?.message ?? error);
  process.exit(1);
});