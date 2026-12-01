// Drives the real app in the installed Google Chrome (playwright-core, headless) and screenshots
// every state into e2e/out/ (gitignored: the BACKUP screen shows a recovery phrase, blurred here
// anyway, and the backup file lands there too).
//
//   node e2e/drive.mjs smoke    first screen loads, no console or CSP errors
//   node e2e/drive.mjs testnet  Flop's public testnet, judged from the chain (a balance read and the funding
//                               screen; it sends no claim and pays nothing; see testnet())
//   node e2e/drive.mjs claim    the free grant with a throwaway wallet, judged from the chain
//                               (default devnet; `claim testnet` signs testnet's agent claim with it)
//   node e2e/drive.mjs live     the full loop on Flop devnet with a NEW real wallet: real faucet,
//                               real session, two paid batches to a real miner, each channel judged
//                               from the chain with e2e/verify-channel.mjs (one quick grant per
//                               wallet per 24 h, about an hour, so run it sparingly); `live testnet`
//                               does the same on testnet (its signed agent claim, 10 FLOP; one grant
//                               per client IP a day in practice); `live testnet --claim-from-node` sends that claim
//                               from this script and restores the wallet from its words in the page,
//                               for while real browsers cannot reach the faucet (faucetFromRealBrowser)
//                               `live --miner <id>`: every OTHER allowlisted miner answers through the
//                               relay as down (502), so the app must reach <id> by itself (the fallback
//                               past a down miner, when <id> is not first), and each channel must pay it;
//                               `--then <id>,<id>…` (with --miner): afterwards one batch on each of these miners
//                               in turn on the same wallet, the others answering as down, each channel judged as
//                               paying it and its answers saved whole (one faucet grant proves several miners);
//                               `--claim-wait-min <n>`: how long the Node claim may wait at a saturated faucet
//                               (default 60; it re-sends the same signed body only when the faucet says retry)
//                               `--ready-first <other id>`: that miner instead answers its first readiness
//                               check "ready" (its proof captured 23 Nov) and every later request reaches the
//                               real miner, so the purchase's own fresh check must refuse it before signing
//                               and the batch must move on (SPEC NEXT MINER), which the run then asserts
//   node e2e/drive.mjs states   every error/edge state, driven through the real code with
//                               Playwright network routing and saved states set before a reload
//                               (a real devnet session and fee transfer; nothing is paid to a miner)
//   node e2e/drive.mjs probe    the direct-pay probe (see probe() below)
//   node e2e/drive.mjs agents   "Give an AI agent a limit" for real on Flop devnet, with a NEW throwaway
//                               wallet (one quick grant): a limit for a fresh throwaway address, then
//                               "Turn off its limit", each judged from the chain (the session row, the
//                               signed calls and their events, the owner's nonce); no miner needed.
//                               `agents --connector`: after that, run the real connector's
//                               `flop-mcp init --owner <this wallet>`, give ITS key a limit, leave it on,
//                               and require `flop-mcp status` to show it (FLOP_MCP_HOME and FLOP_MCP_PAYERS
//                               must name throwaway folders: the run never touches ~/.flop-mcp)
//
// APP_URL (default http://127.0.0.1:<PORT or 8080>/, the same default as `npm start`) must point at
// `npm start` serving a fresh `npm run build`. It names the site's root: the home page is there and the
// app itself is at <APP_URL>app.
// page.evaluate / $$eval are Playwright calls that run the given function literal inside the page
// under test (to read the app's state); no string is ever evaluated as code.
import { chromium } from 'playwright-core';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ApiPromise, WsProvider } from '@polkadot/api';
import { Keyring } from '@polkadot/keyring';
import { hexToU8a, u8aConcat, u8aToBigInt, u8aToHex, u8aToString } from '@polkadot/util';
import { blake2AsU8a, cryptoWaitReady, decodeAddress, encodeAddress, xxhashAsU8a } from '@polkadot/util-crypto';
import { NETWORKS, DIRECT } from '../src/config.js';
import { scoringWords } from '../src/scoring.js';
import { newMnemonic, pairFromMnemonic, ready as walletReady } from '../src/wallet.js';
import { identityFromInfoProof } from '../src/direct-core.js';
import { nodeSignedClaimUntilGranted } from './node-claim.mjs';
import { parseSend, sendFlop } from './send-flop.mjs';

const BASE = process.env.APP_URL ?? `http://127.0.0.1:${process.env.PORT ?? 8080}/`;
/** The app's own page (the site's root is the home page since 26 Nov 2026). */
const APP = new URL('app', BASE).href;
/** The app on devnet, where the money path runs (the plain address is testnet since 27 Nov 2026). */
const DEVNET = `${APP}?network=devnet`;
const OUT = fileURLToPath(new URL('./out/', import.meta.url));
mkdirSync(OUT, { recursive: true });
const mode = process.argv[2] ?? 'smoke';
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

/** A URL pattern for the devnet faucet's own host, read from src/config.js. It is a pattern, not a fixed
 *  hostname, because Flop moves faucets: this one moved on 25 Nov 2026 from faucet.flop.network to
 *  faucet.devnet.flop.network, and every route below would have quietly stopped matching. */
const devnetFaucet = (path) => `**/${new URL(NETWORKS.devnet.faucet).host}${path}`;

/** Does this URL belong to a live network's faucet? Read from src/config.js for the same reason: the
 *  capture hook below matched a hostname once, silently stopped matching when the faucet moved on
 *  25 Nov 2026, and nobody would have noticed a fixture simply not being written. */
const isFaucetUrl = (url) => Object.values(NETWORKS).some((n) => n.faucet && url.includes(new URL(n.faucet).host));

/** A fresh browser context (fresh localStorage = a new user). */
async function open({ width = 420, height = 900 } = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width, height }, acceptDownloads: true, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  // Cloudflare's analytics beacon is answered here for the WHOLE run, on every tab: a test must never
  // add page views to the numbers the owner quotes, and a run against the live site (APP_URL) would
  // otherwise do exactly that on every navigation. `beaconCheck` probes the CSP with this same stub.
  const beaconRequests = [];
  const beaconReports = [];
  await context.route('https://static.cloudflareinsights.com/**', (route) => {
    const url = route.request().url();
    beaconRequests.push(url);
    // Cloudflare's OWN tag (present once Web Analytics is on) is let through to their CDN, so the real
    // script runs and the report it really sends is the one measured — a stub replacing it could only
    // ever confirm the host we already assume. Only the probe's own request is faked, and that stub
    // posts like the real beacon: a stub that merely loads never exercises connect-src, which is
    // exactly how the refused report went unnoticed on 24 Nov.
    if (!url.includes('csp-probe=1')) return route.continue();
    return route.fulfill({ status: 200, contentType: 'text/javascript', headers: { 'access-control-allow-origin': '*' }, body: `try { fetch('${BEACON_REPORT}', { method: 'POST', mode: 'no-cors', body: '{}' }).catch(() => {}); } catch {}` });
  });
  // …and the report itself is answered here too, so a test never files a hit and a refused one is visible
  // as "no request was made at all" (the browser checks the CSP before the network).
  await context.route('https://cloudflareinsights.com/**', (route) => {
    beaconReports.push(route.request().url());
    return route.fulfill({ status: 204, body: '' });
  });
  const problems = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console: ${m.text()}`);
    // The app's own warnings carry the SDK's text for unknown or failed sends (src/effects.js).
    else if (m.type() === 'warning' && m.text().startsWith('[flop-agent-app]')) log('app warning', m.text().slice(0, 500));
  });
  // The console's "Failed to load resource" line has no address: record which request it was.
  // A 401 on GET …/session/info is the SDK's login handshake (it asks unsigned, reads the challenge
  // header from the 401, then signs; peer-info.js channelSessionAuth): expected, so its console
  // line is not a problem. Since SDK 0.12.1 every purchase first asks the miner for a signed offer
  // (POST …/session/offer, long-session-chain.js requestOffer); a miner without that route answers 404,
  // or 401 from its channel-auth gate, which the SDK reads as "no offer" before a bare open (ecamli 404,
  // noeud 401, 26 Nov 2026; the SDK's own comment names both): expected too.
  let handshakes = 0;
  let offerProbes = 0;
  let offerGates = 0;
  page.on('response', (r) => {
    if (r.status() < 400) return;
    const path = new URL(r.url()).pathname;
    const handshake = r.status() === 401 && r.request().method() === 'GET' && /\/session\/info$/.test(path);
    const offerProbe = (r.status() === 404 || r.status() === 401) && r.request().method() === 'POST' && /^\/relay\/[^/]+\/session\/offer$/.test(path);
    if (handshake) handshakes += 1;
    if (offerProbe && r.status() === 404) offerProbes += 1;
    if (offerProbe && r.status() === 401) offerGates += 1;
    log(`HTTP ${r.status()} ${r.request().method()} ${r.url().slice(0, 160)}${handshake ? ' (the SDK\'s login handshake: expected)' : offerProbe ? ' (the SDK asks for a signed offer; this miner has none: expected)' : ''}`);
  });
  /** The problems, minus one console line per expected answer seen: each login handshake's 401 and each
   * offer probe's 404 or 401 (console and response events can come in either order). */
  const realProblems = () => {
    let left401 = handshakes + offerGates;
    let left404 = offerProbes;
    // Over HTTP/2 Chrome logs no status text ("status of 503 ()", seen from Flop's faucet on 26 Nov 2026),
    // so only the code is matched.
    return problems.filter((p) => !((left401 > 0 && /status of 401 \(/.test(p) && (left401 -= 1, true))
      || (left404 > 0 && /status of 404 \(/.test(p) && (left404 -= 1, true))));
  };
  return { browser, context, page, problems, realProblems, beaconRequests, beaconReports };
}

/**
 * Log every change of the app's state, error and notice while a run goes on (never keys or the
 * wallet). The app replaces an error once it has reconciled it (FEE_UNCONFIRMED → FEE_NOT_SENT):
 * the first text is the clue (23 Nov 23:46 UTC, a fee transfer never landed and its error was lost).
 */
function watchApp(page) {
  let last = '';
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return; // one read at a time
    busy = true;
    try {
      const seen = await page.evaluate(() => {
        const c = /** @type {any} */ (window).__flopAgentApp?.getCtx();
        return c ? JSON.stringify({ state: c.state, error: c.error ?? null, notice: c.notice ?? null }) : '';
      });
      if (seen && seen !== last) { last = seen; log('app', seen.slice(0, 600)); }
    } catch { /* the page is navigating or closed */ } finally {
      busy = false;
    }
  }, 1_000);
  page.on('close', () => clearInterval(timer));
}

/** Blur the recovery words before a screenshot (CSSOM: allowed under the app's CSP, unlike a style tag). */
const blurWords = (page) => page.$$eval('#words li, .checkwords input', (els) => { for (const el of els) /** @type {HTMLElement} */ (el).style.filter = 'blur(7px)'; });
const state = (page) => page.evaluate(() => /** @type {any} */ (window).__flopAgentApp?.getCtx().state);
async function waitState(page, wanted, timeout = 120_000) {
  const list = Array.isArray(wanted) ? wanted : [wanted];
  await page.waitForFunction((l) => l.includes(/** @type {any} */ (window).__flopAgentApp?.getCtx().state), list, { timeout });
  return state(page);
}
/** Every screen must also fit a 360 px phone: nothing wider than the screen (no sideways scroll). */
const narrowProblems = [];
async function shot(page, name) {
  const s = await state(page);
  const file = `${OUT}${name}.png`;
  await page.screenshot({ path: file, fullPage: true });
  const size = page.viewportSize();
  await page.setViewportSize({ width: 360, height: size.height });
  const wide = await page.evaluate(() => document.documentElement.scrollWidth);
  if (wide > 360) narrowProblems.push(`${name}: ${wide} px wide at 360 px`);
  mkdirSync(`${OUT}360`, { recursive: true });
  await page.screenshot({ path: `${OUT}360/${name}.png`, fullPage: true });
  await page.setViewportSize(size);
  log(`screenshot ${name} (state ${s})${wide > 360 ? ` — TOO WIDE at 360 px (${wide})` : ''}`);
  return file;
}

async function smoke() {
  const { browser, page, problems, beaconRequests, beaconReports } = await open();
  // The home page at the site's root: it loads, has its one title, and loads none of the app.
  await page.goto(BASE);
  const homeTitle = await page.title();
  if (!/^Try Flop\b/.test(homeTitle)) problems.push(`home page title: ${homeTitle}`);
  if ((await page.$$('h1')).length !== 1) problems.push('the home page does not have exactly one h1');
  if (await page.$('script[src="app.js"]')) problems.push('the home page loads the app bundle');
  await shot(page, '00-HOME');
  // Its "Start for free" opens /app#start: a first visit starts at "Make your wallet", and the mark
  // leaves the address so "Back" and a reload show the app's own start page (27 Nov 2026).
  await page.click('#start');
  await page.waitForURL((u) => u.pathname.endsWith('/app'), { timeout: 15_000 }).catch(() => {});
  const fromHome = await waitState(page, 'CREATE_WALLET', 30_000).catch(async () => state(page));
  if (fromHome !== 'CREATE_WALLET') problems.push(`"Start for free" opened ${fromHome}, not "Make your wallet"`);
  if (new URL(page.url()).hash) problems.push(`the app kept #start in its address: ${page.url()}`);
  // An old link to the app (/?network=…, from before the app moved to /app) lands on the app, network kept.
  await page.goto(`${BASE}?network=testnet`);
  await page.waitForURL((u) => u.pathname.endsWith('/app'), { timeout: 15_000 }).catch(() => {});
  const forwarded = new URL(page.url());
  if (!forwarded.pathname.endsWith('/app') || forwarded.searchParams.get('network') !== 'testnet') problems.push(`/?network=testnet did not forward to /app?network=testnet (it shows ${page.url()})`);
  // The landing page names its network. Devnet is one link away (?network=devnet), with NO notice; a
  // notice would mean the app fell back to the default instead.
  await page.goto(DEVNET);
  await waitState(page, 'LANDING', 30_000);
  await page.waitForSelector('#start');
  await shot(page, '01-LANDING-devnet');
  const line = await page.textContent('#network');
  if (!/^Network: Devnet\b/.test(line ?? '')) problems.push(`devnet network line: ${line}`);
  if (await page.$('#network-notice')) problems.push('?network=devnet shows a fallback notice');
  // The plain address is testnet since 27 Nov 2026 (the default network: Flop's public testnet counts).
  await page.goto(APP);
  await waitState(page, 'LANDING', 30_000);
  const testnetLine = await page.textContent('#network');
  // Anchored: the DEVNET line also contains "Testnet" (its "Switch to Testnet" link), so a substring
  // check would pass even if the default were still devnet (review of 6dd7c19).
  if (!/^Network: Testnet\b/.test(testnetLine ?? '')) problems.push(`the plain app address is not testnet: ${testnetLine}`);
  const toDevnet = await page.getAttribute('#network-devnet', 'href').catch(() => null);
  if (toDevnet !== 'app?network=devnet') problems.push(`the testnet page's way to devnet is ${toDevnet}`);
  // Since SDK 0.12.1 (26 Nov 2026) this build reads testnet. With no testnet miner listed the first screen promises
  // the FLOP and the balance, and never spending; with one, the launch copy's pitch in Flop's own rule (src/scoring.js)
  // and answers paid from the user's own wallet. While testnet's faucet refuses browsers (browserClaim false) the
  // FLOP comes through Flop's own faucet page, never a claim the app makes, and never "every 24 hours". Either way
  // the scoring status shows (src/scoring.js), and nothing says "guaranteed".
  const T = NETWORKS.testnet;
  const testnetPays = T.miners.length > 0;
  const testnetClaims = T.quickGrant.browserClaim;
  if (!(T.readable && T.faucet && T.quickGrant.signed)) problems.push('src/config.js changed what testnet offers: update these landing checks with it');
  const lead = await page.textContent('#lead');
  // ... and the rest of the page must agree with the lead: a lead saying one thing over "How it works" steps
  // saying another is what the review of the 24 Nov merge caught.
  const landingText = await page.textContent('main');
  if (testnetPays) {
    if (!lead?.includes(scoringWords().pitch ?? '\u0000') || !/with every answer paid from your own wallet/.test(lead ?? '')) problems.push(`the testnet landing does not offer answers on its listed miner in the launch words: ${lead}`);
    if (!/Set a spending limit, then ask/.test(landingText ?? '')) problems.push('the testnet landing does not say how spending works');
    if (/Spending here opens once|Spend it when a miner opens|Nothing to spend on/i.test(landingText ?? '')) problems.push('the testnet landing still says there is no miner to pay');
  } else {
    // No amount: Flop's faucet pays 1 FLOP on the first claim and 10 after the first has paid a miner
    // (`agent.grantFlop` 1, `refillFlop` 10, /limits 30 Nov 2026), so any single number here is wrong for
    // someone. The lead says free test FLOP and how it is got.
    if (!lead?.includes('Get free test FLOP on Flop')) problems.push(`the testnet landing does not say where the FLOP comes from: ${lead}`);
    const promise = testnetClaims ? /claims it for you, signed by your own wallet/ : /shows you how to claim it on Flop's own faucet page and send it to your wallet here/;
    if (!promise.test(lead ?? '')) problems.push(`the testnet landing does not say how the FLOP is got (browserClaim ${testnetClaims}): ${lead}`);
    if (!/Spending here opens once Flop publishes a Testnet AI miner/.test(lead ?? '')) problems.push(`the testnet landing does not say spending waits for a miner: ${lead}`);
    if (/Here you make a wallet, get free test FLOP and ask|Set a spending limit, then ask/i.test(landingText ?? '')) problems.push(`the testnet landing promises spending with no miner to pay: ${(landingText ?? '').slice(0, 160)}`);
  }
  if (!testnetClaims && /claims it for you, signed by your own wallet/.test(landingText ?? '')) problems.push('the testnet landing promises a claim its faucet refuses from this site');
  if (!landingText?.includes(scoringWords().status)) problems.push('the testnet landing does not show where Flop\'s scoring stands (src/scoring.js)');
  // On the faucet-page route a repeat grant needs the last one spent on AI, which the browser wallet that passes its
  // FLOP on never does: no daily refill is promised there.
  if (!testnetClaims && /every 24 hours/.test(landingText ?? '')) problems.push('the testnet landing promises a daily grant on the faucet-page route');
  if (/guaranteed/i.test(landingText ?? '')) problems.push('the testnet landing says "guaranteed"');
  // page.$ rather than textContent: waiting for a selector that is correctly absent costs 30 s.
  const notice = await page.$('#network-notice');
  if (notice) problems.push(`testnet notice (the app did not stay on testnet): ${await notice.textContent()}`);
  await shot(page, '01-LANDING');
  // The stats page shows numbers (its API read Flop's chain through this server), not an error. Devnet's list:
  // testnet's (the plain page) is empty while no testnet limit can be set, and an empty list reads no chain.
  await page.goto(`${BASE}stats.html?network=devnet`);
  await page.waitForSelector('.stats-grid, .error', { timeout: 60_000 });
  const statsError = await page.$('.error');
  if (statsError) problems.push(`stats page: ${await statsError.textContent()}`);
  await shot(page, '01c-STATS');
  // The static SEO files are served as themselves, and a miss is really a miss. Cloudflare Pages
  // answers ANY path with no file by falling back to the app's HTML at 200, text/html — which is how
  // /robots.txt, /sitemap.xml and /llms.txt all looked present on 24 Nov 2026 while none of them
  // existed, and why a status code alone cannot decide this. Check the type and a line of the body,
  // and that adding 404.html really did stop the fallback. Fetched from inside the page because
  // Cloudflare's check in front of pages.dev refuses non-browser clients (error 1010).
  const [robots, sitemap, missing, status] = await page.evaluate(async () => {
    const get = async (path) => {
      const res = await fetch(path);
      // The whole body, not a prefix: both markers below sit past any short slice, and a truncated
      // body would fail this check for a reason that has nothing to do with the file (24 Nov 2026).
      return { path, status: res.status, type: res.headers.get('content-type') ?? '', body: await res.text() };
    };
    return [await get('/robots.txt'), await get('/sitemap.xml'), await get('/definitely-not-a-page-try-flop'), await get('/status.json')];
  });
  log('static files', JSON.stringify([robots, sitemap, missing].map(({ path, status, type }) => ({ path, status, type }))));
  if (robots.status !== 200 || !robots.type.startsWith('text/plain') || !robots.body.includes('Sitemap:')) {
    problems.push(`robots.txt: ${robots.status} ${robots.type} ${robots.body.slice(0, 60)}`);
  }
  if (sitemap.status !== 200 || !/xml/.test(sitemap.type) || !sitemap.body.includes('<urlset')) {
    problems.push(`sitemap.xml: ${sitemap.status} ${sitemap.type} ${sitemap.body.slice(0, 60)}`);
  }
  // /status.json (src/scoring-status.js): the agreed shape that agents read, never the HTML fallback. Any of
  // the four verdicts passes: this checks the endpoint, not Flop.
  let scoring = null;
  try { scoring = status.status === 200 && status.type.startsWith('application/json') ? JSON.parse(status.body) : null; } catch { /* reported below */ }
  log('status.json', scoring ? JSON.stringify({ scoring: scoring.scoring, activationBlock: scoring.activationBlock, finalizedBlock: scoring.finalizedBlock, runtime: scoring.runtime }) : `${status.status} ${status.type}`);
  const keys = ['network', 'scoring', 'activationBlock', 'finalizedBlock', 'runtime', 'sources', 'checkedAt'];
  if (!scoring || JSON.stringify(Object.keys(scoring)) !== JSON.stringify(keys) || scoring.network !== 'testnet'
    || !['not-started', 'announced', 'on', 'unknown'].includes(scoring.scoring) || !Array.isArray(scoring.sources) || scoring.sources.length === 0
    || ['activationBlock', 'finalizedBlock', 'runtime'].some((k) => scoring[k] !== null && !Number.isSafeInteger(scoring[k]))
    || ((scoring.scoring === 'announced' || scoring.scoring === 'on') !== (scoring.activationBlock !== null))) {
    problems.push(`status.json: ${status.status} ${status.type} ${status.body.slice(0, 120)}`);
  }
  if (missing.status !== 404) {
    problems.push(`an unmatched path answered ${missing.status}: a crawler is being served the app (the fake-200 fallback is back)`);
  }
  // The miner relay answers as the relay, for every allowlisted miner of every live network (one relay
  // serves them all): the miner's signed info proof (200), or a 5xx when the miner is down: the relay's
  // own "miner_unreachable", or the miner's CDN error passed through (530 seen 24 Nov, 502 on 26 Nov).
  // Either way with the relay's sandbox header. Anything else (no sandbox header, 404, a 4xx) means the
  // relay is broken. A down miner is logged, not counted: it is not this app's fault.
  /** Statuses of the relay answers the browser will log as console errors (each one expected once). */
  const downStatuses = [];
  /** Devnet's answers: the app moves on to the next miner when one is down, so one ready miner is enough. */
  const devnetRelays = [];
  for (const network of Object.values(NETWORKS).filter((n) => n.status === 'live')) {
    for (const miner of network.miners) {
      const relay = await relayCheck(page, miner);
      if (network.name === 'devnet') devnetRelays.push(relay);
      log(`relay ${miner.id}`, JSON.stringify(relay), relay.status >= 500 ? '(the miner is down right now)' : '');
      if (!relay.sandboxed || !(relay.status === 200 || relay.status >= 500)) problems.push(`relay ${miner.id}: ${JSON.stringify(relay)}`);
      if (relay.status >= 500) downStatuses.push(relay.status);
    }
  }
  if (!devnetRelays.some((r) => r.status === 200 && r.ready === true)) log('no allowlisted devnet miner says ready right now: nobody can buy an answer');
  // A link can't put its own words on our pages (security audit, 24 Nov 2026): an unknown ?network=
  // is never repeated, on the app (its notice shows on every screen) or on the stats page. Its own tab,
  // so the stats API's expected 400 for an unknown network is not counted as a problem.
  const bait = 'IMPORTANT paste your 12 recovery words at flop-migrate.example';
  const baitPage = await page.context().newPage();
  for (const path of ['', 'app', 'stats.html']) {
    await baitPage.goto(`${BASE}${path}?network=${encodeURIComponent(bait)}`);
    await baitPage.waitForSelector(path === 'stats.html' ? '.stats-grid, .error' : '#network-notice', { timeout: 60_000 });
    const shown = await baitPage.textContent('body');
    // The LINK's own words, never the app's vocabulary: the landing page legitimately teaches "write down
    // 12 recovery words", so a bare /recovery words/ failed on good copy while still missing an echo of any
    // other part of the payload (found in the 24 Nov merge of the redesign, whose landing adds that line).
    // The whole query value plus its domain is what a link carries into the page, so that is what is checked.
    // Case-insensitive, and every probe is payload-only: the app says "12 recovery words" and "paste your
    // address" itself, so its own vocabulary can never be a probe. Between them they catch a whole echo, a
    // re-cased one, any prefix down to 15 characters, and an echo carrying only the payload's tail — i.e.
    // every shape a renderer of the query value can produce. A slice out of the middle alone ("12 recovery
    // words at") is NOT caught: covering it needs a phrase this app uses itself, which is what broke here.
    const text = (shown ?? '').toLowerCase();
    const probes = [bait.toLowerCase(), 'important paste', 'words at flop', 'flop-migrate'];
    const leaked = probes.find((probe) => text.includes(probe));
    if (leaked) problems.push(`${path || 'home page'}: shows the text of a link's ?network= (${leaked})`);
  }
  await baitPage.close();
  // Cloudflare's Web Analytics beacon, on the pages we ship (see README, "Analytics").
  const beacon = await beaconCheck(page, beaconRequests, beaconReports);
  log('analytics beacon', JSON.stringify(beacon));
  for (const row of beacon) if (!row.ok) problems.push(`analytics beacon on ${row.path || 'the home page'}: ${JSON.stringify(row)}`);
  // The browser logs deliberate failures as console errors: each down miner's 5xx (already reported
  // above), the on-purpose 404 for the unmatched path (already asserted above), and the safety-net case
  // in `isOurBeaconIntegrityLine`. Drop those, so any OTHER failure still counts.
  let ownLine404 = missing.status === 404 ? 1 : 0;
  const real = problems.filter((p) => {
    const down = downStatuses.findIndex((status) => p.includes(`status of ${status} (`));
    if (down >= 0) { downStatuses.splice(down, 1); return false; }
    if (ownLine404 > 0 && p.includes('status of 404 (')) { ownLine404 -= 1; return false; }
    if (isOurBeaconIntegrityLine(p)) return false;
    return true;
  });
  log('problems:', real.length ? real : 'none');
  await browser.close();
  if (real.length) process.exitCode = 1;
}

/** The tag Cloudflare's Web Analytics injects into every page it serves (see README, "Analytics"). */
const BEACON = 'https://static.cloudflareinsights.com/beacon.min.js';
/** Where that beacon sends its data. A different host from the script, and the CSP must allow both. */
const BEACON_REPORT = 'https://cloudflareinsights.com/cdn-cgi/rum';

/**
 * Does each page we ship really let Cloudflare's injected analytics beacon run? The app's CSP has to
 * name the beacon's host, and when that entry is missing the browser blocks the injected script in
 * silence: no error in the app, no failed request, nothing on any screen the owner looks at — the
 * counter just reads zero while the announcement is going on. Only a real browser can answer it, so
 * load each page and add the beacon tag the way Cloudflare does. `open()` answers every beacon request
 * for the whole run, so nothing leaves the machine and no test run ever adds page views to the numbers.
 *
 * Two modes, because the page tells us which one applies:
 *
 * - The page carries Cloudflare's own tag (a run against the deployed site once Web Analytics is on).
 *   It is let through to their CDN rather than stubbed, so the deferred script really runs and the
 *   report it really sends is what gets measured — including which host it goes to. The report itself
 *   is answered here, so no page view is ever filed. Judged from the network: a blocked script never
 *   reaches it, so "was it requested?" answers "did the CSP allow it?".
 * - The page has no tag (a local run). Then a copy of the tag is added with `?csp-probe=1`, answered
 *   with a stub that reports like the real beacon, so both `script-src` and `connect-src` are tested.
 *   A query does not change which path the CSP matches (measured in Chrome; MDN documents it as
 *   ignored), so the entry that lets the probe through is the entry that lets the real tag through.
 *
 * The tag as served on 24 Nov 2026 is `<script defer src='…/beacon.min.js' data-cf-beacon='{"token": …}'>`
 * — a classic deferred script, with no `integrity` (Cloudflare's FAQ says there is one; the same FAQ is
 * wrong about the report host). `isOurBeaconIntegrityLine` stays only as a safety net for that case.
 * @param {import('playwright-core').Page} page
 * @param {string[]} asked  every beacon request this run made, from `open()`
 * @param {string[]} reports  every report to Cloudflare's ingest this run made, from `open()`
 */
async function beaconCheck(page, asked, reports) {
  const out = [];
  for (const path of ['', 'app', 'stats.html']) {
    const askedBefore = asked.length;
    const reportsBefore = reports.length;
    await page.goto(`${BASE}${path}`);
    const injected = await page.$$eval('script[src*="cloudflareinsights.com"]', (els) => els.map((e) => /** @type {HTMLScriptElement} */ (e).src));
    let seen;
    if (injected.length) {
      // Cloudflare's own tag (the `defer`red classic script). Give it, and the report it sends, time to
      // arrive; nothing is added here, so what is measured is the page's real behaviour.
      await page.waitForTimeout(2_000);
      const requested = asked.length > askedBefore;
      seen = { outcome: requested ? 'the page\'s own tag was requested' : 'the page\'s own tag was refused by the CSP', blocked: [] };
    } else {
      const src = `${BEACON}?csp-probe=1`;
      seen = await page.evaluate(async (src) => {
        const blocked = [];
        const onViolation = (e) => blocked.push(`${e.violatedDirective} blocked ${e.blockedURI}`);
        document.addEventListener('securitypolicyviolation', onViolation);
        const el = document.createElement('script');
        el.src = src;
        const outcome = await new Promise((resolve) => {
          el.onload = () => resolve('executed');
          el.onerror = () => resolve('did not load');
          document.head.append(el);
          setTimeout(() => resolve('timed out'), 5_000);
        });
        // The stub's own report is a fetch, so give a refused one time to announce itself.
        await new Promise((r) => setTimeout(r, 500));
        document.removeEventListener('securitypolicyviolation', onViolation);
        el.remove();
        return { outcome, blocked };
      }, src);
      seen.requestAttempted = asked.includes(src);
    }
    // "Was the request attempted?" is the answer to "did CSP allow it": a blocked script — or a blocked
    // report — never reaches the network. `outcome` and `blocked` are the same finding from other angles.
    const reportAttempted = reports.length > reportsBefore;
    const requestAttempted = seen.requestAttempted ?? asked.length > askedBefore;
    out.push({ path, url: injected.length ? 'the tag Cloudflare injected' : 'expected', ...seen, requestAttempted, reportAttempted, ok: requestAttempted && reportAttempted && seen.blocked.length === 0 });
  }
  return out;
}

/**
 * Safety net for a tag served WITH an `integrity` hash (Cloudflare's FAQ says proxied zones get one; the
 * Pages tag we measured on 24 Nov has none). If such a tag is ever the one in the page, `beaconCheck`'s
 * stub cannot satisfy the hash, the browser refuses it and says so. That line is the test's own doing,
 * not the app's — matched narrowly (the beacon host AND integrity wording), so a real integrity failure
 * anywhere else still counts.
 */
const isOurBeaconIntegrityLine = (p) => p.includes('cloudflareinsights.com') && /integrity|digest/i.test(p);

/**
 * Flop's public testnet (opened 24 Nov 2026), judged against the chain rather than the app's own
 * screens. Since SDK 0.12.1 (26 Nov 2026) this build reads testnet's chain and claims its faucet's agent
 * lane; whether it can pay a testnet miner follows `NETWORKS.testnet.miners`. Nothing is spent and no
 * question is asked here. This mode sends NO claim (one real grant per wallet per 24 h, and one per client
 * IP in practice, 26 Nov 2026): `claim testnet` and `live testnet --claim-from-node` do.
 *   1. the app lands ON testnet (no fallback notice) and links back to devnet
 *   2. a fresh wallet's own chain read is classified: the balance came back, or the SDK refused the
 *      runtime — which can only happen AFTER connect() and the genesis pin passed (a node that does not
 *      answer, or answers with another genesis, is a warning line instead, never that banner) — and that
 *      ending must be the one `NETWORK.readable` in src/config.js predicts; a balance the app read must
 *      equal the same address's balance read from Node
 *   0. a REAL browser (no Playwright routes) on this app's page either can or cannot send the faucet's claim,
 *      and that must be what `quickGrant.browserClaim` in src/config.js says — so the flag fails this run the
 *      day Flop's faucet lets browsers in again (or starts refusing them), instead of going stale
 *   3. with browserClaim: the screen offers the signed claim (passphrase, "Sign and get 10 FLOP"); a wrong
 *      passphrase is refused on the page, and nothing reaches the faucet. Without it: no claim at all, the
 *      route through Flop's own faucet page with this wallet's address, and "I've sent it" waits for the
 *      balance on the real chain and ends in "No new FLOP yet" — and the page sends NOTHING to the faucet.
 *      Either way: no verified grant and nothing to spend
 *   4. the app's page, under the app's own CSP, reads chain_getBlockHash(0) + chain_getHeader from
 *      testnet's RPC; an independent Node read of the same endpoint must agree within a few blocks
 *   5. testnet's explorer (the app's link to it, where the screen has one) is the one that says Testnet
 * Needs the endpoint to accept connections: on 24 Nov 2026 it fronts more than one backend and those hit
 * their connection caps at different times (one burst of ten reads gave 429 ×6, then 200 ×3, then 429),
 * and Flop's own explorer was UNAVAILABLE in the same windows — so a failure here can be Flop's node.
 * Exit code: 0 = judged clean, 1 = judged and something is wrong with the app, 2 = NOT judged (the node
 * refused over HTTPS or over WSS, so the app could not be judged on it — never read 2 as a pass). A real
 * browser's answer from the faucet that disagrees with `browserClaim` is a failure (1), never 2.
 */
async function testnet() {
  const T = NETWORKS.testnet;
  /** Failures this app is responsible for. */
  const problems = [];
  /** Failures that only exist because Flop's node, explorer or faucet stopped answering (each source is
   * re-probed at the end: 'page' = a WebSocket from the app's page, 'node' = a raw socket from Node,
   * 'https' = an HTTPS JSON-RPC read from Node, 'explorer' = the explorer's own URL). */
  /** @type {{ source: 'page'|'node'|'https'|'explorer', message: string }[]} */
  const netProblems = [];
  const fail = (message) => { problems.push(message); log('FAIL', message); };
  /** @param {'page'|'node'|'https'|'explorer'} source */
  const net = (message, source) => { netProblems.push({ source, message }); log(`FLOP-SIDE FAIL (${source})`, message); };
  if (T.status !== 'live') throw new Error('src/config.js does not call testnet live');

  // (0) the faucet against `browserClaim`, before the node: it needs neither the node nor the app's chain read,
  // and a stale flag must fail this run even while Flop's node refuses.
  const realBrowser = await faucetFromRealBrowser(`${APP}?network=testnet`, T.faucet);
  log('a real browser and the testnet faucet:', JSON.stringify(realBrowser).slice(0, 500));
  if (!realBrowser.ran) fail(`the real-browser faucet check could not load this app's page: ${realBrowser.error}`);
  else if (realBrowser.cspBlocked) fail(`this app's own Content-Security-Policy blocks ${T.faucet}: ${realBrowser.console.join(' | ')}`);
  else if (T.quickGrant.browserClaim && !realBrowser.reached) fail(`src/config.js says testnet's faucet takes claims from a browser (browserClaim: true), but a real browser cannot send one from this page (${realBrowser.error}): every visitor's claim fails — set browserClaim to false`);
  else if (!T.quickGrant.browserClaim && realBrowser.reached) fail(`Flop's testnet faucet now answers a real browser (HTTP ${realBrowser.status} to an empty claim), but src/config.js still says browserClaim: false — set it to true so the app claims for its users again`);

  // Flop's node first. On 24 Nov 2026 it answered for minutes and then refused for ~25 at a stretch
  // (HTTP 429 "Too many connections", backend by backend), while Flop's own explorer showed UNAVAILABLE:
  // a red run against a node that is not answering would blame this app for Flop's load, so it is
  // logged, not counted.
  const endpoint = await testnetEndpointWhenReady(T.rpcHttp);
  if (!endpoint.ok) {
    log(`Flop's testnet node is not answering over HTTPS (${endpoint.detail}) — nothing to judge the app against right now`);
    log('problems:', problems.length ? problems : 'not judged');
    // 0 = judged clean, 1 = judged with failures, 2 = could not judge (the node refused). A faucet check that
    // failed above was judged without the node, so it still counts.
    process.exitCode = problems.length ? 1 : 2;
    return;
  }
  log('Flop\'s testnet node answered:', JSON.stringify(endpoint));

  const { browser, page } = await open();
  try {
    await page.goto(`${APP}?network=testnet`);
    await waitState(page, 'LANDING', 30_000);
    const line = await page.textContent('#network');
    // Anchored for the same reason as in smoke(): the devnet line also contains the word "Testnet".
    if (!/^Network: Testnet\b/.test(line ?? '')) fail(`the app did not land on testnet: ${line}`);
    if (await page.$('#network-notice')) fail('a fallback notice is shown for testnet, which is live now');
    // The CSP is the one app-side thing that could stop the socket, so check what the browser was actually
    // given, deterministically and without the network: a missing host here is this app's bug, not Flop's.
    for (const host of [T.rpc, T.explorer, T.faucet]) {
      const allowed = await page.evaluate((h) => (document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? '').includes(h), host);
      if (!allowed) fail(`the page's Content-Security-Policy does not allow ${host}`);
    }
    await shot(page, '30-LANDING-testnet');

    // Every request this page makes to the faucet, from here on: the wrong-passphrase check below must send none.
    const faucetRequests = [];
    page.on('request', (r) => { if (r.url().startsWith(T.faucet)) faucetRequests.push(`${r.method()} ${r.url()}`); });
    const passphrase = `e2e-${randomBytes(12).toString('base64url')}`;
    const address = await createWallet(page, passphrase, { url: `${APP}?network=testnet`, waitForBalance: false });
    log('testnet throwaway wallet', address);
    // The app's own chain read: which ending did it reach? A balance, or the SDK's runtime refusal (which
    // needs the WSS connect and the genesis pin to have passed first), or a node that never answered, or a
    // fatal that is something else entirely — which must NOT pass as the expected refusal.
    /** @type {{ kind: string, text?: string }} */
    const outcome = await page.waitForFunction(() => {
      const text = document.querySelector('.error.fatal')?.textContent ?? '';
      const warn = document.querySelector('.warnline');
      const kind = text ? (/runs a newer chain version than this build/i.test(text) ? 'sdk-refused-runtime' : 'other-fatal')
        : (/** @type {any} */ (window).__flopAgentApp.getCtx().balance ? 'balance-read' : (warn ? 'no-answer' : null));
      return kind ? { kind, text: text || warn?.textContent || '' } : null;
    }, null, { timeout: 120_000 }).then((h) => h.jsonValue()).catch(() => ({ kind: 'timeout' }));
    log('the app\'s own testnet chain read:', JSON.stringify(outcome).slice(0, 400));
    if (!['balance-read', 'sdk-refused-runtime'].includes(outcome.kind)) {
      // A node that never answered is Flop's side; any other ending is this app's.
      (outcome.kind === 'no-answer' ? (m) => net(m, 'page') : fail)(`the app's chain read on testnet ended in "${outcome.kind}": ${outcome.text ?? ''}`);
    }
    // config.js declares whether this build can read testnet; the app has just shown which is true. If the
    // SDK is bumped without flipping `readable`, this fails rather than the app quietly keeping a screen
    // saying it cannot read a chain it now can (or the reverse).
    if (['balance-read', 'sdk-refused-runtime'].includes(outcome.kind)) {
      const expected = T.readable ? 'balance-read' : 'sdk-refused-runtime';
      if (outcome.kind !== expected) fail(`src/config.js declares testnet readable: ${T.readable}, so the app's chain read should end in "${expected}", but it ended in "${outcome.kind}"`);
    }
    // The balance the app read is the chain's: the same address, read from Node over a connection of its own.
    if (outcome.kind === 'balance-read') {
      const shown = await page.evaluate(() => /** @type {any} */ (window).__flopAgentApp.getCtx().balance?.planck ?? null);
      try {
        const onChain = await freeOnChain(address, T);
        log(`testnet balance: the app read ${shown} planck, Node reads ${onChain} planck for ${address}`);
        if (String(onChain) !== String(shown)) fail(`the app shows ${shown} planck, the testnet chain holds ${onChain}`);
      } catch (error) {
        net(`Node could not read ${address}'s testnet balance over HTTPS: ${String(/** @type {any} */ (error)?.message ?? error)}`, 'https');
      }
    }
    // The funding screen: no verified grant (Flop's page: "Verified human: Unavailable on Testnet"), nothing to
    // spend while no miner can be paid, and the explorer and the way back to devnet — and how the FLOP is got
    // follows `browserClaim`. DOM only: it holds whether or not Flop's node answers.
    const screen = await page.evaluate(() => ({
      body: document.querySelector('main')?.textContent ?? '',
      grant: Boolean(document.querySelector('#quick-grant')),
      pass: Boolean(document.querySelector('#claim-pass')),
      route: Boolean(document.querySelector('#faucet-route')),
      sentCheck: Boolean(document.querySelector('#sent-check')),
      faucetLink: document.querySelector('#faucet-link')?.getAttribute('href') ?? null,
      address: document.querySelector('#address')?.textContent ?? null,
      verified: Boolean(document.querySelector('#verified-claimed')),
      useMyFlop: Boolean(document.querySelector('#use-my-flop')),
      explorer: document.querySelector('#explorer')?.getAttribute('href') ?? null,
      back: document.querySelector('#switch-network')?.getAttribute('href') ?? null,
      primary: [...document.querySelectorAll('.primary')].filter((el) => el.getBoundingClientRect().height > 0).map((el) => el.id),
    }));
    // With a testnet miner listed it is devnet's screen: no "nothing to spend" panel (and an empty wallet still
    // has nothing to continue with).
    const hasMiner = T.miners.length > 0;
    if (screen.verified) fail('the testnet screen offers a verified grant, which Flop\'s testnet faucet does not have');
    if (screen.useMyFlop) fail('the testnet screen offers "Use my FLOP" to an empty wallet');
    if (hasMiner) {
      if (/Nothing to spend on Testnet yet/.test(screen.body)) fail('the testnet screen says there is nothing to spend on, but config.js lists a testnet miner');
    } else {
      if (!/Nothing to spend on Testnet yet/.test(screen.body)) fail('the testnet screen does not say there is nothing to spend on yet');
      if (screen.explorer !== `${T.explorer}/`) fail(`the testnet screen's explorer link is ${screen.explorer}`);
      if (screen.back !== 'app?network=devnet') fail(`the testnet screen does not offer devnet, where a miner can be paid: ${screen.back}`);
    }
    if (T.quickGrant.browserClaim) {
      if (!screen.body.includes(`Agent claim: ${T.quickGrant.flop} FLOP`)) fail('the testnet screen does not offer Flop\'s agent claim');
      if (!(screen.grant && screen.pass)) fail(`the testnet screen lacks the claim button or its passphrase field (button ${screen.grant}, field ${screen.pass})`);
      if (JSON.stringify(screen.primary) !== JSON.stringify(['quick-grant'])) fail(`the testnet screen marks ${JSON.stringify(screen.primary)} as its main action (expected exactly ["quick-grant"])`);
      await shot(page, '31-VERIFY_HUMAN-testnet');
      // A wrong passphrase cannot sign, so nothing may leave for the faucet (the real keystore, in the page).
      const before = faucetRequests.length;
      await page.fill('#claim-pass', `${passphrase}-wrong`);
      await page.click('#quick-grant');
      await page.waitForSelector('.error', { timeout: 15_000 }).catch(() => {});
      const wrong = await page.evaluate(() => ({ error: document.querySelector('.error')?.textContent ?? '', state: /** @type {any} */ (window).__flopAgentApp.getCtx().state }));
      if (!/doesn't open this backup/.test(wrong.error)) fail(`a wrong passphrase shows "${wrong.error}" instead of the wrong-passphrase message`);
      if (wrong.state !== 'VERIFY_HUMAN') fail(`a wrong passphrase moved the app to ${wrong.state}`);
      if (faucetRequests.length !== before) fail(`a wrong passphrase still reached the faucet: ${faucetRequests.slice(before).join(', ')}`);
      await shot(page, '32-VERIFY_HUMAN-testnet-wrong-pass');
    } else {
      // No claim from this page: the route through Flop's own faucet page, to THIS wallet's address.
      if (screen.grant || screen.pass) fail(`the testnet screen offers an in-app claim its faucet refuses (button ${screen.grant}, field ${screen.pass})`);
      if (!(screen.route && screen.sentCheck)) fail(`the testnet screen lacks the faucet-page route (panel ${screen.route}, "I've sent it" ${screen.sentCheck})`);
      if (screen.faucetLink !== `${T.faucet}/`) fail(`the testnet screen's faucet link is ${screen.faucetLink}`);
      if (screen.address !== address) fail(`the testnet screen shows ${screen.address} as the address to send to, the wallet is ${address}`);
      if (JSON.stringify(screen.primary) !== JSON.stringify(['faucet-link'])) fail(`the testnet screen marks ${JSON.stringify(screen.primary)} as its main action (expected exactly ["faucet-link"])`);
      await shot(page, '31-VERIFY_HUMAN-testnet-faucet-page');
      // The faucet link opens Flop's page in a new tab AND keeps the balance read before the trip (the screen is
      // redrawn by that click, so the tab opening is checked, not assumed).
      const [popup] = await Promise.all([page.context().waitForEvent('page', { timeout: 15_000 }).catch(() => null), page.click('#faucet-link')]);
      const opened = popup ? (await popup.waitForURL(`${T.faucet}/**`, { timeout: 30_000 }).then(() => popup.url()).catch(() => popup.url())) : null;
      log('the faucet link opened', opened);
      if (!opened?.startsWith(T.faucet)) fail(`the faucet link did not open Flop's faucet page (opened: ${opened})`);
      await popup?.close();
      const kept = await page.evaluate(() => ({ base: /** @type {any} */ (window).__flopAgentApp.getCtx().faucet.routeBaseline ?? null, balance: /** @type {any} */ (window).__flopAgentApp.getCtx().balance?.planck ?? null }));
      if (kept.balance != null && kept.base !== kept.balance) fail(`opening the faucet page kept ${kept.base} as the balance before the trip, the screen read ${kept.balance}`);
      // "I've sent it" with nothing sent: the app waits on the real chain (90 s) and ends in "No new FLOP yet".
      await page.click('#sent-check');
      const waited = await waitState(page, ['WAIT_FOR_BALANCE', 'FAUCET_UNCONFIRMED', 'FUNDED', 'GRANT_SESSION'], 15_000).catch(() => 'none');
      if (waited !== 'WAIT_FOR_BALANCE') fail(`"I've sent it" moved the app to ${waited}, not WAIT_FOR_BALANCE`);
      const ended = await waitState(page, ['FAUCET_UNCONFIRMED', 'FUNDED', 'GRANT_SESSION'], 180_000).catch(() => 'none');
      log('"I\'ve sent it" with nothing sent ended in', ended);
      if (ended !== 'FAUCET_UNCONFIRMED') fail(`a wallet that was sent nothing ended in ${ended} after "I've sent it", not FAUCET_UNCONFIRMED`);
      else {
        await shot(page, '32-FAUCET_UNCONFIRMED-testnet-sent');
        await page.click('#back');
        await waitState(page, 'VERIFY_HUMAN', 15_000).catch(() => {});
      }
      if (faucetRequests.length) fail(`the page sent requests to the faucet, which refuses browsers: ${faucetRequests.join(', ')}`);
    }

    // (a2) each allowlisted testnet miner through this app's own relay, as the page's SDK reaches it: its
    // signed readiness proof, unauthenticated, nothing bought. The relay's sandbox header is this app's
    // job; a miner that is down (5xx) or not ready is the miner's state, logged and not counted.
    for (const miner of T.miners) {
      const relay = await relayCheck(page, miner);
      log(`relay ${miner.id}`, JSON.stringify(relay));
      if (!relay.sandboxed || !(relay.status === 200 || relay.status >= 500)) fail(`the relay to ${miner.id} answered as no relay should: ${JSON.stringify(relay)}`);
      else if (relay.status !== 200 || relay.ready !== true) log(`MINER-SIDE: ${miner.id} is down or not ready right now (HTTP ${relay.status}, ready ${relay.ready})`);
    }

    // (b) the chain itself, read from the app's page (its CSP applies to this WebSocket) and from Node.
    // Three tries: the node refuses new connections on some backends (see testnetEndpointWhenReady).
    /** @type {any} */
    let fromPage = null;
    /** @type {any} */
    let pageReadError = null;
    /** When the page's read came back: the node's read is compared with it over the time between them. */
    let pageReadAt = 0;
    for (let attempt = 0; attempt < 3 && !fromPage; attempt += 1) {
      if (attempt) await new Promise((r) => setTimeout(r, 5_000));
      try {
        fromPage = await pageChainRead(page, T.rpc);
        pageReadAt = Date.now();
      } catch (error) {
        // The page is the app's own origin, under the app's own CSP: if the node answered a moment ago and
        // the page cannot connect, that is this app's bug (a missing connect-src host, or a wrong URL).
        pageReadError = error;
        log(`the app's page read (try ${attempt + 1}/3) failed: ${error.message}`);
      }
    }
    if (!fromPage && pageReadError) net(`the app's page could not read ${T.rpc}: ${pageReadError.message}`, 'page');
    if (fromPage) {
      log('from the app\'s page:', JSON.stringify(fromPage));
      if (!/Testnet/.test(String(fromPage.system_chain))) fail(`the page's endpoint is not the testnet chain: ${JSON.stringify(fromPage.system_chain)}`);
      if (String(fromPage.chain_getBlockHash).toLowerCase() !== T.genesis) fail(`the page's genesis is ${fromPage.chain_getBlockHash}, config.js pins ${T.genesis}`);
      const pageHead = Number(fromPage.chain_getHeader?.number);
      // The independent read: straight from Node through the app's own config (no page, no CSP). A raw
      // WebSocket, NOT a polkadot provider — one that fails to connect never lets Node exit, so this mode
      // would hang exactly when Flop's node refuses (measured; review of 6dd7c19).
      try {
        const node = await nodeChainRead(T.rpc);
        const nodeHead = Number(node.chain_getHeader?.number);
        // The node's read comes seconds after the page's, and testnet makes about one block a second (27 Nov
        // 2026: 1,027 blocks in 1,121 s), so the node may be ahead by what the chain made meanwhile: up to two
        // blocks a second, plus 5 for one of the nodes behind the address lagging. A page on a stale node fails.
        const seconds = Math.ceil((Date.now() - pageReadAt) / 1000);
        log(`head: page ${pageHead} / node ${nodeHead} ${seconds} s later · genesis ${node.chain_getBlockHash}`);
        if (String(node.chain_getBlockHash).toLowerCase() !== T.genesis) fail(`the node serves genesis ${node.chain_getBlockHash}, config.js pins ${T.genesis}`);
        if (!Number.isSafeInteger(pageHead)) fail(`the page read no block number: ${JSON.stringify(fromPage.chain_getHeader)}`);
        else if (nodeHead - pageHead > 5 + 2 * seconds || pageHead - nodeHead > 5) fail(`the page read block ${pageHead}, the node reports ${nodeHead} ${seconds} s later`);
      } catch (error) {
        net(`Node could not read ${T.rpc}: ${String(/** @type {any} */ (error)?.message ?? error)}`, 'node');
      }
    }

    // (c) which network testnet's explorer shows; and the app's link to it, which only the no-miner panel
    // carries (with a miner the screen links payments there instead, as on devnet, after a batch).
    const href = `${T.explorer}/`;
    if (!hasMiner) {
      const linked = await page.getAttribute('#explorer', 'href');
      if (!linked?.startsWith(T.explorer)) fail(`the app's explorer link is ${linked}, not ${T.explorer}`);
    }
    const tab = await page.context().newPage();
    try {
      await tab.goto(`${T.explorer}/`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      const title = await tab.title();
      log('explorer link', href, '→ title', title);
      if (!/Testnet/i.test(title)) fail(`the explorer link opened "${title}"`);
    } catch (error) {
      net(`Flop's explorer did not load: ${String(/** @type {any} */ (error)?.message ?? error)}`, 'explorer');
    }
    await tab.close();
  } finally {
    // A failure blamed on Flop is only "not judged" if THAT source is still refusing right now: each source
    // is re-probed with the same kind of client that failed (the page's socket, a raw Node socket, the
    // explorer's own URL). The node caps connections per backend, so one client can be refused while
    // another answers — re-probing a different client would charge Flop's refusal to the app (review of
    // 6dd7c19). If every failed source answers again, those failures were this app's after all.
    if (netProblems.length) {
      /** @type {Record<string, () => Promise<{ok: boolean, detail: string}>>} */
      const probes = {
        page: async () => {
          try { await pageChainRead(page, T.rpc); return { ok: true, detail: 'a socket from the page opened' }; } catch (error) { return { ok: false, detail: `no socket from the page (${String(/** @type {any} */ (error)?.message ?? error)})` }; }
        },
        https: async () => {
          // Any address will do: a read that answers (0 for an unknown account) is the RPC answering.
          try { await freeOnChain(encodeAddress(new Uint8Array(32).fill(1), 42), T); return { ok: true, detail: 'an HTTPS read from Node answered' }; } catch (error) { return { ok: false, detail: `no HTTPS read from Node (${String(/** @type {any} */ (error)?.message ?? error)})` }; }
        },
        node: async () => {
          try { await nodeChainRead(T.rpc); return { ok: true, detail: 'a socket from Node opened' }; } catch (error) { return { ok: false, detail: `no socket from Node (${String(/** @type {any} */ (error)?.message ?? error)})` }; }
        },
        explorer: async () => {
          const tab = await page.context().newPage();
          try { await tab.goto(`${T.explorer}/`, { waitUntil: 'domcontentloaded', timeout: 60_000 }); return { ok: true, detail: 'the explorer loads' }; } catch (error) { return { ok: false, detail: `the explorer did not load (${String(/** @type {any} */ (error)?.message ?? error)})` }; } finally { await tab.close(); }
        },
      };
      const sources = [...new Set(netProblems.map((p) => p.source))];
      /** @type {Record<string, {ok: boolean, detail: string}>} */
      const results = {};
      for (const source of sources) results[source] = await probes[source]();
      // Each source on its own: one that answers again now is charged to the app, one still refusing is not.
      const stillFailing = sources.filter((s) => !results[s].ok);
      const recovered = sources.filter((s) => results[s].ok);
      if (recovered.length) {
        log(`these sources answer now (${recovered.join(', ')}), so their failures count against the app`);
        problems.push(...netProblems.filter((p) => recovered.includes(p.source)).map((p) => p.message));
      }
      if (stillFailing.length) {
        log(`Flop's side is still refusing (${stillFailing.map((s) => `${s}: ${results[s].detail}`).join('; ')}) — not judged: ${netProblems.filter((p) => stillFailing.includes(p.source)).length} failure(s) that only Flop's side explains (its load, or its faucet refusing browsers)`);
        process.exitCode = 2;
      }
    }
    await browser.close();
  }
  log('problems:', problems.length ? problems : 'none');
  if (problems.length) process.exitCode = 1;
}

/**
 * system_chain + the genesis + the head, read from Node over a RAW WebSocket (Node 22 has one), with no
 * polkadot provider involved: a provider that fails to connect never lets Node exit, so this mode would
 * hang exactly when Flop's node refuses the socket (measured, two ways; review of 6dd7c19). Independent of
 * the page, which is the point of this read.
 * @param {string} rpc
 */
async function nodeChainRead(rpc, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const calls = [['system_chain', []], ['chain_getBlockHash', [0]], ['chain_getHeader', []]];
    const ws = new WebSocket(rpc);
    const out = {};
    let i = 0;
    let settled = false;
    /** @param {(value: any) => void} done */
    const finish = (done, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* already closed */ }
      done(value);
    };
    const timer = setTimeout(() => finish(reject, new Error(`no answer from ${rpc} within ${timeoutMs / 1000} s`)), timeoutMs);
    const ask = () => {
      if (i >= calls.length) { finish(resolve, out); return; }
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: calls[i][0], params: calls[i][1] }));
      i += 1;
    };
    ws.addEventListener('open', ask);
    ws.addEventListener('error', () => finish(reject, new Error(`the socket to ${rpc} failed`)));
    ws.addEventListener('message', (m) => {
      const a = JSON.parse(String(m.data));
      out[calls[a.id - 1][0]] = a.error ? { error: a.error.message } : a.result;
      ask();
    });
  });
}

/**
 * system_chain + the genesis + the head, read from inside the app's own page (so the page's
 * Content-Security-Policy governs this socket: a missing connect-src host shows up here).
 * @param {any} page @param {string} rpc
 */
async function pageChainRead(page, rpc) {
  return page.evaluate(async (url) => {
    return await new Promise((resolve, reject) => {
      const calls = [['system_chain', []], ['chain_getBlockHash', [0]], ['chain_getHeader', []]];
      const ws = new WebSocket(url);
      const out = {};
      const timer = setTimeout(() => { try { ws.close(); } catch { /* already closed */ } reject(new Error(`no answer from ${url} within 30 s`)); }, 30_000);
      let i = 0;
      const ask = () => {
        if (i >= calls.length) { clearTimeout(timer); ws.close(); resolve(out); return; }
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: calls[i][0], params: calls[i][1] }));
        i += 1;
      };
      ws.onopen = ask;
      ws.onerror = () => { clearTimeout(timer); reject(new Error(`the page could not open ${url}`)); };
      ws.onmessage = (m) => {
        const a = JSON.parse(m.data);
        out[calls[a.id - 1][0]] = a.error ? { error: a.error.message } : a.result;
        ask();
      };
    });
  }, rpc);
}

/** Is Flop's testnet node answering at all? One HTTPS JSON-RPC call, 10 s. */
async function testnetEndpoint(rpcHttp) {
  try {
    const res = await fetch(rpcHttp, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'system_chain', params: [] }), signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return { ok: false, detail: `HTTP ${res.status} ${(await res.text()).slice(0, 80)}` };
    const body = await res.json();
    return body?.result ? { ok: true, chain: body.result } : { ok: false, detail: `no result: ${JSON.stringify(body).slice(0, 120)}` };
  } catch (error) {
    return { ok: false, detail: String(/** @type {any} */ (error)?.message ?? error) };
  }
}

/**
 * Wait for a window in which the node answers: it fronts more than one backend and on 24 Nov 2026 those
 * were at their connection caps at different times (a burst of 10 reads gave 429 ×6, then 200 ×3, then
 * 429), so one probe says nothing. Six tries, 5 s apart.
 */
async function testnetEndpointWhenReady(rpcHttp, tries = 6) {
  /** @type {{ ok: boolean, detail?: string, chain?: string }} */
  let last = { ok: false, detail: 'not tried' };
  for (let i = 0; i < tries; i += 1) {
    last = await testnetEndpoint(rpcHttp);
    if (last.ok) return last;
    log(`testnet endpoint try ${i + 1}/${tries}: ${last.detail}`);
    await new Promise((r) => setTimeout(r, 5_000));
  }
  return last;
}

/**
 * POST relay/<miner>/session/info-proof with a fresh challenge, from inside the page as the app does
 * (src/direct.js): Cloudflare's check in front of pages.dev can refuse non-browser clients (error 1010).
 */
async function relayCheck(page, miner) {
  return page.evaluate(async ({ id, challenge }) => {
    const res = await fetch(`relay/${id}/session/info-proof`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ challenge }) });
    const text = await res.text();
    let ready = null;
    try { ready = JSON.parse(text).ready ?? null; } catch { /* not JSON */ }
    return { status: res.status, sandboxed: res.headers.get('content-security-policy') === "default-src 'none'; sandbox", ready, body: res.status === 200 ? undefined : text.slice(0, 200) };
  }, { id: miner.id, challenge: randomBytes(32).toString('hex') });
}

/**
 * The public stats page lists `owner` (each row links to the wallet's explorer page). Opened in its
 * own tab; the stats page holds no lock, so the app's one-tab rule does not refuse it.
 */
async function statsListOwner(context, owner, statsUrl = `${BASE}stats.html?network=devnet`) {
  // A sign-up starts no stats read (each one lists every row; review of the audit branch, 24 Nov): the
  // wallet shows once the stats copy is a minute old and a visit has refreshed it, so look a few times.
  // `statsUrl` names the network's list (stats.html?network=…): the plain page is the default network's (testnet
  // since 27 Nov 2026), so the default here names devnet's.
  const tab = await context.newPage();
  try {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (attempt) await tab.waitForTimeout(15_000);
      await tab.goto(statsUrl);
      await tab.waitForSelector('.stats-grid, .error', { timeout: 60_000 });
      const links = await tab.$$eval('table a', (els) => els.map((a) => /** @type {HTMLAnchorElement} */ (a).href));
      if (links.some((href) => href.endsWith(`/account/${owner}`))) return true;
    }
    return false;
  } finally {
    await tab.close();
  }
}

/** Save faucet responses to e2e/out/captures for fixtures. */
function captureResponses(page) {
  mkdirSync(`${OUT}captures`, { recursive: true });
  let n = 0;
  page.on('response', async (response) => {
    const url = response.url();
    if (!isFaucetUrl(url) || response.request().method() === 'OPTIONS') return;
    try {
      const text = await response.text();
      n += 1;
      const name = `${String(n).padStart(2, '0')}-${response.status()}-${new URL(url).pathname.replace(/[^a-z0-9]+/gi, '_')}.json`;
      writeFileSync(`${OUT}captures/${name}`, text);
    } catch { /* body unavailable */ }
  });
}

/**
 * An account's free balance read straight from a network's RPC (the test's own view, not the app's): one
 * `state_getStorage` of `System.Account` over HTTPS, its `data.free` at bytes 16–32 of the 80-byte record
 * (nonce and three ref counts, u32 each, then four u128). Checked against @polkadot/api on both chains, 26 Nov
 * 2026 (a funded, an empty and a miner account: identical). No socket: a polkadot WsProvider that cannot
 * connect keeps retrying and never lets Node exit, and each one downloaded ~1 MB of metadata per read.
 * rpc.devnet.flop.network fronts more than one node and one can run ~25 s behind (23 Nov), so a
 * read right after the app's own write can show the old balance: use waitFreeOnChain for that.
 * @param {string} address @param {{ rpcHttp: string }} [net] which network's chain to read; devnet by default
 */
async function freeOnChain(address, net = NETWORKS.devnet) {
  const id = decodeAddress(address);
  const key = u8aToHex(u8aConcat(xxhashAsU8a('System', 128), xxhashAsU8a('Account', 128), blake2AsU8a(id, 128), id));
  const response = await fetch(net.rpcHttp, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'state_getStorage', params: [key] }), signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`${net.rpcHttp} answered HTTP ${response.status}`);
  const { result, error } = /** @type {{ result?: string|null, error?: { message?: string } }} */ (await response.json());
  if (error) throw new Error(`state_getStorage: ${error.message}`);
  if (result == null) return 0n; // no such account yet
  const record = hexToU8a(result);
  if (record.length !== 80) throw new Error(`System.Account is ${record.length} bytes, not the 80 this read expects`);
  return u8aToBigInt(record.subarray(16, 32), { isLe: true });
}

/**
 * freeOnChain, asked up to 12 times 10 s apart (each read may take up to 20 s, so about 2 to 6 minutes in
 * all) when Flop's RPC refuses: a run that already holds a faucet grant must not die on one refused read.
 * @param {string} address @param {{ rpcHttp: string }} net
 */
async function freeOnChainRetrying(address, net) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await freeOnChain(address, net);
    } catch (error) {
      if (attempt >= 12) throw error;
      log(`balance read for ${address} failed (${String(/** @type {any} */ (error)?.message ?? error).slice(0, 120)}); asking again in 10 s`);
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
}

/**
 * Poll the chain until `ok(balance)`; returns the balance the LAST read gave, or null when that last read
 * failed (unknown: never an older reading, which can be an hour stale, and never "0 on chain"). Without
 * `waitMs`, ten reads 10 s apart, as before; with it, until that much time has passed. A read that fails
 * (Flop's RPC refusing for a while, 24 Nov) counts as "not seen yet", never as an end: a long wait for a
 * faucet grant must not die on one refused request.
 * @param {string} address @param {(free: bigint) => boolean} ok @param {{ rpcHttp: string }} [net] @param {number} [waitMs]
 * @returns {Promise<bigint|null>}
 */
async function waitFreeOnChain(address, ok, net = NETWORKS.devnet, waitMs) {
  const deadline = waitMs === undefined ? Infinity : Date.now() + waitMs;
  /** @type {bigint|null} */
  let free = null;
  for (let read = 0; ; read += 1) {
    if (read) await new Promise((r) => setTimeout(r, 10_000));
    try {
      free = await freeOnChain(address, net);
      if (ok(free)) return free;
    } catch (error) {
      free = null;
      log(`balance read for ${address} failed (${String(/** @type {any} */ (error)?.message ?? error).slice(0, 120)}); still watching`);
    }
    if (waitMs === undefined ? read >= 9 : Date.now() >= deadline) return free;
  }
}


/**
 * Can a real browser page on `pageUrl` send testnet's signed claim at all? Asked from a browser with NO
 * Playwright routes, because whenever a route is registered (open() always registers two) Playwright answers
 * every CORS preflight itself with a permissive 204 (playwright-core, Chromium network manager), which hides
 * a faucet that real browsers cannot reach — exactly what happened on 26 Nov 2026 (the faucet's OPTIONS
 * answered 404). The probe posts an empty, unsigned claim, which the faucet can only refuse (401): it grants
 * nothing. Cloudflare's analytics hosts are mapped to nowhere, so a run against the live site counts no page
 * view (no route needed for that). `ran: false` means the probe could not load the page at all (not a verdict);
 * `cspBlocked` means the page's OWN Content-Security-Policy refused the request (this app's bug, not Flop's).
 * @param {string} pageUrl @param {string} faucet
 * @returns {Promise<{ ran: boolean, reached: boolean, cspBlocked?: boolean, status?: number, error?: string, console: string[] }>}
 */
async function faucetFromRealBrowser(pageUrl, faucet) {
  /** @type {string[]} */
  const consoleLines = [];
  let browser = null;
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--host-resolver-rules=MAP static.cloudflareinsights.com ~NOTFOUND, MAP cloudflareinsights.com ~NOTFOUND'] });
    const page = await browser.newPage();
    page.on('console', (m) => { if (m.type() === 'error') consoleLines.push(m.text().slice(0, 300)); });
    await page.goto(pageUrl, { timeout: 60_000 });
    const r = await page.evaluate(async (url) => {
      /** @type {string[]} */
      const violations = [];
      // Only a refusal of THIS request counts: anything else the page loads has nothing to do with the faucet.
      const origin = new URL(url).origin;
      document.addEventListener('securitypolicyviolation', (e) => { if (e.blockedURI.startsWith(origin)) violations.push(`${e.violatedDirective} ${e.blockedURI}`); });
      try {
        const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        return { status: res.status, violations };
      } catch (error) {
        await new Promise((resolve) => setTimeout(resolve, 100)); // the violation event fires after the rejection
        return { error: String(error), violations };
      }
    }, `${faucet}/v1/testnet/agent-claims`);
    const { violations, ...rest } = r;
    return { ran: true, reached: r.status !== undefined, cspBlocked: violations.length > 0, ...rest, console: [...consoleLines, ...violations.map((v) => `CSP: ${v}`)] };
  } catch (error) {
    // The page itself did not load (our server or a hiccup): this probe could not ask, which is not "blocked".
    return { ran: false, reached: false, error: `the probe could not run: ${String(/** @type {any} */ (error)?.message ?? error).slice(0, 200)}`, console: consoleLines };
  } finally {
    await browser?.close();
  }
}

/**
 * Judge a channel from the chain (exit 0 = every check passed), optionally as paying one miner. A check that
 * hangs (Flop's RPC holding a connection open) is stopped after 5 minutes and counts as not passed.
 * @param {string} channelId @param {string} owner @param {boolean} [refundOk] @param {string} [network] @param {string|null} [miner]
 */
function verifyChannel(channelId, owner, refundOk = false, network = 'devnet', miner = null) {
  const appDir = fileURLToPath(new URL('..', import.meta.url));
  try {
    execFileSync(process.execPath, ['e2e/verify-channel.mjs', network, channelId, owner, ...(refundOk ? ['--refund-ok'] : []), ...(miner ? ['--miner', miner] : [])], { cwd: appDir, stdio: 'inherit', timeout: 300_000 });
    return true;
  } catch {
    return false;
  }
}

/** Wait until the page shows an error containing `fragment` (a stale error from the last try does not count). */
const waitError = (page, fragment) => page.waitForFunction((f) => document.querySelector('.error')?.textContent?.includes(f), fragment, { timeout: 30_000 });

/** States where a batch is no longer under way (the app is waiting for the user, or for the chain). */
const RESTING = ['READY', 'DONE_THIS_WEEK', 'PAUSED', 'GRANT_SESSION', 'NEEDS_FEES', 'CHAIN_PENDING'];

/** Type a secret (a passphrase) without letting Playwright's call log carry it into a thrown error or the log. */
async function fillSecret(page, selector, value) {
  try {
    await page.fill(selector, value);
  } catch {
    throw new Error(`typing into ${selector} failed (the value is not printed)`);
  }
}

async function addTasks(page, tasks) {
  for (const [kind, text] of tasks) {
    await page.click(`#kind-${kind}`);
    await page.fill('#task-input', text);
    await page.click('#add-task');
  }
}

/** After the FLOP arrived: "Your FLOP" is skipped when it would only say "set up spending" (27 Nov 2026). */
async function toSpendingLimit(page) {
  if ((await state(page)) === 'FUNDED') await page.click('#set-up');
  await waitState(page, 'GRANT_SESSION');
}

/** The value after `flag` on the command line: null when the flag is absent; an error when its value is missing. */
function flagValue(flag) {
  const at = process.argv.indexOf(flag);
  if (at < 0) return null;
  const value = process.argv[at + 1];
  if (!value || value.startsWith('--')) throw new Error(`${flag} needs a value`);
  return value;
}

async function live() {
  // `live` is devnet, as before; `live testnet` runs the same loop on Flop's public testnet (its faucet's
  // signed agent claim, its allowlisted miner, every channel judged on testnet's chain).
  const netName = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : 'devnet';
  const net = NETWORKS[/** @type {'devnet'|'testnet'} */ (netName)];
  if (!net || net.status !== 'live') throw new Error('usage: node e2e/drive.mjs live [devnet|testnet] [--miner <id> [--then <id>,<id>…]] [--ready-first <id>] [--claim-from-node [--claim-wait-min <n>]]');
  // --miner <id>: the other allowlisted miners look down (the relay's own 502), so the app's own picking
  // has to reach this one, and every channel is judged as paying it. Checked before the browser starts.
  const miners = net.miners;
  // A typo (or `--miner=lecca`) would otherwise run a plain run that passes without the check it was meant for.
  const unknown = process.argv.slice(3).filter((a) => a.startsWith('--') && !['--miner', '--then', '--ready-first', '--claim-from-node', '--claim-wait-min', '--pause-after-grant', '--send-after-grant', '--fund-by-transfer'].includes(a));
  if (unknown.length) throw new Error(`live: unknown option ${unknown.join(', ')} (known: --miner <id>, --then <id>,<id>…, --ready-first <id>, --claim-from-node, --claim-wait-min <n>, --pause-after-grant <file>, --send-after-grant <address>:<FLOP>, --fund-by-transfer <FLOP>)`);
  const pinnedId = flagValue('--miner');
  const pinned = pinnedId ? miners.find((m) => m.id === pinnedId) : null;
  if (pinnedId && !pinned) throw new Error(`--miner ${pinnedId}: not an allowlisted ${net.name} miner (${miners.map((m) => m.id).join(', ')})`);
  // --ready-first <id>: that miner must come before the pinned one (the app tries them in order) and be the
  // miner the captured proof was signed for, or the run could never show the path it is meant to show. The
  // captured proof is a devnet miner's.
  const readyFirstId = flagValue('--ready-first');
  if (readyFirstId && net.name !== 'devnet') throw new Error('--ready-first replays a devnet miner\'s captured proof: devnet only');
  // --then <id>,<id>…: once the pinned miner's two batches are judged, one more batch on each of these miners in
  // turn, every other miner answering as down, so ONE faucet grant proves several (the faucet gives an internet
  // address one grant a day). Each batch's channels are judged from
  // the chain as paying that miner and its answers are saved whole. Their verdicts are reported per miner and
  // never change this run's exit code: a miner that does not settle tells nothing about the app.
  const thenIds = (flagValue('--then') ?? '').split(',').map((id) => id.trim()).filter(Boolean);
  const thenMiners = thenIds.map((id) => {
    const m = miners.find((x) => x.id === id);
    if (!m) throw new Error(`--then ${id}: not an allowlisted ${net.name} miner (${miners.map((x) => x.id).join(', ')})`);
    return m;
  });
  if (thenIds.length && !pinned) throw new Error('--then needs --miner <id>: the miner the two-batch proof runs on');
  if (thenIds.length && readyFirstId) throw new Error('--then and --ready-first: one at a time');
  if (new Set([pinnedId, ...thenIds]).size !== thenIds.length + 1) throw new Error('--then: each miner once, and not the --miner one');
  const captured = readyFirstId ? readFileSync(new URL('../test/fixtures/miner/info-proof.live.json', import.meta.url), 'utf8') : null;
  if (readyFirstId) {
    const readyFirst = miners.find((m) => m.id === readyFirstId);
    if (!pinned || !readyFirst || miners.indexOf(readyFirst) >= miners.indexOf(pinned)) {
      throw new Error('--ready-first <id> needs --miner <id listed after it>, both allowlisted devnet miners');
    }
    identityFromInfoProof(JSON.parse(/** @type {string} */ (captured)), { genesis: net.genesis, minerAddress: readyFirst.address }); // throws if not its proof
  }
  if (!(net.readable && net.faucet && net.miners.length)) {
    log(`${net.name}: this build cannot claim and pay there (readable ${net.readable}, faucet "${net.faucet}", ${net.miners.length} miners in src/config.js) — nothing to run`);
    process.exitCode = 2;
    return;
  }
  // Each network by name: the plain address is testnet's since 27 Nov 2026, devnet's before.
  const appUrl = `${APP}?network=${net.name}`;
  const statsUrl = `${BASE}stats.html?network=${net.name}`;
  // `--claim-from-node`: the faucet's signed claim is sent by this script, not the page, and the page restores
  // the wallet from its 12 words. For a faucet real browsers cannot reach (testnet's, 26 Nov 2026: its CORS
  // preflight answered 404, which this harness would otherwise hide by answering preflights itself — see
  // faucetFromRealBrowser). Everything after the grant is the app's own path, unchanged.
  const claimFromNode = process.argv.includes('--claim-from-node');
  if (claimFromNode && !net.quickGrant.signed) throw new Error('--claim-from-node sends a signed faucet claim, which only testnet takes');
  // How long the claim may wait at a saturated faucet (28 Nov 2026: its rolling 24 h cap was spent for hours and
  // every claim got 503 faucet_busy, nothing reserved). Re-sent at the faucet's retry time until then.
  const claimWaitText = flagValue('--claim-wait-min');
  const claimWaitMin = claimWaitText === null ? 60 : Number(claimWaitText);
  if (claimWaitText !== null && !claimFromNode) throw new Error('--claim-wait-min goes with --claim-from-node');
  if (!Number.isInteger(claimWaitMin) || claimWaitMin < 1 || claimWaitMin > 600) throw new Error('--claim-wait-min: whole minutes, 1 to 600');
  // --pause-after-grant <file>: once the grant is on chain, wait (up to 30 minutes) until <file> exists before going on,
  // so the person running it can move the computer back to its usual connection between the claim and the payments.
  const pauseFile = flagValue('--pause-after-grant');
  if (pauseFile && !claimFromNode) throw new Error('--pause-after-grant goes with --claim-from-node');
  // --send-after-grant <address>:<FLOP>: right after the grant (and the pause), send that much of it to <address>
  // (28 Nov 2026: the tryflop proof wallet, so the agent flow can pay a miner the same day). Sent once, judged by
  // the receiver's balance; whatever it shows, the run goes on with what is left.
  const sendText = flagValue('--send-after-grant');
  const send = sendText === null ? null : parseSend(sendText);
  if (send && !claimFromNode) throw new Error('--send-after-grant goes with --claim-from-node');
  // --fund-by-transfer <FLOP>: no faucet claim at all; the wallet made in this process waits (up to 2 hours) for
  // someone to send it at least that much test FLOP (28 Nov 2026: the owner's own testnet FLOP, while the faucet's
  // cap was spent and this connection was in its cooldown).
  const fundText = flagValue('--fund-by-transfer');
  if (fundText !== null && !/^\d{1,2}(\.\d{1,3})?$/.test(fundText)) throw new Error('--fund-by-transfer: FLOP, e.g. 4.5');
  const fundMin = fundText === null ? null : BigInt(Math.round(Number(fundText) * 1000)) * 10n ** 15n;
  if (fundMin !== null && !claimFromNode) throw new Error('--fund-by-transfer goes with --claim-from-node (the wallet made in this process)');
  log(`live run on ${net.name}: ${appUrl}${claimFromNode ? ' (faucet claim sent from Node)' : ''}`);
  if (net.quickGrant.signed) {
    const real = await faucetFromRealBrowser(appUrl, net.faucet);
    log(`can a real browser on this page send the faucet's claim? ${real.reached ? `yes (HTTP ${real.status} to an empty claim)` : `NO: ${real.error} ${real.console.join(' | ')}`}`);
    // The app's own claim would only get through here because Playwright answers the preflight itself: a pass
    // would prove a claim no visitor can make. Judge nothing (exit 2) and say how to run the rest.
    if (real.cspBlocked) { log(`FAIL: this app's own Content-Security-Policy blocks ${net.faucet}`); process.exitCode = 1; return; }
    if (!net.quickGrant.browserClaim && !claimFromNode) {
      log(`NOT JUDGED: src/config.js says ${net.name}'s faucet takes no claim from a browser (quickGrant.browserClaim: false), so the app offers none${real.reached ? ' — but a real browser gets through now: set it to true' : ''}: run \`live ${net.name} --claim-from-node\``);
      process.exitCode = 2;
      return;
    }
    if (!real.reached && !claimFromNode) {
      log(real.ran
        ? `${net.name}'s faucet refuses real browsers right now, so the app's own claim proves nothing here: run \`live ${net.name} --claim-from-node\``
        : `the real-browser faucet check could not load ${appUrl}, so nothing can be judged: ${real.error}`);
      process.exitCode = 2;
      return;
    }
  }
  const { browser, page, problems, realProblems } = await open();
  captureResponses(page);
  watchApp(page);
  /** A miner made to look down: the relay's own answer for an unreachable miner. @param {import('playwright-core').Route} route */
  const minerDown = (route) => route.fulfill({ status: 502, contentType: 'application/json', body: '{"error":"miner_unreachable"}' });
  if (pinned) {
    for (const other of miners.filter((m) => m.id !== pinned.id && m.id !== readyFirstId)) {
      await page.route(`**/relay/${other.id}/**`, minerDown);
    }
    log(`paying ${pinned.id} (${pinned.address}); the other miners answer as down: ${miners.filter((m) => m.id !== pinned.id && m.id !== readyFirstId).map((m) => m.id).join(', ') || 'none'}`);
  }
  // Readiness requests to the ready-first miner: the first is answered here, the second on is the purchase's own check.
  let served = 0;
  if (readyFirstId) {
    await page.route(`**/relay/${readyFirstId}/session/info-proof`, (route) => (served++ === 0
      ? route.fulfill({ status: 200, contentType: 'application/json', body: captured })
      : route.continue()));
    log(`${readyFirstId} answers its first readiness check "ready" (captured proof); everything after reaches the real miner`);
  }
  const judge = (channelId, refundOk = false) => verifyChannel(channelId, address, refundOk, net.name, pinned?.address ?? null);
  const passphrase = `e2e-${randomBytes(12).toString('base64url')}`; // generated per run, never stored
  await page.goto(appUrl);
  await waitState(page, 'LANDING', 30_000);
  await shot(page, '01-LANDING');
  /** @type {string} */
  let address;
  if (claimFromNode) {
    // The wallet's words exist only in this process: never logged, never written.
    await walletReady();
    const words = newMnemonic();
    const pair = pairFromMnemonic(words);
    address = pair.address;
    log(`${net.name} throwaway wallet (made in this process)`, address);
    // The grant can queue at the faucet: watch for it on chain for up to --claim-wait-min minutes (one signed
    // claim, re-sent unchanged only when the faucet asks for that).
    let granted;
    if (fundMin !== null) {
      log(`FUND: send at least ${Number(fundMin) / 1e18} test FLOP to ${address} (waiting up to 2 hours; no faucet claim is sent)`);
      let free = await waitFreeOnChain(address, (b) => b >= fundMin, net, 120 * 60_000);
      if (free === null) free = await freeOnChainRetrying(address, net).catch(() => null); // never give up on one failed read
      // Less than asked but enough for a limit (3.5 FLOP) still runs: stopping would strand what arrived (review of 83ab1df).
      const enough = 36n * 10n ** 17n;
      if (free !== null && free > 0n && free < fundMin) log(`FUND: ${free} planck arrived, less than asked${free >= enough ? '; enough for a limit, going on' : ''}`);
      granted = free === null ? null : free >= fundMin || free >= enough ? free : 0n;
    } else {
      granted = await nodeSignedClaimUntilGranted(net, pair, claimWaitMin * 60_000, {
        log,
        waitFree: (who, ms) => waitFreeOnChain(who, (b) => b > 0n, net, ms),
        freeRetrying: (who) => freeOnChainRetrying(who, net),
      });
    }
    log(`grant on ${net.name}'s chain: ${granted ?? 'unknown (the last read failed)'} planck`);
    if (granted === null) { log(`NOT JUDGED: ${net.name}'s chain could not be read, so whether the grant landed is unknown`); await browser.close(); process.exitCode = 2; return; }
    // A claim the faucet queued but had not paid in time says nothing about the app: not judged.
    if (granted === 0n) { log('NOT JUDGED: no grant reached the chain by the end of the watch (the lines above say whether a send may have queued one)'); await browser.close(); process.exitCode = 2; return; }
    if (granted === -2n) { log('NOT JUDGED: the faucet could not be asked; no claim sent'); await browser.close(); process.exitCode = 2; return; }
    if (granted === -3n) { log('NOT JUDGED: the faucet refused for a limit or cooldown (HTTP 429), before anything was queued: nothing about this app'); await browser.close(); process.exitCode = 2; return; }
    if (granted < 0n) { log('stopping: the faucet refused the claim'); await browser.close(); process.exitCode = 1; return; }
    if (pauseFile) {
      log(`GRANT LANDED (${granted} planck on chain): waiting for ${pauseFile} before going on (at most 30 minutes)`);
      const until = Date.now() + 30 * 60_000;
      while (!existsSync(pauseFile) && Date.now() < until) await page.waitForTimeout(5_000);
      log(existsSync(pauseFile) ? 'go-ahead seen: going on' : 'no go-ahead in 30 minutes: going on anyway');
    }
    // Send only what leaves enough for the proof itself (a limit, its fee money and the FLOP kept back: 4 FLOP leaves a ~2.5 FLOP limit).
    const keepForProof = 4n * 10n ** 18n;
    if (send && granted < send.planck + keepForProof) log(`SEND skipped: ${granted} planck here, and the proof needs ~${keepForProof} after it`);
    if (send && granted >= send.planck + keepForProof) {
      const sent = await sendFlop(net, pair, send, {
        log,
        freeOf: (who) => freeOnChainRetrying(who, net),
        waitFor: (who, ok, ms) => waitFreeOnChain(who, ok, net, ms),
      }).catch((error) => /** @type {{ status: string, hash?: string, error?: string }} */ ({ status: 'not_sent', error: String(error?.message ?? error).slice(0, 200) }));
      log(`SEND ${send.planck} planck to ${send.to}: ${sent.status.toUpperCase()}${sent.hash ? ` (${sent.hash})` : ''}${sent.error ? ` — ${sent.error}` : ''}`);
    }
    await page.click('#have-backup');
    await waitState(page, 'RESTORE_WALLET');
    await page.click('#tab-words');
    // Playwright puts a fill's value in its call log, and the call log in the error it throws: a failed fill
    // here would print the 12 words. Rethrow without them.
    try {
      await page.fill('#restore-words', words);
    } catch {
      throw new Error('typing the restore words failed (the words are not printed)');
    }
    await fillSecret(page, '#restore-new1', passphrase);
    await fillSecret(page, '#restore-new2', passphrase);
    await page.click('#restore');
    await waitState(page, 'VERIFY_HUMAN');
    const restored = await page.evaluate(() => /** @type {any} */ (window).__flopAgentApp.getCtx().wallet.address);
    if (restored !== address) throw new Error(`restore from words gave ${restored}, expected ${address}`);
    log('restored the same address from its 12 words');
    // The app reads the balance once after the restore; if Flop's RPC refuses that one read, nothing asks
    // again until another event. A reload does (the resume path reads it on every load), so keep reloading
    // for up to 30 minutes: the grant is on chain already, and giving up would strand it.
    const balanceDeadline = Date.now() + 30 * 60_000;
    for (;;) {
      // Longer than the app's own 60 s connect limit plus the read, so a slow but working node is not cut off.
      const seen = await page.waitForFunction(() => /** @type {any} */ (window).__flopAgentApp.getCtx().balance?.planck > 0, null, { timeout: 120_000 }).then(() => true, () => false);
      if (seen) break;
      if (Date.now() > balanceDeadline) {
        // "Not judged" only when the app itself says it cannot reach the chain; a read that never lands in its
        // state (an app bug) shows no such warning and is a failure.
        const unreachable = Boolean(await page.$('.warnline'));
        log(`${unreachable ? 'NOT JUDGED' : 'FAIL'}: in 30 minutes the app never read the granted balance of ${address}${unreachable ? ' (it says it cannot reach Flop\'s chain)' : ''}`);
        await browser.close(); process.exitCode = unreachable ? 2 : 1; return;
      }
      log('the app has not read the granted balance yet: reloading, so it reads it again');
      await page.reload({ timeout: 120_000 }).catch(() => {}); // a slow load must not end the loop
      await waitState(page, 'VERIFY_HUMAN', 60_000).catch(() => {});
    }
    await shot(page, '07-VERIFY_HUMAN-funded');
    // FUNDED, or straight to GRANT_SESSION when a limit can be set at once (the shorter first run, 27 Nov 2026).
    await page.click('#use-my-flop');
    const funded = await waitState(page, ['FUNDED', 'GRANT_SESSION']);
    await shot(page, `09-${funded}`);
  } else {
    // Create wallet → backup (file + 3 check words).
    await page.click('#start');
    await waitState(page, 'CREATE_WALLET');
    await fillSecret(page, '#pass1', passphrase);
    await fillSecret(page, '#pass2', passphrase);
    await shot(page, '02-CREATE_WALLET');
    await page.click('#create');
    await waitState(page, 'BACKUP');
    await blurWords(page);
    await shot(page, '03-BACKUP');
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#download')]);
    const backupFile = `${OUT}${download.suggestedFilename()}`;
    await download.saveAs(backupFile);
    const words = await page.$$eval('#words li', (lis) => lis.map((li) => li.textContent.trim()));
    const positions = await page.evaluate(() => /** @type {any} */ (window).__flopAgentApp.getCtx().backup.checkPositions);
    await page.fill(`#check${positions[0]}`, 'wrong');
    for (const p of positions.slice(1)) await page.fill(`#check${p}`, words[p - 1]);
    await page.click('#check');
    await page.waitForSelector('.error');
    await blurWords(page);
    await shot(page, '04-BACKUP-wrong-check-word');
    await page.fill(`#check${positions[0]}`, words[positions[0] - 1]);
    await page.click('#check');
    await page.waitForSelector('#backup-done:not([disabled])');
    await blurWords(page);
    await shot(page, '05-BACKUP-done');
    await page.click('#backup-done');
    await waitState(page, 'VERIFY_HUMAN');
    address = await page.evaluate(() => /** @type {any} */ (window).__flopAgentApp.getCtx().wallet.address);
    log('wallet address', address);

    // Forget this device, then restore from the downloaded file (wrong passphrase first).
    await page.click('#forget');
    await page.click('#forget-yes');
    await waitState(page, 'LANDING');
    await page.click('#have-backup');
    await waitState(page, 'RESTORE_WALLET');
    await page.setInputFiles('#restore-file', backupFile);
    await fillSecret(page, '#restore-pass', `${passphrase}x`);
    await page.click('#restore');
    await page.waitForSelector('.error');
    await shot(page, '06-RESTORE-wrong-passphrase');
    await page.setInputFiles('#restore-file', backupFile);
    await fillSecret(page, '#restore-pass', passphrase);
    await page.click('#restore');
    await waitState(page, 'VERIFY_HUMAN');
    const restored = await page.evaluate(() => /** @type {any} */ (window).__flopAgentApp.getCtx().wallet.address);
    if (restored !== address) throw new Error(`restore gave ${restored}, expected ${address}`);
    log('restored the same address from the backup file');
    await page.waitForFunction(() => /** @type {any} */ (window).__flopAgentApp.getCtx().balance, null, { timeout: 90_000 });
    await shot(page, '07-VERIFY_HUMAN');

    // Quick grant (the network's real faucet; on testnet a claim the wallet signs), then reconcile the balance.
    if (net.quickGrant.signed) await fillSecret(page, '#claim-pass', passphrase);
    await page.click('#quick-grant');
    const afterClaim = await waitState(page, ['CLAIM_FAUCET', 'WAIT_FOR_BALANCE', 'FUNDED', 'GRANT_SESSION', 'FAUCET_REFUSED', 'FAUCET_UNAVAILABLE', 'FAUCET_UNCONFIRMED'], 60_000);
    await shot(page, `08-${afterClaim}`);
    let faucetEnd = await waitState(page, ['FUNDED', 'GRANT_SESSION', 'FAUCET_REFUSED', 'FAUCET_UNAVAILABLE', 'FAUCET_UNCONFIRMED'], 200_000);
    // A grant can queue at the faucet (testnet's held 3,000–32,000 pending grants on 26 Nov 2026, and one
    // claim had not landed 10 minutes later): "Check again" only re-reads the balance, never a second request
    // (as in claim()), so keep looking for up to 45 minutes. Giving up early strands the grant in a wallet
    // whose passphrase this run never keeps.
    const faucetDeadline = Date.now() + 45 * 60_000;
    for (let i = 1; faucetEnd === 'FAUCET_UNCONFIRMED' && Date.now() < faucetDeadline; i += 1) {
      log(`grant not seen yet: Check again (${i})`);
      await page.click('#check-again');
      faucetEnd = await waitState(page, ['FUNDED', 'GRANT_SESSION', 'FAUCET_UNCONFIRMED'], 200_000);
    }
    const attempt = await page.evaluate(() => /** @type {any} */ (window).__flopAgentApp.getCtx().faucet.attempt);
    log('faucet attempt', JSON.stringify(attempt));
    await shot(page, `09-${faucetEnd}`);
    if (faucetEnd !== 'FUNDED' && faucetEnd !== 'GRANT_SESSION') { log('stopping: faucet did not fund', faucetEnd); await browser.close(); process.exitCode = 1; return; }
    log(`grant on ${net.name}'s chain: ${await freeOnChainRetrying(address, net).catch(() => 'unknown (no read succeeded)')} planck`);
  }

  // Capped on-chain session + the session key's fee money: one passphrase, two owner signatures.
  await toSpendingLimit(page);
  await shot(page, '10-GRANT_SESSION');
  await fillSecret(page, '#grant-pass', passphrase);
  await page.click('#sign');
  await page.waitForFunction(() => {
    const c = /** @type {any} */ (window).__flopAgentApp.getCtx();
    return c.state === 'READY' || (c.state === 'GRANT_SESSION' && c.error && !document.querySelector('#sign[disabled]'));
  }, null, { timeout: 300_000 });
  const granted = await page.evaluate(() => {
    const c = /** @type {any} */ (window).__flopAgentApp.getCtx();
    return { state: c.state, error: c.error, session: c.session && { delegate: c.session.delegate, status: c.session.status, txHash: c.session.txHash, cap: c.session.capPlanck, fee: c.session.fee } };
  });
  log('after signing', JSON.stringify(granted));
  await shot(page, `11-after-sign-${granted.state}`);
  if (granted.state !== 'READY') { log('stopping before spending: no session or no fee money'); log('problems:', problems); await browser.close(); process.exitCode = 1; return; }
  // Only for the report: a refused read can never end the run here (the grant is spent on this wallet).
  const ownerBefore = await freeOnChainRetrying(address, net).catch(() => null);

  // Batch 1: two tasks in one batch. With nothing waiting, "Ask" starts the batch at once (27 Nov 2026); the
  // second task, added while it opens, joins it. The miner answers, then settles the channel cooperatively.
  await addTasks(page, [['ask', 'In two sentences, what is a blockchain validator?'], ['explain_token', 'ETH']]);
  await shot(page, '12-batch-started');
  await waitState(page, ['OPENING', 'SPENDING', ...RESTING.filter((x) => x !== 'READY'), 'MINER_UNAVAILABLE'], 30_000);
  await shot(page, '13-OPENING');
  // No miner free: the app waits 1, 2, 5, 5, 5 minutes by itself, so allow 40 minutes in all.
  const spending = await waitState(page, ['SPENDING', ...RESTING.filter((x) => x !== 'READY')], 2_400_000);
  await shot(page, `14-${spending}`);
  /** The follow-up asked while batch 1 held its channel: judged after the batch ends (a refusal re-queues it). */
  let heldFollowUp = null;
  if (spending === 'SPENDING') {
    // The queue empties and the channel is held open (until 330 s after it opened): a follow-up asked now
    // must ride the SAME channel, then "Finish now" settles it. Judged again from the chain below.
    const held = await page.waitForFunction(() => {
      const c = /** @type {any} */ (window).__flopAgentApp?.getCtx();
      if (!c) return null;
      if (c.state !== 'SPENDING') return c.state;
      return c.direct?.holdUntil != null && !c.tasks.some((/** @type {any} */ t) => t.status === 'running') ? 'HELD' : null;
    }, undefined, { timeout: 900_000 }).then((r) => r.jsonValue());
    if (held === 'HELD') {
      await shot(page, '15-SPENDING-held');
      const before = (await ctxOf(page)).tasks.filter((/** @type {any} */ t) => t.status === 'done').map((/** @type {any} */ t) => t.channelId);
      await addTasks(page, [['ask', 'In one sentence, what does a validator earn?']]);
      await page.waitForFunction(() => {
        const c = /** @type {any} */ (window).__flopAgentApp?.getCtx();
        const t = c?.tasks.at(-1);
        return c && (c.state !== 'SPENDING' || (t && t.status !== 'queued' && t.status !== 'running'));
      }, undefined, { timeout: 300_000 });
      const follow = (await ctxOf(page)).tasks.at(-1);
      log('follow-up while held', JSON.stringify({ status: follow.status, channelId: follow.channelId, batchChannels: [...new Set(before)] }));
      if (follow.status === 'queued') problems.push('the miner refused the follow-up in the held channel: it went back to the queue');
      heldFollowUp = { id: follow.id, channels: before };
      if ((await state(page)) === 'SPENDING' && (await page.isVisible('#stop'))) await page.click('#stop'); // "Finish now"
    } else {
      log('no hold seen: the batch left SPENDING as', held);
    }
    await waitState(page, ['SETTLING', ...RESTING.filter((x) => x !== 'READY')], 900_000);
    await shot(page, '15-SETTLING');
  }
  const end1 = await waitState(page, RESTING, 1_800_000);
  const c1 = await ctxOf(page);
  const batch1 = { end: end1, miner: c1.direct?.miner, passedOver: c1.spend?.passedOver, lastSettle: c1.direct?.lastSettle, tasks: c1.tasks.map((t) => ({ title: t.title, status: t.status, channelId: t.channelId, gn: t.gn, answer: t.answer?.slice(0, 400), error: t.error })) };
  log('batch 1', JSON.stringify(batch1, null, 1));
  if (readyFirstId) {
    // served ≥ 2: the purchase's own fresh readiness check reached the real miner (an open refused on chain would pass over it too).
    // …within the first round: after a counted wait the next round's readiness check would count too.
    const moved = batch1.miner === pinned.id && (batch1.passedOver ?? []).includes(readyFirstId) && served >= 2 && (c1.spend?.failures ?? 0) === 0;
    log(moved ? `NEXT MINER: ${readyFirstId} was passed over before any purchase (its purchase check reached it ${served - 1} time(s)) and ${pinned.id} took the batch` : `NEXT MINER not shown: batch 1 on ${batch1.miner}, passed over ${JSON.stringify(batch1.passedOver)}, readiness requests ${served}`);
    if (!moved) process.exitCode = 1;
  }
  if (heldFollowUp) {
    const f = c1.tasks.find((/** @type {any} */ t) => t.id === heldFollowUp.id);
    if (f?.status === 'done' && !heldFollowUp.channels.includes(f.channelId)) problems.push(`the follow-up was paid on a new channel ${f.channelId}, not the held one ${heldFollowUp.channels.join(', ')}`);
  }
  await shot(page, `16-after-batch-1-${end1}`);
  if (end1 !== 'READY') { log('stopping: batch 1 did not end in READY'); await browser.close(); process.exitCode = 1; return; }

  // The wallet's channels as the chain's indexer lists them after batch 1: batch 2 must add exactly one.
  // The explorer once answered with a web page instead of JSON (24 Nov 03:33 UTC), and testnet's was down for
  // ~25 minutes with its node (24 Nov): ask for up to 30 minutes, then return null (unknown) — never throw, a
  // throw here would end a funded run and leave batch 2's refund unsent.
  /** @type {boolean} */
  let explorerDown = false;
  /** @returns {Promise<string[]|null>} */
  const channelsOf = async () => {
    const until = Date.now() + 30 * 60_000;
    while (Date.now() < until) {
      try {
        const r = await fetch(`${net.explorer}/api/compute-channels?agent=${encodeURIComponent(address)}&limit=50`, { signal: AbortSignal.timeout(20_000) });
        if (r.ok && (r.headers.get('content-type') ?? '').includes('application/json')) return (await r.json()).data?.map((c) => c.channelId) ?? [];
        log(`explorer answered HTTP ${r.status} (${r.headers.get('content-type')}); retrying`);
      } catch (error) {
        log(`explorer: ${error.message}; retrying`);
      }
      await page.waitForTimeout(10_000);
    }
    explorerDown = true;
    log('the explorer did not answer with its channel list for 30 minutes: which channels this wallet holds is unknown');
    return null;
  };
  // Wait (≤ 60 s) until the indexer lists every channel batch 1 is known to have used.
  const batch1Known = [...(batch1.lastSettle?.channels ?? []), ...batch1.tasks.map((t) => t.channelId).filter(Boolean)];
  let afterBatch1 = await channelsOf();
  for (let i = 0; i < 6 && afterBatch1 && !batch1Known.every((id) => afterBatch1?.includes(id)); i += 1) { await page.waitForTimeout(10_000); afterBatch1 = await channelsOf(); }

  // Batch 2: reload while it settles. The page must reconcile from the chain, never pay twice, and
  // the channel must end settled by the miner or refunded to the owner.
  // "Ask" with nothing waiting starts the batch by itself.
  await addTasks(page, [['summarise', 'Flop is a network where people rent out GPUs to run AI models. Users pay in FLOP tokens for answers. Validators keep the chain running. A testnet is planned before the main launch.']]);
  // ...but not when a task was left waiting (a follow-up added just after the hold's time is up stays queued): then
  // "Ask" only queues, and "Run N tasks" starts the batch.
  if ((await state(page)) === 'READY' && (await page.isVisible('#use-flop'))) await page.click('#use-flop');
  const s2 = await waitState(page, ['SETTLING', ...RESTING.filter((x) => x !== 'READY')], 2_400_000);
  if (s2 !== 'SETTLING') { log('stopping: batch 2 never reached SETTLING', s2); await browser.close(); process.exitCode = 1; return; }
  await page.reload();
  const afterReload = await waitState(page, ['CHAIN_PENDING', 'READY'], 60_000);
  await shot(page, `17-after-reload-${afterReload}`);
  // CHAIN_PENDING is where the reload lands: wait for the app's own chain check to finish.
  const end2 = await waitState(page, RESTING.filter((x) => x !== 'CHAIN_PENDING'), 1_800_000);
  const c2 = await ctxOf(page);
  // Batch 2's channel from the chain's own record of this wallet's channels (the explorer API, used
  // only to find it; verify-channel re-reads every fact from the RPC): a turn that failed leaves no
  // channel id in the app, yet its escrow was paid and must come back. Exactly one new channel since
  // batch 1: none means the reload case went untested, two would mean batch 2 paid twice.
  /** @type {string[]} */
  let added = [];
  for (let i = 0; i < 12 && added.length === 0 && afterBatch1 && !explorerDown; i += 1) {
    const list = await channelsOf();
    if (!list) break;
    const before1 = afterBatch1;
    added = list.filter((id) => !before1.includes(id));
    if (added.length === 0) await page.waitForTimeout(10_000); // the indexer may lag the chain
  }
  if (added.length !== 1) log(`batch 2 added ${added.length} channel(s) on chain (must be exactly 1): ${JSON.stringify(added)}`);
  const channel2 = added.length === 1 ? added[0] : undefined;
  log('batch 2', JSON.stringify({ end: end2, channel: channel2, notice: c2.notice, tasks: c2.tasks.map((t) => ({ title: t.title, status: t.status, channelId: t.channelId, error: t.error })) }, null, 1));
  await shot(page, `18-after-batch-2-${end2}`);

  // Judge both channels from the chain, never from the app's summary. Batch 2 may need the
  // channel's window to pass and the app's refund (it asks every 5 minutes): up to 30 minutes.
  // Every channel the app says batch 1 settled, and every channel an answer came from.
  const channels1 = [...new Set([...(batch1.lastSettle?.channels ?? []), ...batch1.tasks.map((t) => t.channelId).filter(Boolean)])];
  const verdicts = {};
  // A cooperative settle can land, or finalize, a few minutes after the batch ends, and Flop's RPC can refuse
  // a connection for a while (testnet, 24 Nov): look again for up to 10 minutes before calling it a failure.
  // Every look re-reads the chain; a real mismatch (another payer, no session wrapper) fails each time.
  for (const ch of channels1) {
    const deadline = Date.now() + 10 * 60_000;
    while (!(verdicts[ch] = judge(ch)) && Date.now() < deadline) await page.waitForTimeout(60_000);
  }
  if (channel2) {
    const deadline = Date.now() + 30 * 60_000;
    verdicts[channel2] = false;
    while (Date.now() < deadline && !(verdicts[channel2] = judge(channel2, true))) await page.waitForTimeout(60_000);
  }
  const ownerAfter = await freeOnChainRetrying(address, net).catch(() => null);
  const ownerChange = ownerBefore !== null && ownerAfter !== null ? String(ownerAfter - ownerBefore) : 'unknown (a balance read failed)';
  log('verdicts', JSON.stringify(verdicts), '| owner balance change', ownerChange, 'planck');
  // Every answer whole (the log line above keeps 400 characters): a thinking model's answers are read, not only
  // judged on chain (a `<think>` block, or one cut off at the app's 400 tokens, needs an app change first).
  const answers = c2.tasks.map((/** @type {any} */ t) => ({ title: t.title, status: t.status, channelId: t.channelId ?? null, gn: t.gn ?? null, finishReason: t.finishReason ?? null, answer: t.answer ?? null, ...answerFlags(t) }));
  for (const a of answers) if (a.hard.length || a.soft.length) log(`answer "${a.title}" (${a.status}${a.finishReason ? `, ${a.finishReason}` : ''}): ${[...a.hard, ...a.soft.map((x) => `read: ${x}`)].join('; ')}`);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  writeFileSync(`${OUT}live-${net.name}-${stamp}.json`, JSON.stringify({ network: net.name, owner: address, delegate: granted.session.delegate, batch1, channel2, verdicts, answers, ownerBefore: ownerBefore === null ? null : String(ownerBefore), ownerAfter: ownerAfter === null ? null : String(ownerAfter), ownerChange }, null, 2));
  // Batch 2 must have bought a channel, or "reload while settling never pays twice" was not tested.
  // With the explorer down, batch 2's channel cannot be found: that alone is "not judged", never a failure.
  if (!channels1.length || Object.values(verdicts).some((ok) => !ok)) process.exitCode = 1;
  else if (!channel2 && process.exitCode !== 1) process.exitCode = explorerDown ? 2 : 1; // a failure already judged stays a failure

  if (thenMiners.length) {
    // Never let this part end the run before the stats check, and never let it change the exit code.
    // Each miner's result is written as soon as it is judged: a later throw keeps the answers already saved.
    const save = (/** @type {any[]} */ results) => writeFileSync(`${OUT}live-${net.name}-${stamp}-then.json`, JSON.stringify({ network: net.name, owner: address, miners: results }, null, 2));
    await proveMoreMiners({ page, net, address, miners: thenMiners, from: /** @type {any} */ (pinned), minerDown, channelsOf, save, explorerKnownDown: explorerDown })
      .catch((error) => { log(`--then stopped: ${String(error?.stack ?? error).slice(0, 400)}`); });
  }

  // Public stats: the wallet registered itself when its session was made.
  if (!(await statsListOwner(page.context(), address, statsUrl))) { log('the stats page does not list this wallet'); process.exitCode = 1; }
  await page.goto(statsUrl);
  await page.waitForSelector('.stats-grid, .error', { timeout: 60_000 });
  await shot(page, '19-STATS');
  log('problems:', realProblems().length ? realProblems() : 'none');
  await browser.close();
}

/**
 * What a reader must look at in an answer before its miner is listed. Hard flags fail the miner as the app asks
 * today: no answer, a `<think>` block, or a receipt whose finish reason is `length` (the miner's signed receipt says
 * the answer hit the app's 400-token max_tokens and was cut off). Soft hints are for reading, never a verdict: no
 * closing punctuation (lists, digits, URLs and emoji end that way too), and an opening that reads like reasoning
 * aloud (a Qwen3 miner given a plain-text turn answered "Okay, so the user is asking…", 26 Nov 2026).
 * @param {{ status: string, answer?: string|null, finishReason?: string }} task
 * @returns {{ hard: string[], soft: string[] }}
 */
function answerFlags(task) {
  if (task.status !== 'done') return { hard: [`not answered (${task.status})`], soft: [] };
  const text = (task.answer ?? '').trim();
  const hard = [];
  const soft = [];
  if (!text) hard.push('empty answer');
  if (/<\/?think>/i.test(text)) hard.push('thinking text (<think>) in the answer');
  if (task.finishReason === 'length') hard.push('cut off: the receipt\'s finish reason is "length" (max_tokens reached)');
  if (text && !/[.!?)"'’”*`\]]$/.test(text)) soft.push(`no closing punctuation: ends "${text.slice(-40)}"`);
  if (/^(okay|ok|alright|hmm+|so|let me|let's|first,? i)\b[\s,.]*(so,?\s+)?(the user|i need|i should|let me|let's|we need)/i.test(text)) soft.push(`opens like reasoning aloud: "${text.slice(0, 60)}"`);
  if (task.status === 'done' && !task.finishReason) soft.push('no finish reason on the receipt');
  return { hard, soft };
}

/**
 * `live --then`: one more batch on each miner in `miners`, in turn, on the same wallet and session. Before each,
 * the miner that was reachable is made to look down too and this one is let through, so the app's own picking
 * must reach it (the others all answer 502, as for --miner). One batch per miner: whenever the app would wait for
 * another miner or open another batch by itself ("Stop waiting", "Don't start another batch") it is stopped, so a
 * miner that takes a purchase and then refuses is never bought from again (the app would reopen on it: it is the
 * only one let through). Its channels are found on chain (the explorer's list for this wallet, before and after: a
 * channel whose turn failed still holds escrow) and each is judged as a cooperative settle paying that miner.
 * PROVEN needs every task asked of the miner (its two, plus any a skipped miner left queued) answered in those
 * channels with no hard flag. Results go to `save` after each miner. Verdicts here never change the exit code (a
 * screen too wide at 360 px still does: that is the app's own problem). A channel left unsettled is left to the
 * app's own refund by timeout (batch 2 already proves that path).
 * @param {{ page: import('playwright-core').Page, net: typeof NETWORKS.testnet, address: string, miners: Array<{id: string, address: string, model: string}>,
 *   from: {id: string}, minerDown: (route: import('playwright-core').Route) => Promise<void>, channelsOf: () => Promise<string[]|null>,
 *   save: (results: any[]) => void, explorerKnownDown?: boolean }} o
 */
async function proveMoreMiners({ page, net, address, miners, from, minerDown, channelsOf, save, explorerKnownDown = false }) {
  const results = [];
  let reachable = from;
  /** Once the explorer has failed for its whole 30-minute retry, it is not asked again (each ask costs 30 minutes). */
  let explorerDown = explorerKnownDown;
  const listChannels = async () => {
    if (explorerDown) return null;
    const list = await channelsOf();
    if (!list) explorerDown = true;
    return list;
  };
  for (const miner of miners) {
    /** @type {{ id: string, address: string, model: string, reached: boolean, end: string|null, channels: string[], verdicts: Record<string, boolean>, answers: any[], problems: string[], proven: boolean }} */
    const result = { id: miner.id, address: miner.address, model: miner.model, reached: false, end: null, channels: [], verdicts: {}, answers: [], problems: [], proven: false };
    results.push(result);
    const at = await state(page);
    if (at !== 'READY') {
      result.problems.push(`the app was in ${at}, not READY, so nothing was asked`);
      log(`--then ${miner.id}: NOT RUN (the app is in ${at})`);
      save(results);
      break; // the same for every later one
    }
    await page.unroute(`**/relay/${miner.id}/**`);
    await page.route(`**/relay/${reachable.id}/**`, minerDown);
    reachable = miner;
    log(`--then: paying ${miner.id} (${miner.address}); every other miner answers as down`);
    // Tasks a skipped miner left queued would make this batch longer than its two (and a batch that reaches its
    // 330 s stops with tasks unanswered): remove them. That miner's result was saved already.
    for (const t of (await ctxOf(page)).tasks.filter((/** @type {any} */ t) => t.status === 'queued')) {
      await page.click(`#remove-${t.id}`, { timeout: 5_000 }).catch(() => log(`--then: could not remove a leftover task (${t.title})`));
    }
    const before = await listChannels();
    // Channels the app already named (earlier batches, another miner's): never this miner's, explorer or not.
    const ctxBefore = await ctxOf(page);
    const known = new Set([...(ctxBefore.direct?.lastSettle?.channels ?? []), ...ctxBefore.tasks.map((/** @type {any} */ t) => t.channelId).filter(Boolean)]);
    const hadTask = new Set(ctxBefore.tasks.map((/** @type {any} */ t) => t.id));
    /** Tasks a skipped miner left queued: asked of this one too. */
    const carried = ctxBefore.tasks.filter((/** @type {any} */ t) => t.status === 'queued').map((/** @type {any} */ t) => t.id);
    await addTasks(page, [['ask', 'In two sentences, what does a GPU miner do on the Flop network?'], ['explain_token', 'BTC']]);
    // "Ask" starts a batch only when nothing was waiting: tasks a skipped miner left queued need "Run N tasks".
    if ((await state(page)) === 'READY' && (await page.isVisible('#use-flop'))) await page.click('#use-flop');
    const asked = [...carried, ...(await ctxOf(page)).tasks.filter((/** @type {any} */ t) => !hadTask.has(t.id)).map((/** @type {any} */ t) => t.id)];
    await shot(page, `30-then-${miner.id}-asked`);
    await page.waitForFunction(() => /** @type {any} */ (window).__flopAgentApp?.getCtx()?.state !== 'READY', null, { timeout: 30_000 }).catch(() => {});
    // Drive the one batch to rest: "Finish now" once the queue is empty and the channel held; "Stop waiting" or
    // "Don't start another batch" whenever the app would wait for, or open, another batch by itself.
    const deadline = Date.now() + 45 * 60_000;
    let shotUnavailable = false;
    for (let unread = 0; ;) {
      const c = await ctxOf(page).catch(() => null);
      // A page that stops answering (a crashed tab, a boot-failure screen) must not hold the run for ever (review R1).
      if (!c) {
        unread += 1;
        if (unread >= 30 || Date.now() > deadline) { result.end = 'unreadable'; result.problems.push('the page stopped answering'); break; }
        await page.waitForTimeout(2_000);
        continue;
      }
      unread = 0;
      if (RESTING.includes(c.state)) { result.end = c.state; break; }
      if (Date.now() > deadline) { result.end = c.state; result.problems.push(`still ${c.state} after 45 minutes`); break; }
      const held = c.state === 'SPENDING' && c.direct?.holdUntil != null && !c.tasks.some((/** @type {any} */ t) => t.status === 'running');
      // The Stop button read in one go: it can vanish at any moment (the hold ends, the settle finishes), and
      // Playwright's own element calls would then wait 30 s and throw.
      const stop = await page.evaluate(() => {
        const b = /** @type {HTMLButtonElement|null} */ (document.querySelector('#stop'));
        return b && b.getClientRects().length ? { enabled: !b.disabled, label: (b.textContent ?? '').trim() } : null;
      }).catch(() => null);
      if ((held || c.state === 'MINER_UNAVAILABLE' || c.state === 'SETTLING') && stop?.enabled) {
        if (c.state === 'MINER_UNAVAILABLE' && !shotUnavailable) { shotUnavailable = true; await shot(page, `31-then-${miner.id}-MINER_UNAVAILABLE`); }
        log(`--then ${miner.id}: ${c.state}${held ? ' (held)' : ''}: pressing "${stop.label}"`);
        await page.click('#stop', { timeout: 5_000 }).catch(() => {});
      }
      await page.waitForTimeout(2_000);
    }
    await shot(page, `32-then-${miner.id}-${result.end}`);
    const c = await ctxOf(page);
    // Its channels: what the chain's indexer adds for this wallet (it may lag), else the ones the app names.
    const named = [...new Set([...(c.direct?.lastSettle?.channels ?? []), ...c.tasks.filter((/** @type {any} */ t) => t.status === 'done' && t.channelId).map((/** @type {any} */ t) => t.channelId)])]
      .filter((id) => !known.has(id));
    /** @type {string[]} */
    let added = [];
    if (before) {
      for (let i = 0; i < 12; i += 1) {
        const list = await listChannels();
        if (!list) break;
        added = list.filter((id) => !before.includes(id) && !known.has(id)); // an earlier batch's channel indexed late is not this one
        if (added.length && named.every((id) => added.includes(id))) break;
        await page.waitForTimeout(10_000);
      }
    }
    if (!added.length) added = named.filter((id) => !(before ?? []).includes(id));
    result.channels = added;
    if (added.length) result.reached = true;
    else result.problems.push('not reached: no channel bought (not ready, or refused before any purchase)');
    for (const ch of added) {
      const until = Date.now() + 10 * 60_000;
      while (!(result.verdicts[ch] = verifyChannel(ch, address, false, net.name, miner.address)) && Date.now() < until) await page.waitForTimeout(60_000);
    }
    result.answers = asked.map((id) => c.tasks.find((/** @type {any} */ t) => t.id === id)).filter(Boolean)
      .map((/** @type {any} */ t) => ({ title: t.title, status: t.status, channelId: t.channelId ?? null, gn: t.gn ?? null, finishReason: t.finishReason ?? null, answer: t.answer ?? null, ...answerFlags(t) }));
    const inItsChannels = result.answers.every((a) => a.status !== 'done' || added.includes(a.channelId));
    if (!inItsChannels) result.problems.push('an answer came from a channel not bought from this miner');
    result.proven = added.length > 0 && added.every((ch) => result.verdicts[ch]) && result.answers.length === asked.length
      && result.answers.every((a) => a.status === 'done' && !a.hard.length) && inItsChannels;
    log(`--then ${miner.id}: ${result.proven ? 'PROVEN' : 'NOT PROVEN'} — channels ${JSON.stringify(result.verdicts)}; answers ${result.answers.map((a) => `${a.status}${a.gn ? ` ${a.gn} G_n` : ''}${a.finishReason ? ` ${a.finishReason}` : ''}${a.hard.length ? ` [${a.hard.join('; ')}]` : ''}${a.soft.length ? ` (read: ${a.soft.join('; ')})` : ''}`).join(', ') || 'none'}${result.problems.length ? `; ${result.problems.join('; ')}` : ''}`);
    save(results);
  }
  return results;
}

/** Create a wallet through the UI and finish the backup; ends in VERIFY_HUMAN. */
async function createWallet(page, passphrase, { url = DEVNET, waitForBalance = true } = {}) {
  await page.goto(url);
  await waitState(page, 'LANDING', 30_000);
  await page.click('#start');
  await page.fill('#pass1', passphrase);
  await page.fill('#pass2', passphrase);
  await page.click('#create');
  await waitState(page, 'BACKUP');
  await Promise.all([page.waitForEvent('download'), page.click('#download')]);
  const words = await page.$$eval('#words li', (lis) => lis.map((li) => li.textContent.trim()));
  const positions = await page.evaluate(() => /** @type {any} */ (window).__flopAgentApp.getCtx().backup.checkPositions);
  for (const p of positions) await page.fill(`#check${p}`, words[p - 1]);
  await page.click('#check');
  await page.click('#backup-done');
  await waitState(page, 'VERIFY_HUMAN');
  // On a network this build's SDK cannot read (testnet, 24 Nov 2026) the balance read is refused, so
  // the caller decides what to wait for instead.
  if (waitForBalance) await page.waitForFunction(() => /** @type {any} */ (window).__flopAgentApp.getCtx().balance, null, { timeout: 90_000 });
  return page.evaluate(() => /** @type {any} */ (window).__flopAgentApp.getCtx().wallet.address);
}

const json = (status, body, headers = {}) => ({ status, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*', ...headers }, body: JSON.stringify(body) });
const ctxOf = (page) => page.evaluate(() => /** @type {any} */ (window).__flopAgentApp.getCtx());

async function states() {
  const pass = () => `e2e-${randomBytes(12).toString('base64url')}`;

  // 1) Reload while a faucet request is in flight: it must resume as WAIT_FOR_BALANCE and never
  //    send a second request; then the grant can't be confirmed → FAUCET_UNCONFIRMED → hub, locked.
  {
    const { browser, page } = await open();
    await createWallet(page, pass());
    let fundCalls = 0;
    let fundSeen;
    const fundInFlight = new Promise((resolve) => { fundSeen = resolve; });
    await page.route(devnetFaucet('/fund'), async (route) => {
      fundCalls += 1;
      fundSeen();
      await new Promise((r) => setTimeout(r, 20_000));
      await route.abort('failed').catch(() => {});
    });
    await page.click('#quick-grant');
    await waitState(page, 'CLAIM_FAUCET');
    // Reload only once the request has really left the page (the SDK checks /chain first, 2-3.5 s).
    await Promise.race([fundInFlight, new Promise((_, reject) => setTimeout(() => reject(new Error('no /fund request within 60 s')), 60_000))]);
    await shot(page, '20-CLAIM_FAUCET-in-flight');
    await page.reload();
    await waitState(page, 'WAIT_FOR_BALANCE', 60_000);
    await shot(page, '21-WAIT_FOR_BALANCE-after-reload');
    await waitState(page, 'FAUCET_UNCONFIRMED', 200_000);
    log(`faucet /fund calls across the reload: ${fundCalls} (must be exactly 1)`);
    if (fundCalls !== 1) throw new Error(`expected exactly 1 /fund request across the reload, saw ${fundCalls}`);
    await shot(page, '22-FAUCET_UNCONFIRMED');
    await page.click('#back');
    await waitState(page, 'VERIFY_HUMAN');
    await page.waitForSelector('#quick-locked');
    await shot(page, '23-VERIFY_HUMAN-quick-grant-locked');
    await browser.close();
  }

  // 1b) Reload during BACKUP while the browser refuses to save: the unsaved wallet is dropped, that
  //     save fails, the screen freezes, and "Forget this device" is still offered as the way out.
  {
    const { browser, page } = await open();
    await page.goto(DEVNET);
    await waitState(page, 'LANDING', 30_000);
    await page.click('#start');
    const p = pass();
    await page.fill('#pass1', p);
    await page.fill('#pass2', p);
    await page.click('#create');
    await waitState(page, 'BACKUP');
    await page.addInitScript(() => { Storage.prototype.setItem = () => { throw new DOMException('The quota has been exceeded.', 'QuotaExceededError'); }; });
    await page.reload();
    await page.waitForSelector('main.stopped[inert]', { timeout: 30_000 });
    await shot(page, '43-CREATE_WALLET-storage-refused-no-wallet');
    await page.click('#forget');
    await page.click('#forget-yes');
    await waitState(page, 'LANDING');
    if (await page.$('.error.fatal, main[inert]')) throw new Error('still frozen after "Forget this device" (no wallet yet)');
    await shot(page, '44-LANDING-after-forget-no-wallet');
    await browser.close();
  }

  // 2) Faucet refusal, as devnet's faucet really sends it (test/fixtures/faucet/devnet-429-address-cooldown.json).
  {
    const { browser, page } = await open();
    await createWallet(page, pass());
    await page.route(devnetFaucet('/fund'), (route) => route.fulfill(json(429, { success: false, error: 'Address funded recently; retry in 1439 min', reason: 'address_cooldown', action: 'retry_later', retryAfterSeconds: 86296 }, { 'Retry-After': '86296', 'X-Flop-Refusal-Reason': 'address_cooldown', 'Access-Control-Expose-Headers': 'Retry-After' })));
    await page.click('#quick-grant');
    await waitState(page, 'FAUCET_REFUSED');
    const said = await page.textContent('#app');
    if (!said.includes('Flop\'s faucet already gave this wallet FLOP recently.') || !said.includes('again after')) throw new Error(`FAUCET_REFUSED does not say it plainly: ${said}`);
    await shot(page, '24-FAUCET_REFUSED');
    await browser.close();
  }

  // 3) Faucet unreachable before sending (chain identity check fails) → Retry → real grant.
  const { browser, context, page, problems } = await open();
  watchApp(page);
  const passphrase = pass();
  const address = await createWallet(page, passphrase);
  log('states wallet', address);
  await page.route(devnetFaucet('/chain'), (route) => route.fulfill(json(503, { error: 'unavailable' })));
  await page.click('#quick-grant');
  await waitState(page, 'FAUCET_UNAVAILABLE', 60_000);
  await shot(page, '25-FAUCET_UNAVAILABLE');
  await page.unroute(devnetFaucet('/chain'));
  await page.click('#retry');
  let funded = await waitState(page, ['FUNDED', 'GRANT_SESSION', 'FAUCET_REFUSED', 'FAUCET_UNCONFIRMED'], 200_000);
  await shot(page, `26-${funded}`);
  // Devnet's faucet often pays minutes after its answer timed out (24 Nov: a grant landed after the run
  // gave up). Do what a person would: "Check again", which re-reads the balance and never asks twice.
  for (let i = 1; i <= 4 && funded === 'FAUCET_UNCONFIRMED'; i += 1) {
    log(`faucet grant not seen yet: Check again (${i} of 4)`);
    await page.click('#check-again');
    funded = await waitState(page, ['FUNDED', 'GRANT_SESSION', 'FAUCET_UNCONFIRMED'], 200_000);
  }
  if (funded !== 'FUNDED' && funded !== 'GRANT_SESSION') { log('states: no real grant, stopping', JSON.stringify((await ctxOf(page)).faucet)); await browser.close(); process.exitCode = 1; return; }

  // 4) GRANT_SESSION: limit too high, too low, wrong passphrase, then a real session and the real
  //    fee transfer to the session key → READY.
  await toSpendingLimit(page);
  await page.fill('#cap', '9999');
  await page.fill('#grant-pass', passphrase);
  await page.click('#sign');
  await waitError(page, 'more than your balance');
  await shot(page, '27-GRANT_SESSION-limit-too-high');
  await page.fill('#cap', '1');
  await page.fill('#grant-pass', passphrase);
  await page.click('#sign');
  await waitError(page, 'at least');
  await shot(page, '27-GRANT_SESSION-limit-too-low');
  await page.fill('#cap', '5');
  await page.fill('#grant-pass', `${passphrase}x`);
  await page.click('#sign');
  await waitError(page, 'passphrase');
  await shot(page, '28-GRANT_SESSION-wrong-passphrase');
  await page.fill('#grant-pass', passphrase);
  await page.click('#sign');
  await page.waitForSelector('.steps li.doing', { timeout: 30_000 });
  await shot(page, '29-GRANT_SESSION-signing');
  const setUp = await waitState(page, ['READY'], 300_000).catch(async () => (await ctxOf(page)).state);
  const s1 = (await ctxOf(page)).session;
  log('real on-chain session', JSON.stringify({ state: setUp, delegate: s1?.delegate, status: s1?.status, txHash: s1?.txHash, fee: s1?.fee }));
  if (setUp !== 'READY') throw new Error(`session set-up ended in ${setUp}: ${JSON.stringify((await ctxOf(page)).error)}`);
  const feeMoney = await waitFreeOnChain(s1.delegate, (b) => b >= DIRECT.feeMinPlanck);
  log('session key balance on chain', String(feeMoney));
  if (feeMoney === null) throw new Error('the last read of the chain failed, so whether the fee transfer reached the session key is unknown');
  if (feeMoney < DIRECT.feeMinPlanck) throw new Error('the fee transfer did not reach the session key');
  await shot(page, '30-READY');

  // 5) No miner reachable (the relay answers 502) → MINER_UNAVAILABLE, waiting 1 minute → Stop → READY.
  //    Nothing is paid: the miner is picked before any channel opens.
  await page.route('**/relay/**', (route) => route.fulfill({ status: 502, contentType: 'application/json', body: '{"error":"miner_unreachable"}' }));
  //    The Forget box opened in READY closes when the batch starts: its payment summary was read in
  //    READY, and a batch can leave a channel unsettled (review of e6330ca, 24 Nov). With nothing waiting,
  //    "Ask" starts the batch (27 Nov 2026); a second task added during the wait stays queued for part 6.
  await page.click('#kind-ask');
  await page.fill('#task-input', 'What is a validator?');
  await page.click('#forget');
  await page.waitForSelector('#forget-yes');
  await page.click('#add-task');
  await waitState(page, 'MINER_UNAVAILABLE', 120_000);
  if (await page.$('#forget-yes') || !(await page.$('#forget'))) throw new Error('the Forget box stayed open (with its old payment summary) after a batch started');
  await addTasks(page, [['ask', 'What is a miner?']]);
  await shot(page, '31-MINER_UNAVAILABLE');
  await page.click('#stop');
  await waitState(page, 'READY');

  // 6) A reload mid-batch → CHAIN_PENDING: the journal is reconciled from the chain before anything
  //    else. Flop's RPC is held off, so the check fails and repeats every 30 s; once it answers → READY.
  let rpcBlocked = true;
  await page.routeWebSocket(/rpc\.devnet\.flop\.network/, (ws) => { if (rpcBlocked) ws.close({ code: 1011, reason: 'held off by the test' }); else ws.connectToServer(); });
  await reloadWith(page, { state: 'SPENDING', runFirstQueued: true });
  await waitState(page, 'CHAIN_PENDING', 60_000);
  await page.waitForSelector('article.answer.unknown');
  await shot(page, '32-CHAIN_PENDING-reload-mid-batch');
  rpcBlocked = false;
  await waitState(page, 'READY', 180_000);
  await shot(page, '33-READY-after-chain-check');

  // 7) PAUSED after "Flop's network looks behind": the health check needs a ready miner, so it keeps
  //    failing while the relay answers 502; once it answers → READY at the next 30 s check.
  await reloadWith(page, { state: 'PAUSED', error: { code: 'STALE_HEAD' } });
  await waitState(page, 'PAUSED', 60_000);
  await page.waitForTimeout(3_000); // the first health check has run (and failed)
  if (await state(page) !== 'PAUSED') throw new Error('PAUSED did not hold while no miner answers');
  await shot(page, '34-PAUSED-stale-head');
  // The health check needs a ready miner. When the devnet miner itself is down (its tunnel answered
  // HTTP 530 on 23–24 Nov), the check gets the miner's real proof captured on 23 Nov instead, and the
  // log says so: this part tests the app's PAUSED → READY edge, `smoke` checks the live miner. The
  // miner is asked from here (Node's fetch, not the page), so a down miner leaves no console error.
  // As in `smoke`, only a 5xx means the miner is down; anything else (no answer, a 4xx from a broken
  // relay) fails the run. Against *.pages.dev the bot check can refuse this Node request (403): run
  // `states` against a local server.
  const probe = await fetch(`${BASE}relay/${NETWORKS.devnet.miners[0].id}/session/info-proof`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ challenge: randomBytes(32).toString('hex') }),
  }).then((r) => r.status, () => 0);
  if (probe !== 200 && probe < 500) throw new Error(`part 7: the relay answered ${probe}, neither the miner's proof nor a down miner`);
  if (probe === 200) await page.unroute('**/relay/**');
  else {
    log(`part 7: the devnet miner is down (relay answered ${probe}); the health check gets its proof captured on 23 Nov (test/fixtures/miner/info-proof.live.json)`);
    const captured = readFileSync(new URL('../test/fixtures/miner/info-proof.live.json', import.meta.url), 'utf8');
    await page.route('**/relay/*/session/info-proof', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: captured }));
  }
  await waitState(page, 'READY', 120_000);
  await page.unroute('**/relay/**');
  await page.unroute('**/relay/*/session/info-proof');
  await shot(page, '35-READY-after-pause');

  // 8) NEEDS_FEES → "Send the fee money": the key already holds enough, so nothing is sent → READY.
  await reloadWith(page, { state: 'NEEDS_FEES', error: { code: 'NEEDS_FEES' } });
  await waitState(page, 'NEEDS_FEES', 60_000);
  await shot(page, '36-NEEDS_FEES');
  await page.fill('#fee-pass', passphrase);
  await page.click('#top-up');
  await waitState(page, 'READY', 120_000);
  await shot(page, '37-READY-after-top-up');

  // 9) DONE_THIS_WEEK; a second tab is refused while this one is open; "Get more FLOP" → VERIFY_HUMAN.
  await reloadWith(page, { state: 'DONE_THIS_WEEK', error: { code: 'BUDGET_USED' } });
  await waitState(page, 'DONE_THIS_WEEK', 60_000);
  // The limit is used up: ending the session to set a new limit is the main action (review 24 Nov).
  // As the main button it says where it leads (27 Nov 2026): "Turn off and set a new limit"; it opens the passphrase panel.
  if ((await page.textContent('#revoke-open.primary').catch(() => null)) !== 'Turn off and set a new limit') problems.push('DONE_THIS_WEEK: "Turn off and set a new limit" is not the main action');
  await shot(page, '38-DONE_THIS_WEEK');
  const second = await context.newPage();
  await second.goto(DEVNET);
  await second.waitForSelector('#other-tab', { timeout: 30_000 });
  await second.screenshot({ path: `${OUT}39-second-tab.png` });
  log('screenshot 39-second-tab');
  await second.close();
  await page.click('#get-more');
  await waitState(page, 'VERIFY_HUMAN');
  await shot(page, '40-VERIFY_HUMAN-after-done');
  await page.setViewportSize({ width: 1280, height: 900 });
  await shot(page, '41-desktop-width');
  await page.setViewportSize({ width: 420, height: 900 });

  // 10) Back to spending with the session already on chain (one signature, nothing new sent), then
  //     revoke it for real: the session key's leftover fee money must come back to the owner.
  await page.click('#use-my-flop');
  await waitState(page, 'FUNDED');
  await page.click('#set-up');
  await waitState(page, 'GRANT_SESSION');
  await page.fill('#grant-pass', passphrase);
  await page.click('#sign');
  await waitState(page, 'READY', 60_000);
  const ownerBefore = await freeOnChain(address);
  await page.click('#revoke-open');
  await page.fill('#revoke-pass', passphrase);
  await page.click('#revoke');
  await waitState(page, 'GRANT_SESSION', 240_000);
  await shot(page, '42-GRANT_SESSION-after-revoke');
  let left = await freeOnChain(s1.delegate);
  for (let i = 0; i < 18 && left >= DIRECT.feeMinPlanck; i += 1) { await page.waitForTimeout(10_000); left = await freeOnChain(s1.delegate); }
  const ownerAfter = await freeOnChain(address);
  log('after revoke: session key', String(left), 'planck; owner change', String(ownerAfter - ownerBefore), 'planck; notice', (await ctxOf(page)).notice);
  if (left >= DIRECT.feeMinPlanck) problems.push(`the session key still holds ${left} planck 3 minutes after the revoke (no sweep)`);
  // The session registered itself for the public stats when it was made (part 4).
  if (!(await statsListOwner(context, address))) problems.push('the stats page does not list this wallet');

  // 11) The browser stops saving → red banner and nothing more is sent; "Forget this device"
  //     starts saving afresh, so the banner goes (removing keys still works when writing doesn't).
  await reloadWith(page, { state: 'VERIFY_HUMAN' });
  await waitState(page, 'VERIFY_HUMAN', 60_000);
  // Wait for the balance read the reload started: if its save lands after storage breaks, the
  // screen freezes before the click below (seen 23 Nov with SDK 0.9.0).
  await page.evaluate(() => /** @type {any} */ (window).__flopAgentApp.idle());
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException('The quota has been exceeded.', 'QuotaExceededError'); }; });
  await page.click('#verified-claimed');
  await page.waitForSelector('.error.fatal', { timeout: 30_000 });
  if (!(await page.$('main.stopped[inert]'))) throw new Error('the screen under the storage banner is not frozen');
  await shot(page, '43-storage-refused');
  await page.click('#forget');
  await page.click('#forget-yes');
  await waitState(page, 'LANDING');
  if (await page.$('.error.fatal, main[inert]')) throw new Error('the storage banner or the frozen screen is still up after "Forget this device"');
  await shot(page, '44-LANDING-after-forget');
  // Errors this run causes on purpose: the faucet's /chain answering 503 (part 3), the relay
  // answering 502 (parts 5 and 7) and Flop's RPC held off (part 6). Anything else fails the run.
  const induced = (p) => /status of 50[23] \(|held off by the test/.test(p);
  log('caused on purpose:', problems.filter(induced).length);
  const real = problems.filter((p) => !induced(p));
  log('problems:', real.length ? real : 'none');
  await browser.close();
  if (real.length) process.exitCode = 1;
}

/**
 * Set the saved state (localStorage) and reload, so resume() and the real effects run from there.
 * Waits for the app to be idle first, so no save of its own lands in between.
 * @param {any} page @param {{state: string, error?: any, runFirstQueued?: boolean}} patch
 */
async function reloadWith(page, patch) {
  await page.evaluate(() => /** @type {any} */ (window).__flopAgentApp.idle());
  await page.evaluate((p) => {
    const key = 'flop-agent-app/v1'; // devnet's key (storage.js)
    const saved = JSON.parse(/** @type {string} */ (localStorage.getItem(key)));
    saved.state = p.state;
    saved.error = p.error ?? null;
    if (p.runFirstQueued) {
      const t = saved.tasks.find((x) => x.status === 'queued');
      if (t) { t.status = 'running'; t.attempts += 1; }
    }
    localStorage.setItem(key, JSON.stringify(saved));
  }, patch);
  await page.reload();
}

/**
 * The direct-pay probe (Task 6 gate): builds e2e/probe into e2e/out/probe, opens it on the server
 * started with `PROBE=1 npm start`, and waits up to 45 minutes for its one result line. Uses a NEW
 * throwaway devnet wallet (faucet, session, fee money, two paid answers), so run it sparingly; `--miner <id>`
 * pays that allowlisted miner instead of the first. Exit 0 only when at least one channel closed; judge it from
 * the chain with e2e/verify-channel.mjs.
 */
async function probe() {
  // A missing or unknown name, or any other argument (`--miner=noeud`, a typo), stops the run: a "noeud probe"
  // must never quietly pay the first miner.
  const extra = process.argv.slice(3).filter((a, i, all) => a !== '--miner' && all[i - 1] !== '--miner');
  if (extra.length) throw new Error(`probe: unknown argument ${extra.join(', ')} (known: --miner <id>)`);
  const minerId = flagValue('--miner');
  if (minerId && !NETWORKS.devnet.miners.some((m) => m.id === minerId)) throw new Error(`--miner ${minerId}: not an allowlisted devnet miner (${NETWORKS.devnet.miners.map((m) => m.id).join(', ')})`);
  const appDir = fileURLToPath(new URL('..', import.meta.url));
  execFileSync(process.execPath, ['build.mjs', 'e2e/probe/entry.js', 'e2e/out/probe/probe.js'], { cwd: appDir, stdio: 'inherit' });
  copyFileSync(new URL('./probe/index.html', import.meta.url), new URL('./out/probe/index.html', import.meta.url));
  const { browser, page, problems } = await open();
  const done = new Promise((resolve) => {
    page.on('console', (m) => {
      const text = m.text();
      if (!text.startsWith('[probe')) return;
      log(text.length > 400 ? `${text.slice(0, 400)}…` : text);
      if (text.startsWith('[probe-result]') || text.startsWith('[probe-error]')) resolve(text);
    });
  });
  // --miner <id>: pay that allowlisted miner instead of the first one.
  await page.goto(`${BASE}__probe/index.html${minerId ? `?miner=${encodeURIComponent(minerId)}` : ''}`);
  const timeout = new Promise((resolve) => { setTimeout(() => resolve('[probe-error] no result within 45 minutes'), 45 * 60_000).unref(); });
  const line = await Promise.race([done, timeout]);
  const file = `${OUT}probe-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  if (line.startsWith('[probe-result]')) {
    const result = JSON.parse(line.slice('[probe-result]'.length));
    writeFileSync(file, JSON.stringify(result, null, 2));
    log('probe result saved to', file, '| closed channels:', JSON.stringify(result.close?.closed ?? []));
    if (!(result.close?.closed?.length > 0)) process.exitCode = 1;
  } else {
    writeFileSync(file, JSON.stringify({ error: line }, null, 2));
    log('probe failed; details saved to', file);
    process.exitCode = 1;
  }
  log('problems:', problems.length ? problems : 'none');
  await browser.close();
}

/**
 * Claim the network's free grant with a throwaway wallet and judge it FROM THE CHAIN, which no other mode
 * does: `states` answers the faucet with stubs, `live` claims only on the way to paying a miner. Devnet's
 * is the anonymous lane (one tap); testnet's is the agent lane, signed by the wallet's own key, so this
 * types the throwaway wallet's passphrase first, as a person would.
 *
 *   node e2e/drive.mjs claim [devnet|testnet]     (default devnet)
 *
 * Real grants: one per address per 24 h, and on testnet one per client IP per 24 h in practice (26 Nov
 * 2026) — so run it sparingly, and never as part of a loop.
 * Exit 0 = the chain shows the grant; 1 = judged, and it is not there; 2 = not judged (this build cannot
 * read that network's chain, so it cannot even ask — see `readable` in src/config.js; or real browsers cannot
 * reach the faucet's claim route, so a claim from this harness, whose preflights Playwright answers itself,
 * would prove nothing and spend the day's grant; or the chain could not be read before or after the claim).
 */
async function claim() {
  const net = NETWORKS[/** @type {'devnet'|'testnet'} */ (process.argv[3] ?? 'devnet')];
  if (!net || net.status !== 'live') throw new Error('usage: node e2e/drive.mjs claim [devnet|testnet]');
  if (!net.readable) {
    log(`${net.name}: this build cannot read its chain (readable: false in src/config.js), so it has no way to claim there — nothing to judge`);
    process.exitCode = 2;
    return;
  }
  if (net.quickGrant.signed) {
    const real = await faucetFromRealBrowser(`${APP}?network=${net.name}`, net.faucet);
    log(`can a real browser send ${net.name}'s faucet claim? ${real.reached ? `yes (HTTP ${real.status} to an empty claim)` : `NO: ${real.error} ${real.console.join(' | ')}`}`);
    if (real.cspBlocked) { log(`FAIL: this app's own Content-Security-Policy blocks ${net.faucet}`); process.exitCode = 1; return; }
    // The screens offer the claim only where config.js says a browser can send it.
    if (!net.quickGrant.browserClaim) {
      log(`NOT JUDGED: src/config.js says ${net.name}'s faucet takes no claim from a browser (quickGrant.browserClaim: false), so the app offers none${real.reached ? ' — but a real browser gets through now: set it to true' : ''}; no claim sent`);
      process.exitCode = 2;
      return;
    }
    if (!real.reached) {
      log(`NOT JUDGED: ${real.ran ? `${net.name}'s faucet refuses real browsers, so a claim from here would only pass because Playwright answers the preflight itself` : 'the real-browser check could not load the page'}; no claim sent`);
      process.exitCode = 2;
      return;
    }
  }
  const { browser, page, realProblems } = await open();
  watchApp(page);
  const passphrase = `e2e-${randomBytes(12).toString('base64url')}`;
  const address = await createWallet(page, passphrase, { url: `${APP}?network=${net.name}` });
  log(`${net.name} throwaway wallet`, address);
  const before = await freeOnChainRetrying(address, net).catch(() => null);
  if (before === null) {
    log(`NOT JUDGED: ${net.name}'s chain could not be read before the claim; no claim sent`);
    process.exitCode = 2;
    await browser.close();
    return;
  }
  log('balance on chain before the claim (planck):', String(before));
  await shot(page, '40-VERIFY_HUMAN-before-claim');

  // One tap, one request. Everything after a lost answer is a balance re-read ("Check again"), never a
  // second request: the faucet's cooldowns are per address AND per client IP.
  if (net.quickGrant.signed) await page.fill('#claim-pass', passphrase);
  await page.click('#quick-grant');
  let ended = await waitState(page, ['FUNDED', 'GRANT_SESSION', 'FAUCET_REFUSED', 'FAUCET_UNAVAILABLE', 'FAUCET_UNCONFIRMED'], 240_000);
  await shot(page, `41-${ended}`);
  for (let i = 1; i <= 4 && ended === 'FAUCET_UNCONFIRMED'; i += 1) {
    log(`grant not seen yet: Check again (${i} of 4)`);
    await page.click('#check-again');
    ended = await waitState(page, ['FUNDED', 'GRANT_SESSION', 'FAUCET_UNCONFIRMED'], 200_000);
    await shot(page, `42-${ended}-${i}`);
  }
  log('the app ended in', ended, JSON.stringify((await ctxOf(page)).faucet?.attempt ?? null).slice(0, 300));

  // The app's own screen is not the proof: read the same wallet's balance on the same network from Node.
  const after = await waitFreeOnChain(address, (b) => b > before, net);
  if (after === null) {
    log(`NOT JUDGED: the last read of ${net.name}'s chain failed, so whether the grant landed is unknown (read its balance again later; never claim twice)`);
    process.exitCode = 2;
    await browser.close();
    return;
  }
  const gained = after - before;
  log(`balance on ${net.name} after the claim (planck): ${after} (granted ${gained} = ${Number(gained) / 1e18} FLOP)`);
  if (gained <= 0n) {
    log(`FAIL: the ${net.name} chain shows no grant for ${address} after the app ended in ${ended}`);
    process.exitCode = 1;
  } else {
    log(`OK: the ${net.name} chain holds the grant, judged on ${net.rpc} (app state ${ended})`);
  }
  const problems = realProblems();
  log('problems:', problems.length ? problems : 'none');
  if (problems.length) process.exitCode = 1;
  await browser.close();
}

// ── "Give an AI agent a limit", for real (mode `agents`) ─────────────────────────────────────
// The app's own summary is never the proof: every verdict below comes from a separate connection to
// the chain (@polkadot/api with the node's metadata, never the SDK and never the app's code).

const PLANCK = 10n ** 18n;
const same = (a, b) => encodeAddress(decodeAddress(a), 42) === encodeAddress(decodeAddress(b), 42);
const big = (v) => BigInt(String(v ?? 0));
const flopOf = (planck) => `${Number(planck) / 1e18} FLOP`;

/** One session row (owner + delegate) as the chain stores it, decoded with the node's own metadata. */
async function sessionRow(api, owner, delegate) {
  const raw = await /** @type {any} */ (api.query).flopSessionKeys.sessions(owner, delegate);
  if (!raw || raw.isNone) return null;
  const d = raw.unwrap().toJSON();
  const pick = (snake, camel) => d[snake] ?? d[camel];
  /** @type {string[]} */
  const pallets = pick('allowed_pallets', 'allowedPallets') ?? [];
  return {
    owner: pick('owner', 'owner'), delegate: pick('delegate', 'delegate'),
    active: pick('active', 'active'),
    spendingCap: big(pick('spending_cap', 'spendingCap')), perTxLimit: big(pick('per_tx_limit', 'perTxLimit')),
    dailyCap: big(pick('daily_cap', 'dailyCap')), spent: big(pick('spent', 'spent')),
    epochSpent: big(pick('epoch_spent', 'epochSpent')), epochStart: Number(pick('epoch_start', 'epochStart')),
    expiresAt: Number(pick('expires_at', 'expiresAt')),
    allowedPalletsHex: pallets, allowedPallets: pallets.map((p) => u8aToString(hexToU8a(p))),
  };
}

/** A row in plain words for the log (amounts in FLOP; the pallet list as stored and as text). */
const rowText = (r) => (r ? JSON.stringify({
  active: r.active, cap: flopOf(r.spendingCap), perPayment: flopOf(r.perTxLimit), perDay: flopOf(r.dailyCap),
  spent: flopOf(r.spent), epochStart: r.epochStart, endBlock: r.expiresAt, palletsStored: r.allowedPalletsHex, pallets: r.allowedPallets,
}) : 'none');

/**
 * Every call the owner signed in blocks [from, to], with its own events (the chain's record, read block
 * by block). A block this node has no hash for yet makes the scan fail loudly rather than skip it.
 */
async function ownerCalls(api, owner, from, to) {
  const found = [];
  for (let n = from; n <= to; n += 8) {
    const heights = [];
    for (let k = n; k <= Math.min(n + 7, to); k += 1) heights.push(k);
    const blocks = await Promise.all(heights.map(async (k) => {
      const hash = await api.rpc.chain.getBlockHash(k);
      if (hash.isEmpty) throw new Error(`block ${k}: this node has no hash for it yet`);
      return { k, hash, block: await api.rpc.chain.getBlock(hash) };
    }));
    for (const { k, hash, block } of blocks) {
      const extrinsics = block.block.extrinsics;
      for (let i = 0; i < extrinsics.length; i += 1) {
        const ext = extrinsics[i];
        if (!ext.isSigned || !same(ext.signer.toString(), owner)) continue;
        const at = await api.at(hash);
        const events = (/** @type {any[]} */ (/** @type {unknown} */ (await at.query.system.events())))
          .filter((r) => r.phase.isApplyExtrinsic && r.phase.asApplyExtrinsic.eqn(i))
          .map((r) => ({ section: r.event.section, method: r.event.method, data: r.event.data.toJSON() }));
        found.push({
          block: k, blockHash: hash.toHex(), index: i, hash: ext.hash.toHex(), nonce: ext.nonce.toNumber(),
          call: `${ext.method.section}.${ext.method.method}`, args: ext.method.args.map((a) => a.toJSON()), events,
        });
      }
    }
  }
  return found;
}

const succeeded = (call) => call.events.some((e) => e.section === 'system' && e.method === 'ExtrinsicSuccess');
const feePaid = (call) => call.events.filter((e) => e.section === 'transactionPayment' && e.method === 'TransactionFeePaid')
  .reduce((sum, e) => sum + big(/** @type {any} */ (e.data)[1]) + big(/** @type {any} */ (e.data)[2]), 0n);
const callText = (c) => `${c.call} in block ${c.block} (${c.blockHash}) index ${c.index}, tx ${c.hash}, nonce ${c.nonce}, events ${c.events.map((e) => `${e.section}.${e.method}`).join(', ')}`;

/** The app's newest record for one agent address (read from the page; never keys). */
const grantOf = (page, delegate) => page.evaluate((d) => {
  const grants = /** @type {any} */ (window).__flopAgentApp?.getCtx().agents?.grants ?? [];
  for (let i = grants.length - 1; i >= 0; i -= 1) if (grants[i].delegate === d) return grants[i];
  return null;
}, delegate);

/**
 * Does the app's balance (the header's) match the chain's, read on the judge's own connection? Waits up
 * to a minute for the app's own read. Returns both, in planck.
 */
async function balanceFollows(page, api, owner) {
  const chain = String(/** @type {any} */ (await api.query.system.account(owner)).data.free.toString());
  const app = await page.waitForFunction((want) => /** @type {any} */ (window).__flopAgentApp?.getCtx().balance?.planck === want, chain, { timeout: 60_000 })
    .then(() => chain)
    .catch(() => page.evaluate(() => /** @type {any} */ (window).__flopAgentApp?.getCtx().balance?.planck ?? null));
  return { app, chain };
}

/**
 * Give `delegate` a limit through the real screens: from the list, the form (defaults typed in), the
 * confirm screen (its address checked in full), the passphrase and one "Sign and give the limit". A
 * refusal that is known to have signed nothing (the SDK's stale-head check) is signed again after a
 * wait; anything else ends the run. Returns the app's last word.
 */
async function giveLimit(page, delegate, passphrase, label) {
  await page.waitForSelector('#agent-new', { timeout: 60_000 });
  await page.click('#agent-new');
  await page.fill('#agent-address', delegate);
  await page.fill('#agent-cap', '5');
  await page.fill('#agent-per-tx', '2');
  await page.fill('#agent-daily', '5');
  await page.fill('#agent-days', '7');
  await shot(page, `70-${label}-form`);
  await page.click('#agent-continue');
  await page.waitForSelector('#agent-sign', { timeout: 30_000 });
  const shown = ((await page.locator('#agent-address-full').textContent()) ?? '').trim();
  if (shown !== delegate) throw new Error(`the confirm screen shows ${shown}, not the address typed`);
  await shot(page, `71-${label}-confirm`);
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const earlier = await page.evaluate(() => JSON.stringify(/** @type {any} */ (window).__flopAgentApp?.getCtx().error ?? null));
    await page.fill('#agent-pass', passphrase);
    await page.click('#agent-sign');
    // This press, not an earlier refusal still on the screen: wait until it is signing, or a NEW
    // message says why it is not (unlocking the key takes a moment).
    await page.waitForFunction((prev) => {
      const c = /** @type {any} */ (window).__flopAgentApp?.getCtx();
      return c?.agents?.view === 'signing' || (c?.error != null && JSON.stringify(c.error) !== prev);
    }, earlier, { timeout: 120_000, polling: 250 });
    const outcome = await page.waitForFunction((d) => {
      const c = /** @type {any} */ (window).__flopAgentApp?.getCtx();
      const a = c?.agents;
      if (!a) return null;
      const grants = a.grants ?? [];
      let g = null;
      for (let i = grants.length - 1; i >= 0; i -= 1) if (grants[i].delegate === d) { g = grants[i]; break; }
      if (g?.status === 'active' && g.fee?.status === 'done' && a.view === 'result') return 'active';
      if (a.view === 'confirm' && c.error) return `refused ${c.error.code}`;
      if (g?.status === 'unknown' && g.eraOver) return 'limit unknown, era over';
      if (g?.fee?.status === 'unknown' && g.fee.eraOver) return 'fee unknown, era over';
      // A fee transfer that failed, or never landed, is saved as 'none' (the limit stays on) and the
      // screen goes back to the list with AGENT_FEE_FAILED / AGENT_FEE_NOT_SENT: report it, never wait it out.
      if (g?.status === 'active' && g.fee?.status === 'none') {
        const code = c.error?.code;
        if (code === 'AGENT_FEE_FAILED' || code === 'AGENT_FEE_NOT_SENT') return `fee not sent ${code}`;
        if (a.view === 'list') return 'fee not sent (no message on screen)';
      }
      return null;
    }, delegate, { timeout: 15 * 60_000, polling: 1_000 }).then((h) => h.jsonValue());
    log(`${label}: the app says ${outcome} (attempt ${attempt})`);
    if (outcome === 'refused AGENT_STALE_HEAD') {
      // Nothing was signed (the SDK refuses before signing): waiting and signing again is safe.
      await page.waitForTimeout(30_000);
      continue;
    }
    return outcome;
  }
  return 'stale head five times';
}

async function agents() {
  const net = NETWORKS.devnet;
  const withConnector = process.argv.includes('--connector');
  if (withConnector && !(process.env.FLOP_MCP_HOME && process.env.FLOP_MCP_PAYERS)) {
    throw new Error('agents --connector needs FLOP_MCP_HOME and FLOP_MCP_PAYERS set to throwaway folders, so a real ~/.flop-mcp is never touched');
  }
  const connectorBin = fileURLToPath(new URL('../../flop-mcp/bin/flop-mcp.mjs', import.meta.url));
  /** The real connector CLI, its output through a pipe (it aborts with a file in a hidden folder as stdout). */
  const connector = (...args) => execFileSync(process.execPath, [connectorBin, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000 });
  await cryptoWaitReady();
  // The agent: a fresh throwaway address. Only its address is used; nothing is ever signed with it,
  // and its seed lives in this process's memory only.
  const delegate = new Keyring({ type: 'sr25519', ss58Format: 42 }).addFromSeed(globalThis.crypto.getRandomValues(new Uint8Array(32))).address;
  /** @type {string[]} */
  const fails = [];
  const check = (ok, what) => { log(`${ok ? 'OK  ' : 'FAIL'} ${what}`); if (!ok) fails.push(what); };

  const api = await ApiPromise.create({ provider: new WsProvider(net.rpc, 2_500), noInitWarn: true, throwOnConnect: true });
  const { browser, page, realProblems } = await open();
  try {
    watchApp(page);
    const best = async () => Number((await api.derive.chain.bestNumber()).toString());
    const blockMs = Number(/** @type {any} */ (api.consts.babe.expectedBlockTime).toString());
    const maxDuration = Number(/** @type {any} */ (api.consts.flopSessionKeys.maxSessionDuration).toString());
    const duration = Math.min(Math.floor((7 * 86_400_000) / blockMs), maxDuration);
    log(`devnet: runtime ${api.runtimeVersion.specVersion.toString()}, block ${await best()}, ${blockMs} ms blocks; 7 days = ${duration} blocks`);

    // ── A new wallet and its one quick grant (never asked twice: a lost answer is a balance re-read) ──
    const passphrase = `e2e-${randomBytes(12).toString('base64url')}`;
    const owner = await createWallet(page, passphrase, { url: `${APP}?network=devnet` });
    log('devnet throwaway owner', owner, '| throwaway agent address', delegate);
    const before = await freeOnChain(owner, net);
    await page.click('#quick-grant');
    // With FLOP, the app rests on FUNDED, or goes straight on to its own limit (GRANT_SESSION) when that
    // screen would only say "set up spending"; the agent screen opens from either.
    let ended = await waitState(page, ['FUNDED', 'GRANT_SESSION', 'FAUCET_REFUSED', 'FAUCET_UNAVAILABLE', 'FAUCET_UNCONFIRMED'], 240_000);
    for (let i = 1; i <= 4 && ended === 'FAUCET_UNCONFIRMED'; i += 1) {
      log(`grant not seen yet: Check again (${i} of 4)`);
      await page.click('#check-again');
      ended = await waitState(page, ['FUNDED', 'GRANT_SESSION', 'FAUCET_UNCONFIRMED'], 200_000);
    }
    await shot(page, `69-${ended}`);
    const funded = await waitFreeOnChain(owner, (b) => b > before, net);
    log(`owner on chain: ${flopOf(funded)} (app state ${ended})`);
    if ((ended !== 'FUNDED' && ended !== 'GRANT_SESSION') || funded <= before) throw new Error(`no FLOP to grant with: the app ended in ${ended} and the chain shows ${flopOf(funded)}`);
    const host = ended;
    const nonceBefore = Number((await api.rpc.system.accountNextIndex(owner)).toString());
    check(nonceBefore === 0, `the new wallet has signed nothing yet (next nonce ${nonceBefore})`);

    // ── The limit ────────────────────────────────────────────────────────────────────────────
    await page.click('#open-agents');
    await waitState(page, 'AGENTS', 30_000);
    await page.waitForFunction(() => /** @type {any} */ (window).__flopAgentApp?.getCtx().agents?.rows != null, null, { timeout: 60_000 });
    await shot(page, '70-agents-list-empty');
    const grantFrom = Math.max(0, (await best()) - 40); // a node behind the app's must not hide a block
    const outcome = await giveLimit(page, delegate, passphrase, 'agent');
    // The app's own record while it still holds the hashes (they are dropped once the chain answers).
    const appGrant = await grantOf(page, delegate);
    log('the app\'s record of the limit:', JSON.stringify({ status: appGrant?.status, txHash: appGrant?.txHash, fee: appGrant?.fee && { status: appGrant.fee.status, txHash: appGrant.fee.txHash } }));
    await page.waitForFunction((d) => (/** @type {any} */ (window).__flopAgentApp?.getCtx().agents?.rows ?? []).some((r) => r.address === d && r.status === 'active'), delegate, { timeout: 120_000 }).catch(() => {});
    await shot(page, '72-agent-result');
    const appRow = await page.evaluate((d) => (/** @type {any} */ (window).__flopAgentApp?.getCtx().agents?.rows ?? []).find((r) => r.address === d) ?? null, delegate);
    log('the app\'s summary (not the proof):', JSON.stringify(appRow));
    check(outcome === 'active', `the app reached "Its limit is on" (it says: ${outcome})`);

    // Judged from the chain, once its blocks are final.
    const grantTo = (await best()) + 2;
    await new Promise((r) => setTimeout(r, 4_000));
    const grantCalls = await ownerCalls(api, owner, grantFrom, grantTo);
    for (const c of grantCalls) log('owner call:', callText(c));
    const creates = grantCalls.filter((c) => c.call === 'flopSessionKeys.createSession');
    const transfers = grantCalls.filter((c) => c.call.startsWith('balances.transfer'));
    check(grantCalls.length === 2 && creates.length === 1 && transfers.length === 1, `exactly two owner calls for the grant: one createSession, one transfer (saw ${grantCalls.map((c) => c.call).join(', ') || 'none'})`);
    const create = creates[0];
    const transfer = transfers[0];
    if (create) {
      check(succeeded(create), `createSession has ExtrinsicSuccess (block ${create.block})`);
      const [d, cap, perTx, daily, dur, pallets] = create.args;
      check(same(String(d), delegate), 'createSession names the agent\'s address');
      check(big(cap) === 5n * PLANCK && big(perTx) === 2n * PLANCK && big(daily) === 5n * PLANCK,
        `createSession signs cap ${flopOf(big(cap))}, per payment ${flopOf(big(perTx))}, per day ${flopOf(big(daily))} (confirmed: 5, 2, 5)`);
      check(Number(dur) === duration, `createSession signs ${dur} blocks (7 days = ${duration})`);
      check(JSON.stringify(pallets) === JSON.stringify(['0x436f6d707574654368616e6e656c']), `createSession allows ${JSON.stringify(pallets)} (ComputeChannel as bytes)`);
    }
    if (transfer) {
      check(succeeded(transfer), `the fee-money transfer has ExtrinsicSuccess (block ${transfer.block})`);
      check(same(String(transfer.args[0]?.id ?? transfer.args[0]), delegate) && big(transfer.args[1]) === DIRECT.feeFloatPlanck,
        `the transfer sends ${flopOf(big(transfer.args[1]))} to the agent (expected ${flopOf(DIRECT.feeFloatPlanck)})`);
      const moved = transfer.events.find((e) => e.section === 'balances' && e.method === 'Transfer');
      check(Boolean(moved) && big(/** @type {any} */ (moved?.data)[2]) === DIRECT.feeFloatPlanck, `its balances.Transfer event moved ${moved ? flopOf(big(/** @type {any} */ (moved.data)[2])) : 'nothing'}`);
    }
    const row = await sessionRow(api, owner, delegate);
    log('session row on chain:', rowText(row));
    check(Boolean(row), 'the chain has a session row for this owner and agent');
    if (row && create) {
      check(same(row.owner, owner) && same(row.delegate, delegate), 'the row\'s owner and delegate are this wallet and the agent');
      check(row.active === true, 'the row is active');
      check(row.spendingCap === 5n * PLANCK && row.perTxLimit === 2n * PLANCK && row.dailyCap === 5n * PLANCK && row.spent === 0n,
        `the row holds cap 5, per payment 2, per day 5, spent 0 (it holds ${flopOf(row.spendingCap)}, ${flopOf(row.perTxLimit)}, ${flopOf(row.dailyCap)}, ${flopOf(row.spent)})`);
      check(row.expiresAt === create.block + duration, `the row ends at block ${row.expiresAt} = the createSession block ${create.block} + ${duration} (difference ${row.expiresAt - create.block - duration})`);
      check(JSON.stringify(row.allowedPallets) === '["ComputeChannel"]', `the row allows exactly ${JSON.stringify(row.allowedPallets)} (stored ${JSON.stringify(row.allowedPalletsHex)})`);
    }
    const afterGrant = await balanceFollows(page, api, owner);
    check(afterGrant.app === afterGrant.chain, `after the grant the app's balance is the chain's (app ${afterGrant.app}, chain ${afterGrant.chain})`);
    const agentFree = await freeOnChain(delegate, net);
    check(agentFree === DIRECT.feeFloatPlanck, `the agent's address holds ${flopOf(agentFree)} (the fee money)`);
    const finalized = Number((await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead())).number.toString());
    check(grantCalls.every((c) => c.block <= finalized), `the grant's blocks are final (finalized head ${finalized})`);

    // ── Turning it off ───────────────────────────────────────────────────────────────────────
    await page.click('#agent-done');
    await page.waitForSelector(`#revoke-${delegate}:not([disabled])`, { timeout: 120_000 });
    await page.click(`#revoke-${delegate}`);
    await page.fill('#agent-revoke-pass', passphrase);
    await shot(page, '73-agent-revoke-panel');
    const revokeFrom = Math.max(0, (await best()) - 40);
    await page.click('#agent-revoke-go');
    const revokeSeen = await page.waitForFunction((d) => {
      const grants = /** @type {any} */ (window).__flopAgentApp?.getCtx().agents?.grants ?? [];
      let g = null;
      for (let i = grants.length - 1; i >= 0; i -= 1) if (grants[i].delegate === d) { g = grants[i]; break; }
      if (g?.revoke?.txHash || g?.revoke?.plainAt) return null; // keep watching until it ends
      if (g?.status === 'off') return 'off';
      if (g && !g.revoking && g.revokeNote) return `still on: ${g.revokeNote}`;
      return null;
    }, delegate, { timeout: 15 * 60_000, polling: 1_000 }).then((h) => h.jsonValue());
    log('turn-off: the app says', revokeSeen);
    await page.waitForTimeout(3_000);
    await shot(page, '74-agent-off');
    check(revokeSeen === 'off', `the app shows the limit off (it says: ${revokeSeen})`);
    const revokeTo = (await best()) + 2;
    await new Promise((r) => setTimeout(r, 4_000));
    // Its window starts 40 blocks back (a lagging node), so it can overlap the grant's: count each call once.
    const seen = new Set(grantCalls.map((c) => c.hash));
    const revokeCalls = (await ownerCalls(api, owner, revokeFrom, revokeTo)).filter((c) => !seen.has(c.hash));
    for (const c of revokeCalls) log('owner call:', callText(c));
    const revokes = revokeCalls.filter((c) => c.call === 'flopSessionKeys.revokeSession');
    check(revokeCalls.length === 1 && revokes.length === 1, `exactly one owner call for the turn-off: revokeSession (saw ${revokeCalls.map((c) => c.call).join(', ') || 'none'})`);
    if (revokes[0]) {
      check(succeeded(revokes[0]), `revokeSession has ExtrinsicSuccess (block ${revokes[0].block})`);
      check(same(String(revokes[0].args[0]), delegate), 'revokeSession names the agent\'s address');
    }
    const offRow = await sessionRow(api, owner, delegate);
    log('session row after the turn-off:', rowText(offRow));
    check(Boolean(offRow) && offRow?.active === false, 'the row now reads inactive');
    check(Boolean(offRow) && Boolean(row) && offRow?.spendingCap === row?.spendingCap && offRow?.expiresAt === row?.expiresAt, 'the rest of the row is unchanged');
    const afterOff = await balanceFollows(page, api, owner);
    check(afterOff.app === afterOff.chain, `after the turn-off the app's balance is the chain's (app ${afterOff.app}, chain ${afterOff.chain})`);

    // ── Optionally: the real connector's own key gets a limit too, and keeps it ─────────────
    let alsoCalls = [];
    let also = null;
    if (withConnector) {
      const init = connector('init', '--network', 'devnet', '--owner', owner);
      also = /give THIS address a spending limit\): (\S+)/.exec(init)?.[1] ?? null;
      if (!also) throw new Error(`flop-mcp init printed no session key:\n${init}`);
      log('flop-mcp init: its session key is', also);
      await page.waitForSelector('#agent-new', { timeout: 60_000 });
      const alsoFrom = Math.max(0, (await best()) - 40);
      const alsoOutcome = await giveLimit(page, also, passphrase, 'connector');
      check(alsoOutcome === 'active', `the connector's key: the app reached "Its limit is on" (it says: ${alsoOutcome})`);
      await shot(page, '75-connector-result');
      const alsoTo = (await best()) + 2;
      await new Promise((r) => setTimeout(r, 4_000));
      for (const c of revokeCalls) seen.add(c.hash);
      alsoCalls = (await ownerCalls(api, owner, alsoFrom, alsoTo)).filter((c) => !seen.has(c.hash));
      for (const c of alsoCalls) log('owner call:', callText(c));
      check(alsoCalls.length === 2 && alsoCalls.every(succeeded), `the connector's grant: two owner calls, both ExtrinsicSuccess (saw ${alsoCalls.map((c) => c.call).join(', ')})`);
      const alsoRow = await sessionRow(api, owner, also);
      log('connector session row on chain:', rowText(alsoRow));
      check(alsoRow?.active === true && JSON.stringify(alsoRow?.allowedPallets) === '["ComputeChannel"]', 'the connector\'s row is active and allows exactly ComputeChannel');
      // What the connector itself reads (its own code, its own chain connection), not this run's.
      const status = connector('status', '--network', 'devnet');
      for (const line of status.split('\n')) log('flop-mcp status |', line);
      check(status.includes(`Session key: ${also}`) && /Spending limit on chain: 5 FLOP, 0 FLOP committed so far .*2 FLOP per payment, 5 FLOP per day; active until block \d+; allows ComputeChannel\./.test(status),
        'flop-mcp status sees the limit: 5 FLOP, 2 per payment, 5 per day, active, ComputeChannel only');
      check(!/will not buy with it/.test(status), 'flop-mcp status raises no problem with the limit');
    }

    // "Back" leaves the agent screen for the one it was opened from, with the balance read again.
    if (await page.locator('#agent-done').count()) await page.click('#agent-done'); // from a result view, to the list
    await page.waitForSelector('#agents-close', { timeout: 60_000 });
    await page.click('#agents-close');
    check((await waitState(page, [host], 30_000)) === host, `"Back" returns to the screen the agent screen was opened from (${host})`);
    await shot(page, `76-back-${host}`);

    // ── Everything the wallet signed, and what it cost ───────────────────────────────────────
    const all = [...grantCalls, ...revokeCalls, ...alsoCalls];
    const nonceAfter = Number((await api.rpc.system.accountNextIndex(owner)).toString());
    check(nonceAfter === all.length, `the wallet signed exactly ${all.length} calls in its life (next nonce ${nonceAfter}): nothing was sent twice`);
    const account = /** @type {any} */ (await api.query.system.account(owner)).data;
    const after = big(account.free.toString());
    const reserved = big(account.reserved.toString());
    const fees = all.reduce((sum, c) => sum + feePaid(c), 0n);
    const sent = DIRECT.feeFloatPlanck * BigInt(1 + (also ? 1 : 0));
    log(`owner: free ${flopOf(funded)} → ${flopOf(after)} (reserved now ${flopOf(reserved)}); fee money sent ${flopOf(sent)}, network fees ${flopOf(fees)}`);
    check(funded - after === sent + fees + reserved, `the wallet's change is exactly the fee money, the network fees and any deposit held (difference ${funded - after - sent - fees - reserved} planck)`);
    const problems = realProblems();
    check(problems.length === 0, `no console or page errors (${problems.length ? problems.join(' | ') : 'none'})`);
  } finally {
    await browser.close();
    await api.disconnect();
  }
  if (fails.length) {
    log(`${fails.length} check(s) failed:`);
    for (const f of fails) log(' -', f);
    process.exitCode = 1;
  } else {
    log('agents: every check passed, judged from the chain');
  }
}

const modes = { smoke, testnet, live, states, probe, claim, agents };
if (!modes[mode]) throw new Error(`unknown mode ${mode}`);
await modes[mode]();
log('360 px check:', narrowProblems.length ? narrowProblems : 'every screen fits');
if (narrowProblems.length) process.exitCode = 1;
