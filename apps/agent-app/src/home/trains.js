// The home page picture's schedule. Each job is one request: a city asks a tower (request), the tower works
// (compute) and its answer flies back as a train of cubes (deliver), now and then by way of a second tower
// (relay). Seeded, so the same seed always draws the same film. No DOM: plain numbers only.

/** How long each phase lasts, in ms (a range is drawn at random within it). */
export const PHASE_MS = Object.freeze({ request: 900, compute: [800, 1400], relay: [1400, 2200], deliver: [1600, 2600] });
/** About this share of jobs pass through a second tower on their way back. */
const RELAY_SHARE = 0.2;
/** The hero's seed. */
export const HERO_SEED = 20261126;

/**
 * @typedef {{ id: number, city: number, tower: number, relay: number|null, start: number, requestEnd: number,
 *   computeEnd: number, relayEnd: number, end: number }} Job
 */

/**
 * A small seeded random generator (mulberry32): the same seed gives the same numbers in [0, 1).
 * @param {number} seed
 * @returns {() => number}
 */
export function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The phase a job is in at a moment, or null when it has not started or is over.
 * @param {Job} job
 * @param {number} t
 * @returns {'request'|'compute'|'relay'|'deliver'|null}
 */
export function phaseAt(job, t) {
  if (t < job.start || t >= job.end) return null;
  if (t < job.requestEnd) return 'request';
  if (t < job.computeEnd) return 'compute';
  if (t < job.relayEnd) return 'relay';
  return 'deliver';
}

/**
 * The schedule for one picture. `at(t)` returns the jobs running at t; t must never go down (the picture's
 * clock only moves forward), because finished jobs are forgotten. `fire(t, tower?)` starts a job at once on
 * that tower, or on an idle one when no tower is given, and returns the tower, or null when it cannot.
 * @param {{ seed: number, towers: number, cities: number, maxTrains: number, meanGapMs: number }} options
 * @returns {{ at(t: number): Job[], fire(t: number, tower?: number): number|null }}
 */
export function createTrains({ seed, towers, cities, maxTrains, meanGapMs }) {
  const rand = seeded(seed);
  const between = (/** @type {readonly number[]} */ [lo, hi]) => Math.round(lo + rand() * (hi - lo));
  // Waits between starts: exponential around meanGapMs, kept between a quarter and three times it; every
  // time is a whole millisecond.
  const gap = () => Math.min(3 * meanGapMs, Math.max(0.25 * meanGapMs, -Math.log(1 - rand()) * meanGapMs));
  /** @type {Job[]} */
  let jobs = [];
  let id = 0;
  let next = Math.round(gap() / 2);
  const all = [...Array(towers).keys()];

  /** Towers working at t: a job holds its tower, and its relay tower, from its start to its end. */
  const busyAt = (/** @type {number} */ t) => {
    const busy = new Set();
    for (const j of jobs) {
      if (j.start <= t && t < j.end) {
        busy.add(j.tower);
        if (j.relay !== null) busy.add(j.relay);
      }
    }
    return busy;
  };

  /** @param {number} start @param {number} tower @param {Set<number>} busy @returns {Job} */
  const makeJob = (start, tower, busy) => {
    const city = Math.floor(rand() * cities);
    const requestEnd = start + PHASE_MS.request;
    const computeEnd = requestEnd + between(PHASE_MS.compute);
    let relay = null;
    if (rand() < RELAY_SHARE) {
      const free = all.filter((i) => i !== tower && !busy.has(i));
      if (free.length > 0) relay = free[Math.floor(rand() * free.length)];
    }
    const relayEnd = computeEnd + (relay === null ? 0 : between(PHASE_MS.relay));
    const end = relayEnd + between(PHASE_MS.deliver);
    id += 1;
    return { id, city, tower, relay, start, requestEnd, computeEnd, relayEnd, end };
  };

  const generateUpTo = (/** @type {number} */ t) => {
    while (next <= t) {
      const start = next;
      // Starts only move forward, so a job over by now never counts again: dropping it keeps a long
      // catch-up (a rebuild after hours on screen) from growing with the square of the time.
      jobs = jobs.filter((j) => j.end > start);
      const active = jobs.filter((j) => j.start <= start);
      const busy = busyAt(start);
      const idle = all.filter((i) => !busy.has(i));
      if (active.length >= maxTrains || idle.length === 0) {
        // Full: the next start waits for the first running job to end.
        next = Math.min(...active.map((j) => j.end));
        continue;
      }
      jobs.push(makeJob(start, idle[Math.floor(rand() * idle.length)], busy));
      next = Math.round(start + gap());
    }
  };

  return {
    at(t) {
      generateUpTo(t);
      jobs = jobs.filter((j) => j.end > t);
      return jobs.filter((j) => j.start <= t);
    },
    fire(t, tower) {
      generateUpTo(t);
      const busy = busyAt(t);
      const running = jobs.filter((j) => j.start <= t && t < j.end).length;
      if (running > maxTrains) return null;
      let chosen = tower;
      if (chosen === undefined) {
        const idle = all.filter((i) => !busy.has(i));
        if (idle.length === 0) return null;
        chosen = idle[Math.floor(rand() * idle.length)];
      } else if (busy.has(chosen) || chosen < 0 || chosen >= towers) {
        return null;
      }
      jobs.push(makeJob(t, chosen, busy));
      return chosen;
    },
  };
}

/**
 * Whether a job's train is mid-flight at t: in its relay or deliver leg, between a fifth and four fifths of it.
 * @param {Job} job @param {number} t
 */
export function inFlight(job, t) {
  const phase = phaseAt(job, t);
  if (phase !== 'relay' && phase !== 'deliver') return false;
  const [a, b] = phase === 'relay' ? [job.computeEnd, job.relayEnd] : [job.relayEnd, job.end];
  const share = (t - a) / (b - a);
  return share >= 0.2 && share <= 0.8;
}

/**
 * The busiest moment of a film's first two minutes, looked at every 100 ms (under 1 ms of work): the most trains mid-flight, then the
 * most towers they leave from, then the earliest. The hero's film starts there, so the first frame a
 * visitor sees is already busy, and the still frame (reduced motion) is that same frame.
 * @param {{ seed: number, towers: number, cities: number, maxTrains: number, meanGapMs: number }} options
 * @param {number} [withinMs] @param {number} [stepMs]
 */
export function busiestMoment(options, withinMs = 120_000, stepMs = 100) {
  const trains = createTrains(options);
  let best = 0;
  let bestTrains = -1;
  let bestTowers = -1;
  for (let t = 0; t < withinMs; t += stepMs) {
    const flying = trains.at(t).filter((j) => inFlight(j, t));
    const towers = new Set(flying.map((j) => j.tower)).size;
    if (flying.length > bestTrains || (flying.length === bestTrains && towers > bestTowers)) {
      best = t;
      bestTrains = flying.length;
      bestTowers = towers;
    }
  }
  return best;
}
