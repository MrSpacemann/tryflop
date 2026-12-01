// Where each route keeps its files (SPEC.md "tryflop"). Node built-ins only (see src/files.js).
import { join } from 'node:path';

/**
 * @typedef {{ network: 'devnet'|'testnet', dir: string, keyFile: string, settingsFile: string, ledgerFile: string,
 *   requestsFile: string, answersDir: string, claimFile: string, journalDir: (owner: string) => string }} Home
 *   claimFile: the last faucet claim and transfer to the owner (`flop-mcp claim`, testnet)
 */

/** @param {string} root @param {'devnet'|'testnet'} network @returns {Home} */
export function networkHome(root, network) {
  const dir = join(root, network);
  return {
    network,
    dir,
    keyFile: join(dir, 'key.json'),
    settingsFile: join(dir, 'config.json'),
    ledgerFile: join(dir, 'ledger.jsonl'),
    requestsFile: join(dir, 'requests.jsonl'),
    answersDir: join(dir, 'answers'),
    claimFile: join(dir, 'claim.json'),
    journalDir: (owner) => join(dir, `journal-${owner}`),
  };
}

/**
 * @typedef {Home & { walletFile: string, tryflopFile: string, dailyFile: string, lockFile: string, momentsFile: string }} WalletHome
 *   tryflop's own route (SPEC.md "tryflop"): the agent's ONE wallet and everything it pays with, in a folder of its own so
 *   its ledger, request log, journal and claim record never mix with a flop-mcp session key's in the network folder.
 *   walletFile: the 12 words (0600); tryflopFile: settings (topic, daily minute); dailyFile: what the daily runs did;
 *   lockFile: one daily run at a time; momentsFile: which human moments were already notified
 */

/** @param {string} root @param {'devnet'|'testnet'} network @returns {WalletHome} */
export function walletHome(root, network) {
  const base = networkHome(root, network);
  const dir = join(base.dir, 'wallet');
  return {
    network,
    dir,
    keyFile: join(dir, 'wallet.json'),
    walletFile: join(dir, 'wallet.json'),
    settingsFile: join(dir, 'settings.json'),
    tryflopFile: join(dir, 'settings.json'),
    ledgerFile: join(dir, 'ledger.jsonl'),
    requestsFile: join(dir, 'requests.jsonl'),
    answersDir: join(dir, 'answers'),
    claimFile: join(dir, 'claim.json'),
    dailyFile: join(dir, 'daily.json'),
    lockFile: join(dir, 'daily.lock'),
    momentsFile: join(dir, 'moments.json'),
    journalDir: (owner) => join(dir, `journal-${owner}`),
  };
}

