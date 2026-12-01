// When the home page's pictures move. Each canvas is in one of four states, decided from four facts
// (reduced motion, on screen, tab visible, its size and pixel ratio) and whether its 2D context works;
// one frame loop serves every moving canvas. No DOM here: main.js feeds the facts in.
//
//   FALLBACK  no 2D context (or it was lost): the canvas hides; nothing ever draws again
//   STILL     reduced motion: one composed frame, no loop
//   RUNNING   on screen and the tab visible: in the frame loop
//   PAUSED    otherwise: the last frame stays, no loop
//
// A change of size or pixel ratio rebuilds the picture in place; a canvas is never in the loop twice; an
// event that changes no fact changes nothing.

/**
 * @typedef {{ reduced: boolean, onScreen: boolean, tabVisible: boolean, size: string, canvasOk: boolean }} Facts
 * @typedef {'FALLBACK'|'STILL'|'RUNNING'|'PAUSED'} Mode
 * @typedef {'enterLoop'|'leaveLoop'|'drawStill'|'drawAtClock'|'rebuild'|'hide'} Effect
 * @typedef {{ mode: Mode, facts: Facts }} State
 * @typedef {'high'|'medium'|'low'} Tier
 */

/** @param {Facts} facts @returns {Mode} */
export function decide(facts) {
  if (!facts.canvasOk) return 'FALLBACK';
  if (facts.reduced) return 'STILL';
  return facts.onScreen && facts.tabVisible ? 'RUNNING' : 'PAUSED';
}

/**
 * One event: a fact takes a value.
 * @param {State} state
 * @param {{ fact: keyof Facts, value: any }} event
 * @returns {{ state: State, effects: Effect[] }}
 */
export function next(state, { fact, value }) {
  if (state.mode === 'FALLBACK' || state.facts[fact] === value) return { state, effects: [] };
  const facts = { ...state.facts, [fact]: value };
  const mode = decide(facts);
  /** @type {Effect[]} */
  let effects = [];
  if (mode === 'FALLBACK') {
    effects = state.mode === 'RUNNING' ? ['leaveLoop', 'hide'] : ['hide'];
  } else if (fact === 'size') {
    effects = state.mode === 'STILL' ? ['rebuild', 'drawStill'] : state.mode === 'PAUSED' ? ['rebuild', 'drawAtClock'] : ['rebuild'];
  } else if (state.mode !== mode) {
    if (state.mode === 'RUNNING') effects = mode === 'STILL' ? ['leaveLoop', 'drawStill'] : ['leaveLoop'];
    else if (mode === 'RUNNING') effects = ['enterLoop'];
    else if (mode === 'STILL') effects = ['drawStill'];
    // STILL → PAUSED: the still frame stays on the canvas until it runs again.
  }
  return { state: { mode, facts }, effects };
}

/**
 * Frames closer than this to the last drawn one are skipped. A screen up to about 100 Hz draws every frame;
 * a faster one skips a fixed share, so its steps stay even (also where a browser rounds frame times to whole
 * milliseconds): every other frame at 120, 144 and 165 Hz (60, 72 and 82 a second), every third at 240 Hz.
 */
const MIN_FRAME_MS = 9.5;
/** The longest step a frame passes on, so a long pause never makes the picture jump. */
const MAX_STEP_MS = 50;

/**
 * The page's one frame loop. `add(fn)` / `remove(fn)` subscribe a canvas; each drawn frame calls every
 * subscriber with the time step dt (0 on the first frame after the loop starts, at most 50 ms) and the gap
 * since the browser's previous frame, drawn or skipped (0 on the first, at most 50 ms): the gap says how
 * fast the browser gives frames, which a skipped frame must not make look slow.
 * @param {{ request: (fn: (now: number) => void) => number, cancel: (handle: number) => void }} frames
 */
export function createFrameLoop({ request, cancel }) {
  /** @type {Set<(dt: number, gap: number) => void>} */
  const subscribers = new Set();
  /** @type {number | null} */
  let handle = null;
  /** @type {number | null} */
  let lastDrawn = null;
  /** @type {number | null} */
  let lastTick = null;
  const tick = (/** @type {number} */ now) => {
    handle = null;
    if (subscribers.size === 0) return;
    handle = request(tick);
    const gap = lastTick === null ? 0 : Math.min(MAX_STEP_MS, now - lastTick);
    lastTick = now;
    if (lastDrawn !== null && now - lastDrawn < MIN_FRAME_MS) return;
    const dt = lastDrawn === null ? 0 : Math.min(MAX_STEP_MS, now - lastDrawn);
    lastDrawn = now;
    for (const fn of [...subscribers]) fn(dt, gap);
  };
  return {
    /** @param {(dt: number, gap: number) => void} fn */
    add(fn) {
      subscribers.add(fn);
      if (handle === null) handle = request(tick);
    },
    /** @param {(dt: number, gap: number) => void} fn */
    remove(fn) {
      subscribers.delete(fn);
      if (subscribers.size === 0 && handle !== null) {
        cancel(handle);
        handle = null;
        lastDrawn = null;
        lastTick = null;
      }
    },
    pending: () => handle !== null,
  };
}

const TIERS_DOWN = /** @type {const} */ (['high', 'medium', 'low']);
const lower = (/** @type {Tier} */ a, /** @type {Tier} */ b) => (TIERS_DOWN.indexOf(a) >= TIERS_DOWN.indexOf(b) ? a : b);
/** Over 2 s of drawing, the browser's frames coming this many ms apart on average steps the picture down one tier. */
const SLOW_MS = 22;
const WINDOW_MS = 2000;

/** "1440x420@2" → { width: 1440, height: 420, ratio: 2 } */
export function parseSize(/** @type {string} */ key) {
  const [w, rest] = key.split('x');
  const [h, ratio] = rest.split('@');
  return { width: Number(w), height: Number(h), ratio: Number(ratio) };
}

/**
 * Runs one canvas's scene through the states: applies each event's effects, owns the scene's clock (it
 * moves only while RUNNING) and its tier (the lower of the width's tier and a cap that slow frames step
 * down, never up).
 * @param {{ build(size: { width: number, height: number, ratio: number }, tier: Tier): void, frame(tMs: number): void, still(): void, setTier(tier: Tier): void }} scene
 * @param {ReturnType<typeof createFrameLoop>} loop
 * @param {Facts} initial
 * `hooks.seen`, when given, is asked before each drawn frame whether the picture is on screen right now: a
 * running picture the page has scrolled away from pauses at its next frame even if the browser's own report
 * of it (IntersectionObserver) comes late or never.
 * @param {{ widthTier: (size: string) => Tier, onMode?: (mode: Mode, facts: Facts) => void, onTier?: (tier: Tier) => void, seen?: () => boolean }} hooks
 */
export function createController(scene, loop, initial, hooks) {
  /** @type {State} */
  let state = { mode: decide(initial), facts: initial };
  let clockMs = 0;
  /** @type {Tier} */
  let cap = 'high';
  /** @type {Tier | null} */
  let tier = null;
  let windowMs = 0;
  let windowGaps = 0;
  let windowFrames = 0;

  /** Takes the tier the width and the cap allow; true when it changed. */
  const takeTier = () => {
    const wanted = lower(hooks.widthTier(state.facts.size), cap);
    if (wanted === tier) return false;
    tier = wanted;
    hooks.onTier?.(wanted);
    return true;
  };
  const frame = (/** @type {number} */ dt, gap = dt) => {
    if (hooks.seen && !hooks.seen()) {
      set('onScreen', false);
      return;
    }
    clockMs += dt;
    if (dt > 0 && gap > 0) {
      windowMs += dt;
      windowGaps += gap;
      windowFrames += 1;
      if (windowMs >= WINDOW_MS) {
        const slow = windowGaps / windowFrames > SLOW_MS;
        windowMs = 0;
        windowGaps = 0;
        windowFrames = 0;
        if (slow && cap !== 'low') {
          cap = TIERS_DOWN[TIERS_DOWN.indexOf(cap) + 1];
          if (takeTier()) scene.setTier(/** @type {Tier} */ (tier));
        }
      }
    }
    scene.frame(clockMs);
  };
  const run = (/** @type {Effect[]} */ effects) => {
    for (const effect of effects) {
      if (effect === 'enterLoop') loop.add(frame);
      else if (effect === 'leaveLoop') {
        loop.remove(frame);
        windowMs = 0;
        windowGaps = 0;
        windowFrames = 0;
      } else if (effect === 'drawStill') scene.still();
      else if (effect === 'drawAtClock') scene.frame(clockMs);
      else if (effect === 'rebuild') {
        takeTier();
        scene.build(parseSize(state.facts.size), /** @type {Tier} */ (tier));
      }
    }
    hooks.onMode?.(state.mode, state.facts);
  };

  /** @param {keyof Facts} fact @param {any} value */
  function set(fact, value) {
    const out = next(state, { fact, value });
    if (out.state === state) return;
    state = out.state;
    run(out.effects);
  }

  const first = state.mode;
  run(first === 'FALLBACK' ? ['hide'] : first === 'STILL' ? ['rebuild', 'drawStill'] : first === 'RUNNING' ? ['rebuild', 'enterLoop'] : ['rebuild', 'drawAtClock']);

  return {
    set,
    mode: () => state.mode,
    clock: () => clockMs,
    tier: () => /** @type {Tier} */ (tier),
  };
}
