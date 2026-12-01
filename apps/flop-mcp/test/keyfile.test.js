// The connector's own session key: made on this computer, never printed, never sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cryptoWaitReady, signatureVerify } from '@polkadot/util-crypto';
import { networkHome, ensurePrivateDir } from '../src/home.js';
import { createKey, loadKey, KeyError } from '../src/keyfile.js';

await cryptoWaitReady();
const GENESIS = '0x99c172c095340ace980631f9123544c6bebd4839f3437e463533422d8be2d631';
const OTHER = `0x${'ab'.repeat(32)}`;
const fresh = () => networkHome(mkdtempSync(join(tmpdir(), 'flop-mcp-key-')), 'devnet');

/** Run `fn` while recording everything written to stdout and stderr. */
async function captured(fn) {
  /** @type {string[]} */
  const out = [];
  const writes = [process.stdout.write, process.stderr.write];
  process.stdout.write = /** @type {any} */ ((/** @type {any} */ chunk, /** @type {any[]} */ ...rest) => { out.push(String(chunk)); return writes[0].call(process.stdout, chunk, ...rest); });
  process.stderr.write = /** @type {any} */ ((/** @type {any} */ chunk, /** @type {any[]} */ ...rest) => { out.push(String(chunk)); return writes[1].call(process.stderr, chunk, ...rest); });
  try {
    return { value: await fn(), text: () => out.join('') };
  } finally {
    [process.stdout.write, process.stderr.write] = writes;
  }
}

test('createKey writes version 1 with network, genesis, address and seed, and returns only the address', async () => {
  const home = fresh();
  const made = await createKey(home, { genesis: GENESIS });
  assert.deepEqual(Object.keys(made), ['address']);
  const file = JSON.parse(readFileSync(home.keyFile, 'utf8'));
  assert.equal(file.version, 1);
  assert.equal(file.network, 'devnet');
  assert.equal(file.genesis, GENESIS);
  assert.equal(file.address, made.address);
  assert.match(file.seed, /^0x[0-9a-f]{64}$/);
});

test('the seed appears in no returned value, no error message and nothing written to stdout or stderr', async () => {
  const home = fresh();
  /** @type {string[]} */
  const errors = [];
  const run = await captured(async () => {
    const made = await createKey(home, { genesis: GENESIS });
    const loaded = await loadKey(home, { genesis: GENESIS });
    for (const attempt of [
      () => createKey(home, { genesis: GENESIS }),
      () => loadKey(home, { genesis: OTHER }),
      () => loadKey(networkHome(home.dir, 'devnet'), { genesis: GENESIS }),
    ]) {
      await attempt().catch((/** @type {any} */ error) => errors.push(`${error.name} ${error.message} ${error.stack}`));
    }
    return { made, address: loaded.address };
  });
  const { seed } = JSON.parse(readFileSync(home.keyFile, 'utf8'));
  assert.equal(errors.length, 3);
  for (const text of [JSON.stringify(run.value), run.text(), ...errors]) {
    assert.ok(!text.includes(seed) && !text.includes(seed.slice(2)), 'the seed leaked');
  }
});

test('createKey refuses when key.json exists (EXISTS) and leaves it byte-identical', async () => {
  const home = fresh();
  await createKey(home, { genesis: GENESIS });
  const before = readFileSync(home.keyFile);
  await assert.rejects(createKey(home, { genesis: GENESIS }), (/** @type {any} */ error) => error instanceof KeyError && error.code === 'EXISTS');
  assert.ok(readFileSync(home.keyFile).equals(before));
});

test('two createKey calls at once: exactly one key is made', async () => {
  const home = fresh();
  ensurePrivateDir(home.dir);
  const results = await Promise.allSettled([createKey(home, { genesis: GENESIS }), createKey(home, { genesis: GENESIS })]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const kept = JSON.parse(readFileSync(home.keyFile, 'utf8')).address;
  assert.equal(results.find((r) => r.status === 'fulfilled').value.address, kept);
});

test('loadKey refuses another genesis (WRONG_NETWORK)', async () => {
  const home = fresh();
  await createKey(home, { genesis: GENESIS });
  await assert.rejects(loadKey(home, { genesis: OTHER }), (/** @type {any} */ error) => error.code === 'WRONG_NETWORK');
});

test('loadKey without a key says MISSING and how to make one', async () => {
  await assert.rejects(loadKey(fresh(), { genesis: GENESIS }), (/** @type {any} */ error) => error.code === 'MISSING' && /flop-mcp init/.test(error.message));
});

test('loadKey on a damaged file says DAMAGED without quoting the file', async () => {
  const home = fresh();
  ensurePrivateDir(home.dir);
  const secretish = `0x${'cd'.repeat(32)}`;
  writeFileSync(home.keyFile, `{"version":1,"network":"devnet","genesis":"${GENESIS}","seed":"${secretish}","address":"5wrong"}`, { mode: 0o600 });
  await assert.rejects(loadKey(home, { genesis: GENESIS }), (/** @type {any} */ error) => error.code === 'DAMAGED' && !error.message.includes(secretish.slice(2, 20)));
  writeFileSync(home.keyFile, `{"seed": "${secretish}"`, { mode: 0o600 });
  await assert.rejects(loadKey(home, { genesis: GENESIS }), (/** @type {any} */ error) => error.code === 'DAMAGED' && !error.message.includes(secretish.slice(2, 20)));
});

test('the loaded pair\'s address equals the stored address and its signature verifies', async () => {
  const home = fresh();
  const { address } = await createKey(home, { genesis: GENESIS });
  const { pair, address: loaded } = await loadKey(home, { genesis: GENESIS });
  assert.equal(loaded, address);
  assert.equal(pair.address, address);
  const message = new TextEncoder().encode('flop-mcp');
  assert.ok(signatureVerify(message, pair.sign(message), address).isValid);
});
