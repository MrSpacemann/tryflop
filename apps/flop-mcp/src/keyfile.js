// The connector's own session key: made on this computer from the operating
// system's random source, kept in <home>/key.json (0600), never printed, never sent anywhere. The owner's
// wallet grants this key's public address a capped, compute-only spending session on Flop's chain.
// No error message ever quotes the file: it holds the seed.
import { readFileSync } from 'node:fs';
import { Keyring } from '@polkadot/keyring';
import { hexToU8a, u8aToHex } from '@polkadot/util';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { assertPrivateFile, createPrivateFileOnce, ensurePrivateDir, HomeError, SS58_PREFIX } from './home.js';

export class KeyError extends Error {
  /** @param {'EXISTS'|'MISSING'|'WRONG_NETWORK'|'DAMAGED'} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'KeyError';
    this.code = code;
  }
}

const keyring = () => new Keyring({ type: 'sr25519', ss58Format: SS58_PREFIX });

/**
 * Make this network's session key. Refuses (EXISTS) when one exists: replacing it would orphan the
 * spending limit the owner granted to the old address.
 * @param {import('./home.js').Home} home @param {{ genesis: string }} network
 * @returns {Promise<{ address: string }>}
 */
export async function createKey(home, { genesis }) {
  await cryptoWaitReady();
  ensurePrivateDir(home.dir);
  const seed = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const { address } = keyring().addFromSeed(seed);
  const file = { version: 1, network: home.network, genesis, address, seed: u8aToHex(seed), createdAt: new Date().toISOString() };
  const made = createPrivateFileOnce(home.keyFile, `${JSON.stringify(file, null, 2)}\n`);
  seed.fill(0);
  if (!made) throw new KeyError('EXISTS', `${home.network} already has a session key (${home.keyFile}); it was left unchanged.`);
  return { address };
}

/**
 * Load this network's session key.
 * @param {import('./home.js').Home} home @param {{ genesis: string }} network
 * @returns {Promise<{ address: string, pair: import('@polkadot/keyring/types').KeyringPair }>}
 */
export async function loadKey(home, { genesis }) {
  await cryptoWaitReady();
  try {
    assertPrivateFile(home.keyFile);
  } catch (error) {
    if (error instanceof HomeError && error.code === 'MISSING') {
      throw new KeyError('MISSING', `There is no ${home.network} session key yet. Make one with: flop-mcp init --owner <your wallet address> --network ${home.network}`);
    }
    throw error;
  }
  let file;
  try {
    file = JSON.parse(readFileSync(home.keyFile, 'utf8'));
  } catch {
    throw new KeyError('DAMAGED', `${home.keyFile} is damaged (not valid JSON).`);
  }
  if (!file || file.version !== 1 || typeof file.seed !== 'string' || !/^0x[0-9a-f]{64}$/.test(file.seed) || typeof file.address !== 'string') {
    throw new KeyError('DAMAGED', `${home.keyFile} is damaged (missing or malformed fields).`);
  }
  if (file.network !== home.network || file.genesis !== genesis) {
    throw new KeyError('WRONG_NETWORK', `${home.keyFile} belongs to another Flop network than ${home.network}.`);
  }
  const pair = keyring().addFromSeed(hexToU8a(file.seed));
  if (pair.address !== file.address) throw new KeyError('DAMAGED', `${home.keyFile} is damaged (its address does not match its key).`);
  return { address: pair.address, pair };
}
