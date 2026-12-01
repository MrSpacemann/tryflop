// Setting up (init) needs a network the connector can pay on: opened by Flop, readable by this build, and
// with a miner to pay. The other commands need only an opened network: serve's housekeeping and retire
// get escrow and fee money BACK, which must keep working when Flop's miner list is empty (review, 26 Nov).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { liveNetwork, payableNetwork } from '../src/cli.js';
import { NETWORKS } from '../src/shared/config.js';

/** Today's networks with devnet changed. @param {object} over */
const withDevnet = (over) => /** @type {typeof NETWORKS} */ ({ ...NETWORKS, devnet: { ...NETWORKS.devnet, ...over } });
const nameOf = (network) => (typeof network === 'string' ? network : network.name);

test('payableNetwork returns the config of a network the connector can pay on', () => {
  assert.equal(nameOf(payableNetwork('devnet', withDevnet({}))), 'devnet');
});

test('payableNetwork refuses a network Flop has not opened, one this build cannot read, and one with no miner', () => {
  assert.match(String(payableNetwork('devnet', withDevnet({ status: 'unpublished' }))), /has not published devnet/);
  assert.match(String(payableNetwork('devnet', withDevnet({ readable: false }))), /cannot read devnet/);
  assert.match(String(payableNetwork('devnet', withDevnet({ miners: [] }))), /no miner on devnet/);
  assert.match(String(payableNetwork('mainnet', withDevnet({}))), /no Flop network called "mainnet"/);
});

test('serve, status and retire still reach an opened network with no miner listed, so refunds keep working', () => {
  assert.equal(nameOf(liveNetwork('devnet', withDevnet({ miners: [] }))), 'devnet');
  assert.equal(nameOf(liveNetwork('devnet', withDevnet({ readable: false }))), 'devnet');
  assert.match(String(liveNetwork('devnet', withDevnet({ status: 'unpublished' }))), /has not published devnet/);
});

test('the connector and the agent app pin the same Flop SDK, since `readable` describes the app\'s pin', () => {
  const pin = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')).dependencies['@flop-labs/sdk'];
  assert.equal(pin('../package.json'), pin('../../agent-app/package.json'));
});

test("today's testnet: set-up is allowed since the agent app's config lists a testnet miner (26 Nov 2026), and refused without one", () => {
  assert.equal(NETWORKS.testnet.status, 'live', 'this test is about an OPENED network');
  assert.ok(NETWORKS.testnet.miners.length > 0, 'apps/agent-app/src/config.js lists a testnet miner');
  assert.equal(nameOf(payableNetwork('testnet')), 'testnet');
  // The same network with its miner list emptied again is refused, as on 24-26 Nov.
  const noMiner = /** @type {typeof NETWORKS} */ ({ ...NETWORKS, testnet: { ...NETWORKS.testnet, miners: [] } });
  assert.match(String(payableNetwork('testnet', noMiner)), /no miner on testnet/);
});
