// Where Flop's testnet scoring stands, and the words that depend on it. It is ON since block 448,897
// (2026-11-30T06:51:14Z): Flop's voucher campaign activated at 448,896 and its `retainedMint.cutoff` is
// 448,897, read from the chain; the runtime upgrade to 1014042 at 447,306 came ~26 minutes earlier and is a
// different event. Flop counts AI users by "compute purchased in settled sessions" (flop.finance/airdrop) and
// its 30 Nov post says agents earn for the compute they pay for — but it says nothing about session keys or
// spending limits, which is how this app pays. So every airdrop line still names that open question, and none
// says an answer of yours counts.
//
// SCORING changes by hand on the day Flop announces each step on @flop_labs, with the announcement's link:
//
//   not-started ──Flop names a future block──▶ announced ──the block is reached──▶ on ──snapshot──▶ ended
//        ▲                                         │
//        └──── Flop withdraws the block ───────────┘   (Flop moves it: stay "announced", new block and link)
//   any ──Flop says spending through a limit doesn't count──▶ not-counted (every airdrop line comes down)
//
// On "announced", also update the SDK: Flop says earning begins at the activation block "of a future tested
// runtime upgrade" (its testnet FAQ, read 27 Nov 2026), and the pinned @flop-labs/sdk refuses a runtime newer
// than the ones it knows (src/config.js `readable`). Bump it to a version that admits the new runtime and run
// `node e2e/drive.mjs testnet` before the block, or the app stops reading testnet the moment scoring starts.
//
// The home page (public/index.html) is static, so it carries its own copy of these words; test/scoring-words.test.js
// keeps the two equal. The wording follows the launch copy deck.

/** @typedef {'not-started'|'announced'|'on'|'ended'|'not-counted'} ScoringState */
/** @typedef {{ state: ScoringState, block: number|null, link: string|null }} Scoring */

export const SCORING_STATES = Object.freeze(/** @type {const} */ (['not-started', 'announced', 'on', 'ended', 'not-counted']));

/**
 * The block Flop's vouchers started counting: 448,897, at 2026-11-30T06:51:14Z (14:51 SGT) — Flop's "this
 * afternoon's switch (SGT)", after which its post says work counts. Read from the chain, not the post: the
 * voucher campaign is empty at block 448,895 and Active from 448,896 (activatedAt 06:51:13Z), and
 * `retainedMint.cutoff` is 448,897 — the first block whose work can be counted. The runtime upgrade to
 * 1014042 came earlier, at block 447,306 (06:12:02Z); that is NOT the start of earning, and a user who spent
 * between the two (about 26 minutes) earns nothing.
 */
/** @type {Readonly<Scoring>} */
export const SCORING = Object.freeze({ state: 'on', block: 448897, link: 'https://x.com/flop_labs' });

const LIMIT = 'Flop decides who qualifies and how much, and hasn\'t said yet how it counts spending through a limit like Try Flop\'s.';
const COUNTS = 'Flop\'s rules count AI compute bought in settled sessions';
const PITCH = 'Flop\'s airdrop for AI users is earned by buying AI on its testnet.';
const INDEPENDENT = 'Independent app, not made by Flop Labs.';
const BASE_DESCRIPTION = 'Make a wallet, get free test FLOP and ask real AI, every answer paid from your own wallet.';
const FIRST = 'Your first answer, bought from your own wallet on Flop\'s chain.';
const FAUCET = 'This is the FLOP you\'ll spend on AI. Getting it doesn\'t count by itself:';

/**
 * The app's honest line: `status` plus the open question, unless that state's status already names it.
 * The home page keeps `status` alone (it sits under the hero's buttons, where a reader wants one fact);
 * the app's landing is where someone commits to a wallet, so it keeps the caveat the copy deck requires.
 * @param {string} status
 */
const withCaveat = (status) => (status.includes('spending through a limit') ? status : `${status} ${LIMIT}`);

/** 1234567 → "1,234,567". */
const grouped = (/** @type {number} */ n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/**
 * The words that depend on where scoring stands. `status` is the home page's fine print; `appStatus`
 * is the app's honest line, which also names Flop's open question about spending through a limit; `title` and `description` are the home page's title and
 * link card; `pitch` opens the app's first screen; `faucet` opens the faucet route; `firstAnswer` sits under
 * the first answer. null = that line is not shown in this state.
 * @param {Readonly<Scoring>} [scoring]
 */
export function scoringWords(scoring = SCORING) {
  const { state, block } = scoring;
  if (!SCORING_STATES.includes(state)) throw new Error(`unknown scoring state: ${state}`);
  const needsBlock = state === 'announced' || state === 'on' || state === 'ended';
  if (needsBlock && !(Number.isSafeInteger(block) && /** @type {number} */ (block) > 0)) throw new Error(`scoring state "${state}" needs the block Flop announced`);
  const at = block == null ? '' : grouped(block);
  const ready = 'Try Flop: free AI on Flop\'s testnet. Get ready for mainnet FLOP.';
  switch (state) {
    case 'not-started':
      return {
        // Short on purpose: this line sits under the hero's buttons, so it says the one thing a visitor must
        // know (nothing counts yet) and leaves Flop's open question about spending through a limit to the FAQ
        // answer, which names it in full. Once a block is announced the fuller lines come back.
        status: 'Scoring hasn\'t started: nothing before the block Flop announces counts.',
        appStatus: withCaveat('Scoring hasn\'t started: nothing before the block Flop announces counts.'),
        title: ready,
        description: `${BASE_DESCRIPTION} Scoring starts at a block Flop will announce. ${INDEPENDENT}`,
        pitch: PITCH,
        faucet: `${FAUCET} ${COUNTS}, from the block where scoring starts. ${LIMIT}`,
        firstAnswer: `${FIRST} ${COUNTS}, from the block where scoring starts. ${LIMIT}`,
      };
    case 'announced':
      return {
        status: `Scoring starts at block ${at}. Nothing before it counts. ${LIMIT}`,
        appStatus: withCaveat(`Scoring starts at block ${at}. Nothing before it counts.`),
        title: ready,
        description: `${BASE_DESCRIPTION} Scoring starts at block ${at}. ${INDEPENDENT}`,
        pitch: PITCH,
        faucet: `${FAUCET} ${COUNTS}, from the block where scoring starts. ${LIMIT}`,
        firstAnswer: `${FIRST} ${COUNTS}, from the block where scoring starts. ${LIMIT}`,
      };
    case 'on':
      return {
        status: `Scoring is on since block ${at}. ${LIMIT}`,
        appStatus: `Scoring is on since block ${at}. ${LIMIT}`,
        title: 'Try Flop: free AI on Flop\'s testnet. Qualify for mainnet FLOP.',
        description: `${BASE_DESCRIPTION} Flop decides who qualifies. ${INDEPENDENT}`,
        pitch: PITCH,
        faucet: `${FAUCET} ${COUNTS}. ${LIMIT}`,
        firstAnswer: `${FIRST} ${COUNTS}. ${LIMIT}`,
      };
    case 'ended':
      return {
        status: `Testnet scoring ended at block ${at}; nothing after it counts.`,
        appStatus: `Testnet scoring ended at block ${at}; nothing after it counts.`,
        title: 'Try Flop: free AI on Flop\'s testnet',
        description: `${BASE_DESCRIPTION} ${INDEPENDENT}`,
        pitch: null,
        faucet: null,
        firstAnswer: FIRST,
      };
    default: // not-counted
      return {
        status: 'Flop has said spending through a limit like Try Flop\'s does not count toward its airdrop.',
        appStatus: 'Flop has said spending through a limit like Try Flop\'s does not count toward its airdrop.',
        title: 'Try Flop: free AI on Flop\'s testnet',
        description: `${BASE_DESCRIPTION} ${INDEPENDENT}`,
        pitch: null,
        faucet: null,
        firstAnswer: FIRST,
      };
  }
}

/** A page's visible text as a reader gets it: tags dropped, the entities the copy uses undone, spacing collapsed.
 * A curly quote reads as the straight one the words are written with: a typographic edit is not a word change. */
const pageText = (/** @type {string} */ html) => html
  .replace(/<[^>]+>/g, ' ')
  .replace(/&#39;|&rsquo;/g, '\'')
  .replace(/&quot;/g, '"').replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ');

/** One attribute's value from the page, decoded the same way, or null. */
const attribute = (/** @type {string} */ html, /** @type {string} */ key) => {
  const found = html.match(new RegExp(`(?:name|property)="${key}"\\s+content="([^"]*)"`));
  return found ? pageText(found[1]).trim() : null;
};

/**
 * Why a build must not publish this home page, or null. The launch copy (marked `data-copy="launch"`) is true
 * only on testnet with a miner the app can pay: on devnet nothing earns, and with no miner "ask anything" is
 * a promise the app cannot keep. It also words SCORING once, so a SCORING edit the words refuse (a state that
 * needs a block, without one) fails the build instead of the app at load, and checks that the static page
 * repeats what SCORING says: the page is static, nothing re-renders it, and no deploy runs the tests, so an
 * edit to SCORING alone (Flop announcing a block) would otherwise go live with the old fine print beside a
 * `/status.json` that already says the new thing. The page is read as a browser shows it, not as raw markup, so
 * an entity or a tag between the words does not read as a mismatch.
 * @param {string} html  public/index.html
 * @param {{ name: string, readable: boolean, miners: readonly unknown[] }} network  NETWORKS[DEFAULT_NETWORK]
 * @param {Readonly<Scoring>} [scoring]
 */
export function launchCopyRefusal(html, network, scoring = SCORING) {
  let words;
  try { words = scoringWords(scoring); } catch (e) { return `src/scoring.js: ${/** @type {Error} */ (e).message}`; }
  if (!html.includes('data-copy="launch"')) return null;
  if (network.name !== 'testnet') return `public/index.html carries the testnet launch copy (data-copy="launch"), but DEFAULT_NETWORK is "${network.name}": on devnet nothing earns, so the page would say something untrue. Ship it together with DEFAULT_NETWORK = 'testnet'.`;
  // The app pays a miner only on a chain this build can read (ui.js CAN_SPEND): after a runtime upgrade the
  // pinned SDK refuses, `readable` goes false, and the app's screens stop offering answers.
  if (!network.readable) return 'public/index.html carries the testnet launch copy (data-copy="launch"), but this build cannot read testnet\'s chain (NETWORKS.testnet.readable is false): the app would offer no answers. Bump @flop-labs/sdk to one that admits testnet\'s runtime first.';
  if (network.miners.length === 0) return 'public/index.html carries the testnet launch copy (data-copy="launch"), but testnet lists no miner the app can pay (NETWORKS.testnet.miners is empty): "ask anything" would be a promise the app cannot keep. List a proven testnet miner first.';

  // Where scoring stands is written into the page by hand (the header of this file); this keeps the two equal.
  const text = pageText(html);
  const marked = [...html.matchAll(/data-scoring="([^"]+)"/g)].map((m) => m[1].split(' '));
  const title = pageText((html.match(/<title>([\s\S]*?)<\/title>/) ?? [])[1] ?? '').trim();
  const ogTitle = attribute(html, 'og:title');
  // Every line whose truth depends on where scoring stands names the states it is true in: a line left marked
  // for a state that has passed would show old words beside the new status.
  const staleMark = marked.find((states) => !states.includes(scoring.state));
  const missing = [
    !text.includes(words.status) && 'the hero\'s fine print (and the app\'s honest line) does not say where scoring stands',
    title !== words.title && 'the page title is not the one SCORING words',
    ogTitle != null && ogTitle !== words.title && 'the link card\'s title is not the one SCORING words',
    attribute(html, 'description') !== words.description && 'the description is not the one SCORING words',
    attribute(html, 'og:description') !== words.description && 'the link card\'s description is not the one SCORING words',
    marked.length === 0 && 'no line carries data-scoring, so nothing marks what depends on scoring',
    staleMark && `a line marked for "${staleMark.join(' ')}" still shows when scoring is "${scoring.state}"`,
  ].filter(Boolean);
  if (missing.length) return `public/index.html carries the testnet launch copy (data-copy="launch"), but ${missing.join('; ')}, as src/scoring.js (SCORING: ${scoring.state}) now words it. Move the page's lines with it (or fix SCORING).`;
  return null;
}
