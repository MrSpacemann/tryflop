// `flop-mcp claim` and `init` on testnet, from the command line: the real CLI where it reaches no network (it
// sandboxes itself first), and `runInit` in-process with a stand-in network table where today's table cannot be used
// (testnet lists no miner on main until a paid testnet run allowlists one).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady, randomAsU8a } from '@polkadot/util-crypto';
import { NETWORKS, DIRECT } from '../src/shared/config.js';
import { toPlanck } from '../src/shared/units.js';
import { runInit } from '../src/cli.js';
import { defaultLimits } from '../src/home.js';

await cryptoWaitReady();
const BIN = realpathSync(fileURLToPath(new URL('../bin/flop-mcp.mjs', import.meta.url)));
const owner = () => new Keyring({ type: 'sr25519', ss58Format: 42 }).addFromSeed(randomAsU8a(32)).address;
const freshHome = () => join(mkdtempSync(join(tmpdir(), 'flop-mcp-claim-cli-')), 'home');
const macOnly = { skip: process.platform !== 'darwin' && 'macOS only' };

/** @param {string[]} args @param {string} home */
function run(args, home) {
  const result = spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8', timeout: 60_000, input: '',
    env: { ...process.env, FLOP_MCP_HOME: home, FLOP_MCP_PAYERS: join(home, '..', 'payers'), FLOP_MCP_SANDBOX: '' },
  });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

/** Today's table with testnet listing one miner (the shape a listed testnet miner will have). */
const withTestnetMiner = /** @type {typeof NETWORKS} */ ({
  ...NETWORKS,
  testnet: {
    ...NETWORKS.testnet,
    miners: [{ id: 'm-test', address: owner(), endpoint: 'https://m.example', model: 'qwen/qwen3-8b', modelHash: `0x${'ab'.repeat(32)}`, source: 's', checked: '2026-11-26' }],
  },
});

/** runInit in-process; its output captured. @param {string[]} args @param {string} home @param {typeof NETWORKS} networks */
async function initInProcess(args, home, networks) {
  let out = '';
  let err = '';
  const io = { out: { write: (t) => { out += t; } }, err: { write: (t) => { err += t; } }, env: { FLOP_MCP_HOME: home }, execPath: '/usr/local/bin/node' };
  const code = await runInit(args, io, networks);
  return { code, out, err };
}

test('claim before init says to run init (exit 1) and sends nothing', macOnly, () => {
  const { code, out, err } = run(['claim', '--network', 'testnet'], freshHome());
  assert.equal(code, 1, err);
  // The whole line: without --network testnet, following it would set up devnet (review of b81a349).
  assert.ok(err.includes('testnet is not set up yet. Run: flop-mcp init --owner <your wallet address> --network testnet\n'), err);
  assert.equal(out, '');
});

test('claim on devnet is refused (exit 2), set up or not: devnet\'s faucet gives FLOP to the wallet itself', macOnly, () => {
  const home = freshHome();
  for (const when of ['before init', 'after init']) {
    if (when === 'after init') assert.equal(run(['init', '--owner', owner(), '--network', 'devnet'], home).code, 0);
    const { code, out, err } = run(['claim', '--network', 'devnet'], home);
    assert.equal(code, 2, `${when}: ${err}`);
    assert.match(err, /devnet/);
    assert.match(err, /--network testnet/);
    assert.equal(out, '');
  }
});

test('claim with an unknown option prints its usage (exit 2)', macOnly, () => {
  const { code, err } = run(['claim', '--network', 'testnet', '--amount', '5'], freshHome());
  assert.equal(code, 2);
  assert.match(err, /usage: flop-mcp claim/);
});

test('init on testnet works with an empty wallet: claim first, no fee money from the owner, and the line Claude needs', async () => {
  const home = freshHome();
  const who = owner();
  const { code, out, err } = await initInProcess(['--owner', who, '--network', 'testnet'], home, withTestnetMiner);
  assert.equal(code, 0, err);
  const key = JSON.parse(readFileSync(join(home, 'testnet', 'key.json'), 'utf8'));
  assert.ok(out.includes(`${BIN} claim --network testnet`), out);
  assert.ok(out.indexOf('claim --network testnet') < out.indexOf('give the session key above a spending limit'), 'the claim comes before the limit');
  assert.doesNotMatch(out, /send the session key 0\.5 FLOP/i, 'an empty wallet cannot send fee money; the key keeps its own');
  assert.ok(out.includes(`claude mcp add flop -- /usr/local/bin/node ${BIN} serve --network testnet`), out);
  assert.ok(!out.includes(key.seed.slice(2)), 'the seed is never printed');
});

test('init on devnet still asks the owner for the fee money and never mentions a claim', async () => {
  const { code, out } = await initInProcess(['--owner', owner(), '--network', 'devnet'], freshHome(), NETWORKS);
  assert.equal(code, 0);
  assert.match(out, /send the session key 0\.5 FLOP/);
  assert.doesNotMatch(out, /claim --network/);
});

// Measured 26 Nov 2026: m11's bare-open escrow is 1.68 FLOP, so testnet's old 1 FLOP default
// refused every first question there (nothing bought, but nothing answered either).
test('a new set-up\'s per-answer limit covers one channel on that network\'s measured miner, within the 2 FLOP channel ceiling', async () => {
  const measuredEscrow = { devnet: 890_699_404_740_813_000n, testnet: 1_679_650_297_579_273_500n };
  for (const [name, escrow] of Object.entries(measuredEscrow)) {
    const perAsk = toPlanck(defaultLimits(name).maxFlopPerAsk);
    assert.ok(perAsk >= escrow, `${name}: ${perAsk} covers ${escrow}`);
    assert.ok(perAsk <= DIRECT.maxChannelPlanck, `${name}: within the channel ceiling`);
  }
  const home = freshHome();
  assert.equal((await initInProcess(['--owner', owner(), '--network', 'testnet'], home, withTestnetMiner)).code, 0);
  assert.equal(JSON.parse(readFileSync(join(home, 'testnet', 'config.json'), 'utf8')).maxFlopPerAsk, defaultLimits('testnet').maxFlopPerAsk, 'init uses the network\'s default');
});
