// Browser checks for the site's home page (/), in the installed Google Chrome, against a running server.
//
//   node e2e/home.mjs motion   every edge of the pictures' states in the real page, each twice; one frame
//                              loop at most, timers back to their count; odd window shapes; the copy
//                              fallback; "For agents" on every click; Back from /app
//   node e2e/home.mjs nojs     JavaScript off: every heading and both doors readable, nothing hidden
//   node e2e/home.mjs perf     sizes, and frame times and main-thread time with the CPU slowed 4×
//   node e2e/home.mjs record   short videos of the hero and of scrolling down (for people to look at)
//   add --headed to see the browser (perf: measured headless unless --headed)
//
// APP_URL (default http://127.0.0.1:<PORT or 8080>/, as `npm start`) must serve a fresh `npm run build`.
// Exit 1 on any failed check. Output in e2e/out/home/. page.evaluate runs the given function literal in
// the page; no string is ever evaluated as code.
import { chromium } from 'playwright-core';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, gzipSync } from 'node:zlib';

const BASE = process.env.APP_URL ?? `http://127.0.0.1:${process.env.PORT ?? 8080}/`;
const OUT = fileURLToPath(new URL('./out/home/', import.meta.url));
const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
mkdirSync(OUT, { recursive: true });
const mode = process.argv[2] ?? 'motion';
const headed = process.argv.includes('--headed');
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
/** @type {string[]} */
const failures = [];
const check = (/** @type {boolean} */ ok, /** @type {string} */ what) => {
  if (!ok) failures.push(what);
  log(ok ? 'ok  ' : 'FAIL', what);
};

/**
 * Runs in the page before its own scripts: counts outstanding animation frames and live timers, and lets
 * a check hide or show the tab (the real visibilitychange path, with a visibilityState the check sets).
 * @param {{ holdFramesMs?: number }} options
 */
function instrument({ holdFramesMs = 0 }) {
  const w = /** @type {any} */ (window);
  const raf = window.requestAnimationFrame.bind(window);
  const caf = window.cancelAnimationFrame.bind(window);
  const pending = new Set();
  let most = 0;
  /** @type {string[]} */
  const traces = [];
  w.requestAnimationFrame = (/** @type {FrameRequestCallback} */ fn) => {
    const run = (/** @type {number} */ t) => { pending.delete(id); fn(t); };
    const id = holdFramesMs > 0 ? window.setTimeout(() => raf(run), holdFramesMs) : raf(run);
    pending.add(id);
    if (pending.size > most) {
      most = pending.size;
      // Who asked for the extra frame, for the report.
      if (most > 1) traces.push(String(new Error('second frame requested').stack));
    }
    return id;
  };
  w.cancelAnimationFrame = (/** @type {number} */ id) => { pending.delete(id); caf(id); window.clearTimeout(id); };
  const timers = new Set();
  const st = window.setTimeout.bind(window);
  const ct = window.clearTimeout.bind(window);
  w.setTimeout = (/** @type {any} */ fn, /** @type {number} */ ms, /** @type {any[]} */ ...args) => {
    const id = st(() => { timers.delete(id); if (typeof fn === 'function') fn(...args); }, ms);
    timers.add(id);
    return id;
  };
  w.clearTimeout = (/** @type {number} */ id) => { timers.delete(id); ct(id); };
  // Every "on screen" report the browser delivers, and every state the hero takes, with their times.
  /** @type {any[]} */
  const trail = [];
  const NativeIO = window.IntersectionObserver;
  w.IntersectionObserver = class extends NativeIO {
    constructor(/** @type {IntersectionObserverCallback} */ cb, /** @type {IntersectionObserverInit} */ opts) {
      super((entries, observer) => {
        for (const e of entries) trail.push({ t: Math.round(performance.now()), io: /** @type {HTMLElement} */ (e.target).id || /** @type {HTMLElement} */ (e.target).className, on: e.isIntersecting, top: Math.round(e.boundingClientRect.top) });
        cb(entries, observer);
      }, opts);
    }
  };
  document.addEventListener('DOMContentLoaded', () => {
    const globe = document.getElementById('globe');
    if (globe) new MutationObserver(() => trail.push({ t: Math.round(performance.now()), motion: globe.dataset.motion, scrollY: Math.round(window.scrollY) })).observe(globe, { attributes: true, attributeFilter: ['data-motion'] });
  });
  // Whether each page show came from the browser's back/forward cache, and the page's resolution queries
  // (Chrome's emulation changes devicePixelRatio without firing them, so a check fires the newest itself).
  /** @type {boolean[]} */
  const shows = [];
  window.addEventListener('pageshow', (e) => shows.push(e.persisted));
  /** @type {MediaQueryList[]} */
  const resolutionQueries = [];
  const nativeMatchMedia = window.matchMedia.bind(window);
  w.matchMedia = (/** @type {string} */ q) => {
    const list = nativeMatchMedia(q);
    if (/resolution/.test(q)) resolutionQueries.push(list);
    return list;
  };
  let hidden = false;
  Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
  Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => hidden });
  w.__home = {
    pending: () => pending.size,
    most: () => most,
    traces: () => traces,
    resetMost: () => { most = pending.size; },
    timers: () => timers.size,
    trail: () => trail,
    setHidden: (/** @type {boolean} */ h) => { hidden = h; document.dispatchEvent(new Event('visibilitychange')); },
    shows: () => shows,
    ratioChanged: () => {
      const newest = resolutionQueries[resolutionQueries.length - 1];
      newest?.dispatchEvent(new Event('change'));
      return Boolean(newest);
    },
  };
}

/** @param {import('playwright-core').Browser} browser @param {object} [options] @param {{ holdFramesMs?: number }} [hooks] */
async function openPage(browser, options = {}, hooks = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...options });
  const page = await context.newPage();
  /** @type {string[]} */
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  // Never count a visit in the site's analytics; the chain itself is read for real.
  await context.route(/cloudflareinsights\.com/, (r) => r.abort());
  await page.addInitScript(instrument, hooks);
  return { context, page, errors };
}

// Waits poll on a timer, not on animation frames (Playwright's default), so they never count as the page's frames.
const ready = (/** @type {import('playwright-core').Page} */ page) => page.waitForFunction(() => document.documentElement.dataset.homeReady, null, { timeout: 30_000, polling: 50 });
const motionOf = (/** @type {import('playwright-core').Page} */ page) => page.evaluate(() => /** @type {HTMLElement} */ (document.getElementById('globe')).dataset.motion);
const tierOf = (/** @type {import('playwright-core').Page} */ page) => page.evaluate(() => /** @type {HTMLElement} */ (document.getElementById('globe')).dataset.tier);
const pending = (/** @type {import('playwright-core').Page} */ page) => page.evaluate(() => /** @type {any} */ (window).__home.pending());
const most = (/** @type {import('playwright-core').Page} */ page) => page.evaluate(() => /** @type {any} */ (window).__home.most());
const timers = (/** @type {import('playwright-core').Page} */ page) => page.evaluate(() => /** @type {any} */ (window).__home.timers());
/** Waits until every picture says it is drawn for its box (resizes settle 150 ms after the last change). */
const drawn = (/** @type {import('playwright-core').Page} */ page) => page.waitForFunction(() => [...document.querySelectorAll('[data-motion]')].every((el) => {
  const box = el.getBoundingClientRect();
  const key = `${Math.max(1, Math.round(box.width))}x${Math.max(1, Math.round(box.height))}@${Math.min(window.devicePixelRatio || 1, 2)}`;
  return /** @type {HTMLElement} */ (el).dataset.motion === 'fallback' || /** @type {HTMLElement} */ (el).dataset.size === key;
}), null, { timeout: 10_000, polling: 50 });
const settle = (/** @type {import('playwright-core').Page} */ page) => page.waitForTimeout(300);
/**
 * Waits up to 10 s for the hero to reach a state and returns how long it took (ms), or null. The browser
 * reports scrolls and "on screen" changes in its next rendering step, and on a busy machine (26 Nov) it sent
 * neither for 1.6 s; a frozen hero never gets there at all, so the long limit still
 * catches one, and the time it took is printed with every check.
 * @param {import('playwright-core').Page} page @param {string} wanted
 */
async function reaches(page, wanted) {
  const start = Date.now();
  try {
    await page.waitForFunction((w) => /** @type {HTMLElement} */ (document.getElementById('globe')).dataset.motion === w, wanted, { timeout: 10_000, polling: 20 });
    return Date.now() - start;
  } catch {
    return null;
  }
}
/** Whether the hero's motion layer has anything drawn on it. */
const motionLayerDrawn = (/** @type {import('playwright-core').Page} */ page) => page.evaluate(() => {
  const c = /** @type {HTMLCanvasElement} */ (document.getElementById('globe-motion'));
  const data = /** @type {CanvasRenderingContext2D} */ (c.getContext('2d')).getImageData(0, 0, c.width, c.height).data;
  for (let i = 3; i < data.length; i += 4) if (data[i] > 0) return true;
  return false;
});

async function motion() {
  // Playwright turns the back/forward cache off by default; a visitor's Chrome has it on.
  const browser = await chromium.launch({ channel: 'chrome', headless: !headed, ignoreDefaultArgs: ['--disable-back-forward-cache'] });
  const { context, page, errors } = await openPage(browser);
  await page.goto(BASE);
  await ready(page);
  await settle(page);
  check(await motionOf(page) === 'running', 'load: the hero runs');
  check(await pending(page) <= 1, 'load: at most one frame requested');
  await page.evaluate(() => /** @type {any} */ (window).__home.resetMost());

  await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: 'instant' }));
  const pausedIn = await reaches(page, 'paused');
  await settle(page);
  const atBottom = await motionOf(page);
  check(pausedIn !== null && atBottom === 'paused', `scrolled to the bottom: the hero pauses (in ${pausedIn} ms; it is ${atBottom})`);
  if (atBottom !== 'paused') {
    log('state at the failure:', JSON.stringify(await page.evaluate(() => ({
      scrollY: window.scrollY,
      height: document.body.scrollHeight,
      globe: /** @type {HTMLElement} */ (document.getElementById('globe')).getBoundingClientRect().toJSON(),
      states: [...document.querySelectorAll('[data-motion]')].map((el) => /** @type {HTMLElement} */ (el).dataset.motion),
    }))));
    await page.waitForTimeout(1000);
    log('one second later the hero is', await motionOf(page));
    log('trail:', JSON.stringify(await page.evaluate(() => /** @type {any} */ (window).__home.trail())));
  }
  const runningElsewhere = await page.evaluate(() => [...document.querySelectorAll('[data-motion="running"]')].length);
  check(runningElsewhere > 0 || await pending(page) === 0, 'scrolled away: no frame requested while nothing on screen moves');
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  const backIn = await reaches(page, 'running');
  await settle(page);
  check(backIn !== null && await motionOf(page) === 'running', `back at the top: the hero runs again (in ${backIn} ms)`);

  // A jump to the first section below the hero (#agent-link since 29 Nov; it was #steps, and "How it works" before):
  // on a window as tall as the hero it leaves the hero's bottom edge exactly on the window's top edge, a touch
  // the browser's observer counts as on screen. Coming back up must run the hero again (26 Nov: it stayed
  // frozen for the rest of the visit). Twice, as every edge.
  for (const round of [1, 2]) {
    await page.evaluate(() => /** @type {HTMLElement} */ (document.getElementById('agent-link')).scrollIntoView({ block: 'start', behavior: 'instant' }));
    await page.waitForFunction(() => Math.abs(/** @type {HTMLElement} */ (document.getElementById('agent-link')).getBoundingClientRect().top) < 2, null, { timeout: 5000, polling: 50 }).catch(() => {});
    await settle(page);
    // The true (sub-pixel) edge decides: at this scroll the bottom is +0.4 px, which the page counts as on
    // screen. Rounding it to 0 here once made the check expect "paused" for a hero that was still visible.
    const atHow = await page.evaluate(() => {
      const g = /** @type {HTMLElement} */ (document.getElementById('globe'));
      return { bottom: g.getBoundingClientRect().bottom, motion: g.dataset.motion };
    });
    check(atHow.bottom > 0 ? atHow.motion === 'running' : atHow.motion === 'paused', `the agent link at the top (${round}): hero bottom at ${atHow.bottom.toFixed(2)} px, ${atHow.motion}`);
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    const fromHow = await reaches(page, 'running');
    check(fromHow !== null, `back up from the agent link (${round}): the hero runs again (in ${fromHow} ms)`);
  }

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await settle(page);
  check(await motionOf(page) === 'still', 'reduced motion on: a still frame');
  check(await motionLayerDrawn(page), 'reduced motion on: the still frame is drawn, not blank');
  check(await pending(page) === 0, 'reduced motion on: no frame requested');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await settle(page);
  check(await motionOf(page) === 'still', 'reduced motion on again: unchanged');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await settle(page);
  check(await motionOf(page) === 'running', 'reduced motion off: runs again');

  await page.evaluate(() => /** @type {any} */ (window).__home.setHidden(true));
  await settle(page);
  check(await motionOf(page) === 'paused', 'tab hidden: paused');
  check(await pending(page) === 0, 'tab hidden: no frame requested');
  check(await timers(page) === 0, `tab hidden: no timer left (${await timers(page)})`);
  await page.evaluate(() => /** @type {any} */ (window).__home.setHidden(true));
  await settle(page);
  check(await motionOf(page) === 'paused', 'tab hidden again: unchanged');
  await page.evaluate(() => /** @type {any} */ (window).__home.setHidden(false));
  await settle(page);
  check(await motionOf(page) === 'running', 'tab visible: runs again');

  for (const [width, tier] of /** @type {Array<[number, string]>} */ ([[760, 'medium'], [470, 'low'], [1440, 'high'], [1440, 'high']])) {
    await page.setViewportSize({ width, height: 900 });
    await drawn(page);
    await settle(page);
    check(await tierOf(page) === tier, `resized to ${width} px: tier ${tier} (got ${await tierOf(page)})`);
    check(await motionOf(page) === 'running', `resized to ${width} px: running`);
    check(await pending(page) <= 1, `resized to ${width} px: at most one frame requested`);
  }
  const extra = await most(page);
  check(extra <= 1, `through every step above, never more than one frame requested at once (most: ${extra})`);
  if (extra > 1) log('who asked:', (await page.evaluate(() => /** @type {any} */ (window).__home.traces())).join('\n----\n'));
  // Nothing leaks: with the tab hidden everything stops, so no timer may be left (no resize still settling,
  // no block read waiting).
  await page.evaluate(() => /** @type {any} */ (window).__home.setHidden(true));
  await settle(page);
  check(await timers(page) === 0, `after the resizes, with the tab hidden, no timer is left (${await timers(page)})`);
  await page.evaluate(() => /** @type {any} */ (window).__home.setHidden(false));
  await settle(page);

  // "For agents" opens the Agent door on every click, also when the address already says #agents.
  await page.click('#door-human');
  await page.click('.nav-links a.to-agents');
  check(await page.getAttribute('#door-agent', 'aria-pressed') === 'true', '"For agents" opens the Agent door');
  await page.click('#door-human');
  await page.click('.nav-links a.to-agents');
  check(await page.getAttribute('#door-agent', 'aria-pressed') === 'true', '"For agents" a second time, with #agents already in the address, opens it again');
  await page.click('#door-agent');
  check(await page.getAttribute('#door-agent', 'aria-pressed') === 'true' && await page.isHidden('#panel-human'), 'pressing the chosen side again changes nothing');

  // Copying a prompt: refused by the browser → the text is selected and the reader is told what to press.
  await page.evaluate(() => {
    const panel = /** @type {HTMLElement} */ (document.getElementById('panel-agent'));
    const pre = document.createElement('pre');
    pre.id = 'test-prompt';
    pre.textContent = 'test prompt text';
    const button = document.createElement('button');
    button.type = 'button';
    button.id = 'test-copy';
    button.dataset.copy = 'test-prompt';
    button.textContent = 'Copy prompt';
    panel.append(pre, button);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new Error('refused')) } });
  });
  await page.click('#test-copy');
  await page.waitForTimeout(200);
  check(await page.evaluate(() => String(window.getSelection())) === 'test prompt text', 'copy refused: the prompt is selected');
  check(/Command-C or Ctrl\+C/.test(await page.textContent('#copy-status') ?? ''), 'copy refused: the reader is told what to press');
  await page.evaluate(() => {
    /** @type {any} */ (window).__copied = null;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (/** @type {string} */ t) => { /** @type {any} */ (window).__copied = t; return Promise.resolve(); } } });
  });
  await page.click('#test-copy');
  await page.waitForTimeout(200);
  check(await page.evaluate(() => /** @type {any} */ (window).__copied) === 'test prompt text', 'copy allowed: the prompt is on the clipboard');
  check(await page.textContent('#copy-status') === 'Copied the prompt.', 'copy allowed: the reader hears it');

  // Back from the app: the browser restores the page from its back/forward cache, as it left it (scrolled
  // to the doors, the hero off screen); scrolled up, the hero runs again with one frame loop.
  await page.goto(`${BASE}app`);
  await page.goBack({ waitUntil: 'commit' });
  await ready(page);
  const shows = await page.evaluate(() => /** @type {any} */ (window).__home.shows());
  check(shows[shows.length - 1] === true, `Back from /app: restored from the back/forward cache (page shows: ${JSON.stringify(shows)})`);
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await settle(page);
  check(await motionOf(page) === 'running', 'Back from /app: the hero runs');
  check(await pending(page) <= 1, 'Back from /app: at most one frame requested');
  check(errors.length === 0, `no console errors (${errors.join(' | ')})`);
  await context.close();

  // A link straight to the first section below the hero (/#agent-link), on a desktop and on a phone: scrolling
  // up runs the hero.
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const run = await openPage(browser, { viewport });
    await run.page.goto(`${BASE}#agent-link`);
    await ready(run.page);
    await settle(run.page);
    await run.page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    const fromLink = await reaches(run.page, 'running');
    check(fromLink !== null, `${viewport.width}×${viewport.height}, opened at /#agent-link then scrolled up: the hero runs (in ${fromLink} ms)`);
    check(run.errors.length === 0, `${viewport.width}×${viewport.height} /#agent-link: no console errors (${run.errors.join(' | ')})`);
    await run.context.close();
  }

  // Odd window shapes: the picture never sits behind the buttons.
  for (const [width, height] of [[1366, 600], [2560, 1440], [900, 1600], [320, 568]]) {
    const run = await openPage(browser, { viewport: { width, height } });
    await run.page.goto(BASE);
    await ready(run.page);
    await drawn(run.page);
    const clear = await run.page.evaluate(() => {
      const globe = /** @type {HTMLElement} */ (document.getElementById('globe')).getBoundingClientRect();
      return ['start'].every((id) => /** @type {HTMLElement} */ (document.getElementById(id)).getBoundingClientRect().bottom <= globe.top + 1);
    });
    check(clear, `${width}×${height}: the picture starts below the buttons`);
    check(run.errors.length === 0, `${width}×${height}: no console errors (${run.errors.join(' | ')})`);
    await run.context.close();
  }
  // Pixel ratios 1 and 3 draw without errors.
  for (const deviceScaleFactor of [1, 3]) {
    const run = await openPage(browser, { viewport: { width: 390, height: 844 }, deviceScaleFactor });
    await run.page.goto(BASE);
    await ready(run.page);
    await drawn(run.page);
    await settle(run.page);
    check(await motionLayerDrawn(run.page) || (await motionOf(run.page)) === 'running', `pixel ratio ${deviceScaleFactor}: drawn`);
    check(run.errors.length === 0, `pixel ratio ${deviceScaleFactor}: no console errors (${run.errors.join(' | ')})`);
    await run.context.close();
  }
  // The pixel ratio changing during a visit (browser zoom, or the window moved to another screen): each
  // picture is drawn again at the new ratio, capped at 2.
  const zoom = await openPage(browser, { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  await zoom.page.goto(BASE);
  await ready(zoom.page);
  await drawn(zoom.page);
  const cdp = await zoom.context.newCDPSession(zoom.page);
  for (const [ratio, wanted] of /** @type {Array<[number, string]>} */ ([[2, '@2'], [3, '@2'], [1, '@1']])) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: ratio, mobile: false });
    const fired = await zoom.page.evaluate(() => /** @type {any} */ (window).__home.ratioChanged());
    await zoom.page.waitForFunction((w) => [...document.querySelectorAll('[data-motion]')].every((el) => String(/** @type {HTMLElement} */ (el).dataset.size).endsWith(w)), wanted, { timeout: 5000, polling: 50 }).catch(() => {});
    const sizes = await zoom.page.evaluate(() => [...document.querySelectorAll('[data-motion]')].map((el) => /** @type {HTMLElement} */ (el).dataset.size));
    check(fired && sizes.every((k) => String(k).endsWith(wanted)), `pixel ratio changed to ${ratio}: every picture redrawn at ${wanted} (${sizes.join(', ')})`);
  }
  check(zoom.errors.length === 0, `pixel-ratio changes: no console errors (${zoom.errors.join(' | ')})`);
  await zoom.context.close();
  // Frames held back 400 ms (a slow machine): a click on "For agents" right after load still ends on Agent.
  const slow = await openPage(browser, {}, { holdFramesMs: 400 });
  await slow.page.goto(BASE);
  await ready(slow.page);
  await slow.page.click('.nav-links a.to-agents');
  await slow.page.waitForTimeout(1200);
  check(await slow.page.getAttribute('#door-agent', 'aria-pressed') === 'true', 'frames held back 400 ms: "For agents" still ends on Agent');
  await slow.context.close();
  await browser.close();
}

async function nojs() {
  const browser = await chromium.launch({ channel: 'chrome', headless: !headed });
  const { context, page } = await openPage(browser, { javaScriptEnabled: false });
  await page.goto(BASE);
  const report = await page.evaluate(() => {
    const visible = (/** @type {Element} */ el) => {
      const box = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return box.width > 0 && box.height > 0 && cs.visibility !== 'hidden' && Number(cs.opacity) > 0.99;
    };
    return {
      // "Public numbers" starts hidden and only appears once 50 wallets are counted (src/home/page.js), so it
      // is not expected of the text-only page; every other heading must read without the script.
      headings: [...document.querySelectorAll('h1, h2, h3, h4')]
        .filter((h) => !(/** @type {HTMLElement} */ (h).closest('#stats')))
        .map((h) => [(h.textContent ?? '').trim(), visible(h)]),
      reveal: [...document.querySelectorAll('[data-reveal]')].filter((el) => Number(getComputedStyle(el).opacity) < 0.99).length,
      doors: ['panel-human', 'panel-agent'].map((id) => visible(/** @type {Element} */ (document.getElementById(id)))),
      switchHidden: !visible(/** @type {Element} */ (document.querySelector('#agents .switch'))),
      agentText: document.body.innerText.includes('Let your agent do it'),
      // The numbers need the API, so with the script off they stay away; the footer's "Public stats" is the
      // way to the page that has them either way.
      statsHidden: !visible(/** @type {Element} */ (document.getElementById('stats'))),
      statsFooter: visible(/** @type {Element} */ (document.querySelector('.footer-links a[href="stats"]'))),
    };
  });
  for (const [text, shown] of report.headings) check(Boolean(shown), `JavaScript off: heading "${text}" is visible`);
  check(report.reveal === 0, 'JavaScript off: nothing is held back by the reveal styles');
  check(report.doors.every(Boolean), 'JavaScript off: both doors are shown');
  check(report.switchHidden, 'JavaScript off: no switch');
  check(report.agentText, 'JavaScript off: the Agent door\'s words are on the page');
  check(report.statsHidden, 'JavaScript off: no numbers section before there is anything to count');
  check(report.statsFooter, 'JavaScript off: the footer still links to every wallet');
  await context.close();
  await browser.close();
}

/** Raw, gzip and brotli sizes of a public file, in KB. @param {string} name */
function sizes(name) {
  const body = readFileSync(`${PUBLIC}${name}`);
  const kb = (/** @type {number} */ n) => Number((n / 1024).toFixed(1));
  return { file: name, raw: kb(body.length), gzip: kb(gzipSync(body, { level: 9 }).length), brotli: kb(brotliCompressSync(body).length) };
}

async function perf() {
  const files = [sizes('home.js'), sizes('home.css'), sizes('home-boot.js')];
  console.table(files);
  check(files[0].raw <= 50, `home.js ${files[0].raw} KB ≤ 50 KB`);
  // A stylesheet's cost is what travels (it parses fast); it keeps its comments, which the site serves.
  check(files[1].gzip <= 6, `home.css ${files[1].gzip} KB gzipped ≤ 6 KB`);
  check(files[2].raw < 1, `home-boot.js ${files[2].raw} KB < 1 KB`);
  const browser = await chromium.launch({ channel: 'chrome', headless: !headed });
  const results = [];
  for (const [width, height, deviceScaleFactor] of [[1440, 900, 2], [390, 844, 3]]) {
    const { context, page } = await openPage(browser, { viewport: { width, height }, deviceScaleFactor });
    const cdp = await context.newCDPSession(page);
    await page.goto(BASE);
    await ready(page);
    await drawn(page);
    await page.waitForTimeout(1500);
    await cdp.send('Performance.enable');
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    await page.waitForTimeout(1000);
    const busy = async (/** @type {number} */ ms) => {
      const metric = async () => (await cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === 'TaskDuration')?.value ?? 0;
      const t0 = await metric();
      const start = Date.now();
      await page.waitForTimeout(ms);
      return (await metric() - t0) / ((Date.now() - start) / 1000);
    };
    // Frame intervals, from a passive observer that only records rAF timestamps.
    const frames = page.evaluate((ms) => new Promise((resolve) => {
      const stamps = [];
      const end = performance.now() + ms;
      const tick = (/** @type {number} */ t) => { stamps.push(t); if (t < end) requestAnimationFrame(tick); else resolve(stamps); };
      requestAnimationFrame(tick);
    }), 10_000);
    const runningBusy = await busy(10_000);
    const stamps = /** @type {number[]} */ (await frames);
    const gaps = stamps.slice(1).map((t, i) => t - stamps[i]).sort((a, b) => a - b);
    const at = (/** @type {number} */ q) => gaps[Math.min(gaps.length - 1, Math.floor(q * gaps.length))];
    const tier = await tierOf(page);
    await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: 'instant' }));
    await page.waitForTimeout(800);
    const pausedPending = await pending(page);
    const pausedBusy = await busy(5000);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    results.push({ size: `${width}x${height}@${deviceScaleFactor}`, median: Number(at(0.5).toFixed(1)), p95: Number(at(0.95).toFixed(1)), runningBusy: Number((runningBusy * 100).toFixed(1)), tierAfter: tier, pausedPending, pausedBusy: Number((pausedBusy * 100).toFixed(1)) });
    await context.close();
  }
  await browser.close();
  console.table(results);
  for (const r of results) {
    check(r.median <= 20, `${r.size}: median frame ${r.median} ms ≤ 20 ms (CPU 4× slower)`);
    check(r.p95 <= 33, `${r.size}: 95th percentile frame ${r.p95} ms ≤ 33 ms`);
    check(r.runningBusy <= 35, `${r.size}: main thread busy ${r.runningBusy}% ≤ 35% while running`);
    check(r.pausedPending === 0, `${r.size}: no frame requested when scrolled away`);
    check(r.pausedBusy < 2, `${r.size}: main thread busy ${r.pausedBusy}% < 2% when scrolled away`);
  }
  writeFileSync(`${OUT}perf.json`, JSON.stringify({ at: new Date().toISOString(), headless: !headed, files, results }, null, 2));
}

/** A video of the page through Chrome's own screen capture, joined by ffmpeg. */
async function record() {
  const ffmpeg = '/opt/homebrew/bin/ffmpeg';
  const browser = await chromium.launch({ channel: 'chrome', headless: !headed });
  for (const [name, width, height, scale] of /** @type {Array<[string, number, number, number]>} */ ([['desktop', 1440, 900, 1], ['phone', 390, 844, 2]])) {
    for (const scene of ['hero', 'scroll']) {
      const { context, page } = await openPage(browser, { viewport: { width, height }, deviceScaleFactor: scale });
      await page.goto(BASE);
      await ready(page);
      await drawn(page);
      await page.waitForTimeout(1200);
      const dir = `${OUT}frames-${name}-${scene}/`;
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      const cdp = await context.newCDPSession(page);
      /** @type {Array<{ file: string, t: number }>} */
      const frames = [];
      cdp.on('Page.screencastFrame', async (f) => {
        const file = `${dir}${String(frames.length).padStart(5, '0')}.jpg`;
        frames.push({ file, t: f.metadata.timestamp ?? Date.now() / 1000 });
        writeFileSync(file, Buffer.from(f.data, 'base64'));
        await cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
      });
      await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 88, everyNthFrame: 1, maxWidth: width * scale, maxHeight: height * scale });
      if (scene === 'hero') await page.waitForTimeout(8000);
      else {
        const total = await page.evaluate(() => document.body.scrollHeight - window.innerHeight);
        for (let i = 0; i <= 120; i += 1) {
          await page.evaluate((y) => window.scrollTo({ top: y, behavior: 'instant' }), Math.round((total * i) / 120));
          await page.waitForTimeout(100);
        }
        await page.waitForTimeout(1000);
      }
      await cdp.send('Page.stopScreencast');
      await context.close();
      // Each frame lasts until the next one arrived: a concat list with real durations keeps the timing.
      const list = frames.map((f, i) => `file '${f.file}'\nduration ${Math.max(0.001, (frames[i + 1]?.t ?? f.t + 1 / 30) - f.t).toFixed(4)}`).join('\n');
      writeFileSync(`${dir}list.txt`, `${list}\nfile '${frames[frames.length - 1].file}'\n`);
      const mp4 = `${OUT}${scene}-${name}.mp4`;
      execFileSync(ffmpeg, ['-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', `${dir}list.txt`, '-vf', 'fps=30,format=yuv420p,scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-crf', '20', mp4]);
      const gif = `${OUT}${scene}-${name}.gif`;
      execFileSync(ffmpeg, ['-loglevel', 'error', '-y', '-i', mp4, '-vf', `fps=15,scale=${name === 'phone' ? 360 : 720}:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse`, gif]);
      log(`${scene}-${name}: ${frames.length} frames → ${mp4}`);
    }
  }
  await browser.close();
}

const modes = { motion, nojs, perf, record };
if (!Object.hasOwn(modes, mode)) throw new Error(`usage: node e2e/home.mjs ${Object.keys(modes).join('|')} [--headed]`);
await modes[/** @type {keyof typeof modes} */ (mode)]();
if (failures.length) {
  log(`${failures.length} check(s) failed:`);
  for (const f of failures) log('  ', f);
  process.exitCode = 1;
} else log('all checks passed');
