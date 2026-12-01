// The pages carry their own Content-Security-Policy tag, enforced on top of the server's header.
// When a network opens (testnet), its endpoints must be added there too, or the browser blocks them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEFAULT_NETWORK, NETWORKS, connectSources } from '../src/config.js';

/** The page's own CSP meta tag, or '' when it has none. */
const metaCsp = (file) => {
  const html = readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8');
  return /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? '';
};
/** A CSP as its directives, in order ("script-src 'self' …"), so two policies can be compared whole. */
const directives = (csp) => csp.split(';').map((d) => d.trim()).filter(Boolean);
const connectSrc = (file) => directives(metaCsp(file)).find((d) => d.startsWith('connect-src'))?.split(/\s+/).slice(1);

test('the app page allows exactly the live networks\' endpoints plus the analytics endpoint (update app.html when one opens)', () => {
  assert.deepEqual(connectSrc('app.html'), ["'self'", ...connectSources(), ANALYTICS_CONNECT_SRC]);
});

// The home page (/) reads one thing from outside: the default network's latest block, over HTTPS, for its
// status pill. It runs no wallet and no SDK, so it gets a narrower policy of its own than the app's.
test('the home page reads only the default network\'s HTTPS RPC and the analytics endpoint, and runs no wasm', () => {
  assert.deepEqual(directives(metaCsp('index.html')), [
    "default-src 'self'",
    `script-src 'self' ${ANALYTICS_SCRIPT_SRC}`,
    `connect-src 'self' ${NETWORKS[DEFAULT_NETWORK].rpcHttp} ${ANALYTICS_CONNECT_SRC}`,
    "img-src 'self' data:",
    "style-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ]);
});

test('the stats page talks to its own server and Cloudflare\'s analytics endpoint, and nothing else', () => {
  assert.deepEqual(connectSrc('stats.html'), ["'self'", ANALYTICS_CONNECT_SRC]);
});

// The 404 page carries the beacon too (Cloudflare injects its tag into every page it serves), and the
// browser check never opens it, so this is the only thing that would notice its connect-src drifting.
test('the 404 page talks to its own server and Cloudflare\'s analytics endpoint, and nothing else', () => {
  assert.deepEqual(connectSrc('404.html'), ["'self'", ANALYTICS_CONNECT_SRC]);
});

// ── The analytics beacon. Cloudflare injects its own <script src="…cloudflareinsights.com/beacon.min.js">
// into every page it serves once Web Analytics is switched on for the Pages project. A CSP that does not
// name that host blocks the injected script: nothing fails, nothing is logged where the owner looks, and
// the counter just reads zero. So every page we ship must name it — this is the whole point of the entry.
test("every page we ship lets Cloudflare's injected analytics beacon run", () => {
  for (const file of ['index.html', 'app.html', 'stats.html', '404.html']) {
    const script = directives(metaCsp(file)).find((d) => d.startsWith('script-src'));
    assert.ok(script?.split(/\s+/).includes(ANALYTICS_SCRIPT_SRC), `${file}: script-src is "${script}", which does not allow ${ANALYTICS_SCRIPT_SRC}`);
  }
});

test('the app page\'s meta tag is the header CSP, word for word, minus frame-ancestors', () => {
  // A meta tag cannot deliver frame-ancestors (the browser ignores it and warns), so the app page's tag
  // is the header without that one directive and with nothing else added: adding a source to the header
  // alone would leave the served header and the page's own tag disagreeing, and the tag wins (the stricter
  // of the two applies). Edit src/headers.js and this page together.
  assert.deepEqual(directives(metaCsp('app.html')), directives(CSP).filter((d) => !d.startsWith('frame-ancestors')));
});

// The header covers every static file, the home page included, and the stricter of header and tag wins,
// so the header must allow the HTTPS RPC the home page reads.
test('connectSources lists every live network\'s HTTPS RPC too', () => {
  for (const n of Object.values(NETWORKS).filter((x) => x.status === 'live')) assert.ok(connectSources().includes(n.rpcHttp), n.name);
});

test('connectSources lists each live endpoint once and nothing empty', () => {
  const list = connectSources();
  assert.equal(new Set(list).size, list.length);
  assert.ok(list.every((u) => /^(https|wss):\/\//.test(u)));
});

// ── Response headers: one definition (src/headers.js) for the Node server, the Cloudflare functions
// and Cloudflare's static files (public/_headers, which Cloudflare reads at deploy time) ───────────
import { ANALYTICS_CONNECT_SRC, ANALYTICS_SCRIPT_SRC, CSP, SECURITY_HEADERS } from '../src/headers.js';

/** Cloudflare Pages' _headers format: a path pattern line, then indented "Name: value" lines. */
function headersFile() {
  const blocks = {};
  let current = null;
  for (const line of readFileSync(new URL('../public/_headers', import.meta.url), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    if (line.trim().startsWith('#')) {
      // Cloudflare reads an unindented line without a colon as the next path pattern: a comment inside a
      // block ends the block and the headers under it apply to nothing (29 Nov: Cache-Control silently
      // stopped applying to every asset). Keep comments above the first block.
      assert.ok(!current || !/^\s/.test(line), `a comment inside the "${current}" block: ${line.trim()}`);
      continue;
    }
    if (!/^\s/.test(line)) { current = line.trim(); blocks[current] = {}; continue; }
    const at = line.indexOf(':');
    blocks[current][line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return blocks;
}

test('Cloudflare serves every page with the Node server\'s security headers, and never keeps an old file', () => {
  // max-age 0 with an ETag: a deploy reaches a returning visitor at once. The pages, the stylesheet and both
  // bundles are not content-addressed, so a long default cache can pair a new page with an old asset (29 Nov:
  // the new FAQ markup rendered as an unstyled list from a 4-hour-old home.css).
  assert.deepEqual(headersFile(), { '/*': { ...SECURITY_HEADERS, 'Cache-Control': 'public, max-age=0, must-revalidate' } });
});

test('the CSP header lets the page reach exactly the live networks\' endpoints', () => {
  const header = directives(SECURITY_HEADERS['Content-Security-Policy']);
  assert.deepEqual(header.find((d) => d.startsWith('connect-src')).split(/\s+/).slice(1), ["'self'", ...connectSources(), ANALYTICS_CONNECT_SRC]);
  assert.ok(header.includes("frame-ancestors 'none'"));
  // Pinned whole, so a script source added here without a decision fails the gate.
  assert.ok(header.includes(`script-src 'self' 'wasm-unsafe-eval' ${ANALYTICS_SCRIPT_SRC}`));
});
