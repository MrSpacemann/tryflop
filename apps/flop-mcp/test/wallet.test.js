// tryflop's own wallet (SPEC.md "tryflop"): one per computer and network, 12 words, 0600, never printed, and the same
// derivation as the browser app's wallet so the words restore it anywhere. Words are generated at run time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mnemonicGenerate, mnemonicValidate, cryptoWaitReady } from '@polkadot/util-crypto';
import { Keyring } from '@polkadot/keyring';
import { walletHome } from '../src/home.js';
import { createWallet, loadWallet, normalWords, restoreWallet, walletAddress, walletWords, WalletError } from '../src/wallet.js';

const NET = { genesis: '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800' };
const fresh = () => walletHome(mkdtempSync(join(tmpdir(), 'tryflop-wallet-')), 'testnet');

test('createWallet makes one wallet (0600, its own folder 0700) and returns only the address', async () => {
  const home = fresh();
  const made = await createWallet(home, NET);
  assert.deepEqual(Object.keys(made), ['address']);
  assert.match(made.address, /^5[1-9A-HJ-NP-Za-km-z]{47}$/);
  assert.equal(statSync(home.walletFile).mode & 0o777, 0o600);
  assert.equal(statSync(home.dir).mode & 0o777, 0o700);
  assert.equal(home.dir.endsWith(join('testnet', 'wallet')), true, 'its own folder beside a flop-mcp session key');
  const loaded = await loadWallet(home, NET);
  assert.equal(loaded.address, made.address);
  assert.equal(walletAddress(home, NET), made.address);
});

test('a second createWallet never replaces the first (one wallet per person)', async () => {
  const home = fresh();
  const first = await createWallet(home, NET);
  await assert.rejects(createWallet(home, NET), (e) => e instanceof WalletError && e.code === 'EXISTS');
  assert.equal((await loadWallet(home, NET)).address, first.address);
});

test('the words derive the same address as the browser app\'s wallet (sr25519 from the words, SS58 42)', async () => {
  await cryptoWaitReady();
  const words = mnemonicGenerate(12);
  const home = fresh();
  const restored = await restoreWallet(home, NET, `  ${words.toUpperCase().split(' ').join('   ')} `);
  const app = new Keyring({ type: 'sr25519', ss58Format: 42 }).addFromMnemonic(words, { name: 'Flop agent app', app: 'flop-agent-app' });
  assert.equal(restored.address, app.address);
  assert.equal(walletWords(home, NET), words, 'stored normalised: lower case, single spaces');
});

test('restore refuses bad words (and names no word), and never replaces a wallet already here', async () => {
  await cryptoWaitReady();
  const home = fresh();
  const words = mnemonicGenerate(12).split(' ');
  // A wrong 12th word: one in 16 still passes the checksum (4 bits), so take one the checksum really rejects (review of
  // 6be8437: a fixed "zoo" failed about 1 run in 16).
  const wrongLast = ['zoo', 'abandon', 'ability', 'able', 'about', 'above'].map((w) => [...words.slice(0, 11), w].join(' ')).find((m) => !mnemonicValidate(m));
  assert.ok(wrongLast, 'one of six words fails the checksum');
  // "Names no word": every bad input gets the SAME message, so it cannot repeat any of them. (Checking that no word
  // appears in it failed whenever the random words held "valid" or "order", which the fixed message itself contains.)
  const messages = new Set();
  for (const bad of [words.slice(0, 11).join(' '), wrongLast, '', 'one two three']) {
    await assert.rejects(restoreWallet(home, NET, bad), (e) => e instanceof WalletError && e.code === 'BAD_WORDS' && Boolean(messages.add(e.message)));
  }
  assert.equal(messages.size, 1, 'one fixed message for every bad input');
  await createWallet(home, NET);
  await assert.rejects(restoreWallet(home, NET, mnemonicGenerate(12)), (e) => e instanceof WalletError && e.code === 'EXISTS');
});

test('no function but walletWords hands out the words, and no error message quotes the file', async () => {
  const home = fresh();
  await createWallet(home, NET);
  const words = walletWords(home, NET);
  const loaded = await loadWallet(home, NET);
  assert.ok(!JSON.stringify(Object.keys(loaded)).includes('words'));
  // A damaged file: the message names the file, never its contents.
  const text = readFileSync(home.walletFile, 'utf8');
  writeFileSync(home.walletFile, text.replace('"version": 1', '"version": 2'), { mode: 0o600 });
  await assert.rejects(loadWallet(home, NET), (e) => e instanceof WalletError && e.code === 'DAMAGED' && !e.message.includes(words.split(' ')[0] + ' '));
});

test('a wallet file others can read, or for another network, is refused', async () => {
  const home = fresh();
  await createWallet(home, NET);
  await assert.rejects(loadWallet(home, { genesis: '0x99c172c095340ace980631f9123544c6bebd4839f3437e463533422d8be2d631' }), (/** @type {any} */ e) => e.code === 'WRONG_NETWORK');
  const { chmodSync } = await import('node:fs');
  chmodSync(home.walletFile, 0o644);
  await assert.rejects(loadWallet(home, NET), /chmod 600/);
});

test('no wallet yet: MISSING says to run setup', async () => {
  await assert.rejects(loadWallet(fresh(), NET), (e) => e instanceof WalletError && e.code === 'MISSING' && /tryflop setup/.test(e.message));
});

test('normalWords accepts only 12 valid words, in one form', async () => {
  await cryptoWaitReady();
  const words = mnemonicGenerate(12);
  assert.equal(normalWords(`\n${words.replace(/ /g, '\t')}\n`), words);
  assert.equal(normalWords(mnemonicGenerate(24)), null);
  assert.equal(normalWords('not twelve words'), null);
});
