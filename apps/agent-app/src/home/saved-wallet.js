// Whether this browser already holds a wallet saved by the app (at /app; same site, so the same storage),
// and on which network, for the home page's "Back to your wallet". It reads only whether the app would load
// what is saved and whether a wallet address is in it, and sends nothing anywhere. The key names are the app's own (src/storage.js, storageKey),
// copied rather than imported so the home page's bundle stays free of the app's code.

export const SAVED_KEYS = Object.freeze({ devnet: 'flop-agent-app/v1', testnet: 'flop-agent-app/v1/testnet' });
/** The app's state names (src/machine.js, STATES), copied for the same reason; a test keeps them equal. */
export const SAVED_STATES = Object.freeze([
  'LANDING', 'CREATE_WALLET', 'BACKUP', 'RESTORE_WALLET', 'VERIFY_HUMAN', 'CLAIM_FAUCET',
  'FAUCET_REFUSED', 'FAUCET_UNAVAILABLE', 'WAIT_FOR_BALANCE', 'FAUCET_UNCONFIRMED', 'FUNDED',
  'GRANT_SESSION', 'READY', 'OPENING', 'SPENDING', 'SETTLING', 'MINER_UNAVAILABLE', 'PAUSED',
  'CHAIN_PENDING', 'NEEDS_FEES', 'DONE_THIS_WEEK', 'AGENTS',
]);

/**
 * Whether this browser holds a wallet the app would load on `network`. Read-only: it never sets anything aside.
 * @param {Pick<Storage, 'getItem'>} storage @param {'devnet' | 'testnet'} network
 */
export function hasSavedWallet(storage, network) {
  try {
    const saved = JSON.parse(storage.getItem(SAVED_KEYS[network]) ?? 'null');
    // Only what the app itself would load (its looksValid in src/storage.js): it sets anything else
    // aside, so a way back to it would land on its first screen.
    const loads = saved !== null && typeof saved === 'object' && saved.version === 1 && SAVED_STATES.includes(saved.state)
      && (saved.tasks === undefined || Array.isArray(saved.tasks));
    const address = saved?.wallet?.address;
    return loads && typeof address === 'string' && address.length > 0;
  } catch {
    // Unreadable, blocked or not JSON: no wallet to go back to from here.
    return false;
  }
}

/**
 * @param {Pick<Storage, 'getItem'>} storage
 * @returns {'devnet' | 'testnet' | null}
 */
export function savedWalletNetwork(storage) {
  // Testnet first: it is the default network since 27 Nov 2026, so a browser holding both goes back to it.
  for (const network of /** @type {const} */ (['testnet', 'devnet'])) if (hasSavedWallet(storage, network)) return network;
  return null;
}

/**
 * Where the hero's buttons lead, by the wallet this browser holds (savedWalletNetwork's answer):
 *   the default network's wallet → "Back to your wallet", to plain `app`;
 *   only another network's wallet (devnet, made before testnet became the default on 27 Nov 2026) → still
 *     "Start for free", but to plain `app`, whose first screen says that wallet is still here and links to it:
 *     the page above promises the default network, so its main button must not lead to another one;
 *   none → "Start for free", to `app#start` (straight to "Make your wallet").
 * @param {'devnet' | 'testnet' | null} saved @param {string} defaultName
 * @returns {{ back: string | null, start: string }}  back: the "Back to your wallet" link, or null to keep "Start for free"
 */
export function heroLinks(saved, defaultName) {
  if (saved === defaultName) return { back: 'app', start: 'app' };
  if (saved) return { back: null, start: 'app' };
  return { back: null, start: 'app#start' };
}
