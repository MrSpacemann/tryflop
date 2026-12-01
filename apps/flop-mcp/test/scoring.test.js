// Scoring (src/scoring.js): ON only when the site says so AND our own finalized head has reached the activation block.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchScoringStatus, parseScoringStatus, scoringMode } from '../src/scoring.js';
import { cleanTopic, dailyQuestions, DEFAULT_TOPIC } from '../src/questions.js';

const status = (over = {}) => ({ scoring: 'not-started', activationBlock: null, finalizedBlock: 270000, sources: ['https://flop.finance/testnet/'], checkedAt: '2026-11-27T18:00:00Z', ...over });

test('the published schema parses; anything else is null (treated as not started)', () => {
  assert.deepEqual(parseScoringStatus(status()), { scoring: 'not-started', activationBlock: null, finalizedBlock: 270000, sources: ['https://flop.finance/testnet/'], checkedAt: '2026-11-27T18:00:00Z' });
  for (const bad of [null, [], 'on', { scoring: 'ON' }, { scoring: 'on', activationBlock: -5 }, { scoring: 'on', activationBlock: '300000' }, { scoring: 'started' }]) {
    assert.equal(parseScoringStatus(bad), null, JSON.stringify(bad));
  }
  // Untrusted extras are dropped, not passed on: only https sources, at most 10.
  assert.deepEqual(parseScoringStatus(status({ sources: ['javascript:alert(1)', 'https://ok.example/a', 7] })).sources, ['https://ok.example/a']);
});

test('ON needs the site\'s word, an activation block, and our own finalized head at or past it', () => {
  assert.equal(scoringMode(null, 300000n).mode, 'NOT_STARTED');
  assert.equal(scoringMode(parseScoringStatus(status()), 300000n).mode, 'NOT_STARTED');
  assert.equal(scoringMode(parseScoringStatus(status({ scoring: 'on' })), 300000n).mode, 'NOT_STARTED', 'no block named: cannot be checked');
  const announced = parseScoringStatus(status({ scoring: 'announced', activationBlock: 300000 }));
  assert.deepEqual([scoringMode(announced, 299999n).mode, scoringMode(announced, 299999n).state], ['NOT_STARTED', 'announced']);
  assert.equal(scoringMode(announced, 300000n).mode, 'ON', 'the block itself counts');
  assert.equal(scoringMode(announced, null).mode, 'NOT_STARTED', 'chain unreadable');
  // A site that says "on" for a block our chain has not reached stays NOT_STARTED: it can never start spending early.
  assert.equal(scoringMode(parseScoringStatus(status({ scoring: 'on', activationBlock: 999999 })), 300000n).mode, 'NOT_STARTED');
});

test('fetchScoringStatus: HTTP errors and oversize answers throw (the caller reads them as unknown)', async () => {
  const answer = (code, body) => async () => ({ status: code, text: async () => body });
  await assert.rejects(fetchScoringStatus('https://x.example/s.json', /** @type {any} */ (answer(404, ''))), /HTTP 404/);
  await assert.rejects(fetchScoringStatus('https://x.example/s.json', /** @type {any} */ (answer(200, 'x'.repeat(70_000)))), /too large/);
  assert.deepEqual(await fetchScoringStatus('https://x.example/s.json', /** @type {any} */ (answer(200, '{"scoring":"on"}'))), { scoring: 'on' });
});

test('daily questions: varied angles on the chosen topic, a different start each day, one line, no private input', () => {
  const day = dailyQuestions('volcanoes', 20000, 3);
  assert.equal(day.length, 3);
  assert.equal(new Set(day).size, 3);
  for (const q of day) assert.match(q, /volcanoes/);
  assert.notEqual(dailyQuestions('volcanoes', 20001, 1)[0], day[0]);
  assert.equal(dailyQuestions('volcanoes', 20000 + 7, 1)[0], day[0], 'the angles repeat weekly');
  assert.equal(cleanTopic('  line one\nline two\u0007  '), 'line one line two');
  assert.equal(cleanTopic(''), DEFAULT_TOPIC);
  assert.equal(cleanTopic('x'.repeat(200)).length, 80);
});

test('a whole ON day of questions is all different (8 channels x 4 questions), so none is answered from storage instead of bought', () => {
  const day = dailyQuestions('tides', 20420, 32);
  assert.equal(day.length, 32);
  assert.equal(new Set(day).size, 32);
});

test('the live tryflop.com/status.json (captured 27 Nov 2026): parsed, not started; its sources are objects, its states include "unknown"', async () => {
  const { readFileSync } = await import('node:fs');
  const live = JSON.parse(readFileSync(new URL('./fixtures/status/status-json-2026-11-27.live.json', import.meta.url), 'utf8'));
  const parsed = parseScoringStatus(live);
  assert.ok(parsed, 'the real answer parses');
  assert.equal(parsed.scoring, 'not-started');
  assert.ok(parsed.sources.every((u) => u.startsWith('https://')) && parsed.sources.length >= 2);
  assert.equal(scoringMode(parsed, BigInt(live.finalizedBlock)).mode, 'NOT_STARTED');
  const unknown = parseScoringStatus({ ...live, scoring: 'unknown' });
  assert.deepEqual([scoringMode(unknown, 1n).mode, scoringMode(unknown, 1n).state], ['NOT_STARTED', 'unknown']);
});
