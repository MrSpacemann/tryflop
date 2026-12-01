// The "How it works" scenes' timeline: request, compute and deliver, each a loop of a few seconds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STORY_KEY_MS, STORY_LOOP_MS, storyTimeline } from '../src/home/story.js';

const KINDS = /** @type {const} */ (['request', 'compute', 'deliver']);

test('each scene loops every STORY_LOOP_MS', () => {
  assert.equal(STORY_LOOP_MS, 4000);
  for (const kind of KINDS) {
    for (let t = 0; t < STORY_LOOP_MS; t += 137) {
      assert.deepEqual(storyTimeline(kind, t), storyTimeline(kind, t + STORY_LOOP_MS), `${kind} at ${t}`);
      assert.deepEqual(storyTimeline(kind, t), storyTimeline(kind, t + 7 * STORY_LOOP_MS), `${kind} at ${t}, seven loops on`);
    }
  }
});

test('the key moments show what each step is about', () => {
  const request = storyTimeline('request', STORY_KEY_MS.request);
  assert.ok(request.pulse !== null && request.pulse > 0.3 && request.pulse < 0.7, `request pulse ${request.pulse}`);
  const compute = storyTimeline('compute', STORY_KEY_MS.compute);
  assert.deepEqual(compute.stack, [1, 1, 1, 1], 'the compute still shows its whole column, none half faded');
  assert.ok(compute.lit >= 0.8, `compute lit ${compute.lit}`);
  const deliver = storyTimeline('deliver', STORY_KEY_MS.deliver);
  assert.ok(deliver.train !== null && deliver.train > 0.3 && deliver.train < 0.7, `deliver train ${deliver.train}`);
});

test('a request pulse runs from 0 to 1 and the tower lights only once it has arrived', () => {
  let last = -1;
  let litBeforeArrival = 0;
  for (let t = 0; t < STORY_LOOP_MS; t += 20) {
    const s = storyTimeline('request', t);
    if (s.pulse !== null) {
      assert.ok(s.pulse >= last, 'the pulse never goes back');
      last = s.pulse;
      if (s.pulse < 0.95) litBeforeArrival = Math.max(litBeforeArrival, s.lit);
    }
  }
  assert.ok(last > 0.95, 'the pulse arrives');
  assert.ok(litBeforeArrival < 0.05, 'the tower waits for the pulse');
});

test('values stay in range everywhere in the loop', () => {
  for (const kind of KINDS) {
    for (let t = -500; t < 2 * STORY_LOOP_MS; t += 33) {
      const s = storyTimeline(kind, t);
      for (const v of [s.pulse, s.train]) assert.ok(v === null || (v >= 0 && v <= 1), `${kind} ${t}: ${v}`);
      assert.ok(s.lit >= 0 && s.lit <= 1, `${kind} ${t}: lit ${s.lit}`);
      assert.ok(s.stack.length === 4 && s.stack.every((a) => a >= 0 && a <= 1), `${kind} ${t}: stack ${s.stack}`);
    }
  }
});

test('the waiting cubes fade in and out, never popping: no cube changes by more than a third in 50 ms', () => {
  for (const kind of KINDS) {
    for (let t = 0; t < STORY_LOOP_MS + 200; t += 50) {
      const a = storyTimeline(kind, t).stack;
      const b = storyTimeline(kind, t + 50).stack;
      const flying = storyTimeline(kind, t + 50).train !== null;
      for (let i = 0; i < 4; i += 1) {
        // A deliver cube leaving the column joins the train at once (the train draws it from there on).
        if (kind === 'deliver' && flying) continue;
        assert.ok(Math.abs(a[i] - b[i]) <= 1 / 3 + 1e-9, `${kind} cube ${i} at ${t}: ${a[i]} → ${b[i]}`);
      }
    }
  }
});
