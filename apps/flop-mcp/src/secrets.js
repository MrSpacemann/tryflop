// Prompts leave this computer for a third-party miner. ask_flop refuses one that
// holds an obvious secret, before anything is bought. A bare 64-hex string is allowed: transaction and
// channel ids look exactly like private keys, so only one labelled as a key, secret or seed is refused.
import { mnemonicValidate } from '@polkadot/util-crypto';

const PEM = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const API_KEY = /\b(?:sk-[A-Za-z0-9_-]{20,}|sk_live_[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})/;
/** A 64-byte secret key in base58 (Solana style) is 87–88 characters. */
const BASE58_KEY = /(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{86,90}(?![1-9A-HJ-NP-Za-km-z])/;
const LABELLED_HEX = /(?:private|secret|seed)[^\n]{0,40}?(?:0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])/i;
const PHRASE_LENGTHS = [12, 15, 18, 21, 24];

/** A recovery phrase: 12, 15, 18, 21 or 24 consecutive words whose BIP-39 checksum is valid. @param {string} text */
function hasRecoveryPhrase(text) {
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  for (const size of PHRASE_LENGTHS) {
    for (let start = 0; start + size <= words.length; start += 1) {
      if (mnemonicValidate(words.slice(start, start + size).join(' '), undefined, true)) return true;
    }
  }
  return false;
}

/**
 * @param {string} text
 * @returns {null | 'pem_private_key' | 'api_key' | 'recovery_phrase' | 'base58_key' | 'labelled_hex_key'}
 */
export function findSecret(text) {
  if (PEM.test(text)) return 'pem_private_key';
  if (API_KEY.test(text)) return 'api_key';
  if (LABELLED_HEX.test(text)) return 'labelled_hex_key';
  if (BASE58_KEY.test(text)) return 'base58_key';
  if (hasRecoveryPhrase(text)) return 'recovery_phrase';
  return null;
}

/** What each kind is called in a message to the user. */
export const SECRET_NAMES = Object.freeze({
  pem_private_key: 'a private key file', api_key: 'an API key or token', recovery_phrase: 'a wallet recovery phrase',
  base58_key: 'a wallet secret key', labelled_hex_key: 'a private key, secret or seed',
});
