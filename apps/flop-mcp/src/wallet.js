// tryflop's ONE wallet on this computer (SPEC.md "tryflop"): the agent's own Flop account. It claims the faucet's
// grant itself and pays miners as the channel's agent (no session key, no transfer between wallets, ever). Made from
// 12 recovery words, exactly as the Try Flop browser app makes its wallet (sr25519 from the words, SS58 42), so the
// same words restore it there, in Talisman, SubWallet or Polkadot.js, or with `tryflop restore` on a new computer.
// The words sit in <wallet folder>/wallet.json (0600, like ~/.ssh): the daily run must sign with no human present, so
// they cannot be locked behind a passphrase. No function here returns them except walletWords (for `tryflop backup`,
// which shows them only to a person at a terminal), and no error message ever quotes the file.
import { readFileSync } from 'node:fs';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady, mnemonicGenerate, mnemonicValidate } from '@polkadot/util-crypto';
import { assertPrivateFile, createPrivateFileOnce, ensurePrivateDir, HomeError, SS58_PREFIX } from './home.js';

export class WalletError extends Error {
  /** @param {'EXISTS'|'MISSING'|'WRONG_NETWORK'|'DAMAGED'|'BAD_WORDS'} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'WalletError';
    this.code = code;
  }
}

const keyring = () => new Keyring({ type: 'sr25519', ss58Format: SS58_PREFIX });

/**
 * The words in the one form they are stored and derived from: lower case, single spaces. Null unless they are 12
 * valid BIP39 words (the browser app's rule).
 * @param {string} text @returns {string | null}
 */
export function normalWords(text) {
  const words = String(text ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean).join(' ');
  return words.split(' ').length === 12 && mnemonicValidate(words) ? words : null;
}

/** @param {string} words */
const pairOf = (words) => keyring().addFromMnemonic(words, { name: 'Try Flop agent wallet' });

/**
 * @param {import('./home.js').WalletHome} home @param {{ genesis: string }} network @param {string} words  already normalised
 * @returns {{ address: string }}
 */
function writeWallet(home, { genesis }, words) {
  ensurePrivateDir(home.dir);
  const { address } = pairOf(words);
  const file = { version: 1, kind: 'tryflop-wallet', network: home.network, genesis, address, words, createdAt: new Date().toISOString() };
  if (!createPrivateFileOnce(home.walletFile, `${JSON.stringify(file, null, 2)}\n`)) {
    throw new WalletError('EXISTS', `This computer already has a Try Flop wallet for ${home.network}; it was left unchanged (one wallet per person).`);
  }
  return { address };
}

/**
 * Make the wallet: 12 new words from the operating system's random source. Refuses (EXISTS) when one exists: a
 * second wallet would split one person's activity, and replacing one would strand its FLOP.
 * @param {import('./home.js').WalletHome} home @param {{ genesis: string }} network
 * @returns {Promise<{ address: string }>}  never the words
 */
export async function createWallet(home, network) {
  await cryptoWaitReady();
  return writeWallet(home, network, mnemonicGenerate(12));
}

/**
 * Put a wallet the person already has on this computer, from its 12 words (typed by them: `tryflop restore`). Refuses
 * (EXISTS) when this computer already has one, and (BAD_WORDS) for anything but 12 valid words.
 * @param {import('./home.js').WalletHome} home @param {{ genesis: string }} network @param {string} typed
 * @returns {Promise<{ address: string }>}
 */
export async function restoreWallet(home, network, typed) {
  await cryptoWaitReady();
  const words = normalWords(typed);
  if (!words) throw new WalletError('BAD_WORDS', 'Those are not 12 valid recovery words. Check each word and their order; nothing was saved.');
  return writeWallet(home, network, words);
}

/** @param {import('./home.js').WalletHome} home @param {{ genesis: string }} network */
function readWalletFile(home, { genesis }) {
  try {
    assertPrivateFile(home.walletFile);
  } catch (error) {
    if (error instanceof HomeError && error.code === 'MISSING') {
      throw new WalletError('MISSING', `There is no Try Flop wallet for ${home.network} on this computer yet. Set it up with: tryflop setup`);
    }
    throw error;
  }
  let file;
  try {
    file = JSON.parse(readFileSync(home.walletFile, 'utf8'));
  } catch {
    throw new WalletError('DAMAGED', `${home.walletFile} is damaged (not valid JSON).`);
  }
  if (!file || file.version !== 1 || file.kind !== 'tryflop-wallet' || typeof file.address !== 'string' || typeof file.words !== 'string' || normalWords(file.words) !== file.words) {
    throw new WalletError('DAMAGED', `${home.walletFile} is damaged (missing or malformed fields).`);
  }
  if (file.network !== home.network || file.genesis !== genesis) {
    throw new WalletError('WRONG_NETWORK', `${home.walletFile} belongs to another Flop network than ${home.network}.`);
  }
  return file;
}

/**
 * Load the wallet to sign with.
 * @param {import('./home.js').WalletHome} home @param {{ genesis: string }} network
 * @returns {Promise<{ address: string, pair: import('@polkadot/keyring/types').KeyringPair }>}
 */
export async function loadWallet(home, network) {
  await cryptoWaitReady();
  const file = readWalletFile(home, network);
  const pair = pairOf(file.words);
  if (pair.address !== file.address) throw new WalletError('DAMAGED', `${home.walletFile} is damaged (its address does not match its words).`);
  return { address: pair.address, pair };
}

/**
 * The wallet's address without its key (status, setup's "already set up"). @param {import('./home.js').WalletHome} home
 * @param {{ genesis: string }} network @returns {string}
 */
export const walletAddress = (home, network) => readWalletFile(home, network).address;

/**
 * The 12 words, for `tryflop backup` only: it shows them to a person at a terminal and to nobody else.
 * @param {import('./home.js').WalletHome} home @param {{ genesis: string }} network @returns {string}
 */
export const walletWords = (home, network) => readWalletFile(home, network).words;
