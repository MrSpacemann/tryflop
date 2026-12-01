// Sends the SDK's miner requests to this page's own relay (/relay/<miner id>/…), because miners send
// no CORS headers and a browser cannot call them directly (checked 23 Nov 2026). The SDK keeps seeing,
// and signing, the miner's real address and paths: some of its signed calls sign `new URL(url).pathname`,
// so a relay prefix must stay invisible to it. Only exact allowlisted miner origins are rewritten.

/**
 * The relay address for an allowlisted miner's URL, or null for anything else.
 * @param {string} url
 * @param {readonly import('./config.js').Miner[]} miners
 * @param {string} origin  this page's origin, e.g. location.origin
 * @returns {string|null}
 */
export function rewriteMinerUrl(url, miners, origin) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.username || u.password) return null;
  const miner = miners.find((m) => new URL(m.endpoint).origin === u.origin);
  if (!miner) return null;
  return `${origin}/relay/${miner.id}${u.pathname}${u.search}`;
}

/**
 * Wrap globalThis.fetch so allowlisted miner URLs go to the relay; everything else is untouched.
 * @param {readonly import('./config.js').Miner[]} miners
 * @param {string} origin
 * @returns {() => void} uninstall
 */
export function installMinerFetch(miners, origin) {
  const original = globalThis.fetch;
  /** @type {typeof fetch} */
  const wrapped = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const relayed = rewriteMinerUrl(url, miners, origin);
    if (!relayed) return original.call(globalThis, input, init);
    if (typeof input === 'string' || input instanceof URL) return original.call(globalThis, relayed, init);
    // A Request: copy what matters onto the relay address (rebuilding a Request around a body
    // stream needs `duplex`, which not every browser supports).
    const body = input.method === 'GET' || input.method === 'HEAD' ? undefined : await input.arrayBuffer();
    return original.call(globalThis, relayed, {
      method: input.method, headers: input.headers, body, redirect: input.redirect, signal: input.signal,
      cache: input.cache, credentials: input.credentials, ...init,
    });
  };
  globalThis.fetch = wrapped;
  return () => { if (globalThis.fetch === wrapped) globalThis.fetch = original; };
}
