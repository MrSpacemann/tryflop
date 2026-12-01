// Screenshot gallery: every app state, drawn by the real src/ui.js from the example states in
// e2e/gallery/fixtures.mjs, with the network switched off and a fixed clock, under the production
// security headers (src/headers.js), in the installed Google Chrome. Needs no server and no devnet.
//
//   node e2e/gallery.mjs <label> [--sweep] [--report-only] [--only=name,name] [--dark-wide]
//
// Writes e2e/out/gallery/<label>/{360,390,768,1280,dark-390}/<name>.png and report.json (plus
// dark-1280/ with --dark-wide, for looking at dark mode at desktop width; nothing is checked there
// that dark-390 does not already check). At 390 px it
// checks, in light and dark: console or CSP errors and blocked requests; overflow and clipped text;
// more than one primary button (and, except for the "before" label, that it is the fixture's own);
// buttons and stand-alone links under 44 x 44 px; fields without a label; field borders under 3:1;
// text under WCAG AA contrast; stray "undefined", "NaN" or "null" text. --sweep repeats the overflow
// and clipping checks at every width from 320 to 1440 px, 1 px apart. Exit 1 on any problem unless
// --report-only. page.evaluate below runs function literals inside the gallery page; no string is
// ever evaluated as code.
import { chromium } from 'playwright-core';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_NETWORK, NETWORKS } from '../src/config.js';
import { SECURITY_HEADERS } from '../src/headers.js';
import { FIXTURES } from './gallery/fixtures.mjs';

const APP_DIR = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC = join(APP_DIR, 'public') + sep;
const ORIGIN = 'http://localhost:7999'; // never a real server: every request is answered by the routes below; localhost counts as a secure page, as the real app needs
const WIDTHS = [360, 390, 768, 1280];
const SWEEP = { from: 320, to: 1440 };
const WORKERS = 4;

const args = process.argv.slice(2);
const label = args.find((a) => !a.startsWith('--'));
if (!label || !/^[a-z0-9-]+$/.test(label)) throw new Error('usage: node e2e/gallery.mjs <label> [--sweep] [--report-only] [--only=a,b] [--dark-wide]');
const sweepOn = args.includes('--sweep');
const reportOnly = args.includes('--report-only');
const darkWide = args.includes('--dark-wide');
const only = args.find((a) => a.startsWith('--only='))?.slice('--only='.length).split(',').filter(Boolean);
const fixtures = only ? FIXTURES.filter((f) => only.includes(f.name)) : FIXTURES;
if (only) for (const n of only) if (!FIXTURES.some((f) => f.name === n)) throw new Error(`no fixture named ${n}`);
const OUT = join(APP_DIR, 'e2e', 'out', 'gallery', label);
for (const dir of [...WIDTHS.map(String), 'dark-390', ...(darkWide ? ['dark-1280'] : [])]) mkdirSync(join(OUT, dir), { recursive: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ── The page: today's public/app.html (the app, served at /app), its script swapped for the gallery bundle ──
execFileSync(process.execPath, ['build.mjs', 'e2e/gallery/entry.mjs', 'e2e/out/gallery/gallery.js'], { cwd: APP_DIR, stdio: 'inherit' });
const bundle = readFileSync(join(APP_DIR, 'e2e', 'out', 'gallery', 'gallery.js'));
const appHtml = readFileSync(join(PUBLIC, 'app.html'), 'utf8');
// app.html names its bundle under a content hash since 29 Nov (build.mjs): `src="app.js?v=<hash>"`.
const galleryHtml = appHtml.replace(/src="app\.js(?:\?v=[0-9a-f]+)?"/, 'src="gallery.js"');
if (galleryHtml === appHtml) throw new Error('public/app.html no longer loads src="app.js": update the gallery');
// The home page (/) is served as it is, with its own bundle built fresh from src/home/.
execFileSync(process.execPath, ['build.mjs', 'src/home/main.js', 'e2e/out/gallery/home.js'], { cwd: APP_DIR, stdio: 'inherit' });
const homeBundle = readFileSync(join(APP_DIR, 'e2e', 'out', 'gallery', 'home.js'));
const homeHtml = readFileSync(join(PUBLIC, 'index.html'), 'utf8');
/** The default network's HTTPS RPC, which the home page reads for its status pill: a home fixture answers it. */
const RPC_ORIGIN = new URL(NETWORKS[DEFAULT_NETWORK].rpcHttp).origin;

/** Once styles.css declares the app's font, every screen must really load it (served, allowed by the CSP, parsed). */
const FONT = 'Atkinson Hyperlegible Next';
const fontDeclared = readFileSync(join(PUBLIC, 'styles.css'), 'utf8').includes(FONT);

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };
const answer = (route, status, body, type) => route.fulfill({ status, body, headers: { ...SECURITY_HEADERS, 'Content-Type': type } }).catch(() => {});

/** The chain's answer to the home page's block read, as a home fixture says: a block number, or down (503). */
function answerChain(route, chain) {
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' };
  if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors }).catch(() => {});
  if (chain === 'down') return route.fulfill({ status: 503, headers: { ...cors, 'Content-Type': 'text/plain' }, body: 'down' }).catch(() => {});
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { number: `0x${chain.block.toString(16)}` } });
  return route.fulfill({ status: 200, headers: { ...cors, 'Content-Type': 'application/json' }, body }).catch(() => {});
}

/** Serves the gallery origin; anything else is refused and reported (the gallery must reach no network). */
async function serve(route, worker) {
  const url = new URL(route.request().url());
  if (url.origin === RPC_ORIGIN && worker.fixture?.page === 'home' && worker.fixture.chain) return answerChain(route, worker.fixture.chain);
  if (url.origin !== ORIGIN) {
    worker.sink.push(`request outside the gallery: ${url.href.slice(0, 120)}`);
    return route.abort('blockedbyclient').catch(() => {});
  }
  const f = worker.fixture;
  if (url.pathname === '/app' || url.pathname === '/app.html') return answer(route, 200, galleryHtml, TYPES['.html']);
  if (url.pathname === '/gallery.js') return answer(route, 200, bundle, TYPES['.js']);
  if (url.pathname === '/' || url.pathname === '/index.html') return answer(route, 200, homeHtml, TYPES['.html']);
  if (url.pathname === '/home.js') return answer(route, 200, homeBundle, TYPES['.js']);
  // An empty page on the gallery's origin, so a home fixture can set this origin's storage before it loads.
  if (url.pathname === '/__blank') return answer(route, 200, '<!doctype html><title>blank</title>', TYPES['.html']);
  if (url.pathname === '/api/stats') {
    if (!f?.stats || f.stats === 'hang') return undefined; // never answered: the page stays on "Loading"
    return answer(route, f.stats.status, JSON.stringify(f.stats.body ?? {}), TYPES['.json']);
  }
  const file = normalize(join(PUBLIC, decodeURIComponent(url.pathname)));
  if (!file.startsWith(PUBLIC)) return answer(route, 404, 'not found', TYPES['.txt']);
  try {
    return await answer(route, 200, readFileSync(file), TYPES[extname(file)] ?? 'application/octet-stream');
  } catch {
    return answer(route, 404, 'not found', TYPES['.txt']);
  }
}

// ── Checks that run inside the page (self-contained: Playwright sends their source) ─────────────
/** @param {{part: 'all'|'layout'|'colour'}} options @returns {string[]} */
function pageChecks({ part }) {
  const problems = [];
  const vw = document.documentElement.clientWidth;
  const describe = (el) => {
    const id = el.id ? `#${el.id}` : '';
    const cls = typeof el.className === 'string' && el.className.trim() ? `.${el.className.trim().split(/\s+/).join('.')}` : '';
    const text = (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
    return `${el.tagName.toLowerCase()}${id}${cls}${text ? ` "${text}"` : ''}`;
  };
  const visible = (el) => {
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const hiddenOnPurpose = (el) => el.closest('.sr-only, [aria-hidden="true"]') !== null;
  const all = [...document.body.querySelectorAll('*')].filter((el) => visible(el) && !hiddenOnPurpose(el));

  if (part !== 'colour') {
    if (document.documentElement.scrollWidth > vw) problems.push('the page is wider than the window');
    for (const el of all) {
      if (el.closest('.table-wrap')) continue; // the stats table scrolls sideways on purpose
      if (el.getBoundingClientRect().right > vw + 0.5) problems.push(`${describe(el)} reaches past the window`);
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) continue; // fields scroll their own text
      const cs = getComputedStyle(el);
      const clipsX = (cs.overflowX === 'hidden' || cs.overflowX === 'clip') && el.scrollWidth > el.clientWidth + 1;
      const clipsY = (cs.overflowY === 'hidden' || cs.overflowY === 'clip') && el.scrollHeight > el.clientHeight + 1;
      if (clipsX || clipsY) problems.push(`${describe(el)} clips its content`);
      // Text wider than its own box spills out sideways (a long link or word that cannot wrap).
      const ownText = [...el.childNodes].some((n) => n.nodeType === 3 && (n.textContent ?? '').trim());
      if (ownText && cs.display !== 'inline' && cs.overflowX === 'visible' && el.scrollWidth > el.clientWidth + 1) problems.push(`${describe(el)} text runs past its box`);
    }
    if (part === 'layout') return [...new Set(problems)];

    const primaries = all.filter((el) => el.classList.contains('primary'));
    if (primaries.length > 1) problems.push(`${primaries.length} primary buttons: ${primaries.map(describe).join(', ')}`);

    // Targets: buttons, file pickers, and links that stand alone (not words inside a sentence).
    const standAlone = (a) => a.classList.contains('button') || a.closest('header, footer, nav, td, li.link') !== null || (a.parentElement?.textContent ?? '').trim() === (a.textContent ?? '').trim();
    for (const el of all) {
      const isTarget = el.matches('button, [role="button"], input[type="file"], summary') || (el.matches('a[href]') && standAlone(el));
      if (!isTarget) continue;
      const r = el.getBoundingClientRect();
      if (r.height < 43.5 || r.width < 43.5) problems.push(`${describe(el)} is ${Math.round(r.width)} x ${Math.round(r.height)} px (targets need 44)`);
    }
    for (const box of all.filter((el) => el.matches('input[type="checkbox"], input[type="radio"]'))) {
      const row = box.closest('label') ?? box;
      if (row.getBoundingClientRect().height < 43.5) problems.push(`${describe(row)} (checkbox row) is under 44 px tall`);
    }
    for (const field of all.filter((el) => el.matches('input, textarea, select'))) {
      const named = (/** @type {any} */ (field).labels?.length > 0) || field.getAttribute('aria-label') || field.getAttribute('aria-labelledby');
      if (!named) problems.push(`${describe(field)} has no label`);
    }
    const stray = document.body.innerText.match(/\b(undefined|NaN|null)\b|\[object [A-Za-z]+\]/g);
    if (stray) problems.push(`visible text contains ${[...new Set(stray)].join(', ')}`);
  }

  // Colour: WCAG 2.x contrast of text and of field borders against what is painted behind them.
  const parse = (c) => {
    const m = /rgba?\(([^)]+)\)/.exec(c);
    if (!m) return null;
    const [r, g, b, a = '1'] = m[1].split(/[\s,/]+/).filter(Boolean);
    return [Number(r), Number(g), Number(b), Number(a)];
  };
  const over = (fg, bg) => [0, 1, 2].map((i) => fg[i] * fg[3] + bg[i] * (1 - fg[3])).concat(1);
  const behind = (el) => {
    const chain = [];
    for (let n = el; n; n = n.parentElement) chain.unshift(n);
    let bg = [255, 255, 255, 1];
    for (const n of chain) {
      const c = parse(getComputedStyle(n).backgroundColor);
      if (c && c[3] > 0) bg = over(c, bg);
    }
    return bg;
  };
  const lum = (c) => {
    const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  for (const field of all.filter((el) => el.matches('input:not([type="checkbox"]):not([type="radio"]):not([type="file"]), textarea, select'))) {
    const cs = getComputedStyle(field);
    const border = parse(cs.borderTopColor);
    const outside = behind(field.parentElement);
    if (!parseFloat(cs.borderTopWidth) || !border || border[3] === 0) { problems.push(`${describe(field)} has no visible border`); continue; }
    const r = ratio(over(border, outside), outside);
    if (r < 3) problems.push(`${describe(field)} border is ${r.toFixed(2)}:1 (needs 3)`);
  }
  for (const el of all) {
    if (![...el.childNodes].some((n) => n.nodeType === 3 && (n.textContent ?? '').trim())) continue;
    if (el.closest('main.stopped')) continue; // frozen under the storage banner: dimmed and inert on purpose
    if (el.closest('button:disabled, input:disabled, textarea:disabled, select:disabled')) continue; // WCAG exempts inactive controls
    const cs = getComputedStyle(el);
    const color = parse(cs.color);
    if (!color) continue;
    let opacity = 1;
    for (let n = el; n; n = n.parentElement) opacity *= Number(getComputedStyle(n).opacity);
    const bg = behind(el);
    const r = ratio(over([color[0], color[1], color[2], color[3] * opacity], bg), bg);
    const size = parseFloat(cs.fontSize);
    const need = size >= 24 || (size >= 18.66 && Number(cs.fontWeight) >= 700) ? 3 : 4.5;
    if (r < need - 0.005) problems.push(`${describe(el)} text is ${r.toFixed(2)}:1 (needs ${need})`);
  }
  return [...new Set(problems)];
}

/** "320–331, 340" from a sorted list of widths. */
function ranges(widths) {
  const out = [];
  for (let i = 0; i < widths.length; i += 1) {
    let j = i;
    while (j + 1 < widths.length && widths[j + 1] === widths[j] + 1) j += 1;
    out.push(i === j ? `${widths[i]}` : `${widths[i]}–${widths[j]}`);
    i = j;
  }
  return out.join(', ');
}

const settle = async (page) => {
  await page.evaluate(() => document.fonts.ready.then(() => new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(resolve)); })));
  // The home page redraws its pictures a moment after a resize; wait until each says it is drawn for its box.
  await page.waitForFunction(() => [...document.querySelectorAll('[data-motion]')].every((el) => {
    const box = el.getBoundingClientRect();
    const key = `${Math.max(1, Math.round(box.width))}x${Math.max(1, Math.round(box.height))}@${Math.min(window.devicePixelRatio || 1, 2)}`;
    return /** @type {HTMLElement} */ (el).dataset.motion === 'fallback' || /** @type {HTMLElement} */ (el).dataset.size === key;
  }), null, { timeout: 10_000 });
};

/** Load one fixture and bring it to the state it shows (its clicks and typing). */
async function load(page, f) {
  if (f.page === 'home' || f.storage) {
    // Storage belongs to the origin and outlives a load: clear it, then write what this fixture's visitor has.
    await page.goto(`${ORIGIN}/__blank`);
    await page.evaluate((entries) => { localStorage.clear(); for (const [k, v] of Object.entries(entries)) localStorage.setItem(k, v); }, f.storage ?? {});
  }
  const url = f.page === 'stats'
    ? `${ORIGIN}/stats.html${f.query ? `?${f.query}` : ''}`
    : f.page === 'home'
      ? `${ORIGIN}/${f.query ? `?${f.query}` : ''}${f.hash ?? ''}`
      // An app fixture without a query is a devnet screen (they were written while devnet was the default);
      // `query: ''` is the plain address, testnet since 27 Nov 2026.
      : `${ORIGIN}/app?f=${encodeURIComponent(f.name)}${(f.query ?? 'network=devnet') ? `&${f.query ?? 'network=devnet'}` : ''}`;
  await page.goto(url);
  if (f.page === 'home') {
    await page.waitForFunction(() => document.documentElement.dataset.homeReady, null, { timeout: 30_000 });
  } else if (f.page === 'stats') {
    if (f.stats === 'hang') await page.waitForTimeout(300);
    else await page.waitForSelector('.stats-grid, .error', { timeout: 15_000 });
  } else {
    await page.waitForFunction(() => document.documentElement.dataset.galleryReady, null, { timeout: 30_000 });
    const status = await page.evaluate(() => document.documentElement.dataset.galleryReady);
    if (status !== '1') throw new Error(`the gallery page failed: ${await page.textContent('#app')}`);
  }
  for (const [kind, selector, value] of f.act ?? []) {
    if (kind === 'click') await page.click(selector);
    else if (kind === 'fill') await page.fill(selector, value ?? '');
    else if (kind === 'press') await page.press(selector, value ?? 'Enter');
    else if (kind === 'scroll') await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: 'instant' }));
    // Brings one section to the screen: the home page's numbers load only when their section comes near,
    // and since the questions below them a jump to the very bottom passes them by.
    else if (kind === 'scrollTo') await page.locator(selector).scrollIntoViewIfNeeded();
    else if (kind === 'checkWords') {
      const words = await page.$$eval('#words li', (lis) => lis.map((li) => (li.textContent ?? '').trim()));
      const ids = await page.$$eval('.checkwords input', (inputs) => inputs.map((i) => i.id));
      for (const [i, id] of ids.entries()) {
        const position = Number(id.replace(/^check/, ''));
        await page.fill(`#${id}`, selector === 'wrong' && i === 0 ? 'wrong' : words[position - 1]);
      }
    } else throw new Error(`unknown act ${kind}`);
  }
  if (f.waitFor) await page.waitForSelector(f.waitFor, { timeout: 30_000 });
  if (f.blur) await page.$$eval('#words li, .checkwords input', (els) => { for (const el of els) /** @type {HTMLElement} */ (el).style.filter = 'blur(7px)'; });
  await settle(page);
}

/** The focusable controls in page order, and each one Tab reaches, with the ring it shows. */
async function keyboardCheck(page) {
  const problems = [];
  const expected = await page.evaluate(() => [...document.querySelectorAll('a[href], button, input, textarea, select, summary, [tabindex]')]
    .filter((el) => !(/** @type {any} */ (el)).disabled && el.getAttribute('tabindex') !== '-1' && (/** @type {any} */ (el)).type !== 'hidden'
      && el.getBoundingClientRect().height > 0 && !el.closest('[inert], .sr-only')
      // A closed <details> hides everything but its summary from the tab order. Its height can still be
      // non-zero (the browser keeps the box), so ask about the closed ancestor instead of trusting the box.
      && (el.tagName === 'SUMMARY' || !el.closest('details:not([open])')))
    .map((el) => (el.id ? `#${el.id}` : `${el.tagName.toLowerCase()} "${(el.textContent ?? '').trim().slice(0, 24)}"`)));
  const positive = await page.$$eval('[tabindex]', (els) => els.filter((el) => Number(el.getAttribute('tabindex')) > 0).length);
  if (positive) problems.push(`keyboard: ${positive} element(s) with a positive tabindex`);
  // Start from the top: a click on the empty page corner moves Chrome's Tab starting point there
  // (a fixture's own clicks leave it on the button they pressed; a fixture loaded at an #anchor is scrolled).
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await page.mouse.click(1, 1);
  await page.evaluate(() => { /** @type {HTMLElement|null} */ (document.activeElement)?.blur(); });
  const seen = [];
  for (let i = 0; i < expected.length + 2; i += 1) {
    await page.keyboard.press('Tab');
    const info = await page.evaluate(() => {
      const el = /** @type {HTMLElement|null} */ (document.activeElement);
      if (!el || el === document.body) return null;
      const cs = getComputedStyle(el);
      return { key: el.id ? `#${el.id}` : `${el.tagName.toLowerCase()} "${(el.textContent ?? '').trim().slice(0, 24)}"`, ring: `${cs.outlineStyle} ${cs.outlineWidth}` };
    });
    if (!info || (seen.length && info.key === seen[0])) break;
    seen.push(info.key);
    if (!/^(solid|auto|dashed|double) 3px$/.test(info.ring)) problems.push(`keyboard: ${info.key} shows no 3 px focus ring (${info.ring})`);
  }
  if (JSON.stringify(seen) !== JSON.stringify(expected)) problems.push(`keyboard: Tab reaches ${JSON.stringify(seen)}, the page order is ${JSON.stringify(expected)}`);
  return problems;
}

/** A redraw or an outside state change while someone types must keep their place (Review Focus 2). */
async function typingCheck(page) {
  await page.fill('#task-input', 'hello');
  await page.focus('#task-input');
  await page.evaluate(() => { /** @type {any} */ (window).__gallery.rerender(); /** @type {any} */ (window).__gallery.setState('OPENING'); });
  const after = await page.evaluate(() => ({ id: document.activeElement?.id, value: /** @type {HTMLTextAreaElement} */ (document.getElementById('task-input'))?.value }));
  return after.id === 'task-input' && after.value === 'hello' ? [] : [`typing: after a redraw the focus is on ${JSON.stringify(after.id)} holding ${JSON.stringify(after.value)} (expected #task-input holding "hello")`];
}

/** A screen change by keyboard puts focus on the new screen's title, not the top of the page. */
async function screenChangeCheck(page) {
  await page.focus('#start');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.getElementById('start'), null, { timeout: 10_000 });
  const tag = await page.evaluate(() => document.activeElement?.tagName);
  if (tag !== 'H1') return [`screen change: focus went to ${JSON.stringify(tag)}, not the new screen's h1`];
  // The effects that follow a real screen change redraw at once (busy flags): focus must survive that too.
  await page.evaluate(() => { /** @type {any} */ (window).__gallery.rerender(); });
  const after = await page.evaluate(() => document.activeElement?.tagName);
  return after === 'H1' ? [] : [`screen change: a redraw right after it moved focus from the h1 to ${JSON.stringify(after)}`];
}

/**
 * Review findings (24 Nov), each pinned on the fixture that shows it: focus when a pressed control
 * vanishes, a typed passphrase through a same-screen state change, the same error read out again
 * after a second try, a warning not re-read with every status, and no turn-off panel mid-revoke.
 */
async function scenarioChecks(page, f) {
  const problems = [];
  const active = () => page.evaluate(() => ({ tag: document.activeElement?.tagName, id: document.activeElement?.id }));
  if (f.name === 'ready-tasks') {
    await load(page, f);
    await page.focus('#use-flop');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.getElementById('use-flop'), null, { timeout: 10_000 });
    const now = await active();
    if (now.tag !== 'H1') problems.push(`vanished control: after "Run" focus went to ${JSON.stringify(now)}, not the h1`);
  }
  if (f.name === 'paused-network') {
    await load(page, f);
    await page.click('#revoke-open');
    await page.fill('#revoke-pass', 'half-typed');
    await page.focus('#revoke-pass');
    await page.evaluate(() => { /** @type {any} */ (window).__gallery.setState('READY'); });
    const kept = await page.evaluate(() => ({ id: document.activeElement?.id, value: /** @type {HTMLInputElement|null} */ (document.getElementById('revoke-pass'))?.value }));
    if (kept.id !== 'revoke-pass' || kept.value !== 'half-typed') problems.push(`typed passphrase: after a same-screen state change it holds ${JSON.stringify(kept)}`);
  }
  if (f.name === 'grant-session') {
    await load(page, f);
    await page.evaluate(() => {
      const w = /** @type {any} */ (window);
      w.__alerts = [];
      new MutationObserver(() => { const t = document.getElementById('announce-alert')?.textContent ?? ''; if (t) w.__alerts.push(t); })
        .observe(/** @type {Node} */ (document.getElementById('announce-alert')), { childList: true, characterData: true, subtree: true });
    });
    await page.fill('#grant-pass', 'not the passphrase');
    await page.click('#sign');
    await page.waitForSelector('.error');
    await page.fill('#grant-pass', 'not the passphrase');
    await page.click('#sign');
    await page.waitForTimeout(300);
    const alerts = await page.evaluate(() => /** @type {any} */ (window).__alerts);
    if (alerts.length !== 2) problems.push(`repeated error: the alert region spoke ${alerts.length} time(s) for two failed tries (${JSON.stringify(alerts)})`);
  }
  if (f.name === 'chain-warning') {
    await load(page, f);
    await page.evaluate(() => { /** @type {any} */ (window).__gallery.setState('CLAIM_FAUCET'); });
    const said = await page.textContent('#announce');
    if (said?.includes('Can\'t reach')) problems.push(`warning: re-read with a status change (${JSON.stringify(said)})`);
  }
  if (f.name === 'done-revoking') {
    if (!(await page.isVisible('text=Turning off spending on Flop\'s chain'))) problems.push('revoking: the used-up screen shows no "Turning off spending" progress');
    if (await page.$('#revoke-open, #revoke-pass')) problems.push('revoking: the turn-off control is still offered mid-revoke');
  }
  if (f.name === 'ready-tasks') {
    // Second review: a redraw must not scroll the page back to a focused control (focus without scrolling).
    await load(page, f);
    await page.click('#use-flop');
    await page.evaluate(() => window.scrollTo(0, 1200));
    await page.evaluate(() => { /** @type {any} */ (window).__gallery.rerender(); });
    const y = await page.evaluate(() => window.scrollY);
    if (y < 1100) problems.push(`scroll: a redraw moved the page from 1200 px to ${y} px`);
  }
  if (f.name === 'paused-network') {
    // A new mistake is the one read out, even with an older error box higher on the page.
    await load(page, f);
    await page.click('#revoke-open');
    await page.fill('#revoke-pass', 'not the passphrase');
    await page.click('#revoke');
    await page.waitForFunction(() => document.querySelectorAll('.error').length >= 2, null, { timeout: 10_000 });
    const said = await page.textContent('#announce-alert');
    const local = await page.$$eval('.error', (els) => els[els.length - 1].textContent);
    if (said !== local) problems.push(`alert: after a new mistake it says ${JSON.stringify(said)}, not ${JSON.stringify(local)}`);
  }
  if (f.name === 'spending') {
    // A pressed button that turns disabled in place ("Stop after this answer"): focus goes to the h1, not the page.
    await load(page, f);
    await page.focus('#stop');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#stop[disabled]', { timeout: 10_000 });
    const now = await active();
    if (now.tag !== 'H1') problems.push(`disabled control: after Stop focus went to ${JSON.stringify(now)}, not the h1`);
  }
  if (f.name === 'grant-active-ok') {
    // An open turn-off panel, and the passphrase typed into it, never follow the user to another screen.
    await load(page, f);
    await page.click('#revoke-open');
    await page.fill('#revoke-pass', 'typed but not sent');
    await page.evaluate(() => { /** @type {any} */ (window).__gallery.setState('READY'); });
    if (await page.$('#revoke-pass')) problems.push('panel: the turn-off panel and its typed passphrase followed the user to the next screen');
  }
  if (f.name === 'ready-tasks' && (await page.isVisible('text=evil.example'))) problems.push('miner text: a failed task shows the miner\'s own words');
  if (f.name === 'opening' && (await page.textContent('#stop').catch(() => null)) !== 'Stop this batch') problems.push('stop: OPENING offers no "Stop this batch"');
  if (f.name === 'settling-continue' && (await page.textContent('#stop').catch(() => null)) !== 'Don\'t start another batch') problems.push('stop: SETTLING before an automatic next batch offers no "Don\'t start another batch"');
  if (f.name === 'settling' && (await page.$('#stop'))) problems.push('stop: SETTLING with nothing to continue offers a Stop that would do nothing');
  if (f.name === 'spending-forget' && ((await page.$('#forget-yes')) || !(await page.isVisible('#forget-stop-first')))) problems.push('forget: during a batch "Yes, forget it" is offered, or "press Stop first" is missing');
  if (f.name === 'settling-retry' && (await page.textContent('#stop').catch(() => null)) !== 'Don\'t start another batch') problems.push('stop: SETTLING before a miner retry (a new paid batch) offers no "Don\'t start another batch"');
  if (f.name === 'settling-stopping' && !(await page.$('#stop[disabled]'))) problems.push('stop: a pressed "Don\'t start another batch" does not stay, disabled');
  // Get free FLOP with a used-up limit: "Continue" only where a new limit is affordable, never "already set".
  if (f.name === 'verify-used-up-small' && (await page.$('#use-my-flop'))) problems.push('used-up limit: "Continue" is offered with too little FLOP for a new limit');
  if (f.name.startsWith('verify-used-up') && (await page.isVisible('text=already set'))) problems.push('used-up limit: Get free FLOP says the limit is "already set"');
  if (f.name === 'verify-used-up-enough' && !(await page.isVisible('text=You have enough for a new limit'))) problems.push('used-up limit: no "You have enough for a new limit" panel');
  if (f.name === 'funded-active' && (await page.isVisible('text=needs at least'))) problems.push('FUNDED: an active limit with room is told it needs 3.5 FLOP');
  if (f.name === 'ready-revoking') {
    await load(page, f);
    await page.click('#forget');
    await page.waitForSelector('#forget-yes');
    if (await page.$('#forget-revoke-first')) problems.push('revoking: "Turn off spending first" is offered while a turn-off is already running');
  }
  return problems;
}

/** Screenshots, checks and (with --sweep) the width sweep for one fixture. */
async function runFixture(worker, f) {
  const { page } = worker;
  const problems = [];
  worker.sink = problems;
  worker.fixture = f;
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 390, height: 900 });
  try {
    await load(page, f);
  } catch (error) {
    problems.push(`could not load: ${error.message.split('\n')[0]}`);
    return { problems, sweep: [] };
  }
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await settle(page);
    await page.screenshot({ path: join(OUT, String(width), `${f.name}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 390, height: 900 });
  await settle(page);
  problems.push(...await page.evaluate(pageChecks, { part: 'all' }));
  if (fontDeclared && !(await page.evaluate((family) => [...document.fonts].some((face) => face.family.replace(/"/g, '') === family && face.status === 'loaded'), FONT))) problems.push(`the app font (${FONT}) did not load`);
  if (label !== 'before' && f.primary !== undefined) {
    const ids = await page.$$eval('.primary', (els) => els.filter((el) => el.getBoundingClientRect().height > 0).map((el) => el.id || el.textContent?.trim() || el.tagName));
    const want = f.primary === null ? [] : [f.primary];
    if (JSON.stringify(ids) !== JSON.stringify(want)) problems.push(`primary is ${JSON.stringify(ids)}, the design says ${JSON.stringify(want)}`);
  }
  if (label !== 'before' && f.expect) {
    const got = await page.evaluate(({ ids, linkIds }) => ({
      text: (document.querySelector('#app') ?? document.body).textContent ?? '',
      present: ids.filter((id) => document.getElementById(id)),
      hrefs: Object.fromEntries(linkIds.map((id) => [id, document.getElementById(id)?.getAttribute('href') ?? null])),
    }), { ids: f.expect.absent ?? [], linkIds: Object.keys(f.expect.links ?? {}) });
    for (const fragment of f.expect.says ?? []) {
      if (!got.text.includes(fragment)) problems.push(`${f.name}: the screen does not say "${fragment}"`);
    }
    for (const fragment of f.expect.never ?? []) {
      if (got.text.includes(fragment)) problems.push(`${f.name}: the screen says "${fragment}", which it must not`);
    }
    // What a reader actually sees (rendered text, so hidden panels and hidden numbers do not count).
    if (f.expect.visible || f.expect.hidden) {
      const shown = await page.evaluate(() => document.body.innerText);
      for (const fragment of f.expect.visible ?? []) if (!shown.includes(fragment)) problems.push(`${f.name}: "${fragment}" is not visible`);
      for (const fragment of f.expect.hidden ?? []) if (shown.includes(fragment)) problems.push(`${f.name}: "${fragment}" is visible and must not be`);
    }
    if (f.expect.title !== undefined && (await page.title()) !== f.expect.title) {
      problems.push(`${f.name}: the tab says "${await page.title()}", expected "${f.expect.title}"`);
    }
    for (const id of got.present) problems.push(`${f.name}: #${id} is on a screen that must not offer it`);
    for (const [id, href] of Object.entries(f.expect.links ?? {})) {
      if (got.hrefs[id] !== href) problems.push(`${f.name}: #${id} links to ${got.hrefs[id]}, expected ${href}`);
    }
  }
  // The machine's notice shows on every screen, not only the spending ones.
  const notice = f.ctx?.().notice;
  if (label !== 'before' && notice && !(await page.isVisible('#notice'))) problems.push(`notice: ${notice} is not shown`);
  await page.emulateMedia({ colorScheme: 'dark' });
  await settle(page);
  await page.screenshot({ path: join(OUT, 'dark-390', `${f.name}.png`), fullPage: true });
  if (darkWide) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await settle(page);
    await page.screenshot({ path: join(OUT, 'dark-1280', `${f.name}.png`), fullPage: true });
    await page.setViewportSize({ width: 390, height: 900 });
    await settle(page);
  }
  problems.push(...(await page.evaluate(pageChecks, { part: 'colour' })).map((p) => `dark: ${p}`));
  await page.emulateMedia({ colorScheme: 'light' });
  // One title per screen (main.js's bare messages excepted), then keyboard and focus checks on a fresh load.
  if (!f.staticDom) {
    const h1s = await page.$$eval('h1', (els) => els.length);
    if (h1s !== 1) problems.push(`${h1s} h1 elements (one per screen)`);
    await load(page, f);
    problems.push(...await keyboardCheck(page));
    if (f.name === 'ready-tasks') { await load(page, f); problems.push(...await typingCheck(page)); }
    if (f.name === 'landing') { await load(page, f); problems.push(...await screenChangeCheck(page)); }
    problems.push(...await scenarioChecks(page, f));
  }

  const sweep = [];
  if (sweepOn) {
    // The checks above click and type: sweep the fixture's own state, freshly loaded (automated review, fff4faf).
    await page.emulateMedia({ colorScheme: 'light' });
    await load(page, f);
    const seen = new Map();
    for (let width = SWEEP.from; width <= SWEEP.to; width += 1) {
      await page.setViewportSize({ width, height: 900 });
      for (const p of await page.evaluate(pageChecks, { part: 'layout' })) {
        if (!seen.has(p)) seen.set(p, []);
        seen.get(p).push(width);
      }
    }
    for (const [p, widths] of seen) sweep.push(`${p} at ${ranges(widths)} px`);
  }
  // A fixture that answers an HTTP error on purpose (the stats page's failure, the chain being down) logs that error.
  const expected = [
    f.stats && f.stats !== 'hang' && f.stats.status >= 400 ? `status of ${f.stats.status} (` : null,
    f.chain === 'down' ? 'status of 503 (' : null,
  ].filter(Boolean);
  return { problems: problems.filter((p) => !(p.startsWith('console:') && expected.some((e) => p.includes(e)))), sweep };
}

/**
 * The checks must fire on known-bad pages before their silence means anything: plant a box wider than
 * the window, a clipped line and faint text on the landing page (through the CSSOM, which the CSP
 * allows), and stop the run if a check misses one.
 */
async function selfTest(worker) {
  const { page } = worker;
  worker.fixture = FIXTURES.find((f) => f.name === 'landing');
  await page.setViewportSize({ width: 360, height: 900 });
  await load(page, worker.fixture);
  const plant = (what) => page.evaluate((kind) => {
    const p = /** @type {HTMLElement} */ (document.querySelector('main p'));
    p.removeAttribute('style');
    if (kind === 'wide') p.style.minWidth = '600px';
    if (kind === 'clip') Object.assign(p.style, { overflow: 'hidden', whiteSpace: 'nowrap', width: '120px' });
    if (kind === 'overrun') { p.textContent = `x${'y'.repeat(400)}`; p.style.overflowWrap = 'normal'; p.style.wordBreak = 'normal'; }
    if (kind === 'faint') p.style.color = 'rgb(190, 190, 190)';
  }, what);
  /** @type {Array<[string, 'layout'|'colour', RegExp]>} */
  const expect = [['wide', 'layout', /reaches past the window/], ['wide', 'layout', /the page is wider than the window/], ['clip', 'layout', /clips its content/], ['overrun', 'layout', /runs past its box/], ['faint', 'colour', /text is 1\.\d+:1/]];
  for (const [what, part, pattern] of expect) {
    await plant(what);
    const found = await page.evaluate(pageChecks, { part });
    if (!found.some((p) => pattern.test(p))) throw new Error(`gallery self-test: the "${pattern.source}" check did not fire on a planted "${what}" fault (${JSON.stringify(found)})`);
  }
  log('self-test: every check fired on its planted fault');
}

// ── Run ───────────────────────────────────────────────────────────────────────────────────────────
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const report = { label, at: new Date().toISOString(), widths: WIDTHS, sweep: sweepOn ? SWEEP : null, fixtures: {}, sweepProblems: {} };
const queue = [...fixtures];
let selfTested = false;
async function work() {
  const context = await browser.newContext({ viewport: { width: 390, height: 900 }, locale: 'en-GB', timezoneId: 'UTC', reducedMotion: 'reduce', acceptDownloads: false });
  const page = await context.newPage();
  const worker = { page, sink: [], fixture: null };
  page.on('console', (m) => { if (m.type() === 'error') worker.sink.push(`console: ${m.text()}`); });
  page.on('pageerror', (e) => worker.sink.push(`page error: ${e.message}`));
  await context.route(/.*/, (route) => serve(route, worker));
  if (!selfTested) { selfTested = true; await selfTest(worker); }
  for (let f = queue.shift(); f; f = queue.shift()) {
    const result = await runFixture(worker, f);
    report.fixtures[f.name] = { problems: result.problems };
    if (sweepOn) report.sweepProblems[f.name] = result.sweep;
    log(`${f.name}: ${result.problems.length} problem(s)${sweepOn ? `, sweep ${result.sweep.length}` : ''}`);
  }
  await context.close();
}
await Promise.all(Array.from({ length: Math.min(WORKERS, fixtures.length) }, work));
await browser.close();

writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2));
const bad = Object.entries(report.fixtures).filter(([, r]) => r.problems.length);
const badSweep = Object.entries(report.sweepProblems).filter(([, s]) => s.length);
for (const [name, r] of bad) log(`  ${name}: ${r.problems.slice(0, 3).join(' | ')}${r.problems.length > 3 ? ` (+${r.problems.length - 3} more)` : ''}`);
for (const [name, s] of badSweep) log(`  sweep ${name}: ${s.slice(0, 2).join(' | ')}${s.length > 2 ? ` (+${s.length - 2} more)` : ''}`);
log(`${fixtures.length} fixtures; ${bad.length} with problems${sweepOn ? `; ${badSweep.length} with sweep problems` : ''}; report: ${join(OUT, 'report.json')}`);
if ((bad.length || badSweep.length) && !reportOnly) process.exitCode = 1;
