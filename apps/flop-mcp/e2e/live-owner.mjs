// Live proof, owner side. Plays the owner's wallet with a THROWAWAY wallet held in memory only
// (its words are never written or printed), then gives the connector's own key a capped compute-only spending limit.
//   devnet (default): the owner's wallet gets the faucet grant and sends the key 0.5 FLOP fee money.
//   --network testnet: the owner's wallet starts EMPTY. The connector is set up and claims its own FLOP through the
//     real CLI code (`init`, then `claim --yes`: it keeps 0.5 FLOP for its fees and sends the rest to the owner); a
//     refused claim is never sent again, and an unclear one is only re-checked (claim never asks twice).
// Runs inside the sandbox (it uses the Flop SDK).
//   FLOP_MCP_HOME=<dir> FLOP_MCP_PAYERS=<dir> node e2e/live-owner.mjs [--network devnet|testnet] [--check-miners]
// Prints one "[live-owner] {json}" line; exit 0 when the connector is ready to pay. Static imports: Node
// built-ins and the sandbox only.
import { ensureSandboxed } from '../src/sandbox.js';

try {
  ensureSandboxed(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${/** @type {Error} */ (error).message}\n`);
  process.exit(1);
}

const FLOP = 10n ** 18n;
const { NETWORKS, DIRECT } = await import('../src/shared/config.js');
const networkArg = process.argv.indexOf('--network');
const networkName = networkArg > 0 ? process.argv[networkArg + 1] : 'devnet';
if (networkName !== 'devnet' && networkName !== 'testnet') {
  process.stderr.write('usage: node e2e/live-owner.mjs [--network devnet|testnet] [--check-miners]\n');
  process.exit(2);
}
const net = NETWORKS[networkName];
const adapter = await import('../src/flop-node.js');
/** @param {object} data */
const report = (data) => process.stdout.write(`[live-owner] ${JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}\n`);

if (process.argv.includes('--check-miners')) {
  const miners = [];
  for (const miner of net.miners) {
    const result = await adapter.readInfoProof(miner, net.genesis).then(
      (identity) => ({ ready: true, model: identity.modelIdentity.requestedSlug }),
      (error) => ({ ready: false, problem: /** @type {Error} */ (error).message }),
    );
    miners.push({ id: miner.id, endpoint: miner.endpoint, ...result });
  }
  report({ miners, at: new Date().toISOString() });
  process.exit(0);
}

const sdk = await import('@flop-labs/sdk');
const { Keyring } = await import('@polkadot/keyring');
const { cryptoWaitReady, mnemonicGenerate } = await import('@polkadot/util-crypto');
const { createKey, loadKey } = await import('../src/keyfile.js');
const { homeRoot, networkHome, parseSettings, saveSettings } = await import('../src/home.js');

await cryptoWaitReady();
const steps = [];
const step = (name, data = {}) => { steps.push({ name, at: new Date().toISOString(), ...data }); process.stderr.write(`[live-owner] ${name}\n`); };

/** The spending limit every run grants: 5 FLOP, 2 per payment, 5 a day, 7 days, ComputeChannel only. Polls until active. */
async function grantLimit(api, owner, keyAddress) {
  const blockMs = Number(/** @type {any} */ (api.consts.babe).expectedBlockTime.toString());
  const maxBlocks = Number(/** @type {any} */ (api.consts.flopSessionKeys).maxSessionDuration.toString());
  let sessionTx;
  try {
    sessionTx = await sdk.createCalibratedSession(api, owner, {
      delegate: keyAddress, spendingCap: 5n * FLOP, perTxLimit: 2n * FLOP, dailyCap: 5n * FLOP,
      durationBlocks: Math.min(Math.floor((7 * 86_400_000) / blockMs), maxBlocks), allowedPallets: ['ComputeChannel'],
    });
  } catch (error) {
    step('session send', { error: /** @type {Error} */ (error).message }); // an unconfirmed send may still land: read the chain
  }
  let session;
  for (let i = 0; i < 12; i += 1) {
    session = await adapter.readSession(api, owner.address, keyAddress);
    if (session.found && session.active) break;
    await new Promise((r) => setTimeout(r, 5_000));
  }
  step('spending limit granted', { sessionTx, session });
  return session;
}

if (networkName === 'testnet') {
  // The connector claims for itself: the owner's wallet holds nothing until the claim's transfer lands.
  const { main } = await import('../src/cli.js');
  const { readClaimRecord } = await import('../src/claim.js');
  const home = networkHome(homeRoot(), 'testnet');
  const owner = new Keyring({ type: 'sr25519', ss58Format: 42 }).addFromMnemonic(mnemonicGenerate(12));
  /** One CLI command through the real code (we are already inside the sandbox); its output goes to stderr and the report. */
  const cli = async (/** @type {string[]} */ argv) => {
    let out = '';
    const write = (/** @type {string} */ text) => { out += text; process.stderr.write(text); return true; };
    const code = await main(argv, { out: { write }, err: { write } });
    return { code, out };
  };
  const init = await cli(['init', '--owner', owner.address, '--network', 'testnet']);
  step('connector set up for the throwaway owner (in memory only)', { code: init.code, owner: owner.address });
  if (init.code !== 0) {
    report({ ready: false, why: 'init refused testnet', owner: owner.address, init: init.out, steps });
    process.exit(3);
  }
  const { address: keyAddress } = await loadKey(home, { genesis: net.genesis });
  // claim --yes, at most 3 runs: a second run never sends a second claim (claim.json), it only re-checks the balance
  // and settles an open transfer. A refused claim ends the proof: it is never sent again.
  let record;
  const claims = [];
  for (let run = 1; run <= 3; run += 1) {
    const result = await cli(['claim', '--network', 'testnet', '--yes']);
    record = readClaimRecord(home.claimFile);
    claims.push({ run, code: result.code, claim: record.claim, forward: record.forward, out: result.out });
    step(`claim run ${run}`, { code: result.code, claim: record.claim?.status, forward: record.forward?.status });
    if (result.code === 0 || !record.claim || ['refused', 'unavailable'].includes(record.claim.status)) break;
  }
  const done = record?.claim?.status === 'granted' && record.forward?.status === 'landed';
  if (!done) {
    report({ ready: false, why: `the claim did not finish (claim ${record?.claim?.status ?? 'none'}, transfer ${record?.forward?.status ?? 'none'})`, owner: owner.address, key: keyAddress, claims, steps });
    process.exit(3);
  }
  const api = await adapter.connect(net);
  try {
    const ownerFunded = await adapter.freeBalance(api, owner.address);
    const keyBalance = await adapter.freeBalance(api, keyAddress);
    step('balances after the claim', { ownerFunded, keyBalance });
    if (ownerFunded < 2n * FLOP || keyBalance < DIRECT.feeMinPlanck) {
      report({ ready: false, why: 'the owner or the key holds too little after the claim', owner: owner.address, key: keyAddress, ownerFunded, keyBalance, claims, steps });
      process.exit(4);
    }
    const session = await grantLimit(api, owner, keyAddress);
    if (!session?.found || !session.active) {
      report({ ready: false, why: 'the spending limit is not active on chain', owner: owner.address, key: keyAddress, claims, steps });
      process.exit(4);
    }
    report({ ready: true, network: 'testnet', owner: owner.address, key: keyAddress, ownerBalance: await adapter.freeBalance(api, owner.address), keyBalance: await adapter.freeBalance(api, keyAddress), claims, steps });
  } finally {
    await api.disconnect();
  }
  process.exit(0);
}

const api = await adapter.connect(net);
try {
  const home = networkHome(homeRoot(), 'devnet');
  const { address: keyAddress } = await createKey(home, { genesis: net.genesis });
  const owner = new Keyring({ type: 'sr25519', ss58Format: 42 }).addFromMnemonic(mnemonicGenerate(12));
  step('throwaway owner made (in memory only)', { owner: owner.address, key: keyAddress });

  const grant = await sdk.fundFromFaucetDetailed(api, owner.address, { network: 'devnet', endpoint: net.faucet, timeout: 30_000 });
  step('faucet asked', { status: grant.status, httpStatus: grant.request.status, reason: grant.request.reason });
  // A timed-out faucet answer may still be a grant: reconcile by balance, never ask twice. The devnet faucet
  // queued thousands of grants on 24 Nov night (6,043 pending at 00:14 UTC), so wait up to 30 minutes.
  let ownerFunded = 0n;
  for (let waited = 0; waited <= 30 * 60_000 && ownerFunded < 20n * FLOP; waited += 15_000) {
    ownerFunded = await adapter.freeBalance(api, owner.address);
    if (ownerFunded >= 20n * FLOP) break;
    if (waited % 120_000 === 0) process.stderr.write(`[live-owner] waiting for the faucet (${waited / 60_000} min)\n`);
    await new Promise((r) => setTimeout(r, 15_000));
  }
  const arrived = ownerFunded >= 20n * FLOP;
  step('faucet balance', { arrived, planck: ownerFunded });
  if (!arrived) {
    report({ ready: false, why: 'the faucet grant did not arrive within 30 minutes', owner: owner.address, key: keyAddress, steps });
    process.exit(3);
  }

  const session = await grantLimit(api, owner, keyAddress);
  if (!session?.found || !session.active) {
    report({ ready: false, why: 'the spending limit is not active on chain', owner: owner.address, key: keyAddress, steps });
    process.exit(4);
  }

  // Fee money: signed before it is sent (mortal era); an unknown outcome is settled by balance and era.
  const prepared = await new sdk.computeChannel.FlopChainSubmitter(api, owner, true).prepare('balances', 'transferKeepAlive', [keyAddress, FLOP / 2n]);
  let feeOutcome = 'ok';
  try {
    await prepared.send();
  } catch (error) {
    feeOutcome = `unknown: ${/** @type {Error} */ (error).message}`;
  }
  let keyBalance = await adapter.freeBalance(api, keyAddress);
  for (let i = 0; i < 24 && keyBalance < FLOP / 2n; i += 1) {
    await new Promise((r) => setTimeout(r, 5_000));
    keyBalance = await adapter.freeBalance(api, keyAddress);
  }
  step('fee money', { txHash: prepared.txHash, outcome: feeOutcome, keyBalance });
  if (keyBalance < FLOP / 2n) {
    report({ ready: false, why: 'the fee money did not arrive', owner: owner.address, key: keyAddress, steps });
    process.exit(5);
  }

  saveSettings(home, parseSettings({ owner: owner.address, maxFlopPerAsk: '1', maxFlopPerDay: '5', maxFlopTotal: '20', idleSettleSeconds: 60 }));
  report({ ready: true, owner: owner.address, key: keyAddress, ownerBalance: await adapter.freeBalance(api, owner.address), keyBalance, steps });
} finally {
  await api.disconnect();
}
process.exit(0);
