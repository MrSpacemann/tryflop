// The miner relay in fetch style (Cloudflare's functions/relay): the same rules as the Node relay
// (src/relay-core.js), driven here against real local HTTP servers standing in for a miner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { RELAY_MAX_BODY } from '../src/relay-core.js';
import { createRelay } from '../src/relay-fetch.js';

const MINER = { id: 'local', address: '5HdTbhVY9jZCsfJVFENYF89hRfkBvoby2YxPest3XLLRhnrt', endpoint: 'http://127.0.0.1:1', model: 'm', modelHash: `0x${'00'.repeat(32)}`, source: 's', checked: '2026-11-24' };

/** A local "miner": handler(req, res, body) after the request body has arrived. */
async function miner(handler) {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      seen.push({ method: req.method, url: req.url, body, headers: req.headers });
      handler(req, res, body);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const endpoint = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
  return { endpoint, seen, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}
const relayTo = (endpoint, opts = {}) => createRelay({ miners: [{ ...MINER, endpoint }], ...opts });
const ask = (relay, path, init = {}, ip = '1.2.3.4') => relay(new Request(`https://app.example${path}`, init), { ip });

test('refusals from the shared rules: unknown miner 404, a path outside /session/<name> 400, PUT 405, each a sandboxed JSON answer', async () => {
  const relay = relayTo('http://127.0.0.1:1');
  /** @type {[string, string, number, string][]} */
  const cases = [['/relay/nobody/session/turn', 'POST', 404, 'unknown_miner'], ['/relay/local/admin', 'POST', 400, 'bad_path'], ['/relay/local/session/turn', 'PUT', 405, 'method_not_allowed']];
  for (const [path, method, status, error] of cases) {
    const res = await ask(relay, path, { method, body: method === 'GET' ? undefined : '{}' });
    assert.equal(res.status, status, path);
    assert.deepEqual(await res.json(), { error });
    assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  }
});

test('a miner that refuses the connection → 502 miner_unreachable, quickly', async () => {
  const dead = await miner(() => {});
  await dead.close();
  const started = Date.now();
  const res = await ask(relayTo(dead.endpoint), '/relay/local/session/info-proof', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"challenge":"00"}' });
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: 'miner_unreachable' });
  assert.ok(Date.now() - started < 5_000);
});

test('status, body and allowed headers pass through; cookies and credentials stay out both ways', async () => {
  const m = await miner((req, res) => {
    res.writeHead(401, { 'content-type': 'text/plain', 'x-flop-session-challenge': 'ab'.repeat(32), 'set-cookie': 'track=1', server: 'nginx' });
    res.end('denied');
  });
  try {
    const res = await ask(relayTo(m.endpoint), '/relay/local/session/turn?x=1', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'session=secret', authorization: 'Bearer x', 'x-flop-session-signature': 'sig' },
      body: '{"turn":1}',
    });
    assert.equal(res.status, 401);
    assert.equal(await res.text(), 'denied');
    assert.equal(res.headers.get('x-flop-session-challenge'), 'ab'.repeat(32));
    assert.equal(res.headers.get('set-cookie'), null);
    assert.equal(res.headers.get('server'), null);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(m.seen.map((s) => [s.method, s.url, s.body, s.headers.cookie, s.headers.authorization, s.headers['x-flop-session-signature']]),
      [['POST', '/session/turn?x=1', '{"turn":1}', undefined, undefined, 'sig']]);
  } finally {
    await m.close();
  }
});

test('the answer streams: the page gets the miner\'s first bytes before the miner has finished', async () => {
  let finish;
  const m = await miner((req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.write('{"part":1}\n');
    finish = () => res.end('{"part":2}\n');
  });
  try {
    const res = await ask(relayTo(m.endpoint), '/relay/local/session/turn', { method: 'POST', body: '{}' });
    assert.equal(res.headers.get('content-type'), 'application/x-ndjson');
    const reader = res.body.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), '{"part":1}\n');
    finish();
    let rest = '';
    for (;;) { const { done, value } = await reader.read(); if (done) break; rest += new TextDecoder().decode(value); }
    assert.equal(rest, '{"part":2}\n');
  } finally {
    await m.close();
  }
});

test('a body over the limit is refused with 413 before anything reaches the miner, with or without a length header', async () => {
  const m = await miner((req, res) => res.end());
  try {
    const big = 'x'.repeat(RELAY_MAX_BODY + 1);
    assert.equal((await ask(relayTo(m.endpoint), '/relay/local/session/turn', { method: 'POST', body: big })).status, 413);
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(big)); c.close(); } });
    const res = await ask(relayTo(m.endpoint), '/relay/local/session/turn', { method: 'POST', body: stream, duplex: 'half' });
    assert.equal(res.status, 413);
    assert.equal(m.seen.length, 0);
  } finally {
    await m.close();
  }
});

test('HTML with a script from a miner reaches the page as a sandboxed octet-stream download', async () => {
  const m = await miner((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<script>alert(1)</script>'); });
  try {
    const res = await ask(relayTo(m.endpoint), '/relay/local/session/info');
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.equal(res.headers.get('content-disposition'), 'attachment');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  } finally {
    await m.close();
  }
});

test('a miner\'s redirect is not followed and its Location is not passed on', async () => {
  const elsewhere = await miner((req, res) => res.end('should never be asked'));
  const m = await miner((req, res) => { res.writeHead(302, { location: `${elsewhere.endpoint}/steal` }); res.end(); });
  try {
    const res = await ask(relayTo(m.endpoint), '/relay/local/session/info');
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), null);
    assert.equal(elsewhere.seen.length, 0);
  } finally {
    await m.close();
    await elsewhere.close();
  }
});

test('more than 240 relayed requests a minute from one address → 429; other addresses are not affected', async () => {
  const m = await miner((req, res) => res.end('{}'));
  try {
    const relay = relayTo(m.endpoint);
    for (let i = 0; i < 240; i += 1) assert.equal((await ask(relay, '/relay/nobody/session/info', {}, '9.9.9.9')).status, 404);
    const res = await ask(relay, '/relay/local/session/info', {}, '9.9.9.9');
    assert.deepEqual([res.status, await res.json()], [429, { error: 'rate_limited' }]);
    assert.equal((await ask(relay, '/relay/local/session/info', {}, '8.8.8.8')).status, 200);
  } finally {
    await m.close();
  }
});
