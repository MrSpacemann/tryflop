// The miner relay's rules, shared by the Node server (src/relay-node.js) and Cloudflare (functions/relay).
// Miners send no CORS headers (checked 23 Nov 2026), so the page reaches them through its own origin:
// /relay/<miner id>/session/<name> → <miner endpoint>/session/<name>. Only allowlisted miners, only
// their /session/<name> paths (all eight the SDK uses), only GET and POST; cookies and credentials
// never cross in either direction. No I/O here, so both servers share it and Node tests cover it.

/** The SDK's largest /session/turn body is 1 MiB (MAX_SESSION_TURN_BODY_BYTES); 64 KiB covers the JSON around it. */
export const RELAY_MAX_BODY = 1_048_576 + 65_536;

const RELAY_PATH = /^\/relay\/([^/]+)\/(.*)$/;
const SESSION_PATH = /^session\/[a-z][a-z0-9-]*$/;
const KEEP_REQUEST = new Set(['content-type', 'accept']);
const KEEP_RESPONSE = new Set(['retry-after']);
/**
 * Content types a miner may send back. The relay answers on OUR origin, so a miner-chosen text/html or
 * script type would let a rogue miner run code as this app (where the session key is saved). Data types
 * only: application/x-ndjson is the SDK's streamed turn (transport-http.js checks for it).
 */
const SAFE_TYPES = new Set(['application/json', 'application/x-ndjson', 'text/plain', 'text/event-stream', 'application/octet-stream']);

/** Added to every relayed answer: never rendered as a page of this origin, never sniffed into a script. */
export const RELAY_RESPONSE_HEADERS = Object.freeze({
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'Content-Disposition': 'attachment',
  'X-Content-Type-Options': 'nosniff',
});

/**
 * Where a relay request goes, or why it is refused.
 * @param {string} pathname  the request path as received (still percent-encoded)
 * @param {string} search  "" or "?…", forwarded as is
 * @param {string} method
 * @param {readonly import('./config.js').Miner[]} miners  the allowlist
 * @returns {{ok: boolean, url?: string, miner?: import('./config.js').Miner, status?: 400|404|405, reason?: string}}
 *   ok: true with url and miner; ok: false with status and reason
 */
export function relayTarget(pathname, search, method, miners) {
  if (method !== 'GET' && method !== 'POST') return { ok: false, status: 405, reason: 'method_not_allowed' };
  const match = RELAY_PATH.exec(pathname);
  if (!match) return { ok: false, status: 400, reason: 'bad_path' };
  const miner = miners.find((m) => m.id === match[1]);
  if (!miner) return { ok: false, status: 404, reason: 'unknown_miner' };
  if (!SESSION_PATH.test(match[2])) return { ok: false, status: 400, reason: 'bad_path' };
  return { ok: true, url: `${miner.endpoint.replace(/\/+$/, '')}/${match[2]}${search}`, miner };
}

/** @param {Headers} keep @param {Set<string>} names */
function pick(keep, names) {
  const out = new Headers();
  for (const [name, value] of keep) if (names.has(name) || name.startsWith('x-flop-')) out.set(name, value);
  return out;
}

/** Headers sent on to the miner: content type, accept, and the session's own x-flop-* headers. @param {Headers} incoming */
export const forwardRequestHeaders = (incoming) => pick(incoming, KEEP_REQUEST);

/**
 * Headers passed back to the page: a data-only content type (anything else becomes
 * application/octet-stream), retry-after, and the miner's x-flop-* headers.
 * @param {Headers} upstream
 */
export function forwardResponseHeaders(upstream) {
  const out = pick(upstream, KEEP_RESPONSE);
  const type = upstream.get('content-type') ?? '';
  // No comma: browsers read "text/plain;,text/html" by its last type, whatever the first part says.
  out.set('content-type', SAFE_TYPES.has(type.split(';')[0].trim()) && !type.includes(',') ? type : 'application/octet-stream');
  return out;
}
