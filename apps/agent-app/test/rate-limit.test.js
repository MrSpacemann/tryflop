import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRateLimiter } from '../src/rate-limit.js';

test('allows `limit` hits per window, refuses the next, and starts fresh once the window has passed', () => {
  let t = 1_000;
  const limited = createRateLimiter({ limit: 3, windowMs: 60_000, now: () => t });
  assert.deepEqual([limited('a'), limited('a'), limited('a'), limited('a'), limited('a')], [false, false, false, true, true]);
  t += 60_000;
  assert.equal(limited('a'), true); // still the same window at exactly its length
  t += 1;
  assert.equal(limited('a'), false);
});

test('each address is counted on its own', () => {
  const limited = createRateLimiter({ limit: 1, windowMs: 60_000, now: () => 0 });
  assert.equal(limited('a'), false);
  assert.equal(limited('a'), true);
  assert.equal(limited('b'), false);
});

test('memory stays bounded: past maxKeys addresses, the oldest one is forgotten', () => {
  const limited = createRateLimiter({ limit: 1, windowMs: 60_000, now: () => 0, maxKeys: 3 });
  for (const k of ['a', 'b', 'c']) limited(k);
  assert.equal(limited('a'), true); // a is still remembered
  limited('d'); // a fourth address: the oldest (a) goes
  assert.equal(limited('a'), false);
});
