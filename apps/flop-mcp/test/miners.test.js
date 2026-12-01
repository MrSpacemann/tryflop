// The miners tryflop may pay (src/miners.js): the agent app's list plus this package's own vetted testnet additions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeAddress, encodeAddress } from '@polkadot/util-crypto';
import { NETWORKS, MODELS, DIRECT } from '../src/shared/config.js';
import { allMinerIds, minersFor, PACKAGE_MINERS } from '../src/miners.js';

test('every miner tryflop may pay has a real account, an https endpoint with no path, a model profile and a registry hash', () => {
  for (const network of Object.values(NETWORKS)) {
    for (const m of minersFor(network)) {
      assert.equal(encodeAddress(decodeAddress(m.address), 42), m.address, m.id);
      assert.match(m.endpoint, /^https:\/\/[a-z0-9.-]+$/, m.id);
      assert.ok(Object.hasOwn(MODELS, m.model), `${m.id}: ${m.model} needs a MODELS profile (chat template, worst turn)`);
      assert.match(m.modelHash, /^0x[0-9a-f]{64}$/, m.id);
      assert.match(m.source, /^https:\/\/github\.com\/flop-labs\/network\/issues\/\d+/, m.id);
      assert.match(m.checked, /^2026-\d\d-\d\d$/, m.id);
      // A worst-case turn must fit a channel at the testnet price (2·10^10 atoms per G_n): else every purchase is refused.
      assert.ok(MODELS[m.model].worstTurnGn * 20_000_000_000n < DIRECT.maxChannelPlanck, m.id);
    }
  }
});

test('ids name one miner across both networks and both lists (the browser relay serves every network by id)', () => {
  const ids = allMinerIds();
  assert.equal(new Set(ids).size, ids.length, ids.join(','));
});

test('testnet has payable miners for tryflop even while the agent app lists none; Qwen3 miners go through their chat template', () => {
  const testnet = minersFor(NETWORKS.testnet);
  assert.ok(testnet.length >= 3);
  for (const m of testnet) assert.equal(MODELS[m.model].chatTemplate, true, m.id);
});

test('when the app lists a miner the package also has, the app\'s entry wins and the package\'s is dropped (by id or account)', () => {
  const extra = PACKAGE_MINERS.testnet[0];
  const appEntry = { ...extra, checked: '2026-12-01' };
  const network = { ...NETWORKS.testnet, miners: [appEntry] };
  const merged = minersFor(/** @type {any} */ (network));
  assert.equal(merged.filter((m) => m.address === extra.address).length, 1);
  assert.equal(merged[0].checked, '2026-12-01');
  const sameAccountOtherId = { ...NETWORKS.testnet, miners: [{ ...extra, id: 'renamed' }] };
  assert.equal(minersFor(/** @type {any} */ (sameAccountOtherId)).filter((m) => m.address === extra.address).length, 1);
});

test('devnet is the agent app\'s list unchanged', () => {
  assert.deepEqual(minersFor(NETWORKS.devnet).map((m) => m.id), NETWORKS.devnet.miners.map((m) => m.id));
});
