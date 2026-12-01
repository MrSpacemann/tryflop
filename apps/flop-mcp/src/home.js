// The connector's private data folder: ~/.flop-mcp/<network>/ (FLOP_MCP_HOME replaces
// ~/.flop-mcp). Folders 0700, files 0600, no symbolic links, like ~/.ssh: anything looser is refused with
// the command that fixes it. Settings are exact FLOP amounts kept as decimal strings in config.json.
import { readFileSync } from 'node:fs';
import { decodeAddress, encodeAddress } from '@polkadot/util-crypto';
import { assertPrivateFile, ensurePrivateDir, HomeError, writePrivateFile } from './files.js';
import { PLANCK_PER_FLOP, toPlanck } from './shared/units.js';

export { homeRoot } from './roots.js';
export { assertPrivateFile, createPrivateFileOnce, ensurePrivateDir, HomeError, writePrivateFile } from './files.js';
export { networkHome, walletHome } from './layout.js';
/** @typedef {import('./layout.js').Home} Home */
/** @typedef {import('./layout.js').WalletHome} WalletHome */

/** SS58 prefix the keyring and the agent app use; addresses are compared as strings, so one form only. */
export const SS58_PREFIX = 42;

/**
 * @typedef {{ owner: string, maxFlopPerAsk: bigint, maxFlopPerDay: bigint, maxFlopTotal: bigint, idleSettleSeconds: number }} Settings
 */

export const DEFAULT_LIMITS = Object.freeze({ maxFlopPerAsk: '1', maxFlopPerDay: '5', maxFlopTotal: '20', idleSettleSeconds: 60 });
/**
 * The local limits a new set-up gets on each network. Per answer: a round amount above one channel's escrow on that
 * network's miners, or every first question is refused (nothing bought, nothing answered): devnet's ecamli opens at
 * 0.89 FLOP (23 Nov 2026), testnet's listed miners at 0.47 and 0.95 FLOP (28 Nov 2026); never above the
 * 2 FLOP any one channel may take (DIRECT.maxChannelPlanck).
 */
const NETWORK_LIMITS = Object.freeze({ devnet: DEFAULT_LIMITS, testnet: Object.freeze({ ...DEFAULT_LIMITS, maxFlopPerAsk: '2' }) });
/** @param {string} network @returns {{ maxFlopPerAsk: string, maxFlopPerDay: string, maxFlopTotal: string, idleSettleSeconds: number }} */
export const defaultLimits = (network) => (Object.hasOwn(NETWORK_LIMITS, network) ? NETWORK_LIMITS[/** @type {'devnet'|'testnet'} */ (network)] : DEFAULT_LIMITS);
const AMOUNTS = /** @type {const} */ (['maxFlopPerAsk', 'maxFlopPerDay', 'maxFlopTotal']);

/** @param {string} field @param {unknown} value @returns {bigint} */
function amount(field, value) {
  if (typeof value !== 'string') throw new HomeError('BAD_SETTINGS', `config.json: ${field} must be a FLOP amount in quotes, like "1" or "0.5".`);
  let planck;
  try {
    planck = toPlanck(value);
  } catch {
    throw new HomeError('BAD_SETTINGS', `config.json: ${field} must be a FLOP amount like "1" or "0.5" (at most 18 decimals), not ${JSON.stringify(value)}.`);
  }
  if (planck <= 0n) throw new HomeError('BAD_SETTINGS', `config.json: ${field} must be more than 0.`);
  return planck;
}

/** Validate config.json's content. Every field is required: nothing falls back to a default silently. @returns {Settings} */
export function parseSettings(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new HomeError('BAD_SETTINGS', 'config.json must hold an object with owner and the limits.');
  for (const field of ['owner', ...AMOUNTS, 'idleSettleSeconds']) {
    if (!(field in json)) throw new HomeError('BAD_SETTINGS', `config.json is missing ${field}.`);
  }
  let owner;
  try {
    owner = encodeAddress(decodeAddress(json.owner), SS58_PREFIX);
  } catch {
    throw new HomeError('BAD_SETTINGS', 'config.json: owner must be your wallet\'s Flop address.');
  }
  const [perAsk, perDay, total] = AMOUNTS.map((field) => amount(field, json[field]));
  if (perAsk > perDay) throw new HomeError('BAD_SETTINGS', 'config.json: maxFlopPerAsk cannot be more than maxFlopPerDay.');
  if (perDay > total) throw new HomeError('BAD_SETTINGS', 'config.json: maxFlopPerDay cannot be more than maxFlopTotal.');
  const idle = json.idleSettleSeconds;
  if (!Number.isInteger(idle) || idle < 10 || idle > 300) throw new HomeError('BAD_SETTINGS', 'config.json: idleSettleSeconds must be a whole number from 10 to 300.');
  return { owner, maxFlopPerAsk: perAsk, maxFlopPerDay: perDay, maxFlopTotal: total, idleSettleSeconds: idle };
}

/** Planck as an exact decimal FLOP string ("0.5", "20", "0.000000000000000001"). @param {bigint} planck */
export function planckToDecimal(planck) {
  const whole = planck / PLANCK_PER_FLOP;
  const fraction = (planck % PLANCK_PER_FLOP).toString().padStart(18, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}

/** @param {Home} home @returns {Settings} */
export function loadSettings(home) {
  assertPrivateFile(home.settingsFile);
  let json;
  try {
    json = JSON.parse(readFileSync(home.settingsFile, 'utf8'));
  } catch {
    throw new HomeError('BAD_SETTINGS', `config.json is not valid JSON (${home.settingsFile}).`);
  }
  return parseSettings(json);
}

/** @param {Home} home @param {Settings} settings */
export function saveSettings(home, settings) {
  ensurePrivateDir(home.dir);
  writePrivateFile(home.settingsFile, `${JSON.stringify({
    owner: settings.owner,
    maxFlopPerAsk: planckToDecimal(settings.maxFlopPerAsk),
    maxFlopPerDay: planckToDecimal(settings.maxFlopPerDay),
    maxFlopTotal: planckToDecimal(settings.maxFlopTotal),
    idleSettleSeconds: settings.idleSettleSeconds,
  }, null, 2)}\n`);
}
