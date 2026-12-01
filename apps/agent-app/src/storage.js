// Saves the machine's context in the browser (localStorage), versioned.
//
// What is stored: the encrypted keystore (needs the passphrase), the capped session seed (limited
// by design and revocable), faucet attempts, tasks and answers. The spend journal lives in IndexedDB.
// What is never stored: the recovery phrase, the passphrase, or an unlocked key.
import { NETWORK } from './config.js';
import { STATES, initialContext } from './machine.js';

/** Each network keeps its own saved state; devnet keeps v1's key, so v1 data loads unchanged. */
export const storageKey = (name) => (name === 'devnet' ? 'flop-agent-app/v1' : `flop-agent-app/v1/${name}`);
/** The key for the network this page uses. */
export const STORAGE_KEY = storageKey(NETWORK.name);
const PREFIX = 'flop-agent-app/';
const MAX_DONE_TASKS = 200;

export class StorageError extends Error {
  constructor(message, cause) {
    super(message, { cause });
    this.name = 'StorageError';
  }
}

function looksValid(ctx) {
  return ctx && typeof ctx === 'object' && ctx.version === 1 && STATES.includes(ctx.state)
    && (ctx.tasks === undefined || Array.isArray(ctx.tasks));
}

/**
 * @param {Storage} store
 * @param {number} now  used to name a kept copy of unreadable data
 * @param {string} [key]  which network's state (default: this page's network)
 */
export function loadState(store, now, key = STORAGE_KEY) {
  const raw = store.getItem(key);
  if (raw == null) return initialContext();
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  if (!looksValid(parsed)) {
    // Never silently throw away saved data: it may contain the only copy of an encrypted wallet.
    try { store.setItem(`${key}/corrupt/${now}`, raw); } catch { /* best effort */ }
    return initialContext();
  }
  const base = initialContext();
  // v1 kept Flop's gateway allowance key here; v1.1 pays miners directly and never uses it again.
  const { allowance: _retired, ...kept } = parsed;
  return { ...base, ...kept, faucet: { ...base.faucet, ...kept.faucet }, spend: { ...base.spend, ...kept.spend }, direct: { ...base.direct, ...kept.direct } };
}

/** Keep every unfinished or unresolved task; trim answered ones to the newest MAX_DONE_TASKS. */
function trimTasks(tasks) {
  const done = tasks.filter((t) => t.status === 'done');
  if (done.length <= MAX_DONE_TASKS) return tasks;
  const drop = new Set(done.slice(0, done.length - MAX_DONE_TASKS).map((t) => t.id));
  return tasks.filter((t) => !drop.has(t.id));
}

/**
 * Throws StorageError when the browser refuses the write (storage full, blocked, private mode).
 * Callers must treat that as "not saved" and stop before any request that relies on it.
 * @param {Storage} store
 * @param {import('./machine.js').Ctx} ctx
 * @param {string} [key]  which network's state (default: this page's network)
 */
export function saveState(store, ctx, key = STORAGE_KEY) {
  try {
    store.setItem(key, JSON.stringify({ ...ctx, tasks: trimTasks(ctx.tasks) }));
  } catch (error) {
    throw new StorageError('This browser would not save the app\'s data, so nothing was sent.', error);
  }
}

/** Fields that hold a key or what unlocks one, wherever they sit in the context (now or added later). */
const SECRET_FIELDS = new Set(['keystore', 'seed', 'sessionSeed', 'mnemonic', 'passphrase']);

/**
 * A deep copy of the context with every secret left out: what the page's test hook
 * (window.__flopAgentApp) may hand out. The browser tests read states, addresses and statuses only.
 * @template T @param {T} ctx @returns {T}
 */
export function withoutSecrets(ctx) {
  const scrub = (value) => {
    if (Array.isArray(value)) return value.map(scrub);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).filter(([k]) => !SECRET_FIELDS.has(k)).map(([k, v]) => [k, scrub(v)]));
  };
  return scrub(structuredClone(ctx));
}

/**
 * "Forget this device": remove this network's saved state and the copies of unreadable data it kept.
 * Other networks' wallets stay: forgetting a devnet test wallet must never delete a testnet wallet.
 * (Devnet's key is a prefix of testnet's, so only the exact key and its "/corrupt/" copies match.)
 * @param {Storage | {length: number, key: Function, removeItem: Function}} store
 * @param {string} [key]  which network's state (default: this page's network)
 */
export function wipeState(store, key = STORAGE_KEY) {
  const mine = [];
  for (let i = 0; i < store.length; i += 1) {
    const k = store.key(i);
    if (k === key || (k && k.startsWith(`${key}/corrupt/`))) mine.push(k);
  }
  for (const k of mine) store.removeItem(k);
}
