import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TEMPLATES, makeTask, buildMessages, TaskError } from '../src/tasks.js';

const T0 = Date.UTC(2026, 10, 20, 12, 0, 0);
const codeOf = (fn) => { try { fn(); } catch (e) { return e instanceof TaskError ? e.code : String(e); } return 'NO_ERROR'; };

test('three templates: ask anything, explain a token, summarise text', () => {
  assert.deepEqual(Object.keys(TEMPLATES).sort(), ['ask', 'explain_token', 'summarise']);
});

test('every template keeps the whole user input in the prompt', () => {
  const article = `${'The quick brown fox. '.repeat(100)}END-MARKER`;
  assert.ok(makeTask('summarise', article, 't1', T0).prompt.includes(article));
  assert.ok(makeTask('explain_token', 'BONK', 't2', T0).prompt.includes('BONK'));
  assert.ok(makeTask('ask', 'Why is the sky blue?', 't3', T0).prompt.endsWith('Why is the sky blue?'));
});

test('a task carries its id, kind, a short title and the time it was made', () => {
  const t = makeTask('ask', '  What is a validator?  ', 'abc', T0);
  assert.equal(t.id, 'abc');
  assert.equal(t.kind, 'ask');
  assert.equal(t.title, 'What is a validator?');
  assert.equal(t.createdAt, T0);
  assert.ok(makeTask('summarise', 'x'.repeat(500), 'id', T0).title.length <= 80);
});

test('empty, too long, or unknown-kind input is refused', () => {
  assert.equal(codeOf(() => makeTask('ask', '   ', 'a', T0)), 'EMPTY');
  assert.equal(codeOf(() => makeTask('explain_token', 'x'.repeat(TEMPLATES.explain_token.maxChars + 1), 'a', T0)), 'TOO_LONG');
  assert.equal(codeOf(() => makeTask('summarise', 'x'.repeat(TEMPLATES.summarise.maxChars + 1), 'a', T0)), 'TOO_LONG');
  // @ts-expect-error: an unknown kind on purpose
  assert.equal(codeOf(() => makeTask('nope', 'hi', 'a', T0)), 'UNKNOWN_KIND');
});

test('messages are a short system instruction plus the task prompt', () => {
  const t = makeTask('ask', 'hi', 'a', T0);
  const m = buildMessages(t);
  assert.equal(m.length, 2);
  assert.equal(m[0].role, 'system');
  assert.deepEqual(m[1], { role: 'user', content: t.prompt });
});
