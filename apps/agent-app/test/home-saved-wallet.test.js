// The home page's "Back to your wallet": does this browser hold a saved wallet, and on which network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SAVED_KEYS, SAVED_STATES, savedWalletNetwork, hasSavedWallet, heroLinks } from '../src/home/saved-wallet.js';
import { storageKey } from '../src/storage.js';
import { STATES } from '../src/machine.js';

/** A storage holding these keys. @param {Record<string, string>} entries */
const store = (entries) => ({ getItem: (/** @type {string} */ k) => (Object.hasOwn(entries, k) ? entries[k] : null) });
const withWallet = JSON.stringify({ version: 1, state: 'READY', wallet: { address: '5AAA' } });

test('the key names are the app\'s own', () => {
  assert.equal(SAVED_KEYS.devnet, storageKey('devnet'));
  assert.equal(SAVED_KEYS.testnet, storageKey('testnet'));
});

test('the state names are the app\'s own', () => {
  assert.deepEqual([...SAVED_STATES], [...STATES]);
});

test('saved data the app itself would refuse (another version, an unknown state, tasks not a list) → none', () => {
  const saved = (over) => store({ [SAVED_KEYS.devnet]: JSON.stringify({ version: 1, state: 'READY', wallet: { address: '5AAA' }, ...over }) });
  assert.equal(savedWalletNetwork(saved({})), 'devnet', 'the plain case still counts');
  assert.equal(savedWalletNetwork(saved({ tasks: [] })), 'devnet', 'a task list counts');
  assert.equal(savedWalletNetwork(saved({ version: 2 })), null);
  assert.equal(savedWalletNetwork(saved({ state: 'SOMETHING_NEW' })), null);
  assert.equal(savedWalletNetwork(saved({ state: undefined })), null);
  assert.equal(savedWalletNetwork(saved({ tasks: {} })), null);
});

test('a devnet wallet → devnet; only a testnet one → testnet; both → testnet (the default)', () => {
  assert.equal(savedWalletNetwork(store({ [SAVED_KEYS.devnet]: withWallet })), 'devnet');
  assert.equal(savedWalletNetwork(store({ [SAVED_KEYS.testnet]: withWallet })), 'testnet');
  // Both: the default network (testnet since 27 Nov 2026) wins.
  assert.equal(savedWalletNetwork(store({ [SAVED_KEYS.devnet]: withWallet, [SAVED_KEYS.testnet]: withWallet })), 'testnet');
});

test('no wallet in it, a wallet without an address, text that is not JSON, only a kept corrupt copy, or a storage that throws → none', () => {
  assert.equal(savedWalletNetwork(store({})), null);
  assert.equal(savedWalletNetwork(store({ [SAVED_KEYS.devnet]: JSON.stringify({ version: 1, state: 'LANDING' }) })), null);
  assert.equal(savedWalletNetwork(store({ [SAVED_KEYS.devnet]: JSON.stringify({ version: 1, state: 'READY', wallet: null }) })), null);
  assert.equal(savedWalletNetwork(store({ [SAVED_KEYS.devnet]: JSON.stringify({ version: 1, wallet: { address: '' } }) })), null);
  assert.equal(savedWalletNetwork(store({ [SAVED_KEYS.devnet]: '{not json' })), null);
  assert.equal(savedWalletNetwork(store({ [`${SAVED_KEYS.devnet}/corrupt/1795700000000`]: withWallet })), null);
  assert.equal(savedWalletNetwork({ getItem: () => { throw new Error('SecurityError: storage is blocked'); } }), null);
});

test('hasSavedWallet answers per network (the app\'s start screen offers a wallet saved on another one)', () => {
  const both = store({ [SAVED_KEYS.devnet]: withWallet });
  assert.equal(hasSavedWallet(both, 'devnet'), true);
  assert.equal(hasSavedWallet(both, 'testnet'), false);
  assert.equal(hasSavedWallet(store({}), 'devnet'), false);
});

// The launch copy above the buttons promises testnet (the default), so the main button never leads to devnet.
test('hero buttons: the default network\'s wallet → back to it; only a devnet wallet → start on the default; none → "Make your wallet"', () => {
  assert.deepEqual(heroLinks('testnet', 'testnet'), { back: 'app', start: 'app' });
  // Plain app: its first screen says the devnet wallet is still here and links to it (app#start would skip that screen).
  assert.deepEqual(heroLinks('devnet', 'testnet'), { back: null, start: 'app' });
  assert.deepEqual(heroLinks(null, 'testnet'), { back: null, start: 'app#start' });
});
