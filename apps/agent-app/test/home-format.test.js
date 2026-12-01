// Numbers on the home page, written the way the public stats page writes them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flopFromPlanck, groupDigits, readAt } from '../src/home/format.js';

test('thousands get commas', () => {
  assert.equal(groupDigits('4709767'), '4,709,767');
  assert.equal(groupDigits('999'), '999');
  assert.equal(groupDigits('1000'), '1,000');
});

test('planck becomes FLOP with at most four decimals, rounded down, trailing zeros dropped', () => {
  assert.equal(flopFromPlanck('1780000000000000000'), '1.78');
  assert.equal(flopFromPlanck('0'), '0');
  assert.equal(flopFromPlanck('123456789012345678901234'), '123,456.789');
  assert.equal(flopFromPlanck('1000099999999999999'), '1');
  assert.equal(flopFromPlanck(5n * 10n ** 18n), '5');
});

test('a read time is hours and minutes', () => {
  assert.match(readAt(Date.UTC(2026, 10, 26, 16, 5)), /^\d{2}:\d{2}$/);
});
