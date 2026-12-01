// The home page's canvas states, its one frame loop and the per-canvas controller (the modes at the top of
// src/home/lifecycle.js are the source of truth).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createController, createFrameLoop, decide, next } from '../src/home/lifecycle.js';

const SIZE = '1440x420@2';
const base = { reduced: false, onScreen: true, tabVisible: true, size: SIZE, canvasOk: true };
const facts = (over = {}) => ({ ...base, ...over });
const state = (mode, over = {}) => ({ mode, facts: facts(over) });

test('decide: no canvas → FALLBACK; reduced motion → STILL; seen and visible → RUNNING; otherwise PAUSED', () => {
  assert.equal(decide(facts({ canvasOk: false })), 'FALLBACK');
  assert.equal(decide(facts({ canvasOk: false, reduced: true })), 'FALLBACK');
  assert.equal(decide(facts({ reduced: true })), 'STILL');
  assert.equal(decide(facts({ reduced: true, onScreen: false })), 'STILL');
  assert.equal(decide(facts()), 'RUNNING');
  assert.equal(decide(facts({ onScreen: false })), 'PAUSED');
  assert.equal(decide(facts({ tabVisible: false })), 'PAUSED');
});

test('every edge of the diagram, with its effects', () => {
  /** @type {Array<[any, [any, any], string, string[]]>} */
  const cases = [
    [state('STILL', { reduced: true }), ['reduced', false], 'RUNNING', ['enterLoop']],
    [state('STILL', { reduced: true, onScreen: false }), ['reduced', false], 'PAUSED', []],
    [state('RUNNING'), ['reduced', true], 'STILL', ['leaveLoop', 'drawStill']],
    [state('RUNNING'), ['onScreen', false], 'PAUSED', ['leaveLoop']],
    [state('RUNNING'), ['tabVisible', false], 'PAUSED', ['leaveLoop']],
    [state('PAUSED', { onScreen: false }), ['onScreen', true], 'RUNNING', ['enterLoop']],
    [state('PAUSED', { tabVisible: false }), ['tabVisible', true], 'RUNNING', ['enterLoop']],
    [state('PAUSED', { onScreen: false, tabVisible: false }), ['tabVisible', true], 'PAUSED', []],
    [state('PAUSED', { onScreen: false }), ['reduced', true], 'STILL', ['drawStill']],
    [state('RUNNING'), ['size', '390x300@3'], 'RUNNING', ['rebuild']],
    [state('STILL', { reduced: true }), ['size', '390x300@3'], 'STILL', ['rebuild', 'drawStill']],
    [state('PAUSED', { onScreen: false }), ['size', '390x300@3'], 'PAUSED', ['rebuild', 'drawAtClock']],
    [state('RUNNING'), ['canvasOk', false], 'FALLBACK', ['leaveLoop', 'hide']],
    [state('STILL', { reduced: true }), ['canvasOk', false], 'FALLBACK', ['hide']],
    [state('PAUSED', { onScreen: false }), ['canvasOk', false], 'FALLBACK', ['hide']],
  ];
  for (const [from, [fact, value], mode, effects] of cases) {
    const out = next(from, { fact, value });
    assert.equal(out.state.mode, mode, `${from.mode} --${fact}=${value}--> ${out.state.mode}`);
    assert.deepEqual(out.effects, effects, `${from.mode} --${fact}=${value}--> effects`);
    assert.equal(out.state.facts[fact], value);
  }
});

test('FALLBACK absorbs every later event', () => {
  const fallback = state('FALLBACK', { canvasOk: false });
  /** @type {Array<[any, any]>} */
  const events = [['reduced', true], ['onScreen', false], ['tabVisible', false], ['size', '1x1@1'], ['canvasOk', true]];
  for (const [fact, value] of events) {
    const out = next(fallback, { fact, value });
    assert.equal(out.state.mode, 'FALLBACK');
    assert.deepEqual(out.effects, []);
  }
});

test('the same event twice changes nothing: every fact set to the value it has, in every mode', () => {
  const modes = [state('RUNNING'), state('STILL', { reduced: true }), state('PAUSED', { onScreen: false }), state('PAUSED', { tabVisible: false })];
  for (const from of modes) {
    for (const fact of /** @type {any[]} */ (Object.keys(base))) {
      const out = next(from, { fact, value: from.facts[fact] });
      assert.deepEqual(out.state, from, `${from.mode}: ${fact} again`);
      assert.deepEqual(out.effects, [], `${from.mode}: ${fact} again has effects`);
    }
  }
});

/** A frame loop driven by hand: `frame(now)` runs the one requested callback. */
function fakeFrames() {
  let id = 0;
  const waiting = new Map();
  const cancelled = [];
  return {
    request: (fn) => { id += 1; waiting.set(id, fn); return id; },
    cancel: (h) => { cancelled.push(h); waiting.delete(h); },
    frame(now) {
      const all = [...waiting.entries()];
      waiting.clear();
      for (const [, fn] of all) fn(now);
    },
    outstanding: () => waiting.size,
    cancelled,
  };
}

test('one frame loop: one request outstanding at most, cancelled when the last canvas leaves', () => {
  const frames = fakeFrames();
  const loop = createFrameLoop(frames);
  const a = () => {};
  const b = () => {};
  loop.add(a);
  loop.add(b);
  loop.add(a);
  assert.equal(frames.outstanding(), 1);
  frames.frame(1000);
  assert.equal(frames.outstanding(), 1);
  loop.remove(a);
  assert.equal(frames.outstanding(), 1);
  loop.remove(b);
  assert.equal(frames.outstanding(), 0);
  assert.equal(frames.cancelled.length, 1);
  assert.equal(loop.pending(), false);
});

/**
 * Runs a running controller through `seconds` of a screen at `hz`, with timestamps off by up to ±jitter ms
 * (a fixed pattern, so the test is the same every run), and reports what it drew.
 */
function screenAt(hz, seconds, jitter = 0) {
  const frames = fakeFrames();
  const loop = createFrameLoop(frames);
  const scene = fakeScene();
  const c = createController(scene, loop, facts(), { widthTier: () => 'high' });
  const pattern = [0.3, -0.2, 0.1, -0.3, 0.2, 0, -0.1];
  const ticks = Math.round(hz * seconds);
  for (let i = 0; i < ticks; i += 1) frames.frame(10_000 + (i * 1000) / hz + jitter * pattern[i % pattern.length] / 0.3);
  const times = scene.calls.filter(([k]) => k === 'frame').map(([, t]) => t);
  const steps = times.slice(2).map((t, i) => t - times[i + 1]);
  return { ticks, drawn: times.length, steps, tier: c.tier() };
}

test('75 Hz and 90 Hz screens draw every frame and keep the high tier', () => {
  for (const hz of [75, 90]) {
    const r = screenAt(hz, 6, 0.3);
    assert.equal(r.drawn, r.ticks, `${hz} Hz: every frame drawn (${r.drawn} of ${r.ticks})`);
    assert.equal(r.tier, 'high', `${hz} Hz: still high after 6 s`);
  }
});

test('120, 144, 165 and 240 Hz screens skip frames evenly and keep the high tier', () => {
  for (const [hz, every] of [[120, 2], [144, 2], [165, 2], [240, 3]]) {
    const r = screenAt(hz, 6, 0.3);
    const step = (1000 / hz) * every;
    assert.ok(r.steps.every((s) => Math.abs(s - step) < 1), `${hz} Hz: every step about ${step.toFixed(1)} ms (${[...new Set(r.steps.map((s) => s.toFixed(1)))].join(', ')})`);
    assert.equal(r.tier, 'high', `${hz} Hz: still high after 6 s`);
  }
});

test('a 120 Hz screen draws every other frame: 60 a second, in even 16.7 ms steps', () => {
  const frames = fakeFrames();
  const loop = createFrameLoop(frames);
  const calls = [];
  loop.add((dt) => calls.push(dt));
  for (let i = 0; i < 12; i += 1) frames.frame(1000 + i * (1000 / 120));
  assert.equal(calls.length, 6);
  assert.equal(calls[0], 0, 'the first frame after a start moves the clock by nothing');
  for (const dt of calls.slice(1)) assert.ok(Math.abs(dt - 1000 / 60) < 0.01, `dt ${dt}`);
});

test('a long gap reaches the canvases as 50 ms at most', () => {
  const frames = fakeFrames();
  const loop = createFrameLoop(frames);
  const calls = [];
  loop.add((dt) => calls.push(dt));
  frames.frame(1000);
  frames.frame(6000);
  assert.deepEqual(calls, [0, 50]);
});

/** A scene that records what it was asked to do. */
function fakeScene() {
  const calls = [];
  return {
    calls,
    build: (size, tier) => calls.push(['build', size, tier]),
    frame: (t) => calls.push(['frame', t]),
    still: () => calls.push(['still']),
    setTier: (t) => calls.push(['tier', t]),
  };
}

test('the controller builds, then enters the loop once; a resize rebuilds without a second loop entry', () => {
  const frames = fakeFrames();
  const loop = createFrameLoop(frames);
  const scene = fakeScene();
  const c = createController(scene, loop, facts(), { widthTier: () => 'high' });
  assert.equal(c.mode(), 'RUNNING');
  assert.deepEqual(scene.calls[0], ['build', { width: 1440, height: 420, ratio: 2 }, 'high']);
  c.set('size', '390x300@3');
  assert.equal(frames.outstanding(), 1);
  frames.frame(1000);
  assert.equal(scene.calls.filter(([k]) => k === 'frame').length, 1);
});

test('the clock moves only while RUNNING, and resumes where it stopped', () => {
  const frames = fakeFrames();
  const loop = createFrameLoop(frames);
  const scene = fakeScene();
  const c = createController(scene, loop, facts(), { widthTier: () => 'high' });
  for (let t = 0; t <= 1000; t += 20) frames.frame(5000 + t);
  const before = c.clock();
  assert.ok(Math.abs(before - 1000) < 1, `clock ${before}`);
  c.set('onScreen', false);
  for (let t = 0; t <= 10_000; t += 20) frames.frame(7000 + t);
  assert.equal(c.clock(), before, 'paused: the clock stands still');
  c.set('reduced', true);
  assert.equal(c.clock(), before);
  c.set('reduced', false);
  c.set('onScreen', true);
  frames.frame(30_000);
  frames.frame(30_016);
  assert.ok(c.clock() - before < 20, `no catch-up after a pause: moved ${c.clock() - before} ms`);
});

test('slow frames step the tier down once per two seconds, never below low and never back up', () => {
  const frames = fakeFrames();
  const loop = createFrameLoop(frames);
  const scene = fakeScene();
  const tiers = [];
  const c = createController(scene, loop, facts(), { widthTier: () => 'high', onTier: (t) => tiers.push(t) });
  let now = 1000;
  const run = (ms, step) => { for (let t = 0; t < ms; t += step) { now += step; frames.frame(now); } };
  run(2500, 16);
  assert.equal(c.tier(), 'high', 'smooth frames keep the tier');
  run(2100, 30);
  assert.equal(c.tier(), 'medium');
  run(2100, 30);
  assert.equal(c.tier(), 'low');
  run(4200, 30);
  assert.equal(c.tier(), 'low');
  run(6000, 16);
  assert.equal(c.tier(), 'low', 'never back up after slow frames');
  assert.deepEqual(tiers, ['high', 'medium', 'low']);
});

test('a wider window raises the tier back to its width, unless frames were slow', () => {
  const frames = fakeFrames();
  const loop = createFrameLoop(frames);
  const scene = fakeScene();
  const byWidth = (size) => (Number(size.split('x')[0]) <= 480 ? 'low' : Number(size.split('x')[0]) <= 768 ? 'medium' : 'high');
  const c = createController(scene, loop, facts(), { widthTier: byWidth });
  c.set('size', '470x300@3');
  assert.equal(c.tier(), 'low');
  c.set('size', '1440x420@2');
  assert.equal(c.tier(), 'high', 'a tablet turned to landscape gets its towers back');
});

test('a running picture that is no longer on screen pauses at its next frame, even when no report of it came', () => {
  const frames = fakeFrames();
  const loop = createFrameLoop(frames);
  const scene = fakeScene();
  let seen = true;
  const c = createController(scene, loop, facts(), { widthTier: () => 'high', seen: () => seen });
  frames.frame(1000);
  frames.frame(1020);
  const drawnBefore = scene.calls.filter(([k]) => k === 'frame').length;
  assert.equal(drawnBefore, 2);
  seen = false; // scrolled away, and the browser's "off screen" report is late or lost
  frames.frame(1040);
  assert.equal(c.mode(), 'PAUSED');
  assert.equal(scene.calls.filter(([k]) => k === 'frame').length, drawnBefore, 'nothing drawn off screen');
  assert.equal(frames.outstanding(), 0, 'no frame requested any more');
  // The browser's report, when it does come, changes nothing; coming back on screen runs again.
  c.set('onScreen', false);
  assert.equal(c.mode(), 'PAUSED');
  seen = true;
  c.set('onScreen', true);
  assert.equal(c.mode(), 'RUNNING');
  assert.equal(frames.outstanding(), 1);
});

test('a browser that rounds frame times to whole milliseconds still gets even steps at 120 and 144 Hz', () => {
  for (const [hz, step] of [[120, 1000 / 60], [144, 2000 / 144]]) {
    const frames = fakeFrames();
    const loop = createFrameLoop(frames);
    const scene = fakeScene();
    createController(scene, loop, facts(), { widthTier: () => 'high' });
    for (let i = 0; i < hz * 3; i += 1) frames.frame(Math.floor(10_000 + (i * 1000) / hz));
    const times = scene.calls.filter(([k]) => k === 'frame').map(([, t]) => t);
    const steps = times.slice(2).map((t, i) => t - times[i + 1]);
    assert.ok(steps.every((s) => Math.abs(s - step) <= 1.01), `${hz} Hz: steps ${[...new Set(steps)].join(', ')} ms, wanted about ${step.toFixed(1)}`);
  }
});
