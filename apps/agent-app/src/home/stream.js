// Where each cube of a train is. A train is a short stream: it waits in a column above the tower that made
// it, flows along its arc with the same spacing on every arc, long or short, and lands at the far end:
// fading into a city, or stacking on a tower that sends it on. Pure geometry in CSS px; draw.js and
// story.js draw what it returns.

/**
 * A path lifted off the surface and measured: its points and the distance along it to each.
 * @typedef {{ xs: Float32Array, ys: Float32Array, at: Float32Array, length: number }} Measured
 * How a train looks: its cubes, their spacing along an arc (`gap`) and in a column (`step`), how far before
 * a city a cube fades (`settle`), and whether it lands by fading (a city) or stacking (a tower).
 * @typedef {{ count: number, gap: number, step: number, settle: number, land: 'fade'|'stack' }} TrainShape
 * @typedef {{ x: number, y: number, alpha: number, s: number, where: 'waiting'|'flight'|'landed' }} CubeSpot
 */

/** @type {WeakMap<Float32Array, { riseA: number, riseB: number, m: Measured }>} */
const measured = new WeakMap();

/**
 * A sampled path (x, y pairs) lifted by a rise running from riseA at its start to riseB at its end (a
 * train leaves from a tower's top, not its foot), measured once per path and rises.
 * @param {Float32Array} path @param {number} riseA @param {number} riseB
 * @returns {Measured}
 */
export function measure(path, riseA, riseB) {
  const hit = measured.get(path);
  if (hit && hit.riseA === riseA && hit.riseB === riseB) return hit.m;
  const n = path.length / 2;
  const xs = new Float32Array(n);
  const ys = new Float32Array(n);
  const at = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const p = n === 1 ? 0 : i / (n - 1);
    xs[i] = path[2 * i];
    ys[i] = path[2 * i + 1] - (riseA + (riseB - riseA) * p);
    if (i > 0) at[i] = at[i - 1] + Math.hypot(xs[i] - xs[i - 1], ys[i] - ys[i - 1]);
  }
  const m = { xs, ys, at, length: at[n - 1] };
  measured.set(path, { riseA, riseB, m });
  return m;
}

/**
 * The point `s` px along a measured path, held at its ends.
 * @param {Measured} m @param {number} s @returns {[number, number]}
 */
export function pointAt(m, s) {
  const { xs, ys, at } = m;
  const last = at.length - 1;
  if (s <= 0 || last === 0) return [xs[0], ys[0]];
  if (s >= m.length) return [xs[last], ys[last]];
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (at[mid] <= s) lo = mid;
    else hi = mid;
  }
  const k = (s - at[lo]) / (at[hi] - at[lo] || 1);
  return [xs[lo] + (xs[hi] - xs[lo]) * k, ys[lo] + (ys[hi] - ys[lo]) * k];
}

/** How far a train's first cube goes for its last cube to land. @param {Measured} m @param {TrainShape} shape */
export const trainSpan = (m, shape) => m.length + (shape.count - 1) * shape.gap;

/**
 * Speeds up over the first fifth of the time, glides, and slows over the last fifth (0 → 1): a stream that
 * flows rather than lunges. Its top speed is 1.25 × its average.
 * @param {number} p
 */
export function glide(p) {
  const a = 0.2;
  const v = 1 / (1 - a);
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  if (p < a) return (v / (2 * a)) * p * p;
  if (p > 1 - a) return 1 - (v / (2 * a)) * (1 - p) * (1 - p);
  return v * (p - a / 2);
}

/**
 * A column of `count` cubes waiting on a tower whose top is at (x, y): `step` apart, the first one lowest.
 * @param {number} x @param {number} y @param {number} count @param {TrainShape} shape
 * @returns {CubeSpot[]}
 */
export function queueAt(x, y, count, shape) {
  /** @type {CubeSpot[]} */
  const out = [];
  for (let i = 0; i < count; i += 1) out.push({ x, y: y - i * shape.step, alpha: 1, s: -i * shape.gap, where: 'waiting' });
  return out;
}

/**
 * Every cube of a train whose first cube has gone `head` px along the path; cube i is i × gap behind it.
 * Behind the start a cube waits in the column above it; on the path it keeps exactly `gap` from the next;
 * past the end it has landed: on a tower it stands in a column above the end (the first to land on top,
 * pushed up by those landing under it), at a city it has faded over its last `settle` px and is left out.
 * @param {Measured} m @param {number} head @param {TrainShape} shape
 * @returns {CubeSpot[]}
 */
export function trainCubes(m, head, shape) {
  /** @type {CubeSpot[]} */
  const out = [];
  const last = m.xs.length - 1;
  const k = shape.step / shape.gap;
  for (let i = 0; i < shape.count; i += 1) {
    const s = head - i * shape.gap;
    if (s < 0) {
      out.push({ x: m.xs[0], y: m.ys[0] + s * k, alpha: 1, s, where: 'waiting' });
    } else if (s <= m.length) {
      const [x, y] = pointAt(m, s);
      const alpha = shape.land === 'fade' ? Math.min(1, (m.length - s) / shape.settle) : 1;
      if (alpha > 0) out.push({ x, y, alpha, s, where: 'flight' });
    } else if (shape.land === 'stack') {
      out.push({ x: m.xs[last], y: m.ys[last] - (s - m.length) * k, alpha: 1, s, where: 'landed' });
    }
  }
  return out;
}

/**
 * How far a train's landing has got, 0 → 1: from its first cube starting to land (to fade into a city, or
 * to reach a tower's top) to its last one down. The far end's flash or light follows it.
 * @param {Measured} m @param {number} head @param {TrainShape} shape
 */
export function landing(m, head, shape) {
  const starts = shape.land === 'fade' ? m.length - shape.settle : m.length;
  const span = trainSpan(m, shape) - starts;
  return Math.min(1, Math.max(0, (head - starts) / (span || 1)));
}
