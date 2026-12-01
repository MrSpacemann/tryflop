// The user's wallet, entirely in the browser: 12-word phrase, encrypted backup file, restore,
// check words, and the capped session key. Uses @polkadot/keyring and @polkadot/util-crypto only
// (not the Flop SDK), so it runs in Node tests too.
//
// Backup format: the standard polkadot.js keystore JSON (v3: scrypt + xsalsa20-poly1305), so the
// file also opens in Polkadot.js, Talisman and SubWallet, the wallets Flop's faucet page names.
import { Keyring } from '@polkadot/keyring';
import { hexToU8a, stringToU8a, u8aToHex } from '@polkadot/util';
import { cryptoWaitReady, decodeAddress, encodeAddress, mnemonicGenerate, mnemonicValidate } from '@polkadot/util-crypto';

const SS58 = 42;
const MIN_PASSPHRASE = 12;

export class WalletError extends Error {
  /** @param {'WRONG_PASSPHRASE'|'NOT_A_BACKUP'|'BAD_WORDS'} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'WalletError';
    this.code = code;
  }
}

const keyring = () => new Keyring({ type: 'sr25519', ss58Format: SS58 });
const normalise = (address) => encodeAddress(decodeAddress(address), SS58);

/** Load the WebAssembly crypto once, before any other call. */
export const ready = () => cryptoWaitReady();

/** @returns {string} 12 words */
export const newMnemonic = () => mnemonicGenerate(12);

/**
 * @param {string} mnemonic
 * @returns {import('@polkadot/keyring/types').KeyringPair}
 */
export function pairFromMnemonic(mnemonic) {
  const words = String(mnemonic).trim().toLowerCase().split(/\s+/).join(' ');
  if (words.split(' ').length !== 12 || !mnemonicValidate(words)) {
    throw new WalletError('BAD_WORDS', 'Those 12 words are not a valid recovery phrase. Check each word and its order.');
  }
  return keyring().addFromMnemonic(words, { name: 'Flop agent app', app: 'flop-agent-app' });
}

export const addressFromMnemonic = (mnemonic) => pairFromMnemonic(mnemonic).address;

/**
 * The encrypted backup file's contents (a polkadot.js keystore JSON object).
 * @param {string} mnemonic
 * @param {string} passphrase
 */
export function encryptBackup(mnemonic, passphrase) {
  const pair = pairFromMnemonic(mnemonic);
  pair.setMeta({ name: 'Flop agent app', app: 'flop-agent-app', version: 1, whenCreated: Date.now() });
  const json = pair.toJson(passphrase);
  pair.lock();
  return json;
}

function assertBackupShape(json) {
  const ok = json && typeof json === 'object'
    && typeof json.encoded === 'string' && typeof json.address === 'string'
    && Array.isArray(json.encoding?.content) && json.encoding.content[0] === 'pkcs8' && json.encoding.content[1] === 'sr25519'
    && Array.isArray(json.encoding?.type) && json.encoding.type.includes('scrypt') && json.encoding.type.includes('xsalsa20-poly1305');
  if (!ok) throw new WalletError('NOT_A_BACKUP', 'This file is not a wallet backup from this app.');
  try {
    decodeAddress(json.address);
  } catch {
    throw new WalletError('NOT_A_BACKUP', 'This backup file is damaged (its address is not valid).');
  }
}

/**
 * Parse the text of a chosen backup file.
 * @param {string} text
 */
export function parseBackupText(text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new WalletError('NOT_A_BACKUP', 'This file is not a wallet backup (it is not readable JSON).');
  }
  assertBackupShape(json);
  return json;
}

/**
 * Decrypt a backup file. Returns an UNLOCKED pair: call pair.lock() as soon as it has signed.
 * @param {any} json
 * @param {string} passphrase
 */
export function unlockBackup(json, passphrase) {
  assertBackupShape(json);
  const pair = keyring().addFromJson(json);
  try {
    pair.decodePkcs8(passphrase);
  } catch {
    throw new WalletError('WRONG_PASSPHRASE', 'That passphrase does not open this backup.');
  }
  // The address is stored next to the encrypted key in plain text; make sure they belong together.
  if (pair.address !== normalise(json.address)) {
    pair.lock();
    throw new WalletError('NOT_A_BACKUP', 'This backup file is damaged (its address does not match its key).');
  }
  return pair;
}

/**
 * Three distinct word positions (1–12), in order, for the "type back 3 words" check.
 * @returns {number[]}
 */
export function pickCheckWords() {
  const picked = new Set();
  const buf = new Uint32Array(1);
  while (picked.size < 3) {
    globalThis.crypto.getRandomValues(buf);
    picked.add((buf[0] % 12) + 1);
  }
  return [...picked].sort((a, b) => a - b);
}

/**
 * @param {string} mnemonic
 * @param {number[]} positions  1-based
 * @param {string[]} typed
 */
export function checkWordsMatch(mnemonic, positions, typed) {
  const words = mnemonic.trim().split(/\s+/);
  if (!Array.isArray(typed) || typed.length !== positions.length) return false;
  return positions.every((p, i) => String(typed[i] ?? '').trim().toLowerCase() === words[p - 1]);
}

/** Words and keyboard or alphabet runs that leaked-password lists (and this app's own theme) start with. */
const COMMON_WORDS = ['password', 'passw0rd', 'qwerty', 'qwertz', 'azerty', 'iloveyou', 'letmein', 'welcome', 'admin', 'monkey',
  'dragon', 'sunshine', 'princess', 'football', 'baseball', 'master', 'shadow', 'superman', 'trustno', 'secret', 'changeme',
  'hello', 'freedom', 'whatever', 'starwars', 'pokemon', 'flop', 'wallet', 'crypto', 'bitcoin', 'testnet', 'devnet', 'airdrop'];
const RUNS = ['0123456789', 'abcdefghijklmnopqrstuvwxyz', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm',
  // Keyboard column walks ("1qaz2wsx…"), the two-row zigzags ("1q2w3e…", "q1w2e3…") and the symbols above the digits.
  '1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik9ol0p', '1q2w3e4r5t6y7u8i9o0p', 'q1w2e3r4t5y6u7i8o9p0', '!@#$%^&*()'];
/** Every stretch of 3+ characters of a run, either way round, longest first. */
const RUN_PIECES = RUNS.flatMap((run) => [run, [...run].reverse().join('')])
  .flatMap((run) => Array.from({ length: run.length - 2 }, (_, len) => Array.from({ length: run.length - len - 2 }, (_, at) => run.slice(at, at + len + 3))).flat())
  .sort((a, b) => b.length - a.length);
/** The usual letter swaps ("p@ssw0rd", "sunsh1ne"), undone; "1" can stand for "i" or "l". */
const SWAPS = Object.freeze({ '@': 'a', 4: 'a', 0: 'o', '!': 'i', 3: 'e', $: 's', 5: 's', 7: 't' });
const unswap = (text, one) => [...text].map((c) => (c === '1' ? one : SWAPS[c] ?? c)).join('');
/** Only the start is checked: a longer passphrase is long enough, and a huge paste stays fast. */
const CHECKED_CHARS = 128;

/** What is left once common words, runs and repeated characters are taken out. @param {string} text */
function leftover(text) {
  let rest = text;
  for (const piece of [...COMMON_WORDS, ...RUN_PIECES]) rest = rest.split(piece).join('');
  return rest.replace(/(.)\1{2,}/g, '');
}

/**
 * True when little is left, as typed or with the usual letter swaps undone, including the swaps in what
 * is left once the runs are out ("P@ssword12345678": unswapping first would turn the digits into letters).
 * A speed bump against the most common choices, not a strength meter (security audit, 24 Nov 2026).
 * @param {string} p
 */
function mostlyCommon(p) {
  const lower = p.toLowerCase().slice(0, CHECKED_CHARS);
  const typed = leftover(lower);
  if (typed.length < 8) return true;
  return ['i', 'l'].some((one) => leftover(unswap(lower, one)).length < 8 || leftover(unswap(typed, one)).length < 8);
}

/**
 * The backup file and this device's copy can be attacked offline, so refuse the weakest choices.
 * One guess costs an attacker ~0.2 s per CPU core (the keystore's scrypt, N=2^17), so a passphrase
 * from a leaked-password list falls in hours (security audit, 24 Nov 2026): refuse ones that are
 * mostly common words, keyboard or alphabet runs and repeats.
 * @param {string} passphrase
 * @returns {null|'TOO_SHORT'|'TOO_SIMPLE'|'TOO_COMMON'}
 */
export function validatePassphrase(passphrase) {
  const p = String(passphrase ?? '');
  if (p.trim().length < MIN_PASSPHRASE) return 'TOO_SHORT';
  if (new Set(p).size < 6) return 'TOO_SIMPLE';
  if (mostlyCommon(p)) return 'TOO_COMMON';
  return null;
}

/**
 * A fresh session key: a capped delegate that can only do what the on-chain session allows.
 * @returns {{seed: string, delegate: string}}
 */
export function newSessionKey() {
  const seed = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const pair = keyring().addFromSeed(seed);
  return { seed: u8aToHex(seed), delegate: pair.address };
}

/** @param {string} seedHex */
export const pairFromSessionSeed = (seedHex) => keyring().addFromSeed(hexToU8a(seedHex));

/**
 * Sign text with the session key (used to prove a stats registration came from this app).
 * @param {string} seedHex
 * @param {string} text
 * @returns {string} 0x-hex signature
 */
export function signText(seedHex, text) {
  return u8aToHex(pairFromSessionSeed(seedHex).sign(stringToU8a(text)));
}
