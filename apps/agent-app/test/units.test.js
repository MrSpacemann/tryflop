import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PLANCK_PER_FLOP, toPlanck, formatFlop, planckToNumber } from '../src/units.js';

test('toPlanck parses whole and decimal FLOP exactly', () => {
  assert.equal(toPlanck('25'), 25n * PLANCK_PER_FLOP);
  assert.equal(toPlanck('0.000000000000000001'), 1n);
  assert.equal(toPlanck('1.5'), 15n * 10n ** 17n);
  assert.equal(toPlanck(' 2 '), 2n * PLANCK_PER_FLOP);
});

test('toPlanck refuses anything that is not a plain positive decimal', () => {
  for (const bad of ['', '1e3', '-1', '1.2.3', 'abc', '0.0000000000000000001', '.5', '5.', 'NaN', 'Infinity']) {
    assert.throws(() => toPlanck(bad), /amount/i, `should refuse ${JSON.stringify(bad)}`);
  }
});

test('formatFlop rounds down, so it never shows more than is held', () => {
  assert.equal(formatFlop(1999999999999999999n, 2), '1.99');
  assert.equal(formatFlop(25n * PLANCK_PER_FLOP), '25');
  assert.equal(formatFlop(15n * 10n ** 17n), '1.5');
  assert.equal(formatFlop(0n), '0');
});

test('formatFlop shows dust as "<" rather than a misleading 0', () => {
  assert.equal(formatFlop(1n, 4), '<0.0001');
});

test('planckToNumber converts for SDK calls that take a float FLOP amount', () => {
  assert.equal(planckToNumber(26n * PLANCK_PER_FLOP), 26);
  assert.equal(planckToNumber(15n * 10n ** 17n), 1.5);
});
