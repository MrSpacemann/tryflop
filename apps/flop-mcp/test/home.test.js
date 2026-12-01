// The connector's private data folder and its settings file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady, encodeAddress, decodeAddress, randomAsU8a } from '@polkadot/util-crypto';
import {
  networkHome, ensurePrivateDir, assertPrivateFile, writePrivateFile, parseSettings, loadSettings, saveSettings, HomeError,
} from '../src/home.js';

await cryptoWaitReady();
const FLOP = 10n ** 18n;
const owner = new Keyring({ type: 'sr25519', ss58Format: 42 }).addFromSeed(randomAsU8a(32)).address;
const fresh = () => mkdtempSync(join(tmpdir(), 'flop-mcp-home-'));
const good = { owner, maxFlopPerAsk: '1', maxFlopPerDay: '5', maxFlopTotal: '20', idleSettleSeconds: 60 };

test('a new network folder is 0700 and files written are 0600', () => {
  const home = networkHome(fresh(), 'devnet');
  ensurePrivateDir(home.dir);
  assert.equal(statSync(home.dir).mode & 0o777, 0o700);
  writePrivateFile(home.settingsFile, '{}');
  assert.equal(statSync(home.settingsFile).mode & 0o777, 0o600);
  assert.equal(home.keyFile, join(home.dir, 'key.json'));
  assert.equal(home.journalDir(owner), join(home.dir, `journal-${owner}`));
});

test('a folder with group or other permission bits is refused, and the message holds the chmod fix', () => {
  const dir = join(fresh(), 'devnet');
  mkdirSync(dir, { mode: 0o755 });
  chmodSync(dir, 0o755);
  assert.throws(() => ensurePrivateDir(dir), (/** @type {any} */ error) => error instanceof HomeError && error.code === 'NOT_PRIVATE' && error.message.includes(`chmod 700 '${dir}'`));
  const file = join(fresh(), 'config.json');
  writeFileSync(file, '{}', { mode: 0o644 });
  chmodSync(file, 0o644);
  assert.throws(() => assertPrivateFile(file), (/** @type {any} */ error) => error.code === 'NOT_PRIVATE' && error.message.includes(`chmod 600 '${file}'`));
});

test('a symlinked folder or key file is refused', () => {
  const base = fresh();
  mkdirSync(join(base, 'elsewhere'), { mode: 0o700 });
  symlinkSync(join(base, 'elsewhere'), join(base, 'devnet'));
  assert.throws(() => ensurePrivateDir(join(base, 'devnet')), (/** @type {any} */ error) => error.code === 'SYMLINK');
  writeFileSync(join(base, 'elsewhere', 'real.json'), '{}', { mode: 0o600 });
  symlinkSync(join(base, 'elsewhere', 'real.json'), join(base, 'key.json'));
  assert.throws(() => assertPrivateFile(join(base, 'key.json')), (/** @type {any} */ error) => error.code === 'SYMLINK');
});

test('a missing file is MISSING, not a crash', () => {
  assert.throws(() => assertPrivateFile(join(fresh(), 'nope.json')), (/** @type {any} */ error) => error.code === 'MISSING');
});

test('parseSettings rejects bad values, and each message names the field', () => {
  /** @type {Array<[any, string]>} */
  const cases = [
    [{ ...good, owner: 'not-an-address' }, 'owner'],
    [{ ...good, maxFlopPerAsk: 'abc' }, 'maxFlopPerAsk'],
    [{ ...good, maxFlopPerDay: '-1' }, 'maxFlopPerDay'],
    [{ ...good, maxFlopTotal: `1.${'1'.repeat(19)}` }, 'maxFlopTotal'],
    [{ ...good, maxFlopPerAsk: '0' }, 'maxFlopPerAsk'],
    [{ ...good, maxFlopPerAsk: '6' }, 'maxFlopPerAsk'],
    [{ ...good, maxFlopPerDay: '21' }, 'maxFlopPerDay'],
    [{ ...good, idleSettleSeconds: 5 }, 'idleSettleSeconds'],
    [{ ...good, idleSettleSeconds: 400 }, 'idleSettleSeconds'],
    [{ ...good, idleSettleSeconds: 60.5 }, 'idleSettleSeconds'],
    [{ ...good, maxFlopPerAsk: 1 }, 'maxFlopPerAsk'],
  ];
  for (const [json, field] of cases) {
    assert.throws(() => parseSettings(json), (/** @type {any} */ error) => error instanceof HomeError && error.code === 'BAD_SETTINGS' && error.message.includes(field), `${field}: ${JSON.stringify(json[field])}`);
  }
  const { maxFlopTotal: _drop, ...missing } = good;
  assert.throws(() => parseSettings(missing), (/** @type {any} */ error) => error.code === 'BAD_SETTINGS' && error.message.includes('maxFlopTotal'));
  assert.throws(() => parseSettings(null), (/** @type {any} */ error) => error.code === 'BAD_SETTINGS');
});

test('parseSettings reads exact amounts and normalises the owner to the SS58 form the keyring uses', () => {
  const other = encodeAddress(decodeAddress(owner), 0);
  assert.notEqual(other, owner);
  const s = parseSettings({ ...good, owner: other, maxFlopPerAsk: '0.000000000000000001' });
  assert.equal(s.owner, owner);
  assert.equal(s.maxFlopPerAsk, 1n);
  assert.equal(s.maxFlopPerDay, 5n * FLOP);
  assert.equal(s.maxFlopTotal, 20n * FLOP);
  assert.equal(s.idleSettleSeconds, 60);
});

test('saveSettings then loadSettings gives back the same exact settings', () => {
  const home = networkHome(fresh(), 'devnet');
  ensurePrivateDir(home.dir);
  const settings = parseSettings({ ...good, maxFlopPerAsk: '0.123456789012345678' });
  saveSettings(home, settings);
  assert.deepEqual(loadSettings(home), settings);
  assert.equal(JSON.parse(readFileSync(home.settingsFile, 'utf8')).maxFlopPerAsk, '0.123456789012345678');
});

test('loadSettings: a file that is not JSON is BAD_SETTINGS', () => {
  const home = networkHome(fresh(), 'devnet');
  ensurePrivateDir(home.dir);
  writeFileSync(home.settingsFile, '{ not json', { mode: 0o600 });
  assert.throws(() => loadSettings(home), (/** @type {any} */ error) => error.code === 'BAD_SETTINGS' && /config\.json/.test(error.message));
});

test('writePrivateFile leaves either the old or the new file, never a partial one', () => {
  const home = networkHome(fresh(), 'devnet');
  ensurePrivateDir(home.dir);
  writePrivateFile(home.settingsFile, 'old');
  writePrivateFile(home.settingsFile, 'new');
  assert.equal(readFileSync(home.settingsFile, 'utf8'), 'new');
  chmodSync(home.dir, 0o500); // the folder cannot take the temporary file
  try {
    assert.throws(() => writePrivateFile(home.settingsFile, 'newer'));
  } finally {
    chmodSync(home.dir, 0o700);
  }
  assert.equal(readFileSync(home.settingsFile, 'utf8'), 'new');
  assert.deepEqual(readdirSync(home.dir), ['config.json'], 'no temporary file is left behind');
  assert.ok(!existsSync(`${home.settingsFile}.tmp`));
});
