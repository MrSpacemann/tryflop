// `flop-mcp init`: the real CLI, run the way a user runs it (it sandboxes itself first).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady, randomAsU8a } from '@polkadot/util-crypto';

await cryptoWaitReady();
const BIN = realpathSync(fileURLToPath(new URL('../bin/flop-mcp.mjs', import.meta.url)));
const owner = () => new Keyring({ type: 'sr25519', ss58Format: 42 }).addFromSeed(randomAsU8a(32)).address;

/** @param {string[]} args @param {string} home */
function run(args, home) {
  const result = spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, FLOP_MCP_HOME: home, FLOP_MCP_PAYERS: join(home, '..', 'payers'), FLOP_MCP_SANDBOX: '' },
  });
  return { code: result.status, out: result.stdout, err: result.stderr };
}
const freshHome = () => join(mkdtempSync(join(tmpdir(), 'flop-mcp-init-')), 'home');

test('init makes the key, saves the settings and prints the next steps and the one Claude line', { skip: process.platform !== 'darwin' && 'macOS only' }, () => {
  const home = freshHome();
  const who = owner();
  const { code, out, err } = run(['init', '--owner', who, '--network', 'devnet'], home);
  assert.equal(code, 0, err);
  const key = JSON.parse(readFileSync(join(home, 'devnet', 'key.json'), 'utf8'));
  const settings = JSON.parse(readFileSync(join(home, 'devnet', 'config.json'), 'utf8'));
  assert.equal(settings.owner, who);
  assert.deepEqual([settings.maxFlopPerAsk, settings.maxFlopPerDay, settings.maxFlopTotal, settings.idleSettleSeconds], ['1', '5', '20', 60]);
  assert.ok(out.includes(key.address), 'the new key\'s address is shown');
  assert.ok(out.includes(who), 'the owner is shown');
  assert.ok(out.includes('An independent tool, not made by Flop Labs.'));
  assert.match(out, /spending limit/);
  assert.match(out, /0\.5 FLOP/);
  assert.ok(out.includes(`claude mcp add flop -- ${process.execPath} ${BIN} serve --network devnet`), out);
  assert.ok(!out.includes(key.seed) && !out.includes(key.seed.slice(2)) && !err.includes(key.seed.slice(2)), 'the seed is never printed');
});

test('a second init keeps the key and exits 1 with "already has a session key"', { skip: process.platform !== 'darwin' && 'macOS only' }, () => {
  const home = freshHome();
  assert.equal(run(['init', '--owner', owner()], home).code, 0);
  const before = readFileSync(join(home, 'devnet', 'key.json'));
  const again = run(['init', '--owner', owner()], home);
  assert.equal(again.code, 1);
  assert.match(again.err, /already has a session key/);
  assert.ok(readFileSync(join(home, 'devnet', 'key.json')).equals(before));
});

test('init with a key but no settings file (an earlier run stopped halfway) writes the settings', { skip: process.platform !== 'darwin' && 'macOS only' }, () => {
  const home = freshHome();
  assert.equal(run(['init', '--owner', owner()], home).code, 0);
  rmSync(join(home, 'devnet', 'config.json'));
  const who = owner();
  const again = run(['init', '--owner', who], home);
  assert.equal(again.code, 0, again.err);
  assert.equal(JSON.parse(readFileSync(join(home, 'devnet', 'config.json'), 'utf8')).owner, who);
});

test('init without a valid --owner exits 2 with usage and writes nothing', { skip: process.platform !== 'darwin' && 'macOS only' }, () => {
  for (const args of [['init'], ['init', '--owner', 'nope']]) {
    const home = freshHome();
    const { code, err } = run(args, home);
    assert.equal(code, 2, err);
    assert.match(err, /usage: flop-mcp init --owner/);
  }
});

test('status needs only an opened network: on testnet it says "not set up", not "no miner"', { skip: process.platform !== 'darwin' && 'macOS only' }, () => {
  // Written when testnet listed no miner (24-26 Nov 2026); the empty-list case is now unit-tested through
  // liveNetwork with a stand-in table in cli-network.test.js.
  // serve, status and retire share this check; serve's housekeeping and retire get money BACK, so they must
  // never be blocked by an empty miner list (review, 26 Nov).
  const status = run(['status', '--network', 'testnet'], freshHome());
  assert.equal(status.code, 1, status.err);
  assert.match(status.err, /testnet is not set up yet/);
  assert.doesNotMatch(status.err, /no miner/);
});

test('init refuses a network the connector cannot pay on, and bad limits name the field', { skip: process.platform !== 'darwin' && 'macOS only' }, () => {
  // Testnet lists a miner since 26 Nov 2026, so the real CLI's refusal is reached with a network that does not
  // exist; payableNetwork's other refusals (not opened, unreadable, no miner) are unit-tested in cli-network.test.js.
  const mainnet = run(['init', '--owner', owner(), '--network', 'mainnet'], freshHome());
  assert.equal(mainnet.code, 2);
  assert.match(mainnet.err, /mainnet/);
  const limits = run(['init', '--owner', owner(), '--max-per-ask', '9'], freshHome());
  assert.equal(limits.code, 2);
  assert.match(limits.err, /maxFlopPerAsk/);
});
