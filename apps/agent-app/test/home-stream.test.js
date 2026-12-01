// Where each cube of a train is: waiting above the tower that made it, flowing along its arc at an even
// spacing, and landing (fading into a city, or stacking on a tower that sends it on).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { glide, landing, measure, pointAt, queueAt, trainCubes, trainSpan } from '../src/home/stream.js';

/** A path of n points from (x0, y0) to (x1, y1), as the arcs are sampled. */
function straight(x0, y0, x1, y1, n = 33) {
  const p = new Float32Array(n * 2);
  for (let i = 0; i < n; i += 1) {
    p[2 * i] = x0 + ((x1 - x0) * i) / (n - 1);
    p[2 * i + 1] = y0 + ((y1 - y0) * i) / (n - 1);
  }
  return p;
}
/** Half a circle of radius r, bulging upwards, sampled unevenly (bunched at one end) like a foreshortened arc. */
function bunchedArc(r, n = 33) {
  const p = new Float32Array(n * 2);
  for (let i = 0; i < n; i += 1) {
    const t = (i / (n - 1)) ** 2;
    p[2 * i] = r - r * Math.cos(Math.PI * t);
    p[2 * i + 1] = -r * Math.sin(Math.PI * t);
  }
  return p;
}
const SHAPE = /** @type {const} */ ({ count: 4, gap: 22, step: 15, settle: 11, land: 'fade' });

test('a path is measured with its rise: a straight 300 px line is 300 px; lifted 40 px at one end it is longer', () => {
  assert.ok(Math.abs(measure(straight(0, 0, 300, 0), 0, 0).length - 300) < 0.01);
  const lifted = measure(straight(0, 0, 300, 0), 40, 0);
  assert.ok(Math.abs(lifted.length - Math.hypot(300, 40)) < 0.01, `lifted ${lifted.length}`);
  assert.deepEqual([...pointAt(lifted, 0)], [0, -40], 'the start is lifted by the first rise');
});

test('pointAt walks a path by distance: the ends are held, the middle of a straight line is its middle', () => {
  const m = measure(straight(10, 20, 210, 20), 0, 0);
  assert.deepEqual([...pointAt(m, -5)], [10, 20]);
  assert.deepEqual([...pointAt(m, 999)], [210, 20]);
  const [x, y] = pointAt(m, 100);
  assert.ok(Math.abs(x - 110) < 0.01 && Math.abs(y - 20) < 0.01, `${x}, ${y}`);
});

test('in flight, cubes stay exactly `gap` apart along the arc: on short and long arcs, sampled evenly or not, at every moment', () => {
  for (const path of [straight(0, 0, 90, 0), straight(0, 0, 700, -200), bunchedArc(60), bunchedArc(320)]) {
    const m = measure(path, 0, 0);
    for (let head = 0; head <= trainSpan(m, SHAPE); head += 1.7) {
      const flying = trainCubes(m, head, SHAPE).filter((c) => c.where === 'flight');
      for (let i = 1; i < flying.length; i += 1) {
        assert.ok(Math.abs(flying[i - 1].s - flying[i].s - SHAPE.gap) < 1e-6, `arc ${m.length.toFixed(0)}, head ${head}`);
        const chord = Math.hypot(flying[i - 1].x - flying[i].x, flying[i - 1].y - flying[i].y);
        assert.ok(chord > SHAPE.gap * 0.9 && chord <= SHAPE.gap + 1e-3, `arc ${m.length.toFixed(0)}, head ${head}: ${chord.toFixed(2)} px apart`);
      }
    }
  }
});

test('before it leaves, the train waits above the start, `step` apart with the first cube lowest: where the tower stacked them', () => {
  const m = measure(straight(100, 300, 400, 300), 12, 0);
  const waiting = trainCubes(m, 0, SHAPE);
  assert.equal(waiting.length, SHAPE.count);
  assert.deepEqual(waiting.map((c) => [c.x, c.y]), queueAt(100, 300 - 12, SHAPE.count, SHAPE).map((c) => [c.x, c.y]));
  for (let i = 1; i < waiting.length; i += 1) assert.equal(waiting[i - 1].y - waiting[i].y, SHAPE.step);
});

test('every cube lands: into a city it fades over its last `settle` px and is gone; nothing is left at the full span', () => {
  const m = measure(straight(0, 0, 300, 0), 0, 0);
  assert.deepEqual(trainCubes(m, trainSpan(m, SHAPE), SHAPE), []);
  const near = trainCubes(m, m.length - SHAPE.settle / 2, SHAPE)[0];
  assert.ok(near.alpha > 0.45 && near.alpha < 0.55, `half way through settling: ${near.alpha}`);
  for (let head = 0; head <= trainSpan(m, SHAPE); head += 0.5) {
    for (const c of trainCubes(m, head, SHAPE)) assert.ok(c.x <= 300 + 1e-6, 'no cube flies past the city');
  }
});

test('landing on a tower that sends the train on, the cubes stack into the column its next leg starts from', () => {
  const shape = { ...SHAPE, land: /** @type {const} */ ('stack') };
  const relay = measure(straight(0, 0, 300, 0), 0, 30);
  const landed = trainCubes(relay, trainSpan(relay, shape), shape);
  const onward = trainCubes(measure(straight(300, 0, 500, 100), 30, 0), 0, shape);
  assert.deepEqual(landed.map((c) => [c.x, c.y]).sort(), onward.map((c) => [c.x, c.y]).sort());
});

test('glide runs from 0 to 1, never backwards, at most 1.25 × its average speed', () => {
  assert.equal(glide(0), 0);
  assert.equal(glide(1), 1);
  let last = 0;
  for (let p = 0.001; p <= 1; p += 0.001) {
    const v = glide(p);
    assert.ok(v >= last, `at ${p}`);
    assert.ok((v - last) / 0.001 <= 1.25 + 1e-3, `speed at ${p}: ${(v - last) / 0.001}`);
    last = v;
  }
});

test('landing runs 0 → 1 from the first cube starting to land to the last one down, never backwards', () => {
  const m = measure(straight(0, 0, 300, 0), 0, 0);
  for (const land of /** @type {const} */ (['fade', 'stack'])) {
    const shape = { ...SHAPE, land };
    const starts = land === 'fade' ? m.length - SHAPE.settle : m.length;
    assert.equal(landing(m, starts - 1, shape), 0, `${land}: nothing landing yet`);
    assert.equal(landing(m, trainSpan(m, shape), shape), 1, `${land}: all down`);
    let last = 0;
    for (let head = 0; head <= trainSpan(m, shape); head += 0.5) {
      const v = landing(m, head, shape);
      assert.ok(v >= last && v <= 1, `${land} at ${head}: ${v}`);
      last = v;
    }
  }
});
