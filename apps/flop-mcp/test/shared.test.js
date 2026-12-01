// What the connector reuses from the agent app, and the rules that keep that reuse safe. The package must install
// and run from npm alone, so every file it takes from apps/agent-app/src ships inside it as a byte-identical copy in
// src/shared/ (the network table and channel constants, the miner-proof reader and error classifier, the grant
// rules): one source of truth, checked here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

for (const file of ['config.js', 'units.js', 'direct-core.js', 'grants-core.js']) {
  test(`src/shared/${file} is byte-identical to the agent app's src/${file}`, () => {
    const copy = readFileSync(here(`../src/shared/${file}`));
    const original = readFileSync(here(`../../agent-app/src/${file}`));
    assert.ok(copy.equals(original), `run: cp ../agent-app/src/${file} src/shared/${file}`);
  });
}

test('src/shared holds only those copies (anything else there would look shared and not be)', () => {
  assert.deepEqual(readdirSync(here('../src/shared')).sort(), ['config.js', 'direct-core.js', 'grants-core.js', 'units.js']);
});

test('config import: the devnet table and the measured channel constants', async () => {
  const { NETWORKS, DIRECT, MAX_BATCH_SECONDS } = await import('../src/shared/config.js');
  assert.equal(NETWORKS.devnet.rpc, 'wss://rpc.devnet.flop.network');
  assert.equal(NETWORKS.devnet.genesis, '0x99c172c095340ace980631f9123544c6bebd4839f3437e463533422d8be2d631');
  assert.equal(NETWORKS.devnet.miners[0].id, 'ecamli');
  assert.equal(DIRECT.windowSeconds, 900);
  assert.equal(MAX_BATCH_SECONDS, 330);
});

/** The module specifiers a source file imports. @param {string} text */
const importsOf = (text) => [...text.matchAll(/^\s*import\s[^;]*?\sfrom\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);

test('config.js and units.js import nothing but each other (no agent-app node_modules needed)', () => {
  assert.deepEqual(importsOf(readFileSync(here('../src/shared/config.js'), 'utf8')), ['./units.js']);
  assert.deepEqual(importsOf(readFileSync(here('../src/shared/units.js'), 'utf8')), []);
});

test('nothing the package ships reaches into the agent app: an npm install has no apps/agent-app beside it', () => {
  const offenders = [];
  for (const dir of ['src', 'src/shared', 'bin']) {
    for (const name of readdirSync(here(`../${dir}`))) {
      if (!/\.m?js$/.test(name)) continue;
      const text = readFileSync(here(`../${dir}/${name}`), 'utf8');
      if (/agent-app\/(src|e2e)\//.test(text.replace(/^\s*(\/\/|\*).*$/gm, ''))) offenders.push(`${dir}/${name}`);
    }
  }
  assert.deepEqual(offenders, []);
});
