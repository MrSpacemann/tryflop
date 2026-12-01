// The site's home page (public/index.html). Every word is in the HTML; this script only adds motion and
// live numbers, so the page reads completely without it.
//
// The browser's signals feed each picture's controller (lifecycle.js): whether it is on screen (measured
// here, see onScreenNow), whether the tab is visible, reduced motion (a media query, live), its size and
// pixel ratio (ResizeObserver and a resolution media query, settled 150 ms after the last change), and
// whether its canvases still have a 2D context.
import { DEFAULT_NETWORK, NETWORKS } from '../config.js';
import { createChainHead } from './chain-head.js';
import { createHero } from './hero.js';
import { createController, createFrameLoop } from './lifecycle.js';
import { setupPage } from './page.js';
import { tierFor } from './places.js';
import { createStoryScene } from './story.js';

const SETTLE_MS = 150;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const saveData = Boolean(/** @type {any} */ (navigator).connection?.saveData);
const loop = createFrameLoop({ request: (fn) => window.requestAnimationFrame(fn), cancel: (h) => window.cancelAnimationFrame(h) });
const ratio = () => Math.min(window.devicePixelRatio || 1, 2);
const sizeOf = (/** @type {Element} */ el) => {
  const box = el.getBoundingClientRect();
  return `${Math.max(1, Math.round(box.width))}x${Math.max(1, Math.round(box.height))}@${ratio()}`;
};
const widthTier = (/** @type {string} */ size) => tierFor({ width: Number(size.split('x')[0]), saveData });
const tabVisible = () => document.visibilityState === 'visible';

/** @type {Map<Element, ReturnType<typeof createController>>} */
const controllers = new Map();
/** @type {Map<Element, number>} */
const settling = new Map();

/** Settle a picture's size a moment after its box (or the pixel ratio) stops changing. */
function resized(/** @type {Element} */ el) {
  window.clearTimeout(settling.get(el));
  settling.set(el, window.setTimeout(() => {
    settling.delete(el);
    controllers.get(el)?.set('size', sizeOf(el));
  }, SETTLE_MS));
}

/**
 * On screen: at least one row of the box is inside the window. A box that only touches an edge is not (a jump
 * to the first section below the hero leaves the hero's bottom edge exactly on the window's top edge).
 */
const onScreenNow = (/** @type {Element} */ el) => {
  const box = el.getBoundingClientRect();
  return box.height > 0 && box.bottom > 0 && box.top < window.innerHeight;
};

/** Facts the status pill's reader follows: it asks only while the hero is seen and the tab is visible. */
let heroSeen = false;
/** @type {(() => void) | null} */
let syncHead = null;

/** Measures a picture again and tells its controller, and the pill's reader when it is the hero. */
function measure(/** @type {Element} */ el) {
  const on = onScreenNow(el);
  controllers.get(el)?.set('onScreen', on);
  if (el === globe && on !== heroSeen) {
    heroSeen = on;
    syncHead?.();
  }
}

// A report only means "measure again": the observer's own answer counts an edge touch as on screen. Watching
// 0 and 1% makes a box that touched an edge report again as it comes into view. Scrolls and resizes of the
// window measure every picture too, so a picture paused for being off screen always has a way back.
const visibility = new IntersectionObserver((entries) => {
  for (const entry of entries) measure(entry.target);
}, { threshold: [0, 0.01] });
const measureAll = () => { for (const el of controllers.keys()) measure(el); };
window.addEventListener('scroll', measureAll, { passive: true });
window.addEventListener('resize', measureAll, { passive: true });
const boxes = new ResizeObserver((entries) => {
  for (const entry of entries) resized(entry.target);
});

/**
 * Runs one picture: its container gets data-motion (the state) and data-tier, for styling and for checks.
 * @param {HTMLElement} el
 * @param {HTMLCanvasElement[]} canvases
 * @param {() => import('./hero.js').Scene} makeScene
 */
function run(el, canvases, makeScene) {
  const canvasOk = canvases.every((c) => c.getContext('2d') !== null);
  const none = { build() {}, frame() {}, still() {}, setTier() {} };
  const controller = createController(canvasOk ? makeScene() : none, loop, {
    reduced: reducedMotion.matches,
    onScreen: onScreenNow(el),
    tabVisible: tabVisible(),
    size: sizeOf(el),
    canvasOk,
  }, {
    widthTier,
    // Measured before each drawn frame too, so a picture never runs off screen when a report is missed.
    seen: () => onScreenNow(el),
    onMode: (mode, facts) => {
      el.dataset.motion = mode.toLowerCase();
      el.dataset.size = facts.size;
    },
    onTier: (tier) => { el.dataset.tier = tier; },
  });
  controllers.set(el, controller);
  for (const c of canvases) c.addEventListener('contextlost', () => controller.set('canvasOk', false));
  visibility.observe(el);
  boxes.observe(el);
}

reducedMotion.addEventListener('change', () => {
  for (const c of controllers.values()) c.set('reduced', reducedMotion.matches);
});
document.addEventListener('visibilitychange', () => {
  for (const c of controllers.values()) c.set('tabVisible', tabVisible());
  syncHead?.();
});
// The pixel ratio changes with browser zoom or a move to another screen, often with no change of box.
(function watchRatio() {
  const query = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
  query.addEventListener('change', () => {
    for (const el of controllers.keys()) resized(el);
    watchRatio();
  }, { once: true });
}());

const network = NETWORKS[DEFAULT_NETWORK];
const page = setupPage({ doc: document, win: window, fetchImpl: (input, init) => window.fetch(input, init), network });

const globe = /** @type {HTMLElement} */ (document.getElementById('globe'));
const base = /** @type {HTMLCanvasElement} */ (document.getElementById('globe-base'));
const motion = /** @type {HTMLCanvasElement} */ (document.getElementById('globe-motion'));
/** @type {ReturnType<typeof createHero> | null} */
let hero = null;
run(globe, [base, motion], () => {
  hero = createHero({ base, motion });
  return hero;
});
// The three "How it works" scenes, each its own picture with its own state.
for (const canvas of /** @type {NodeListOf<HTMLCanvasElement>} */ (document.querySelectorAll('canvas.story-canvas'))) {
  const kind = /** @type {'request'|'compute'|'deliver'} */ (canvas.dataset.story);
  const frame = canvas.parentElement;
  if (frame && ['request', 'compute', 'deliver'].includes(kind)) run(frame, [canvas], () => createStoryScene(kind, canvas));
}

// The status pill: the default network's latest block, read straight from its HTTPS RPC. A block higher
// than any seen before sends one train from an idle tower. Only where that node lets other sites read it
// (`rpcHttpFromPages`): testnet's does not (27 Nov 2026), and asking anyway would fail for every visitor, every
// few seconds. The pill then shows the network's name alone, as it does while a node is down.
const head = !network.rpcHttpFromPages ? null : createChainHead({
  url: network.rpcHttp,
  fetchImpl: (input, init) => window.fetch(input, init),
  setTimer: (fn, ms) => window.setTimeout(fn, ms),
  clearTimer: (id) => window.clearTimeout(id),
  now: () => Date.now(),
  onChange: (view, { newer }) => {
    page.showHead(view);
    if (newer) hero?.pulse();
  },
});
heroSeen = onScreenNow(globe);
syncHead = () => head?.setActive(heroSeen && tabVisible());
syncHead();

document.documentElement.dataset.homeReady = '1';
