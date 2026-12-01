// The miner relay for the Node server (server.mjs routes /relay/* here). Rules: src/relay-core.js.
// Bodies pass through unread and are never logged; the miner's answer streams back as it arrives.
// No upstream deadline below 10 minutes: a turn's stream is the SDK's to time out, not ours.
import { RELAY_MAX_BODY, RELAY_RESPONSE_HEADERS, forwardRequestHeaders, forwardResponseHeaders, relayTarget } from './relay-core.js';

/**
 * Read a request body, refusing more than `max` bytes. A body far over the limit is cut off;
 * a moderately large one is drained, so the 413 still reaches the client.
 * @param {import('node:http').IncomingMessage} req @param {number} max
 * @returns {Promise<Buffer>}
 */
function readLimited(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let over = false;
    const chunks = [];
    const tooLarge = () => Object.assign(new Error('too large'), { status: 413 });
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > max) {
        over = true;
        chunks.length = 0;
        if (size > max * 4) { reject(tooLarge()); req.destroy(); }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => (over ? reject(tooLarge()) : resolve(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

/**
 * Relay one request to an allowlisted miner.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} pathname  as received (percent-encoded)
 * @param {string} search
 * @param {{ miners: readonly import('./config.js').Miner[], fetchImpl?: typeof fetch, timeoutMs?: number,
 *   extraHeaders?: Record<string, string> }} opts  extraHeaders: the server's security headers
 */
export async function handleRelay(req, res, pathname, search, { miners, fetchImpl = fetch, timeoutMs = 600_000, extraHeaders = {} }) {
  const reply = (status, body) => {
    if (!res.headersSent) res.writeHead(status, { ...extraHeaders, ...RELAY_RESPONSE_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const target = relayTarget(pathname, search, req.method ?? 'GET', miners);
  if (!target.ok) return reply(target.status, { error: target.reason });

  let body;
  if (req.method === 'POST') {
    try {
      body = await readLimited(req, RELAY_MAX_BODY);
    } catch (error) {
      return reply(error.status === 413 ? 413 : 400, { error: error.status === 413 ? 'too_large' : 'bad_body' });
    }
  }
  const incoming = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') incoming.set(name, value);
  }

  // The page going away (or the deadline) stops the upstream request too.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  res.on('close', () => { if (!res.writableFinished) abort.abort(); });
  try {
    let upstream;
    try {
      upstream = await fetchImpl(target.url, { method: req.method, headers: forwardRequestHeaders(incoming), body, redirect: 'manual', signal: abort.signal });
    } catch {
      return reply(502, { error: 'miner_unreachable' });
    }
    const { 'content-type': type, ...rest } = Object.fromEntries(forwardResponseHeaders(upstream.headers));
    res.writeHead(upstream.status, { ...extraHeaders, ...RELAY_RESPONSE_HEADERS, ...rest, 'Content-Type': type, 'Cache-Control': 'no-store' });
    if (!upstream.body) return res.end();
    try {
      for await (const chunk of upstream.body) res.write(chunk);
      res.end();
    } catch {
      res.destroy(); // the miner's stream broke mid-answer: the page sees a cut-off response, as from the miner itself
    }
  } finally {
    clearTimeout(timer);
  }
}
