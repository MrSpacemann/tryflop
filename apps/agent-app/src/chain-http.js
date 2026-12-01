// Reading Flop's chain over HTTPS JSON-RPC without its metadata: Cloudflare's stats code (functions/api).
// Only flopSessionKeys.sessions is read, and only the fields the stats need. Its storage key and value
// layout were read from devnet's metadata (runtime spec 1014034, 23 Nov 2026) and are pinned to real
// storage by test/chain-http.test.js (fixture from e2e/capture-session-storage.mjs). A value that does
// not fit the layout throws, so a runtime upgrade that changes it shows up as an error, never as wrong
// numbers. Every read asks for the chain's genesis in the same HTTP request (one request reaches one
// node), and nothing that could not be read is ever reported as "no session".
import { hexToU8a, u8aConcat, u8aToHex } from '@polkadot/util';
import { blake2AsU8a, decodeAddress } from '@polkadot/util-crypto';

/**
 * twox128("FlopSessionKeys") ++ twox128("Sessions"); then Blake2_128Concat(owner) ++ Blake2_128Concat(delegate),
 * so a key is 0x + 64 + (32 + 64) + (32 + 64) hex characters and holds both raw account ids.
 */
const SESSIONS_PREFIX = '0x26d6680094539fc341d5ea8ffc79d76f028685274e698e781f7f2766cba0cc83';
const KEY_HEX_LENGTH = 2 + 64 + 96 + 96;
const KEY_OWNER = [98, 162];
const KEY_DELEGATE = [194, 258];
/** state_queryStorageAt with every key at once failed on devnet (18,016 keys); 200 took ~1.6 s (23 Nov). */
const BATCH_SIZE = 200;
const TIMEOUT_MS = 30_000;

/** @param {Uint8Array} bytes */
const blake2128Concat = (bytes) => u8aConcat(blake2AsU8a(bytes, 128), bytes);

/**
 * Where flopSessionKeys.sessions(owner, delegate) is stored.
 * @param {string} owner @param {string} delegate  SS58 addresses
 * @returns {string} 0x-prefixed hex
 */
export function sessionStorageKey(owner, delegate) {
  return SESSIONS_PREFIX + u8aToHex(u8aConcat(blake2128Concat(decodeAddress(owner)), blake2128Concat(decodeAddress(delegate))), -1, false);
}

const layoutError = () => new Error('session value does not fit the known layout (did a runtime upgrade change flopSessionKeys?)');

/**
 * The fields the stats need from a stored SessionToken: owner, delegate (32 bytes each), spending_cap,
 * per_tx_limit, daily_cap, epoch_spent (u128 each), epoch_start (u32), spent (u128), expires_at (u32),
 * allowed_pallets (Vec<Vec<u8>>), active (bool); integers little-endian, as SCALE encodes them. The
 * value's owner and delegate must be the ones its storage key names (compared as hex: decoding the
 * SS58 addresses again cost ~20 µs a pair, measured 23 Nov).
 * @param {string} valueHex  the raw storage value
 * @param {string} keyHex  the storage key it was read from (sessionStorageKey)
 * @returns {{ active: boolean, expiresAt: number, spentPlanck: string }}
 */
export function decodeSession(valueHex, keyHex) {
  const key = String(keyHex).toLowerCase();
  if (key.length !== KEY_HEX_LENGTH || !key.startsWith(SESSIONS_PREFIX)) throw new Error('not a session key');
  const bytes = hexToU8a(valueHex);
  const need = (end) => { if (end > bytes.length) throw layoutError(); };
  const u32At = (at) => { need(at + 4); return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16)) + bytes[at + 3] * 0x1000000; };
  const u128At = (at) => {
    need(at + 16);
    let v = 0n;
    for (let i = 15; i >= 0; i -= 1) v = (v << 8n) | BigInt(bytes[at + i]);
    return v;
  };
  /** SCALE compact integer (the 1-, 2- and 4-byte forms; anything larger is not a sane length here). */
  const compactAt = (at) => {
    need(at + 1);
    const mode = bytes[at] & 3;
    if (mode === 0) return [bytes[at] >> 2, at + 1];
    if (mode === 1) { need(at + 2); return [(bytes[at] | (bytes[at + 1] << 8)) >> 2, at + 2]; }
    if (mode === 2) return [Math.floor(u32At(at) / 4), at + 4];
    throw layoutError();
  };
  const spent = u128At(132);
  const expiresAt = u32At(148);
  let [count, at] = compactAt(152);
  for (let i = 0; i < count; i += 1) {
    const [len, next] = compactAt(at);
    at = next + len;
    need(at);
  }
  need(at + 1);
  if (at + 1 !== bytes.length || bytes[at] > 1) throw layoutError();
  const value = String(valueHex).toLowerCase();
  if (value.slice(2, 66) !== key.slice(...KEY_OWNER) || value.slice(66, 130) !== key.slice(...KEY_DELEGATE)) {
    throw new Error('session value does not belong to the (owner, session key) pair its key names');
  }
  return { active: bytes[at] === 1, expiresAt, spentPlanck: spent.toString() };
}

/**
 * One HTTP request with several JSON-RPC calls; answers matched by id. Throws on anything but a
 * complete, error-free answer, and when the node serves another chain.
 * @param {{ rpcHttp: string, genesis: string }} network
 * @param {[string, unknown[]][]} calls  [method, params]; the genesis check is added first
 * @param {typeof fetch} fetchImpl @param {number} timeoutMs
 * @returns {Promise<any[]>} the results of `calls`, in order
 */
export async function rpcBatch(network, calls, fetchImpl, timeoutMs) {
  const body = [['chain_getBlockHash', [0]], ...calls].map(([method, params], i) => ({ jsonrpc: '2.0', id: i + 1, method, params }));
  // A plain timer, not AbortSignal.timeout(): Node does not wait for that one's timer, and the limit must
  // also cover reading the answer's body.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error(`${network.rpcHttp} did not answer within ${timeoutMs} ms`)), timeoutMs);
  let answers;
  try {
    const res = await fetchImpl(network.rpcHttp, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: abort.signal });
    if (!res.ok) throw new Error(`${network.rpcHttp} answered HTTP ${res.status}`);
    try { answers = await res.json(); } catch { throw new Error(`${network.rpcHttp} answered something that is not JSON`); }
  } finally {
    clearTimeout(timer);
  }
  if (!Array.isArray(answers)) throw new Error(`${network.rpcHttp} did not answer the batch`);
  const byId = new Map(answers.map((a) => [a?.id, a]));
  const results = body.map((call) => {
    const a = byId.get(call.id);
    if (!a || a.error || !('result' in a)) throw new Error(`${call.method}: ${a?.error ? `${a.error.message} (${a.error.code})` : 'no answer'}`);
    return a.result;
  });
  if (results[0] !== network.genesis) throw new Error(`${network.rpcHttp} serves another chain than expected`);
  return results.slice(1);
}

/**
 * Does flopSessionKeys.sessions(owner, delegate) exist? (Any stored value counts, active or not.)
 * @param {{ rpcHttp: string, genesis: string }} network
 * @param {string} owner @param {string} delegate
 * @param {typeof fetch} [fetchImpl]
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<boolean>}
 */
export async function sessionExistsHttp(network, owner, delegate, fetchImpl = fetch, { timeoutMs = TIMEOUT_MS } = {}) {
  const [value] = await rpcBatch(network, [['state_getStorage', [sessionStorageKey(owner, delegate)]]], fetchImpl, timeoutMs);
  if (value === null) return false;
  if (typeof value === 'string' && /^0x(?:[0-9a-f]{2})+$/i.test(value)) return true;
  throw new Error('state_getStorage answered neither a value nor null');
}

/**
 * The stats read: for each pair, whether its session exists, is active (flag set and not past its end
 * block at the node's head) and how much it has spent. `key` may be passed precomputed.
 * @param {{ rpcHttp: string, genesis: string }} network
 * @param {{ owner: string, delegate: string, key?: string }[]} pairs
 * @param {{ fetchImpl?: typeof fetch, batchSize?: number, timeoutMs?: number }} [opts]
 * @returns {Promise<({ found: false } | { found: true, active: boolean, spentPlanck: string })[]>} in the order of `pairs`
 */
export async function sessionInfosHttp(network, pairs, { fetchImpl = fetch, batchSize = BATCH_SIZE, timeoutMs = TIMEOUT_MS } = {}) {
  const out = [];
  for (let i = 0; i < pairs.length; i += batchSize) {
    const chunk = pairs.slice(i, i + batchSize);
    const keys = chunk.map((p) => p.key ?? sessionStorageKey(p.owner, p.delegate));
    const [header, sets] = await rpcBatch(network, [['chain_getHeader', []], ['state_queryStorageAt', [keys]]], fetchImpl, timeoutMs);
    const head = Number(header?.number);
    if (!Number.isSafeInteger(head) || !Array.isArray(sets)) throw new Error('unexpected answer to chain_getHeader / state_queryStorageAt');
    const values = new Map();
    for (const set of sets) for (const [k, v] of set?.changes ?? []) values.set(String(k).toLowerCase(), v);
    chunk.forEach((pair, j) => {
      const key = keys[j].toLowerCase();
      if (!values.has(key)) throw new Error('state_queryStorageAt left a session out');
      const value = values.get(key);
      if (value === null) { out.push({ found: false }); return; }
      const s = decodeSession(value, keys[j]);
      out.push({ found: true, active: s.active && s.expiresAt > head, spentPlanck: s.spentPlanck });
    });
  }
  return out;
}
