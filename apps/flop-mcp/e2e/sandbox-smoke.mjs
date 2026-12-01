// Gate: the real Flop SDK runs inside the sandbox, and the sandbox refuses what it
// should. No money moves. Run either way:
//   FLOP_MCP_HOME=$(mktemp -d) FLOP_MCP_PAYERS=$(mktemp -d) node bin/flop-mcp.mjs sandbox-check
//   FLOP_MCP_HOME=$(mktemp -d) FLOP_MCP_PAYERS=$(mktemp -d) node e2e/sandbox-smoke.mjs
// Static imports: Node built-ins and the sandbox only; the SDK is loaded after ensureSandboxed().
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureSandboxed } from '../src/sandbox.js';

const REFUSED = new Set(['EPERM', 'EACCES', 'ERR_ACCESS_DENIED']);

/** @template T @param {Promise<T>} promise @param {number} ms @param {string} what @returns {Promise<T>} */
function within(promise, ms, what) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: no answer within ${ms / 1000} s`)), ms); })])
    .finally(() => clearTimeout(timer));
}

/** @returns {Promise<number>} exit code: 0 when every check passed */
export async function runSandboxSmoke() {
  let failed = 0;
  /** @param {string} name @param {boolean} ok @param {unknown} [detail] */
  const check = (name, ok, detail) => {
    if (!ok) failed += 1;
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail === undefined ? '' : `: ${String(detail)}`}\n`);
  };
  const started = Date.now();
  check('running inside the sandbox', process.env.FLOP_MCP_SANDBOX === 'seatbelt', process.env.FLOP_MCP_SANDBOX);

  // 1. The user's own files stay closed.
  /** @param {string} name @param {() => unknown} attempt */
  const refused = (name, attempt) => {
    try {
      attempt();
      check(name, false, 'it was allowed');
    } catch (error) {
      check(name, REFUSED.has(/** @type {any} */ (error).code), /** @type {any} */ (error).code);
    }
  };
  refused('reading ~/.zshrc is refused', () => readFileSync(join(homedir(), '.zshrc')));
  refused('listing ~/.ssh is refused', () => readdirSync(join(homedir(), '.ssh')));
  refused('listing the home folder is refused', () => readdirSync(homedir()));

  // 2. Nothing written outside the data folders, and no other programs.
  refused('writing next to the connector\'s code is refused', () => writeFileSync(fileURLToPath(new URL('./smoke-written.txt', import.meta.url)), 'x'));
  try {
    (await import('node:child_process')).execFileSync('/usr/bin/true');
    check('starting another program is refused', false, 'it ran');
  } catch (error) {
    check('starting another program is refused', REFUSED.has(/** @type {any} */ (error).code), /** @type {any} */ (error).code);
  }

  // 3. The real SDK and @polkadot/api load and talk to devnet.
  const { NETWORKS } = await import('../src/shared/config.js');
  const net = NETWORKS.devnet;
  const sdk = await import('@flop-labs/sdk');
  const { ApiPromise, WsProvider } = await import('@polkadot/api');
  const { Keyring } = await import('@polkadot/keyring');
  const { cryptoWaitReady, randomAsU8a } = await import('@polkadot/util-crypto');
  const { u8aToHex } = await import('@polkadot/util');
  const provider = new WsProvider(net.rpc, 2_500);
  const t0 = Date.now();
  const api = await within(ApiPromise.create({ provider, noInitWarn: true, throwOnConnect: true }), 60_000, net.rpc);
  try {
    check('connected to devnet', true, `${((Date.now() - t0) / 1000).toFixed(1)} s`);
    check('genesis matches the shared config', api.genesisHash.toHex() === net.genesis, api.genesisHash.toHex());
    let admitted = false;
    try {
      admitted = Boolean(sdk.FlopClient.fromApiReadOnly(api).api);
    } catch (error) {
      check('the SDK admits this runtime', false, /** @type {any} */ (error).code ?? /** @type {any} */ (error).message);
    }
    if (admitted) check('the SDK admits this runtime', true, api.runtimeVersion.specVersion.toString());

    // 4. Session reads, and the live shape of allowed_pallets (flop-core.js decodes exactly this shape).
    await cryptoWaitReady();
    const keyring = new Keyring({ type: 'sr25519', ss58Format: 42 });
    const owner = keyring.addFromSeed(randomAsU8a(32)).address;
    const delegate = keyring.addFromSeed(randomAsU8a(32)).address;
    check('no session for two fresh addresses', (await sdk.getSession(api, owner, delegate)) === null);
    const page = await /** @type {any} */ (api.query).flopSessionKeys.sessions.entriesPaged({ args: [], pageSize: 200 });
    const palletsOf = (/** @type {any} */ entry) => { const json = entry[1]?.toJSON?.(); return json?.allowed_pallets ?? json?.allowedPallets; };
    const sample = page.find((/** @type {any} */ entry) => palletsOf(entry)?.length > 0) ?? page[0];
    const pallets = palletsOf(sample);
    check('an existing session is readable', Array.isArray(pallets), `allowed_pallets as stored (1 of ${page.length} read): ${JSON.stringify(pallets)}`);
    const decoded = (await sdk.getSession(api, sample[0].args[0].toString(), sample[0].args[1].toString()))?.allowedPallets;
    check('getSession returns the same allowedPallets shape', JSON.stringify(decoded) === JSON.stringify(pallets), JSON.stringify(decoded));

    // 5. The SDK's own spend journal works in the data folders (its lock lives under the payers root).
    const { homeRoot, payersRoot } = await import('../src/roots.js');
    const journal = new sdk.computeChannel.FileSpendJournal(join(homeRoot(), 'devnet', 'journal-smoke'), net.genesis, owner, { payersRoot: payersRoot() });
    await journal.acquire();
    check('the SDK spend journal takes its lock', journal.state().owner === owner);
    await journal.release();

    // 6. The network reaches a miner (any HTTP answer will do; this check spends nothing).
    const status = await fetch(`${net.miners[0].endpoint}/session/info-proof`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ challenge: u8aToHex(randomAsU8a(32)).slice(2) }),
      redirect: 'error', signal: AbortSignal.timeout(25_000),
    }).then((r) => r.status, (error) => /** @type {Error} */ (error).message);
    check(`the network reaches miner ${net.miners[0].id}`, typeof status === 'number', `HTTP ${status}`);

    // 7. The connector's own SDK adapter on the same live chain (read-only).
    const adapter = await import('../src/flop-node.js');
    const own = await adapter.connect(net);
    try {
      const { number, timestampMs } = await adapter.finalizedInfo(own);
      check('adapter: finalized head and its time', number > 0n && Math.abs(Date.now() - timestampMs) < 300_000, `block ${number}, ${((Date.now() - timestampMs) / 1000).toFixed(1)} s old`);
      const view = await adapter.readSession(own, sample[0].args[0].toString(), sample[0].args[1].toString());
      check('adapter: a granted session decodes its pallets to names', view.found && view.allowedPallets.every((p) => /^[A-Za-z]+$/.test(p)), JSON.stringify(view.allowedPallets));
      const proven = '0x14ed787915c77ee4279b3a520ed9ad32217c5924458f7d4fe6b9a62e710fc2b0'; // the agent app's settled devnet channel (23 Nov)
      const state = await adapter.channelState(own, proven);
      check('adapter: a settled channel reads Closed or gone', state === 'Closed' || state === 'gone', state);
      const proof = await adapter.readInfoProof(net.miners[0], net.genesis).then(() => 'ready', (error) => /** @type {Error} */ (error).message);
      check('adapter: the miner readiness check answers (ready, or a clear reason)', typeof proof === 'string', proof);
    } finally {
      await own.disconnect();
    }
  } finally {
    await api.disconnect();
  }
  process.stdout.write(`${failed ? `${failed} check(s) failed` : 'sandbox smoke passed'} in ${((Date.now() - started) / 1000).toFixed(1)} s (${process.platform}, Node ${process.version})\n`);
  return failed ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    ensureSandboxed(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${/** @type {Error} */ (error).message}\n`);
    process.exit(1);
  }
  process.exitCode = await runSandboxSmoke();
}
