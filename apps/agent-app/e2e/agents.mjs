// Drives the "Give an AI agent a limit" screens in the real app (installed Chrome, headless):
// the footer link, the list, the form, and what the confirm screen says, with a real SS58 address.
// Nothing is signed and nothing reaches the chain, so it needs no FLOP and no faucet: it stops
// before the passphrase field, which is the last thing that can spend anything.
//
//   node e2e/agents.mjs            (needs `npm start` serving a fresh `npm run build`, like drive.mjs;
//                                   APP_URL names the site's root, the app is at <APP_URL>app)
//
// Screenshots go to e2e/out/agents/ (gitignored).
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';

const BASE = process.env.APP_URL ?? `http://127.0.0.1:${process.env.PORT ?? 8080}/`;
/** The app's own page: the site's root is the home page since 26 Nov 2026 (as in drive.mjs). */
const APP = new URL('app', BASE).href;
const OUT = fileURLToPath(new URL('./out/agents/', import.meta.url));
mkdirSync(OUT, { recursive: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const WIDTHS = [360, 768];
const PROBLEMS = [];
const problem = (what) => { PROBLEMS.push(what); log('PROBLEM', what); };

async function main() {
  await cryptoWaitReady();
  const keyring = () => new Keyring({ type: 'sr25519', ss58Format: 42 });
  const owner = keyring().addFromSeed(globalThis.crypto.getRandomValues(new Uint8Array(32))).address;
  const agent = keyring().addFromSeed(globalThis.crypto.getRandomValues(new Uint8Array(32))).address;

  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 420, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => problem(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problem(`console: ${m.text()}`); });

  // A wallet already in this browser, with FLOP, and nothing else: the agent screen needs no session.
  const saved = {
    version: 1, state: 'READY',
    wallet: { address: owner, keystore: { encoded: 'x', encoding: { content: ['pkcs8', 'sr25519'], type: ['scrypt', 'xsalsa20-poly1305'] }, address: owner } },
    balance: { planck: String(20n * 10n ** 18n), at: Date.now() },
    faucet: { attempt: null, nextClaimAt: null, waitTarget: null },
    session: null, retiredKeys: [], tasks: [], spend: { failures: 0, batches: 0 }, revoking: false, error: null, notice: null,
  };
  await page.goto(APP);
  await page.evaluate((state) => localStorage.setItem('flop-agent-app/v1', JSON.stringify(state)), saved);
  await page.reload();
  await page.waitForSelector('footer', { timeout: 15_000 });

  // ── The way in ─────────────────────────────────────────────────────────────────────────────
  const link = page.locator('#open-agents');
  if (!(await link.count())) throw new Error('the footer has no "AI agents" link on a wallet with no session');
  await link.click();
  await page.waitForSelector('#screen-title', { timeout: 10_000 });
  const title = await page.locator('#screen-title').textContent();
  if (!/Give an AI agent a limit/i.test(title ?? '')) problem(`the list screen's title is ${JSON.stringify(title)}`);
  log('list opens:', title);

  // ── The form ───────────────────────────────────────────────────────────────────────────────
  await page.click('#agent-new');
  await page.fill('#agent-address', agent);
  await page.fill('#agent-cap', '5');
  await page.fill('#agent-per-tx', '2');
  await page.fill('#agent-daily', '5');
  await page.fill('#agent-days', '7');
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(300); // let the resize settle: a capture mid-layout stitched two frames
    await page.screenshot({ path: `${OUT}form-${width}.png`, fullPage: true });
  }

  // A wrong address is refused here, before anything is signed.
  await page.fill('#agent-address', 'not-an-address');
  await page.click('#agent-continue');
  await page.waitForSelector('.error', { timeout: 5_000 });
  const bad = await page.locator('.error').first().textContent();
  if (!/not a Flop address/i.test(bad ?? '')) problem(`a bad address says: ${JSON.stringify(bad)}`);
  log('bad address refused:', bad);

  // ── What the user is about to sign ────────────────────────────────────────────────────────
  await page.fill('#agent-address', agent);
  await page.click('#agent-continue');
  await page.waitForSelector('#agent-sign', { timeout: 5_000 });
  const facts = await page.locator('dl.facts').textContent();
  for (const want of [/5 FLOP in total/i, /at most 2 FLOP per payment/i, /AI answers only/i, /cannot/i, /0\.5 FLOP/i]) {
    if (!want.test(facts ?? '')) problem(`the confirm screen does not say ${want}`);
  }
  if (await page.locator('#agent-pass').count() !== 1) problem('the confirm screen has no passphrase field');
  if (await page.locator('#agent-sign').count() !== 1) problem('the confirm screen has no Sign button');
  // One primary control per screen, and it is the one that moves you on.
  const primaries = await page.locator('button.primary').count();
  if (primaries !== 1) problem(`the confirm screen has ${primaries} primary buttons, expected 1`);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${OUT}confirm-${width}.png`, fullPage: true });
  }
  log('confirm screen says what it can and cannot do');

  // The address that decides where the FLOP goes is shown IN FULL, not only shortened.
  const shown = (await page.locator('#agent-address-full').textContent() ?? '').trim();
  if (shown !== agent) problem(`the confirm screen shows the address as ${JSON.stringify(shown)}, expected the whole one`);

  // ── Back out without signing ──────────────────────────────────────────────────────────────
  await page.click('#agent-cancel');
  await page.waitForSelector('#agent-new', { timeout: 5_000 });
  await page.click('#agents-close');
  await page.waitForSelector('#open-agents', { timeout: 5_000 });
  const state = await page.evaluate(() => document.querySelector('main')?.getAttribute('data-state'));
  if (state !== 'READY') problem(`Back from the agent screen landed on ${state}, expected READY`);
  log('Back returns to', state);

  // ── A granted agent's card, and the passphrase its owner transactions ask for ─────────────
  await page.evaluate(([ownerAddress, agentAddress]) => localStorage.setItem('flop-agent-app/v1', JSON.stringify({
    version: 1, state: 'READY',
    wallet: { address: ownerAddress, keystore: { encoded: 'x', encoding: { content: ['pkcs8', 'sr25519'], type: ['scrypt', 'xsalsa20-poly1305'] }, address: ownerAddress } },
    balance: { planck: String(20n * 10n ** 18n), at: Date.now() },
    faucet: { attempt: null, nextClaimAt: null, waitTarget: null }, session: null, retiredKeys: [], tasks: [], spend: { failures: 0, batches: 0 }, revoking: false, error: null, notice: null,
    agents: {
      view: 'list', from: null, draft: null, maxDays: 10, sessionCount: 1, at: Date.now(),
      grants: [{ delegate: agentAddress, status: 'active', addedAt: Date.now() }],
      rows: [{ address: agentAddress, grantedHere: true, status: 'active', active: true, pending: null, capPlanck: String(5n * 10n ** 18n),
        capLeftPlanck: String(2n * 10n ** 18n), dayLeftPlanck: String(3n * 10n ** 18n), daysLeft: 5, feePlanck: String(10n ** 17n), feeLow: false,
        computeOnly: true, perTxPlanck: String(2n * 10n ** 18n), dailyPlanck: String(5n * 10n ** 18n), spentPlanck: String(3n * 10n ** 18n), expiresAtBlock: 999_999 }],
    },
  })), [owner, agent]);
  await page.reload();
  await page.waitForSelector('#open-agents', { timeout: 10_000 });
  await page.click('#open-agents');
  await page.waitForSelector(`#revoke-${agent}`, { timeout: 5_000 });
  const cardText = await page.locator('.card').first().textContent();
  if (!/2 FLOP of 5 FLOP left/.test(cardText ?? '')) problem(`the card does not show what is left: ${JSON.stringify(cardText)}`);
  if (!/about 5 days/.test(cardText ?? '')) problem(`the card does not show how long is left: ${JSON.stringify(cardText)}`);

  // "Turn off its limit" must ask for the passphrase before it signs anything (security review, 24 Nov).
  await page.click(`#revoke-${agent}`);
  await page.waitForSelector('[data-panel="revoke"]', { timeout: 5_000 });
  if (await page.locator('#agent-revoke-pass').count() !== 1) problem('turning a limit off does not ask for the passphrase');
  if (await page.locator('#agent-revoke-go').count() !== 1) problem('the turn-off panel has no confirm button');
  const panelPrimaries = await page.locator('button.primary').count();
  if (panelPrimaries !== 1) problem(`with the turn-off panel open there are ${panelPrimaries} primary buttons, expected 1`);
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}revoke-panel-360.png`, fullPage: true });
  await page.click('#agent-revoke-cancel');
  await page.waitForSelector('[data-panel="revoke"]', { state: 'detached', timeout: 5_000 });
  log('a card asks for the passphrase before it signs');

  // A reload deliberately clears a revoke that was on its way (the chain decides, and the key must
  // never stay locked): the card comes back usable rather than frozen on "Turning off…".
  await page.evaluate((agentAddress) => {
    const saved = JSON.parse(localStorage.getItem('flop-agent-app/v1'));
    saved.agents.grants[0].revoking = true;
    localStorage.setItem('flop-agent-app/v1', JSON.stringify(saved));
  }, agent);
  // A reload keeps the user on the agent screen (its state was saved), so the card is already there.
  await page.reload();
  await page.waitForSelector(`#revoke-${agent}`, { timeout: 10_000 });
  const revokeLabel = (await page.locator(`#revoke-${agent}`).textContent() ?? '').trim();
  if (!/Turn off its limit/i.test(revokeLabel)) problem(`after a reload the card reads ${JSON.stringify(revokeLabel)}`);
  if (await page.locator(`#revoke-${agent}`).isDisabled()) problem('after a reload the card is still frozen on a revoke that cannot land');
  log('a reload frees a revoke that was on its way');

  await browser.close();
  if (PROBLEMS.length) {
    console.error(`\n${PROBLEMS.length} problem(s):`);
    for (const p of PROBLEMS) console.error(' -', p);
    process.exit(1);
  }
  console.log('\nagents: no problems');
}

main().catch((error) => {
  console.error('AGENTS RUN FAILED:', error?.message ?? error);
  process.exit(1);
});