// Public stats, server side, kept free of I/O so it can be tested: which wallets used the app,
// checked on-chain. A wallet counts only when (1) the request is signed by its session key and
// (2) that owner → session-key session exists on Flop's chain. Anyone can re-check each pair.
import { stringToU8a } from '@polkadot/util';
import { decodeAddress, encodeAddress, signatureVerify } from '@polkadot/util-crypto';

const SS58 = 42;

/** The exact text the session key signs to register. */
export const registrationMessage = (genesis, owner, delegate) => `flop-agent-app/register/v1:${genesis}:${owner}:${delegate}`;

function canonical(address) {
  if (typeof address !== 'string' || address.length > 64) return null;
  try {
    return encodeAddress(decodeAddress(address), SS58);
  } catch {
    return null;
  }
}

/**
 * The input and the session key's signature, without any I/O: a request that fails here never reaches
 * the stored list or the chain.
 * @param {any} body  {owner, delegate, signature}
 * @param {string} genesis
 * @returns {{ok: boolean, reason?: 'BAD_INPUT'|'BAD_SIGNATURE'}}
 */
export function checkRegistration(body, genesis) {
  const owner = canonical(body?.owner);
  const delegate = canonical(body?.delegate);
  const signature = body?.signature;
  // Only the standard prefix-42 form: one key re-encoded under other prefixes must not count again.
  if (!owner || !delegate || owner !== body.owner || delegate !== body.delegate || owner === delegate
    || typeof signature !== 'string' || !/^0x[0-9a-f]{128}$/i.test(signature)) {
    return { ok: false, reason: 'BAD_INPUT' };
  }
  let valid = false;
  try {
    valid = signatureVerify(stringToU8a(registrationMessage(genesis, body.owner, body.delegate)), signature, delegate).isValid;
  } catch {
    valid = false;
  }
  return valid ? { ok: true } : { ok: false, reason: 'BAD_SIGNATURE' };
}

/**
 * @param {any} body  {owner, delegate, signature}
 * @param {{genesis: string, chain: {sessionExists: (owner: string, delegate: string) => Promise<boolean>}}} deps
 * @returns {Promise<{ok: boolean, reason?: 'BAD_INPUT'|'BAD_SIGNATURE'|'NO_SESSION'}>}
 */
export async function verifyRegistration(body, { genesis, chain }) {
  const checked = checkRegistration(body, genesis);
  if (!checked.ok) return checked;
  if (!(await chain.sessionExists(body.owner, body.delegate))) return { ok: false, reason: 'NO_SESSION' };
  return { ok: true };
}

/** Flop's chain allows 10 sessions per owner (flopSessionKeys.maxSessionsPerOwner, devnet 13 Nov). */
export const MAX_PAIRS_PER_OWNER = 10;
/** Every network together. */
export const MAX_REGISTRATIONS = 100_000;

/**
 * One registered (owner, session key) pair. `key` is its flopSessionKeys storage key (chain-http.js),
 * kept so the stats never re-derive it; rows saved before it existed have none.
 * @typedef {{ owner: string, delegate: string, registeredAt: number, network: string, key?: string }} Registration
 * Where the list lives: a JSON file (server.mjs) or Cloudflare D1 (src/stats-d1.js).
 * @typedef {{
 *   has: (network: string, owner: string, delegate: string) => Promise<boolean>,
 *   countOwner: (network: string, owner: string) => Promise<number>,
 *   total: () => Promise<number>,
 *   insert: (row: Registration) => Promise<boolean>,
 *   list: (network: string) => Promise<Registration[]>,
 * }} RegistryStore  insert: false when the pair is already there (two requests at once)
 */

/**
 * The list of registered pairs, per network, whatever stores it.
 * @param {RegistryStore} store
 * @param {{ maxRows?: number }} [opts]
 */
export function createRegistry(store, { maxRows = MAX_REGISTRATIONS } = {}) {
  return {
    /** @param {Registration} row @returns {Promise<'added'|'known'|'owner_full'|'full'>} */
    async add(row) {
      if (await store.has(row.network, row.owner, row.delegate)) return 'known';
      if ((await store.total()) >= maxRows) return 'full';
      if ((await store.countOwner(row.network, row.owner)) >= MAX_PAIRS_PER_OWNER) return 'owner_full';
      return (await store.insert(row)) ? 'added' : 'known';
    },
    isFull: async () => (await store.total()) >= maxRows,
    /** Already listed? (one indexed row) @param {string} network @param {string} owner @param {string} delegate */
    has: (network, owner, delegate) => store.has(network, owner, delegate),
    /** One network's rows, in the order they joined. @param {string} network */
    list: (network) => store.list(network),
  };
}

/**
 * A RegistryStore over one in-memory list, saved whole on every insert (server.mjs: a JSON file).
 * Rows saved before networks existed have no `network` and count as devnet (the only network then).
 * @param {{ load: () => any[], save: (list: Registration[]) => void }} io
 * @returns {RegistryStore}
 */
export function listStore(io) {
  const list = io.load().map((p) => ({ ...p, network: p.network ?? 'devnet' }));
  const pairKey = (network, owner, delegate) => `${network}|${owner}|${delegate}`;
  const seen = new Set(list.map((p) => pairKey(p.network, p.owner, p.delegate)));
  return {
    has: async (network, owner, delegate) => seen.has(pairKey(network, owner, delegate)),
    countOwner: async (network, owner) => list.filter((p) => p.network === network && p.owner === owner).length,
    total: async () => list.length,
    async insert(row) {
      const k = pairKey(row.network, row.owner, row.delegate);
      if (seen.has(k)) return false;
      seen.add(k);
      list.push({ owner: row.owner, delegate: row.delegate, registeredAt: row.registeredAt, network: row.network, ...(row.key ? { key: row.key } : {}) });
      io.save(list);
      return true;
    },
    list: async (network) => list.filter((p) => p.network === network),
  };
}

/**
 * @param {{owner: string, delegate: string, registeredAt: number, network?: string}[]} pairs
 * @param {Map<string, {found: boolean, active?: boolean, spentPlanck?: string}>} chainInfo  keyed "owner|delegate"
 * @param {number} now
 */
export function computeStats(pairs, chainInfo, now) {
  let spent = 0n;
  let active = 0;
  const rows = pairs.map((p) => {
    const info = chainInfo.get(`${p.owner}|${p.delegate}`);
    if (info?.found) spent += BigInt(info.spentPlanck ?? '0');
    if (info?.found && info.active) active += 1;
    return { ...p, onChain: info?.found ? { active: Boolean(info.active), spentPlanck: info.spentPlanck ?? '0' } : null };
  });
  return {
    wallets: new Set(pairs.map((p) => p.owner)).size,
    sessions: pairs.length,
    activeSessions: active,
    onChainSpentPlanck: spent.toString(),
    updatedAt: now,
    pairs: rows,
  };
}

/** Rows shown on the stats page (the totals cover everyone). */
const SHOWN = 500;

/**
 * The /api/stats answer: the network, its explorer, the totals, and the newest 500 rows first.
 * @param {{ name: string, explorer: string }} network
 * @param {ReturnType<typeof computeStats>} stats
 */
export function statsBody(network, stats) {
  const pairs = stats.pairs.slice(-SHOWN).reverse()
    .map(({ owner, delegate, registeredAt, network: rowNetwork, onChain }) => ({ owner, delegate, registeredAt, network: rowNetwork, onChain }));
  return { network: network.name, explorer: network.explorer, ...stats, pairs, pairsShown: pairs.length };
}
