// The miner relay: miners send no CORS headers, so the page reaches them through its own server.
// It must forward only to allowlisted miners, only their /session/<name> paths, and never pass
// cookies or credentials either way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { RELAY_MAX_BODY, RELAY_RESPONSE_HEADERS, forwardRequestHeaders, forwardResponseHeaders, relayTarget } from '../src/relay-core.js';
import { handleRelay } from '../src/relay-node.js';

const MINERS = [{ id: 'ecamli', address: '5HdTbhVY9jZCsfJVFENYF89hRfkBvoby2YxPest3XLLRhnrt', endpoint: 'https://miner.ecamliflop.fyi', model: 'qwen/qwen2.5-0.5b-instruct', modelHash: '0x1a52c1abe781db051e70ae357f72bb70161ca0c092df0b618f22a9292ba63306', source: 's', checked: '2026-11-23' }];

test('an allowlisted miner and a /session/<name> path map to the miner\'s own URL', () => {
  assert.deepEqual(relayTarget('/relay/ecamli/session/turn', '', 'POST', MINERS), { ok: true, url: 'https://miner.ecamliflop.fyi/session/turn', miner: MINERS[0] });
  assert.equal(relayTarget('/relay/ecamli/session/info-proof', '', 'POST', MINERS).ok, true);
  assert.equal(relayTarget('/relay/ecamli/session/info', '', 'GET', MINERS).ok, true);
});

test('the query string is kept', () => {
  const r = relayTarget('/relay/ecamli/session/info', '?a=1&b=2', 'GET', MINERS);
  assert.equal(r.ok && r.url, 'https://miner.ecamliflop.fyi/session/info?a=1&b=2');
});

test('an unknown miner id → 404', () => {
  assert.deepEqual(relayTarget('/relay/nobody/session/turn', '', 'POST', MINERS), { ok: false, status: 404, reason: 'unknown_miner' });
  assert.equal(relayTarget('/relay/__proto__/session/turn', '', 'POST', MINERS).status, 404);
});

test('anything but /session/<name> is refused with 400', () => {
  for (const p of ['/relay/ecamli/', '/relay/ecamli', '/relay/ecamli/admin', '/relay/ecamli/session/../admin',
    '/relay/ecamli/session/%2e%2e/admin', '/relay/ecamli/session/a%2fb', '/relay/ecamli/session//turn',
    '/relay/ecamli/session/turn/x', '/relay/ecamli/session/tu\\rn', '/relay/ecamli/session/TURN', '/relay/ecamli/session/']) {
    const r = relayTarget(p, '', 'POST', MINERS);
    assert.equal(r.ok, false, p);
    assert.equal(r.status, 400, p);
  }
});

test('only GET and POST are relayed (405 otherwise)', () => {
  for (const m of ['PUT', 'DELETE', 'PATCH', 'OPTIONS', 'CONNECT']) assert.equal(relayTarget('/relay/ecamli/session/turn', '', m, MINERS).status, 405, m);
});

test('request headers: content-type, accept and x-flop-* go through; cookies and credentials do not', () => {
  const out = forwardRequestHeaders(new Headers({
    'content-type': 'application/json', accept: 'text/event-stream', 'x-flop-session-signature': 'sig', 'x-flop-session-channel': 'c',
    cookie: 'a=b', authorization: 'Bearer x', origin: 'https://evil.example', referer: 'https://x', host: 'h', 'x-forwarded-for': '1.2.3.4',
  }));
  assert.deepEqual([...out.keys()].sort(), ['accept', 'content-type', 'x-flop-session-channel', 'x-flop-session-signature']);
});

test('response headers: content-type, retry-after and x-flop-* come back; set-cookie and the rest do not', () => {
  const out = forwardResponseHeaders(new Headers({
    'content-type': 'application/json', 'cache-control': 'public', 'retry-after': '5', 'x-flop-session-challenge': 'ab',
    'set-cookie': 'a=b', 'access-control-allow-origin': '*', server: 'nginx',
  }));
  assert.deepEqual([...out.keys()].sort(), ['content-type', 'retry-after', 'x-flop-session-challenge']);
});

test('the miner cannot make our origin serve a page or a script: only data types pass, the rest become octet-stream', () => {
  const type = (t) => forwardResponseHeaders(new Headers({ 'content-type': t })).get('content-type');
  assert.equal(type('application/x-ndjson'), 'application/x-ndjson'); // the SDK's streamed turns need it
  assert.equal(type('application/x-ndjson; charset=utf-8'), 'application/x-ndjson; charset=utf-8');
  assert.equal(type('application/json; charset=utf-8'), 'application/json; charset=utf-8');
  assert.equal(type('text/plain'), 'text/plain');
  for (const bad of ['text/html', 'text/html; charset=utf-8', 'application/javascript', 'text/javascript', 'image/svg+xml',
    'application/xhtml+xml', 'TEXT/HTML', 'application/json-but-not', 'text/plain-ish',
    // Browsers read a comma-separated value by its last type: a safe first part must not carry these through.
    'text/plain;,text/html', 'text/plain, text/javascript', 'application/json;charset=utf-8,text/javascript']) assert.equal(type(bad), 'application/octet-stream', bad);
  assert.equal(forwardResponseHeaders(new Headers()).get('content-type'), 'application/octet-stream');
});

test('every relayed response is a sandboxed download, never a document of our origin', () => {
  assert.equal(RELAY_RESPONSE_HEADERS['Content-Security-Policy'], "default-src 'none'; sandbox");
  assert.equal(RELAY_RESPONSE_HEADERS['Content-Disposition'], 'attachment');
  assert.equal(RELAY_RESPONSE_HEADERS['X-Content-Type-Options'], 'nosniff');
});

test('the body limit fits the SDK\'s largest turn (1 MiB) with room for the JSON around it', () => {
  assert.ok(RELAY_MAX_BODY >= 1_048_576 + 65_536);
});

// ── The Node relay handler (server.mjs uses it), against real sockets ──────────────────────
/** Serve handleRelay for `miners` on a free port; returns its base URL and a closer. */
async function relayServer(miners) {
  const server = createServer((req, res) => {
    const { pathname, search } = new URL(req.url ?? '/', 'http://local');
    handleRelay(req, res, pathname, search, { miners, timeoutMs: 5_000 });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  return { base: `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`, close: () => new Promise((r) => server.close(r)) };
}

test('relay: a miner that refuses the connection → 502 miner_unreachable, quickly', async () => {
  const probe = createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', () => r(undefined)));
  const deadPort = /** @type {any} */ (probe.address()).port;
  await new Promise((r) => probe.close(r));
  const relay = await relayServer([{ ...MINERS[0], id: 'dead', endpoint: `http://127.0.0.1:${deadPort}` }]);
  try {
    const started = Date.now();
    const res = await fetch(`${relay.base}/relay/dead/session/info-proof`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"challenge":"00"}' });
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { error: 'miner_unreachable' });
    assert.ok(Date.now() - started < 5_000);
  } finally {
    await relay.close();
  }
});

test('relay: body, status and allowed headers pass through, streamed; cookies stay out both ways', async () => {
  let seen = null;
  const miner = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen = { method: req.method, url: req.url, body: Buffer.concat(chunks).toString(), cookie: req.headers.cookie, sig: req.headers['x-flop-session-signature'] };
      res.writeHead(401, { 'content-type': 'text/plain', 'x-flop-session-challenge': 'ab'.repeat(32), 'set-cookie': 'track=1' });
      res.write('first ');
      setTimeout(() => res.end('second'), 50);
    });
  });
  await new Promise((r) => miner.listen(0, '127.0.0.1', () => r(undefined)));
  const relay = await relayServer([{ ...MINERS[0], id: 'local', endpoint: `http://127.0.0.1:${/** @type {any} */ (miner.address()).port}` }]);
  try {
    const res = await fetch(`${relay.base}/relay/local/session/turn?x=1`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: 'session=secret', 'x-flop-session-signature': 'sig' }, body: '{"turn":1}' });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('x-flop-session-challenge'), 'ab'.repeat(32));
    assert.equal(res.headers.get('set-cookie'), null);
    assert.equal(await res.text(), 'first second');
    assert.deepEqual(seen, { method: 'POST', url: '/session/turn?x=1', body: '{"turn":1}', cookie: undefined, sig: 'sig' });
  } finally {
    await relay.close();
    await new Promise((r) => miner.close(r));
  }
});

test('relay: a body over the limit is refused with 413 before anything is sent', async () => {
  let called = false;
  const miner = createServer((req, res) => { called = true; res.end(); });
  await new Promise((r) => miner.listen(0, '127.0.0.1', () => r(undefined)));
  const relay = await relayServer([{ ...MINERS[0], id: 'local', endpoint: `http://127.0.0.1:${/** @type {any} */ (miner.address()).port}` }]);
  try {
    const res = await fetch(`${relay.base}/relay/local/session/turn`, { method: 'POST', body: 'x'.repeat(RELAY_MAX_BODY + 1) });
    assert.equal(res.status, 413);
    assert.equal(called, false);
  } finally {
    await relay.close();
    await new Promise((r) => miner.close(r));
  }
});

test('relay: a miner answering HTML with a script reaches the page as a sandboxed octet-stream download', async () => {
  const miner = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<script>alert(1)</script>'); });
  await new Promise((r) => miner.listen(0, '127.0.0.1', () => r(undefined)));
  const relay = await relayServer([{ ...MINERS[0], id: 'local', endpoint: `http://127.0.0.1:${/** @type {any} */ (miner.address()).port}` }]);
  try {
    const res = await fetch(`${relay.base}/relay/local/session/info`);
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.equal(res.headers.get('content-disposition'), 'attachment');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  } finally {
    await relay.close();
    await new Promise((r) => miner.close(r));
  }
});
