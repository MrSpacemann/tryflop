// The home page picture's schedule: request → compute → deliver jobs, seeded, spread over the towers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HERO_SEED, PHASE_MS, busiestMoment, createTrains, inFlight, phaseAt } from '../src/home/trains.js';
import { TIERS } from '../src/home/places.js';

const HIGH = { seed: HERO_SEED, towers: TIERS.high.towers, cities: TIERS.high.cities, maxTrains: TIERS.high.maxTrains, meanGapMs: TIERS.high.meanGapMs };
const MIN = 60_000;

/** Every job that starts in [0, until), seen by sampling at() every `every` ms. */
function collect(trains, until, every = 50) {
  const seen = new Map();
  const samples = [];
  for (let t = 0; t < until; t += every) {
    const jobs = trains.at(t);
    samples.push({ t, jobs });
    for (const j of jobs) seen.set(j.id, j);
  }
  return { jobs: [...seen.values()].sort((a, b) => a.start - b.start), samples };
}

test('the same seed draws the same film', () => {
  const a = collect(createTrains(HIGH), MIN, 100).jobs;
  const b = collect(createTrains(HIGH), MIN, 100).jobs;
  assert.ok(a.length > 30);
  assert.deepEqual(a, b);
  const other = collect(createTrains({ ...HIGH, seed: HERO_SEED + 1 }), MIN, 100).jobs;
  assert.notDeepEqual(other.map((j) => j.tower), a.map((j) => j.tower));
});

test('never more trains than the tier allows, and never two jobs on one tower at once', () => {
  const { samples } = collect(createTrains(HIGH), 10 * MIN, 50);
  for (const { t, jobs } of samples) {
    assert.ok(jobs.length <= HIGH.maxTrains, `${jobs.length} jobs at ${t} ms`);
    const towers = jobs.flatMap((j) => (j.relay === null ? [j.tower] : [j.tower, j.relay]));
    assert.equal(new Set(towers).size, towers.length, `a tower runs two jobs at ${t} ms`);
  }
});

test('no hub: every tower works within two minutes, none takes more than 30% of the jobs', () => {
  const { jobs } = collect(createTrains(HIGH), 2 * MIN);
  const count = new Array(HIGH.towers).fill(0);
  for (const j of jobs) count[j.tower] += 1;
  for (let i = 0; i < HIGH.towers; i += 1) {
    assert.ok(count[i] > 0, `tower ${i} never worked`);
    assert.ok(count[i] <= 0.3 * jobs.length, `tower ${i} took ${count[i]} of ${jobs.length}`);
  }
});

test('a new job starts every meanGapMs on average (within 15%)', () => {
  const { jobs } = collect(createTrains(HIGH), 10 * MIN);
  const mean = (jobs[jobs.length - 1].start - jobs[0].start) / (jobs.length - 1);
  assert.ok(Math.abs(mean - HIGH.meanGapMs) <= 0.15 * HIGH.meanGapMs, `mean gap ${mean.toFixed(0)} ms`);
});

test('each phase lasts as long as the design says, and about one job in five relays through a second tower', () => {
  const { jobs } = collect(createTrains(HIGH), 10 * MIN);
  let relays = 0;
  for (const j of jobs) {
    assert.equal(j.requestEnd - j.start, PHASE_MS.request);
    const compute = j.computeEnd - j.requestEnd;
    assert.ok(compute >= PHASE_MS.compute[0] && compute <= PHASE_MS.compute[1], `compute ${compute}`);
    const relay = j.relayEnd - j.computeEnd;
    if (j.relay === null) assert.equal(relay, 0);
    else {
      relays += 1;
      assert.notEqual(j.relay, j.tower);
      assert.ok(relay >= PHASE_MS.relay[0] && relay <= PHASE_MS.relay[1], `relay ${relay}`);
    }
    const deliver = j.end - j.relayEnd;
    assert.ok(deliver >= PHASE_MS.deliver[0] && deliver <= PHASE_MS.deliver[1], `deliver ${deliver}`);
    assert.ok(j.city >= 0 && j.city < HIGH.cities);
  }
  const share = relays / jobs.length;
  assert.ok(share > 0.1 && share < 0.3, `relay share ${share.toFixed(2)}`);
});

test('phaseAt names the phase a job is in', () => {
  const j = { id: 1, city: 0, tower: 0, relay: 1, start: 1000, requestEnd: 1900, computeEnd: 3000, relayEnd: 5000, end: 7000 };
  assert.equal(phaseAt(j, 999), null);
  assert.equal(phaseAt(j, 1000), 'request');
  assert.equal(phaseAt(j, 1900), 'compute');
  assert.equal(phaseAt(j, 3000), 'relay');
  assert.equal(phaseAt(j, 5000), 'deliver');
  assert.equal(phaseAt(j, 7000), null);
});

test('fire starts a job on an idle tower at once (one over the limit at most), and on no busy one', () => {
  const trains = createTrains(HIGH);
  const t = 30_000;
  const before = trains.at(t);
  const busy = new Set(before.flatMap((j) => (j.relay === null ? [j.tower] : [j.tower, j.relay])));
  const idle = [...Array(HIGH.towers).keys()].find((i) => !busy.has(i));
  assert.notEqual(idle, undefined);
  assert.equal(trains.fire(t, idle), idle);
  const after = trains.at(t);
  assert.ok(after.some((j) => j.tower === idle && j.start === t), 'the fired job is running');
  assert.ok(after.length <= HIGH.maxTrains + 1);
  const busyOne = before[0].tower;
  assert.equal(trains.fire(t, busyOne), null, 'a busy tower is not fired again');
  // Without a tower, fire picks an idle one itself.
  const picked = trains.fire(t);
  assert.ok(picked === null || !busy.has(picked));
});

/** The film a picture of this tier draws, with `towers` of its towers in view. */
const film = (tier, towers = TIERS[tier].towers) => ({ seed: HERO_SEED, towers, cities: TIERS[tier].cities, maxTrains: TIERS[tier].maxTrains, meanGapMs: TIERS[tier].meanGapMs });
/** The trains mid-flight at t, and on how many towers. */
function flyingAt(options, t) {
  const flying = createTrains(options).at(t).filter((j) => inFlight(j, t));
  return { trains: flying.length, towers: new Set(flying.map((j) => j.tower)).size };
}

test('the film starts, and the still frame shows, its busiest moment: as many trains mid-flight as the tier allows, on different towers', () => {
  // A wide screen: five of its eight allowed trains in the air, on at least four towers.
  const high = flyingAt(film('high'), busiestMoment(film('high')));
  assert.ok(high.trains >= 5 && high.towers >= 4, `high: ${JSON.stringify(high)}`);
  // A tablet and a phone: every train their tier allows in the air (a phone's still showed one, 26 Nov).
  const medium = flyingAt(film('medium'), busiestMoment(film('medium')));
  assert.ok(medium.trains >= 4 && medium.towers >= 3, `medium: ${JSON.stringify(medium)}`);
  const low = flyingAt(film('low'), busiestMoment(film('low')));
  assert.equal(low.trains, 3, `low: ${JSON.stringify(low)}`);
  // A short wide window shows only some of its towers: the moment is chosen for the film it really draws.
  const fewer = flyingAt(film('high', 5), busiestMoment(film('high', 5)));
  assert.ok(fewer.trains >= 3, `high with 5 towers in view: ${JSON.stringify(fewer)}`);
});

test('the busiest moment is the same every time, and within the first two minutes of the film', () => {
  for (const tier of /** @type {const} */ (['high', 'medium', 'low'])) {
    const t = busiestMoment(film(tier));
    assert.equal(busiestMoment(film(tier)), t, tier);
    assert.ok(t >= 0 && t < 120_000, `${tier}: ${t}`);
  }
});

test('mid-flight means a train between a fifth and four fifths of its leg', () => {
  const job = { id: 1, city: 0, tower: 0, relay: null, start: 0, requestEnd: 900, computeEnd: 2000, relayEnd: 2000, end: 4000 };
  assert.equal(inFlight(job, 1500), false, 'computing');
  assert.equal(inFlight(job, 2200), false, 'just leaving');
  assert.equal(inFlight(job, 3000), true, 'half way');
  assert.equal(inFlight(job, 3800), false, 'landing');
});

test('catching up hours of film at once is quick and gives the same trains as watching it all', () => {
  const hours = 4 * 60 * MIN;
  const start = performance.now();
  const jumped = createTrains(HIGH).at(hours);
  const took = performance.now() - start;
  assert.ok(took < 100, `catching up 4 hours took ${took.toFixed(0)} ms`);
  const watched = createTrains(HIGH);
  for (let t = 0; t < hours; t += 1000) watched.at(t);
  assert.deepEqual(watched.at(hours), jumped);
});
