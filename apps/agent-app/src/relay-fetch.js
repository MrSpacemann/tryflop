// The miner relay in fetch style, for Cloudflare (functions/relay/[[path]].js). Rules: src/relay-core.js;
// the Node server uses src/relay-node.js. Bodies pass through unread and are never logged; the miner's
// answer streams back as it arrives. The only deadline is on the miner's first answer (10 minutes, as
// in Node): after that the stream is the SDK's to time out, and when the page goes away Cloudflare
// cancels the request to the miner.
import { readBodyLimited } from './body-limit.js';
import { SECURITY_HEADERS } from './headers.js';
import { createRateLimiter } from './rate-limit.js';
import { RELAY_MAX_BODY, RELAY_RESPONSE_HEADERS, forwardRequestHeaders, forwardResponseHeaders, relayTarget } from './relay-core.js';

/** Statuses whose answer has no body (a Response with one would throw). */
const NO_BODY = new Set([101, 204, 205, 304]);

/**
 * @param {{ miners: readonly import('./config.js').Miner[], fetchImpl?: typeof fetch, timeoutMs?: number, now?: () => number }} opts
 * @returns {(request: Request, ctx: { ip: string }) => Promise<Response>}
 */
export function createRelay({ miners, fetchImpl = fetch, timeoutMs = 600_000, now = Date.now }) {
  // 240 a minute per address: twice what a miner allows per channel.
  const limited = createRateLimiter({ limit: 240, windowMs: 60_000, now });
  const headers = (extra) => new Headers({ ...SECURITY_HEADERS, ...RELAY_RESPONSE_HEADERS, ...extra, 'Cache-Control': 'no-store' });
  const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: headers({ 'Content-Type': 'application/json' }) });

  return async (request, { ip }) => {
    if (limited(ip)) return reply(429, { error: 'rate_limited' });
    const { pathname, search } = new URL(request.url);
    const target = relayTarget(pathname, search, request.method, miners);
    if (!target.ok) return reply(target.status, { error: target.reason });
    let body;
    if (request.method === 'POST') {
      try {
        body = await readBodyLimited(request, RELAY_MAX_BODY);
      } catch (error) {
        return error?.status === 413 ? reply(413, { error: 'too_large' }) : reply(400, { error: 'bad_body' });
      }
    }
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    let upstream;
    try {
      upstream = await fetchImpl(target.url, { method: request.method, headers: forwardRequestHeaders(request.headers), body, redirect: 'manual', signal: abort.signal });
    } catch {
      return reply(502, { error: 'miner_unreachable' });
    } finally {
      clearTimeout(timer);
    }
    const { 'content-type': type, ...rest } = Object.fromEntries(forwardResponseHeaders(upstream.headers));
    return new Response(NO_BODY.has(upstream.status) ? null : upstream.body, { status: upstream.status, headers: headers({ ...rest, 'Content-Type': type }) });
  };
}
