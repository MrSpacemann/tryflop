// The page sends the SDK's miner requests to its own relay. The SDK keeps seeing (and signing) the
// miner's real address and paths; only allowlisted miner origins are rewritten, nothing else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installMinerFetch, rewriteMinerUrl } from '../src/miner-fetch.js';

const MINERS = [{ id: 'ecamli', address: '5HdTbhVY9jZCsfJVFENYF89hRfkBvoby2YxPest3XLLRhnrt', endpoint: 'https://miner.ecamliflop.fyi', model: 'qwen/qwen2.5-0.5b-instruct', modelHash: '0x1a52c1abe781db051e70ae357f72bb70161ca0c092df0b618f22a9292ba63306', source: 's', checked: '2026-11-23' }];
const ORIGIN = 'http://127.0.0.1:8080';

test('an allowlisted miner URL becomes the same path on our relay', () => {
  assert.equal(rewriteMinerUrl('https://miner.ecamliflop.fyi/session/info-proof', MINERS, ORIGIN), 'http://127.0.0.1:8080/relay/ecamli/session/info-proof');
  assert.equal(rewriteMinerUrl('https://miner.ecamliflop.fyi/session/info?x=1', MINERS, ORIGIN), 'http://127.0.0.1:8080/relay/ecamli/session/info?x=1');
});

test('anything that is not exactly an allowlisted miner origin is left alone', () => {
  for (const url of [
    'https://api.flop.network/v1/models',
    'https://miner.ecamliflop.fyi.evil.example/session/turn',
    'http://miner.ecamliflop.fyi/session/turn',
    'https://miner.ecamliflop.fyi:8443/session/turn',
    'https://user:pw@miner.ecamliflop.fyi/session/turn',
    'wss://rpc.devnet.flop.network',
    'not a url',
  ]) assert.equal(rewriteMinerUrl(url, MINERS, ORIGIN), null, url);
});

/** Replace globalThis.fetch with a recorder for one test. */
function recordFetch() {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async (input, init) => { calls.push({ input, init }); return new Response('ok'); });
  return { calls, restore: () => { globalThis.fetch = original; } };
}

test('installed: a miner URL string goes to the relay with the same options', async () => {
  const rec = recordFetch();
  const uninstall = installMinerFetch(MINERS, ORIGIN);
  try {
    const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"challenge":"00"}', redirect: /** @type {RequestRedirect} */ ('error') };
    await fetch('https://miner.ecamliflop.fyi/session/info-proof', init);
    assert.equal(rec.calls.length, 1);
    assert.equal(rec.calls[0].input, 'http://127.0.0.1:8080/relay/ecamli/session/info-proof');
    assert.equal(rec.calls[0].init, init);
  } finally {
    uninstall();
    rec.restore();
  }
});

test('installed: a Request object keeps its method, headers and body on the relay URL', async () => {
  const rec = recordFetch();
  const uninstall = installMinerFetch(MINERS, ORIGIN);
  try {
    await fetch(new Request('https://miner.ecamliflop.fyi/session/turn', { method: 'POST', headers: { 'x-flop-session-signature': 'sig' }, body: '{"turn":1}' }));
    const { input, init } = rec.calls[0];
    assert.equal(input, 'http://127.0.0.1:8080/relay/ecamli/session/turn');
    assert.equal(init.method, 'POST');
    assert.equal(new Headers(init.headers).get('x-flop-session-signature'), 'sig');
    assert.equal(new TextDecoder().decode(init.body), '{"turn":1}');
  } finally {
    uninstall();
    rec.restore();
  }
});

test('installed: other URLs pass through untouched, and uninstall restores fetch', async () => {
  const rec = recordFetch();
  const before = globalThis.fetch;
  const uninstall = installMinerFetch(MINERS, ORIGIN);
  try {
    assert.notEqual(globalThis.fetch, before);
    await fetch('https://api.flop.network/v1/models', { cache: 'no-store' });
    assert.equal(rec.calls[0].input, 'https://api.flop.network/v1/models');
  } finally {
    uninstall();
    assert.equal(globalThis.fetch, before);
    rec.restore();
  }
});
