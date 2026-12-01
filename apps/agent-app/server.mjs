// Small server for local runs and the browser tests (production is Cloudflare Pages: functions/ and
// wrangler.toml). It serves the built app with strict security headers, the public stats API and the
// miner relay. It never receives a key, seed or passphrase: for the stats only public addresses and a
// signature made by a capped session key, and through /relay/ the app's signed requests to
// allowlisted miners, passed on unread and not kept. The stats API is the same code Cloudflare runs
// (src/api-core.js), reading Flop's chain over HTTPS (src/chain-http.js); the list is a JSON file.
//
//   PORT (default 8080), HOST (default 127.0.0.1), DATA_DIR (default ./data),
//   TRUST_PROXY=1 behind a proxy that sets X-Forwarded-For.
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { createApi, memoryStatsCache } from './src/api-core.js';
import { sessionExistsHttp, sessionInfosHttp } from './src/chain-http.js';
import { NETWORKS } from './src/config.js';
import { SECURITY_HEADERS } from './src/headers.js';
import { createRateLimiter } from './src/rate-limit.js';
import { handleRelay } from './src/relay-node.js';
import { createStatusEndpoint, memoryStatusCache } from './src/scoring-status.js';
import { createRegistry, listStore } from './src/stats-core.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const PUBLIC = resolve(HERE, 'public') + sep;
const DATA_DIR = resolve(process.env.DATA_DIR ?? join(HERE, 'data'));
const PORT = Number(process.env.PORT ?? 8080);
const HOST = process.env.HOST ?? '127.0.0.1';
/** Dev only: `PROBE=1 npm start` on loopback serves the direct-pay probe (e2e/out/probe) at /__probe/. */
const PROBE_DIR = process.env.PROBE === '1' && ['127.0.0.1', 'localhost', '::1'].includes(HOST) ? resolve(HERE, 'e2e', 'out', 'probe') + sep : null;
/** Miners the relay may reach (every live network's allowlist). */
const RELAY_MINERS = Object.values(NETWORKS).filter((n) => n.status === 'live').flatMap((n) => n.miners);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.map': 'application/json', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

// ── The stats API: the registrations list is a JSON file, written atomically ─────────────────
mkdirSync(DATA_DIR, { recursive: true });
const FILE = join(DATA_DIR, 'registrations.json');
const api = createApi({
  registry: createRegistry(listStore({
    load: () => { try { return JSON.parse(readFileSync(FILE, 'utf8')); } catch { return []; } },
    save: (list) => { writeFileSync(`${FILE}.tmp`, JSON.stringify(list)); renameSync(`${FILE}.tmp`, FILE); },
  })),
  statsCache: memoryStatsCache(),
  chain: { exists: (network, owner, delegate) => sessionExistsHttp(network, owner, delegate), infos: (network, pairs) => sessionInfosHttp(network, pairs) },
});

// ── HTTP helpers ──────────────────────────────────────────────────────────────────────────
const send = (res, status, body, type = 'application/json') => {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};
// Behind a proxy that APPENDS to X-Forwarded-For, the last entry is the one the proxy wrote; the
// first can be set by the client. Set TRUST_PROXY=1 only behind such a proxy.
const clientIp = (req) => (process.env.TRUST_PROXY === '1' ? String(req.headers['x-forwarded-for'] ?? '').split(',').pop().trim() : '') || req.socket.remoteAddress || '?';
// Has Flop's testnet started scoring? (src/scoring-status.js; asks Flop's pages and node at most every 10 minutes)
const statusEndpoint = createStatusEndpoint({ cache: memoryStatusCache() });

// 240 relayed requests a minute per address: twice what a miner allows per channel.
const relayLimited = createRateLimiter({ limit: 240, windowMs: 60_000 });

/** A Node request as a fetch Request, for the shared API (src/api-core.js). */
function toFetchRequest(req) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(name, value);
  const init = { method: req.method, headers };
  // A streamed body needs duplex: 'half' (the fetch standard; TypeScript's RequestInit lacks it).
  if (req.method !== 'GET' && req.method !== 'HEAD') Object.assign(init, { body: Readable.toWeb(req), duplex: 'half' });
  return new Request(new URL(req.url ?? '/', 'http://local'), init);
}

async function serveStatic(req, res, pathname, root = PUBLIC) {
  let rel;
  try {
    rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  } catch {
    return send(res, 400, { error: 'bad_path' }); // a malformed %-escape (review of a28c8d9: /%FF killed the server)
  }
  let file = normalize(join(root, rel));
  if (!file.startsWith(root) || rel.split('/').some((part) => part.startsWith('.'))) return send(res, 404, { error: 'not_found' });
  let body;
  try {
    body = await readFile(file);
  } catch {
    // An address without an extension is a page, as on Cloudflare Pages: /app serves app.html, /stats stats.html.
    if (extname(rel) !== '' || rel.endsWith('/')) return send(res, 404, { error: 'not_found' });
    file = `${file}.html`;
    try { body = await readFile(file); } catch { return send(res, 404, { error: 'not_found' }); }
  }
  const type = TYPES[extname(file)] ?? 'application/octet-stream';
  res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': type, 'Cache-Control': type.startsWith('text/html') ? 'no-cache' : 'public, max-age=300' });
  res.end(req.method === 'HEAD' ? undefined : body);
}

// ── Routes ────────────────────────────────────────────────────────────────────────────────
const server = createServer(async (req, res) => {
  try {
    const { pathname, search } = new URL(req.url ?? '/', 'http://local');
    // Miners send no CORS headers, so the page reaches allowlisted miners through here (src/relay-core.js).
    if (pathname.startsWith('/relay/')) {
      if (relayLimited(clientIp(req))) return send(res, 429, { error: 'rate_limited' });
      return await handleRelay(req, res, pathname, search, { miners: RELAY_MINERS, extraHeaders: SECURITY_HEADERS });
    }
    if (pathname === '/api/register' || pathname === '/api/stats') {
      const ctx = { ip: clientIp(req), waitUntil: () => {} }; // Node keeps background work alive by itself
      const request = toFetchRequest(req);
      const response = pathname === '/api/register' ? await api.register(request, ctx) : await api.stats(request, ctx);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      return res.end(Buffer.from(await response.arrayBuffer()));
    }
    if (pathname === '/status.json') {
      const response = await statusEndpoint(toFetchRequest(req));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      return res.end(Buffer.from(await response.arrayBuffer()));
    }
    if (pathname === '/healthz') return send(res, 200, { ok: true });
    if (PROBE_DIR && pathname.startsWith('/__probe/') && req.method === 'GET') return await serveStatic(req, res, pathname.slice('/__probe'.length), PROBE_DIR);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method_not_allowed' });
    return await serveStatic(req, res, pathname);
  } catch (error) {
    console.error('request failed:', error);
    if (!res.headersSent) return send(res, 500, { error: 'internal' });
    return res.destroy();
  }
});

await cryptoWaitReady();
server.listen(PORT, HOST, () => console.log(`flop-agent-app listening on http://${HOST}:${PORT} (data: ${DATA_DIR})`));
