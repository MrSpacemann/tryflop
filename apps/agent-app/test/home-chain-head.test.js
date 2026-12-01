// The home page's status pill reader: the default network's latest block, read over HTTPS while the hero
// is seen, the highest block wins, shown only while fresh, backing off on failures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ASK_EVERY_MS, BACKOFF_MS, FRESH_MS, TIMEOUT_MS, createChainHead, parseHead } from '../src/home/chain-head.js';

/** A clock and timers driven by hand, a fetch whose answers the test gives, and every onChange call. */
function rig() {
  let now = 1_000_000;
  let nextId = 0;
  /** @type {Map<number, { at: number, fn: () => void }>} */
  const timers = new Map();
  /** @type {Array<{ init: any, resolve: (v: any) => void, reject: (e: any) => void }>} */
  const asks = [];
  /** @type {Array<{ view: { block: number|null, fresh: boolean }, newer: boolean }>} */
  const changes = [];
  const head = createChainHead({
    url: 'https://rpc.example',
    fetchImpl: (/** @type {any} */ _url, /** @type {any} */ init) => new Promise((resolve, reject) => {
      asks.push({ init, resolve, reject });
      init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }),
    setTimer: (fn, ms) => { nextId += 1; timers.set(nextId, { at: now + ms, fn }); return nextId; },
    clearTimer: (id) => { timers.delete(id); },
    now: () => now,
    onChange: (view, { newer }) => changes.push({ view: { ...view }, newer }),
  });
  const flush = () => new Promise((r) => setImmediate(r));
  return {
    head, asks, changes, timers,
    /** Moves the clock, running each timer that comes due, in order. */
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        await flush();
      }
      now = end;
      await flush();
    },
    /** Answers the latest ask with an HTTP status and a body (a function that throws = not JSON). */
    async answer(status, body) {
      const ask = asks[asks.length - 1];
      ask.resolve({ ok: status >= 200 && status < 300, status, json: async () => (typeof body === 'function' ? body() : body) });
      await flush();
      await flush();
    },
  };
}

const header = (n) => ({ jsonrpc: '2.0', id: 1, result: { number: `0x${n.toString(16)}` } });

test('parseHead reads a header\'s number and refuses anything else', () => {
  assert.equal(parseHead({ result: { number: '0x47dd7b' } }), 4709755);
  for (const bad of [{}, { result: {} }, { result: { number: '0x' } }, { result: { number: '47dd7b' } }, { result: { number: '-0x1' } }, { result: { number: '0x20000000000000' } }, null, 'x']) {
    assert.equal(parseHead(bad), null, JSON.stringify(bad));
  }
});

test('turning it on asks once at once; turning it on again asks nothing more', async () => {
  const r = rig();
  r.head.setActive(true);
  r.head.setActive(true);
  assert.equal(r.asks.length, 1);
  assert.equal(r.asks[0].init.method, 'POST');
  assert.equal(JSON.parse(r.asks[0].init.body).method, 'chain_getHeader');
});

test('the highest block wins, and only a higher one counts as newer', async () => {
  const r = rig();
  r.head.setActive(true);
  await r.answer(200, header(4709755));
  assert.deepEqual(r.changes.at(-1), { view: { block: 4709755, fresh: true }, newer: true });
  await r.advance(ASK_EVERY_MS);
  assert.equal(r.asks.length, 2);
  await r.answer(200, header(4709744)); // a lagging node behind the same address
  assert.deepEqual(r.changes.at(-1), { view: { block: 4709755, fresh: true }, newer: false });
  assert.equal(r.head.view().block, 4709755);
});

test('failures wait 8, 16, 32, then 60 s; a good answer starts the count again', async () => {
  const r = rig();
  r.head.setActive(true);
  for (let i = 0; i < 5; i += 1) {
    await r.answer(500, {});
    const wait = BACKOFF_MS[Math.min(i, BACKOFF_MS.length - 1)];
    const before = r.asks.length;
    await r.advance(wait - 1);
    assert.equal(r.asks.length, before, `try ${i + 2} came before ${wait} ms`);
    await r.advance(1);
    assert.equal(r.asks.length, before + 1, `try ${i + 2} was not sent after ${wait} ms`);
  }
  assert.deepEqual(BACKOFF_MS, [8000, 16000, 32000, 60000]);
  await r.answer(200, header(10));
  const before = r.asks.length;
  await r.advance(ASK_EVERY_MS);
  assert.equal(r.asks.length, before + 1, 'back to asking every 8 s');
});

test('with only failures for 30 s after the last good answer, the pill hears that the number is stale', async () => {
  const r = rig();
  r.head.setActive(true);
  await r.answer(200, header(100));
  assert.equal(r.head.view().fresh, true);
  await r.advance(ASK_EVERY_MS);
  await r.answer(500, {});
  await r.advance(FRESH_MS);
  assert.deepEqual(r.changes.at(-1), { view: { block: 100, fresh: false }, newer: false });
});

test('HTTP 429, HTTP 500, a body that is not JSON and a 6 s silence each count as a failure', async () => {
  for (const kind of ['429', '500', 'not-json', 'silence']) {
    const r = rig();
    r.head.setActive(true);
    if (kind === '429') await r.answer(429, {});
    else if (kind === '500') await r.answer(500, {});
    else if (kind === 'not-json') await r.answer(200, () => { throw new SyntaxError('Unexpected token'); });
    else await r.advance(TIMEOUT_MS);
    assert.equal(r.head.view().block, null, kind);
    const before = r.asks.length;
    await r.advance(BACKOFF_MS[0]);
    assert.equal(r.asks.length, before + 1, `${kind}: retried after the first wait`);
  }
});

test('turning it off aborts the request in flight, clears every timer and reports nothing after', async () => {
  const r = rig();
  r.head.setActive(true);
  const ask = r.asks[0];
  r.head.setActive(false);
  assert.equal(ask.init.signal.aborted, true);
  await new Promise((done) => setImmediate(done));
  assert.equal(r.timers.size, 0);
  const seen = r.changes.length;
  await r.advance(5 * 60_000);
  assert.equal(r.changes.length, seen);
  assert.equal(r.asks.length, 1);
});

test('back on after 3 s it asks when 8 s have passed since the last answer; after 20 s it asks at once', async () => {
  const r = rig();
  r.head.setActive(true);
  await r.answer(200, header(1));
  r.head.setActive(false);
  await r.advance(3000);
  r.head.setActive(true);
  assert.equal(r.asks.length, 1, 'not at once');
  await r.advance(ASK_EVERY_MS - 3000);
  assert.equal(r.asks.length, 2, 'after the rest of the 8 s');
  await r.answer(200, header(2));
  r.head.setActive(false);
  await r.advance(20_000);
  r.head.setActive(true);
  assert.equal(r.asks.length, 3, 'at once');
});
