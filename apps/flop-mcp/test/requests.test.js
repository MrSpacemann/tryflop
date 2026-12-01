// The request log: each ask_flop call's outcome, shared by every
// connector process on this computer; the answer in its own 0600 file; the prompt itself never stored.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RequestLog, fingerprint, newRequestId, validRequestId } from '../src/requests.js';

const T0 = Date.UTC(2026, 10, 24, 12, 0, 0);
function setup(now = () => T0) {
  const dir = mkdtempSync(join(tmpdir(), 'flop-mcp-requests-'));
  const files = { file: join(dir, 'requests.jsonl'), answersDir: join(dir, 'answers') };
  return { dir, files, log: new RequestLog({ ...files, now }) };
}
const PROMPT = 'In one sentence, what does a blockchain validator do? (unique words: plum anchor)';

test('fingerprint: same question, same print; any field changes it', () => {
  const base = { model: 'qwen/qwen2.5-0.5b-instruct', system: undefined, maxTokens: 400, prompt: PROMPT };
  assert.equal(fingerprint(base), fingerprint({ ...base }));
  assert.match(fingerprint(base), /^[0-9a-f]{64}$/);
  for (const change of [{ model: 'other' }, { system: 'be brief' }, { maxTokens: 401 }, { prompt: `${PROMPT}!` }]) {
    assert.notEqual(fingerprint({ ...base, ...change }), fingerprint(base), JSON.stringify(change));
  }
  assert.equal(fingerprint({ ...base, system: '' }), fingerprint(base), 'no system text and an empty one are the same question');
});

test('request ids: r_<time base 36>_<8 hex>, and only that shape is accepted back', () => {
  const id = newRequestId(T0, 'a1b2c3d4');
  assert.equal(id, `r_${T0.toString(36)}_a1b2c3d4`);
  assert.ok(validRequestId(id));
  for (const bad of ['../../key', 'r_x_y', `r_${T0.toString(36)}_a1b2c3d4/..`, '', 'r__a1b2c3d4']) assert.ok(!validRequestId(bad), bad);
});

test('start then finish: get() merges them and reads the answer from its 0600 file', () => {
  const { log, files } = setup();
  log.start({ id: 'r_1_00000001', fingerprint: 'f1', model: 'm', promptChars: PROMPT.length, miner: 'ecamli' });
  assert.equal(log.get('r_1_00000001')?.status, 'running');
  log.finish('r_1_00000001', { status: 'answered', answer: 'Validators check blocks.', paidPlanck: 5n, channel: '0xchan', replayed: false });
  const view = log.get('r_1_00000001');
  assert.equal(view?.status, 'answered');
  assert.equal(view?.answer, 'Validators check blocks.');
  assert.equal(view?.paidPlanck, 5n);
  assert.equal(view?.channel, '0xchan');
  assert.equal(view?.miner, 'ecamli');
  assert.equal(view?.promptChars, PROMPT.length);
  assert.equal(statSync(join(files.answersDir, 'r_1_00000001.txt')).mode & 0o777, 0o600);
  assert.equal(statSync(files.file).mode & 0o777, 0o600);
});

test('the prompt text is found in no file of the data folder', () => {
  const { log, dir, files } = setup();
  log.start({ id: 'r_1_00000001', fingerprint: fingerprint({ model: 'm', maxTokens: 400, prompt: PROMPT }), model: 'm', promptChars: PROMPT.length });
  log.finish('r_1_00000001', { status: 'answered', answer: 'An answer.' });
  for (const file of [files.file, ...readdirSync(files.answersDir).map((f) => join(files.answersDir, f))]) {
    assert.ok(!readFileSync(file, 'utf8').includes('plum anchor'), file);
  }
  assert.ok(dir);
});

test('two RequestLog objects on one file (two processes) see each other\'s records', () => {
  const { files } = setup();
  const a = new RequestLog({ ...files, now: () => T0 });
  const b = new RequestLog({ ...files, now: () => T0 + 1 });
  a.start({ id: 'r_1_0000000a', fingerprint: 'fa', model: 'm', promptChars: 1 });
  b.start({ id: 'r_1_0000000b', fingerprint: 'fb', model: 'm', promptChars: 1 });
  b.finish('r_1_0000000a', { status: 'unknown', reason: 'turn_unknown' });
  assert.equal(a.get('r_1_0000000b')?.status, 'running');
  assert.equal(a.get('r_1_0000000a')?.status, 'unknown');
  assert.deepEqual(a.unresolved().map((r) => r.id).sort(), ['r_1_0000000a', 'r_1_0000000b']);
});

test('recent() windows on the finish, and a request still in flight never ages out', () => {
  let now = T0;
  const { log } = setup(() => now);
  log.start({ id: 'r_1_00000001', fingerprint: 'same', model: 'm', promptChars: 1 });
  log.finish('r_1_00000001', { status: 'answered', answer: 'a' });
  now = T0 + 60_000;
  log.start({ id: 'r_1_00000002', fingerprint: 'same', model: 'm', promptChars: 1 });
  log.finish('r_1_00000002', { status: 'failed', reason: 'network' });
  log.start({ id: 'r_1_00000003', fingerprint: 'other', model: 'm', promptChars: 1 });
  log.finish('r_1_00000003', { status: 'failed', reason: 'network' });
  now = T0 + 120_000;
  assert.equal(log.recent('same', 900_000)?.id, 'r_1_00000002', 'the newest finished match');
  now = T0 + 60_000 + 900_001;
  assert.equal(log.recent('same', 900_000), undefined, 'a finished request ages out of the window');

  // A request still running (say, waiting behind a settle) must never drop out of the guard: a repeat that
  // misses it is sent again and paid for twice (review of effcd81, 24 Nov).
  log.start({ id: 'r_1_00000004', fingerprint: 'same', model: 'm', promptChars: 1 });
  now = T0 + 40 * 60_000;
  assert.equal(log.recent('same', 900_000)?.id, 'r_1_00000004', 'in flight, however long');
});

test('a torn last line is ignored; other bad lines are skipped, not fatal', () => {
  const { log, files } = setup();
  log.start({ id: 'r_1_00000001', fingerprint: 'f', model: 'm', promptChars: 1 });
  appendFileSync(files.file, '{"id":"r_1_00000002","at":');
  assert.equal(log.get('r_1_00000001')?.status, 'running');
  assert.equal(log.get('r_1_00000002'), undefined);
});

test('get() refuses an id of the wrong shape without touching the disk (ids come from the AI)', () => {
  const { log } = setup();
  assert.equal(log.get('../../devnet/key'), undefined);
});
