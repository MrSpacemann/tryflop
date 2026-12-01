import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SCORING, SCORING_STATES, launchCopyRefusal, scoringWords } from '../src/scoring.js';

const home = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
/** The page's text as a reader gets it: tags dropped, entities and spacing undone. */
const homeText = home.replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

test('scoring is on since block 448,897: Flop switched vouchers on 30 Nov 2026 (14:51 SGT)', () => {
  // Read from the chain (runtime 1014042 activated at 447306) and Flop's own post, because Flop's pages
  // still carry the 27 Nov "unscored" wording.
  assert.deepEqual({ ...SCORING }, { state: 'on', block: 448897, link: 'https://x.com/flop_labs' });
});

test('not started: nothing is said to count, and the open question about spending through a limit is named', () => {
  const w = scoringWords({ state: 'not-started', block: null, link: null });
  // Flop's 30 Nov post names agents earning for compute paid, but says nothing about session keys or spending
  // limits, so every airdrop line keeps the open question.
  assert.equal(w.status, 'Scoring hasn\'t started: nothing before the block Flop announces counts.');
  assert.match(w.faucet ?? '', /Flop's rules count AI compute bought in settled sessions/);
  assert.match(w.firstAnswer ?? '', /Flop decides who qualifies and how much/);
  // Flop's post does not address session keys or spending limits, so every airdrop line keeps the caveat.
  assert.match(`${w.status} ${w.faucet} ${w.firstAnswer}`, /hasn't said yet how it counts spending through a limit/);
  assert.equal(w.title, 'Try Flop: free AI on Flop\'s testnet. Get ready for mainnet FLOP.');
  assert.match(w.description, /Scoring starts at a block Flop will announce\. Independent app, not made by Flop Labs\.$/);
  assert.equal(w.pitch, 'Flop\'s airdrop for AI users is earned by buying AI on its testnet.');
  assert.equal(w.faucet, 'This is the FLOP you\'ll spend on AI. Getting it doesn\'t count by itself: Flop\'s rules count AI compute bought in settled sessions, from the block where scoring starts. Flop decides who qualifies and how much, and hasn\'t said yet how it counts spending through a limit like Try Flop\'s.');
  assert.match(w.firstAnswer, /^Your first answer, bought from your own wallet on Flop's chain\. .*from the block where scoring starts\. Flop decides who qualifies and how much, and hasn't said yet how it counts spending through a limit like Try Flop's\.$/);
});

test('announced and on name the block; "qualify" in the title only once scoring is on', () => {
  const announced = scoringWords({ state: 'announced', block: 1234567, link: 'https://x.com/flop_labs' });
  assert.match(announced.status, /^Scoring starts at block 1,234,567\. Nothing before it counts\./);
  assert.match(announced.title, /Get ready for mainnet FLOP/);
  const on = scoringWords({ state: 'on', block: 1234567, link: 'https://x.com/flop_labs' });
  assert.match(on.status, /^Scoring is on since block 1,234,567\./);
  assert.match(on.title, /Qualify for mainnet FLOP/);
  assert.doesNotMatch(on.firstAnswer ?? '', /scoring starts/);
  // Flop's 30 Nov post names agents earning for compute paid and miners for inference served; every status
  // still leaves qualification to Flop.
  for (const w of [announced, on]) assert.match(w.status, /Flop decides who qualifies and how much/);
  assert.equal(on.status, 'Scoring is on since block 1,234,567. Flop decides who qualifies and how much, and hasn\'t said yet how it counts spending through a limit like Try Flop\'s.');
});

test('ended and not-counted take every airdrop promise down', () => {
  for (const state of /** @type {const} */ (['ended', 'not-counted'])) {
    const w = scoringWords({ state, block: 2000000, link: 'https://x.com/flop_labs' });
    assert.doesNotMatch(`${w.title} ${w.description}`, /qualify|get ready/i, state);
    assert.equal(w.pitch, null, state);
    assert.equal(w.faucet, null, state);
    assert.doesNotMatch(w.firstAnswer ?? '', /count/i, state);
  }
});

test('a state that names a block refuses to word itself without one, and an unknown state is refused', () => {
  for (const state of /** @type {const} */ (['announced', 'on', 'ended'])) assert.throws(() => scoringWords({ state, block: null, link: null }), /block/);
  assert.throws(() => scoringWords(/** @type {any} */ ({ state: 'soon', block: null, link: null })), /state/);
  assert.deepEqual([...SCORING_STATES], ['not-started', 'announced', 'on', 'ended', 'not-counted']);
});

test('no state says "claim", promises, or names an amount', () => {
  for (const state of SCORING_STATES) {
    const w = scoringWords({ state, block: state === 'not-started' || state === 'not-counted' ? null : 1, link: null });
    const all = Object.values(w).filter(Boolean).join(' ');
    assert.doesNotMatch(all, /\bclaim|guarantee|\$\s?\d|free money/i, state);
  }
});

// The home page is static HTML (it must read fully without JavaScript), so it carries its own copy of the
// scoring words; this keeps it equal to src/scoring.js, which the app reads. Change SCORING, and this fails
// until index.html says the same.
test('the home page says what SCORING says', () => {
  const w = scoringWords();
  assert.ok(homeText.includes(w.status), 'the hero fine print carries the scoring status');
  assert.ok(home.includes(`<title>${w.title.replace(/'/g, '&#39;')}</title>`) || home.includes(`<title>${w.title}</title>`), 'the page title');
  assert.ok(home.includes(`property="og:title" content="${w.title}"`), 'the link card title');
  assert.ok(home.includes(`name="description" content="${w.description}"`), 'the description');
  assert.ok(home.includes(`property="og:description" content="${w.description}"`), 'the link card description');
});

test('the home page never says "claim", promises, or names an amount', () => {
  assert.doesNotMatch(homeText, /\bclaim|guarantee|\$\s?\d|free money/i);
});

// The launch copy is true only on testnet with a miner to pay: on devnet nothing earns, and with no miner
// "ask anything" cannot be kept. A build that would publish it otherwise refuses (build.mjs), so even an
// accidental merge cannot put it live.
test('the launch copy may ship only with testnet as the default network and a miner listed', () => {
  const miner = [{ id: 'm1' }];
  assert.match(launchCopyRefusal(home, { name: 'devnet', readable: true, miners: miner }) ?? '', /DEFAULT_NETWORK is "devnet"/);
  assert.match(launchCopyRefusal(home, { name: 'testnet', readable: true, miners: [] }) ?? '', /no miner/);
  // A runtime the pinned SDK refuses (readable false) leaves the app nothing to offer, miners or not.
  assert.match(launchCopyRefusal(home, { name: 'testnet', readable: false, miners: miner }) ?? '', /cannot read testnet/);
  assert.equal(launchCopyRefusal(home, { name: 'testnet', readable: true, miners: miner }), null);
  assert.equal(launchCopyRefusal('<main id="main">', { name: 'devnet', readable: true, miners: [] }), null);
  // A SCORING edit the words refuse fails the build, not the app at load.
  assert.match(launchCopyRefusal(home, { name: 'testnet', readable: true, miners: miner }, { state: 'on', block: null, link: null }) ?? '', /needs the block/);
  // A SCORING edit alone (Flop announcing its block) must not go live beside the old page words: the build
  // refuses until the static page says the same, since no deploy runs the tests.
  assert.match(launchCopyRefusal(home, { name: 'testnet', readable: true, miners: miner }, { state: 'announced', block: 400000, link: null }) ?? '', /does not say where scoring stands/);
  // A line left marked for states that leave the current one out is refused too (it would show old words).
  assert.match(launchCopyRefusal(home.replace('data-scoring="announced on"', 'data-scoring="announced"'), { name: 'testnet', readable: true, miners: miner }) ?? '', /still shows when scoring is "on"/);
  // The page is read as a browser shows it: a typographic apostrophe is not a word change.
  assert.equal(launchCopyRefusal(home.replace('Scoring hasn\'t started', 'Scoring hasn&rsquo;t started'), { name: 'testnet', readable: true, miners: miner }), null);
  assert.ok(home.includes('data-copy="launch"'), 'index.html carries the launch marker');
});

// Every home-page line whose truth depends on where scoring stands names the states it is true in. Moving
// SCORING to a state a line does not name fails here, so the line is rewritten instead of left saying
// something stale (the hero, the notes, the FAQ answers).
test('every scoring-dependent line on the home page is true in the current SCORING state', () => {
  const marks = [...home.matchAll(/data-scoring="([^"]+)"/g)].map((m) => m[1].split(' '));
  // A floor, not an exact count: the page may grow or shrink, but the headline, the status, the note and
  // the FAQ's two airdrop answers are always marked.
  assert.ok(marks.length >= 4, `found ${marks.length} marked lines`);
  for (const states of marks) {
    for (const s of states) assert.ok(SCORING_STATES.includes(/** @type {any} */ (s)), `unknown state ${s}`);
    assert.ok(states.includes(SCORING.state), `a line marked for ${states.join(', ')} still shows in "${SCORING.state}"`);
  }
});
