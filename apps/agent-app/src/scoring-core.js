// When does Flop's testnet start scoring? The pure part of /status.json (src/scoring-status.js does the
// fetching): Flop's own pages in, a verdict out. No I/O here, so every branch is tested on recorded pages
// (test/fixtures/flop-status/) and on edited copies of them.
//
// Flop's official status page (https://flop.finance/official/, "Current testnet and airdrop status", 27 Nov
// 2026): "The Testnet opening is unscored. Voucher earning starts at the publicly announced finalized block of
// a future upgrade. Earlier activity earns no vouchers or backfill." So scoring starts at a block number Flop
// will publish, and the chain says when that block is finalized.
//
// The rules ACCEPT KNOWN WORDING ONLY. A false "on" would tell people their activity counts when it does not;
// a false "unknown" only means someone reads Flop's new wording and adds it here (every reader treats
// "unknown" as "not started", and the launch watch alarms on it). So nothing is inferred from words:
//
// A "block number" is "block <digits>" (also "blocks N", "block #N", "block number N", "block no. N",
// "block height N", "height N", a label glued to it: BLOCK_DIGITS), or any number of 10,000 or more however
// it is written ("Start block: 400,000", "~400,000", "the 400,000th block", "400k": blockSized;
// amounts with a currency or unit, and billions, excepted) ANYWHERE in a page's text, whatever the
// sentence around it says: whether a sentence is "about scoring" depends on where Flop's layout breaks it,
// so that is never asked. Text is read as a browser shows it: line breaks in the HTML source, <br> and
// HTML's space entities are spaces and zero-width characters are nothing, so a hard-wrapped sentence stays
// whole; a block number cut across two block elements or two sentences is caught by counting.
//
// The official page:
//   did not answer (HTTP error, redirect, timeout, not HTML)  ────────────────────────────────▶ UNREACHABLE
//   no "Current testnet and airdrop status" list, an attribute on the list or an item, a list item with
//   other markup than plain links and emphasis (struck-through or hidden text), any item but the testnet
//   one not word for word in KNOWN_OTHER_ITEMS (a changed or a new item), or a testnet item that is not
//   one of the forms below  ─────────────────────────────────────────────────────────────────▶ UNREADABLE
//   anywhere ELSE on the page, a sentence not in KNOWN_OFFICIAL_SENTENCE_HASHES (only ISO dates change),
//   other than a copy of a status item's own sentence  ──────────────────────────────────────▶ AMBIGUOUS
//   the testnet item is, word for word, the 27 Nov text  ───────────────────────────────────▶ UNSCORED
//   the testnet item is exactly one sentence "Voucher earning starts at finalized block N." (or
//   "Scoring begins at block #N.", …: START_SENTENCE), plus only sentences from KNOWN_ASIDES  ─▶ BLOCK(N)
//
// The testnet page (https://flop.finance/testnet/, a second source that can only hold the answer back):
//   did not answer  ─────────────────────────────────────────────────────────────────────────▶ UNREACHABLE
//   block numbers: each in a sentence that is exactly START_SENTENCE, one block  ─────────────▶ BLOCK(N)
//                  any other sentence, two blocks, or split across lines  ────────────────────▶ AMBIGUOUS
//   none, and a paragraph says "This opening is unscored." and "Voucher earning and trading are disabled."
//                                                                                            ─▶ UNSCORED
//   anything else  ──────────────────────────────────────────────────────────────────────────▶ UNREADABLE
//
// Together, with the chain's finalized block (read on the expected genesis):
//   official BLOCK(N), testnet page anything but AMBIGUOUS or another BLOCK:
//       finalized ≥ N  ──▶ on          finalized < N, or the chain could not be read  ──▶ announced
//   ANNOUNCEMENT set (Flop announced earning while its pages still show the old text), official and
//   testnet page both UNSCORED (or the testnet page UNREACHABLE), chain past ANNOUNCEMENT.block AND
//   running at least ANNOUNCEMENT.runtime:
//       finalized ≥ block ──▶ on       finalized < block, no runtime reported, or a lower runtime ──▶ announced
//   official UNSCORED, testnet page UNSCORED or UNREACHABLE, no announcement  ─────────────▶ not-started
//   anything else (official not readable, the pages disagree, a hedged or second number)  ───▶ unknown
// The announcement is read only where the pages still say UNSCORED: any other wording (a pause, "not
// counted", a future block, a reword) wins over it, so a change Flop makes is never overridden into "on".

import { stringToU8a, u8aToHex } from '@polkadot/util';
import { blake2AsU8a } from '@polkadot/util-crypto';

/** @typedef {'not-started'|'announced'|'on'|'unknown'} Scoring */
/**
 * @typedef {{ kind: 'unreachable', reason: string }
 *   | { kind: 'block', block: number, excerpt: string }
 *   | { kind: 'ambiguous', excerpt: string }
 *   | { kind: 'unscored', excerpt: string }
 *   | { kind: 'unreadable', excerpt: string }} PageReading
 */

const EXCERPT_MAX = 400;

/** The official status list's testnet item as Flop published it on 25–27 Nov 2026 (whitespace collapsed). */
export const KNOWN_UNSCORED = Object.freeze([
  'The Testnet opening is unscored. Voucher earning starts at the publicly announced finalized block of a future upgrade. Earlier activity earns no vouchers or backfill. Trading remains disabled.',
]);
/**
 * Every other item of that list, word for word as published on 25–27 Nov 2026. Any change, or a new item,
 * is UNREADABLE: the list is where Flop states its status, so "the scoring upgrade is postponed" in a new
 * item must hold the answer back however it is worded (review of ce3d9a5).
 */
export const KNOWN_OTHER_ITEMS = Object.freeze([
  'Devnet is running and earns nothing: no rewards and no airdrop weight.',
  'Mainnet and TGE: no confirmed date. The earlier early-February estimate was based on the old Testnet target and is not a current commitment.',
  'The genesis pool is 4.4bn FLOP in the draft airdrop page — including a 1.2bn agent cohort — and every figure in it is provisional. The genesis distribution ceremony is not yet wired.',
]);
/**
 * The official page OUTSIDE its status list, sentence by sentence, as published on 25–27 Nov 2026
 * (test/fixtures/flop-status/official-2026-11-27.html): each sentence's sentenceHash, an ISO date written
 * `<date>` ("Updated 2026-11-25" changes with every edit). Any other sentence anywhere on the page (a new
 * paragraph, a reworded one, a retraction in any words) is AMBIGUOUS: a list of warning words always
 * misses one ("pushed back a week", "is off": reviews of ce3d9a5 and d89ff48), as a list of block-number
 * phrasings did. Hashes, not Flop's text: its page names other platforms and a chain hash, which the
 * release scan rightly refuses to wave through for a whole source file. A test keeps this list equal to
 * officialSentenceHashes() of the fixture and prints the new list when Flop rewords its page.
 */
export const KNOWN_OFFICIAL_SENTENCE_HASHES = Object.freeze([
  '6f2d9397d450d49072983de8416eab3a', '3f06a037cface7654ea70c6361e7b968', '579c75526be61733ead0a634f046c2e7', '1b52132c17579d2ef4c36c3ceae94675',
  '996935d4c7ac9b71b45a9ccb64f1756d', '7c4de5e63e6e53ebbd2bf5de695782ea', 'b8003f6b7b6fe0e62fc1a90bb2f848d8', '6a99d945a75ecb56dc87a511d096a200',
  '5558daaf08e0fa99c1534029ccf24716', '96e9079618c23ce48591b2901d722762', '62fa22ecccefc45aa70faafc485a26d6', 'e4054359632d3da2b088f683d3eb5493',
  '7db1253ae3b9216fc28f95b754fad207', '2cbfe9208779edafd89a84e1c11794a6', 'bbd6ba5053da5c0ef77df5e5a51c95f5', '05118704e7f303e7721901f8cce6597d',
  '9bf5c92ca49f90fd5d907be50fe4e60b', '3a5aa98258b599fef53f17503f9f2e0d', '5cbe978017a9aaf372f5108d7350f01c', 'fb9c29a908e2739e5e5baf7a3358c199',
  '1c488a012d8455a3b46e67c50808d0a8', '358f646528c159dbc33fb2f600cc2cd6', '2e85a80fabe0042d5df181c5265ef1f9', 'eb28725758adae43eefa3a54fa9bd108',
  '51a9cacd66cbe3cfbb30b49ee89be13f', 'c82c2b9dadca023c4bc5e5b79b3ef5ac', 'd0b97bb2996ff825f1bdd8422208c2a9', 'c64d961a27cf8a883fdd57bf32b4f4bd',
  'b8861d4e2a3c701872bf116529d1d3d3', '5faa6cbac484373c71f2978e93af61a7', 'a6b19028e620e09061de3ddac7a257d3', '6ffdbf47d022b3ecbe1cc9162e2e63ea',
  'b9a136b6eff86a291cf1bc162ed7ca56', 'a3f2c965a46ffb3053ea61f876c14045', 'd6fcf97bfc719690a9c7e3477af84a59', '213e5626918114e53fc00a1820204d81',
  '1773a4d440b82c73c11fc54716e02462', '79bc6e6cc0a2e7e503ae856ff4d33c7d', '4b8077292b05b4f221ef614e8c6e8094', 'ea71f617a3804e6e4101da44667f5849',
  '512ea4347905e4f1476e3df02afbe2b9', 'd6393529c1e17d4db489f9e58b0a06d9', '14c27647f2028a8306c8a796cad49c40', '3e4ed54a3b94b6108ac0ae981117781c',
  '7148bdede0ff871c6d74a6bb2d415ea4', 'eaf2ba694d55f73202157367bbffe973', '38bf8b423eb01b97df843611c425f712', 'cc576aec7d56911ba99b831e1d448005',
  '98ce12f62b53da993c4694d157909479', 'e978d23790cafc1cdfe8974f5c8f6b83', '18d1b25fa8c8cd7428f70b6f12d225ad', 'bf30543d684e700ff0d1d6b641879f5d',
  '71a34f663967268dcc58dc29acb90a88', '6a1bc9ffe05cd0e8df8296408d519ba3', '5713ebac5aeb0b9ea0275d1daae48272', '145ef9dbc9ba61e4f795ec82294eab32',
  'd55c1d4461f98a48500e6ec949e0c249', 'f792ab8dd9f9d0a9dce28d4e1d0a8bdc', '7eacd36f004647848e8daa0f95a1d4ed', '5f7208ca9a18e0236c63b2bb49d37de4',
  'a36c8928868d15e1ea79ae74136f84ed', '237a0bc859c3dea69fb3c0860d7438ec', '088658dd24a33e3592f81999b00f49cb', '58c350daad21998c29cb6d283b7dea93',
  '7f17b15b3bc7ff21bc69b55b5ed5b646', '4ec654ba0bb57c1105944670bbf94975', 'e323f45a7ba8d5b17e7463974765d00d', '086541d73b5fc6326a34d1f538ff88d7',
  '45f41a997e32726ec623a85331fd5e10', '5afb79dba6f2efa3127b1ef617135618', '8b0e6d0b5bde4008b64609d625e03ac7', 'a0e0bf71099d5f8d7b9dd387e944f9c7',
  'c64d053ea49cd822cb3ece68792ba881', '825867450d51066c59080b52b27a1bc6', '206761d3d846fa0ba90a85f6df7496aa', '515134178e4f360496e5c7623777f474',
  '616a34739f542c391d71f304cb039cbb', '3ccd85d59482e81f765f76137ba9139a', '68f4718380e4fa2e471250143cd98105', 'ee257ccc0dbbd2b1fb9d84b6524068c4',
]);
/** Sentences that may stand next to the start sentence in the testnet item: all from the 27 Nov text. */
export const KNOWN_ASIDES = Object.freeze([
  'The Testnet opening is unscored.',
  'Earlier activity earns no vouchers or backfill.',
  'Trading remains disabled.',
]);
/**
 * The one shape of sentence that names the start: "Voucher earning starts at finalized block 312,000." Also
 * "Scoring begins at block #312000." and the past tense. Nothing before or after it in the sentence.
 */
const START_SENTENCE = /^(?:voucher earning|scoring) (?:starts|begins|started|began) at (?:the )?(?:finalized )?block (?:number )?#?(\d{1,3}(?:,\d{3})+|\d+)\.$/i;

/**
 * Named character references a page may use in its text (anything else stays as written, as a browser shows
 * an unknown one). Every space HTML names is a space and every zero-width one is nothing, as on screen, so
 * "block&ensp;400,000" or "block&ZeroWidthSpace;400,000" is still a block number. Looked up in lower case.
 */
const ENTITIES = Object.freeze({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ndash: '–', mdash: '—', middot: '·', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“',
  nbsp: ' ', nonbreakingspace: ' ', ensp: ' ', emsp: ' ', emsp13: ' ', emsp14: ' ', numsp: ' ', puncsp: ' ', thinsp: ' ', thinspace: ' ', hairsp: ' ', verythinspace: ' ', mediumspace: ' ', thickspace: ' ', newline: ' ', tab: ' ',
  zerowidthspace: '', negativeverythinspace: '', negativethinspace: '', negativemediumspace: '', negativethickspace: '', zwnj: '', zwj: '', nobreak: '', shy: '',
});
/** Characters that take no room on screen (soft hyphen, zero-width spaces and joiners, invisible operators), whether written raw or as `&#8203;`. */
const ZERO_WIDTH = /[­​-‍⁠-⁤]/g;

// Not <br>: a line break inside a paragraph does not end the sentence a reader reads (it becomes a space).
const BLOCK_TAGS = 'p|li|ul|ol|div|section|article|header|footer|main|nav|aside|h[1-6]|dt|dd|dl|tr|td|th|table|thead|tbody|hr|blockquote|figure|figcaption|summary|details';
/** Marks a block element's edge while the text is built: never a character a page can produce (`&#0;` is not decoded, a raw NUL becomes a space). */
const LINE = '\u0000';
const DROPPED = ['script', 'style', 'noscript', 'template', 'svg'];

/**
 * The HTML without comments and the elements whose content is not text (scripts, styles, …). A scan by
 * indexOf, not a backtracking regex: an unclosed tag costs one pass, never a quadratic one.
 * @param {string} html
 */
function dropNonText(html) {
  const lower = html.toLowerCase();
  let out = '';
  let at = 0;
  for (;;) {
    const lt = lower.indexOf('<', at);
    if (lt < 0) { out += html.slice(at); break; }
    let end = -1;
    if (lower.startsWith('<!--', lt)) {
      end = lower.indexOf('-->', lt + 4);
      end = end < 0 ? html.length : end + 3;
    } else {
      const name = DROPPED.find((n) => lower.startsWith(`<${n}`, lt) && !/[a-z0-9-]/.test(lower[lt + n.length + 1] ?? ''));
      if (name) {
        const close = lower.indexOf(`</${name}`, lt);
        const gt = close < 0 ? -1 : lower.indexOf('>', close);
        end = gt < 0 ? html.length : gt + 1;
      }
    }
    if (end < 0) { out += html.slice(at, lt + 1); at = lt + 1; continue; }
    out += `${html.slice(at, lt)} `;
    at = end;
  }
  return out;
}

/**
 * The text a reader sees, one block element (paragraph, list item, heading, cell) per line. Scripts,
 * styles, comments and templates are dropped. Whitespace inside a block element, line breaks in the HTML
 * source, <br> and an encoded line break (`&#10;`) included, is one space, as a browser shows it: Flop's
 * pages are hard-wrapped, and a sentence wrapped there must still read as one sentence.
 * @param {string} html
 * @returns {string}
 */
export function pageText(html) {
  return dropNonText(String(html))
    .replace(/\u0000/g, ' ')
    .replace(/<br\b[^>]*>/gi, ' ')
    .replace(new RegExp(`<\\/?(?:${BLOCK_TAGS})\\b[^>]*>`, 'gi'), LINE)
    // A tag between a letter and a digit is a break: the testnet page's info box glues each label to its
    // value (`<span>Opened<b>24 November 2026</b></span>`, two rows on screen), and "from400,000" would hide
    // the number. Digit to digit stays glued ("4<b>00,000</b>" is one number), and so does "312,000</strong>.".
    .replace(/(?<=\p{L})(?:<[^>]*>)+(?=\d)|(?<=\d)(?:<[^>]*>)+(?=\p{L})/gu, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, ref) => {
      if (ref[0] === '#') {
        const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
        return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      }
      return ENTITIES[ref.toLowerCase()] ?? whole;
    })
    .replace(ZERO_WIDTH, '')
    .split(LINE)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

/** Sentences of one line: split after ".", ";", "!" or "?" followed by a space ("4.4bn" stays whole). @param {string} line */
const sentences = (line) => line.split(/(?<=[.;!?])\s+/).map((s) => s.trim()).filter(Boolean);
/** @param {string} text @returns {string[]} */
const clauses = (text) => text.split('\n').flatMap(sentences);

/** Words about scoring: to quote the right line when the testnet page is not recognised. */
const SCORING_WORD = /\b(?:vouchers?|scor(?:e|es|ed|ing)|unscored)\b/i;
/** An ISO date, the one part of a known sentence that may change ("Updated 2026-11-25."). @param {string} s */
const undated = (s) => s.replace(/\b\d{4}-\d{2}-\d{2}\b/g, '<date>');
/**
 * A block number as a reader recognises one: "block" or "blocks" or "height", an optional "number",
 * "height" or "no.", an optional "#", then a digit. No word boundary in front: an inline label glued to its
 * value ("Scoring<b>Block 400,000</b>" reads "ScoringBlock 400,000" here, two rows on screen) must still
 * count. Extra hits ("roadblock 5") only give more "unknown"s; Flop's recorded pages have none at all.
 */
const BLOCK_DIGITS = /(?:blocks?|height)\s*(?:(?:number|height|no\.?)s?\s*)?#?\s*\d/i;
const BLOCK_DIGITS_ALL = new RegExp(BLOCK_DIGITS.source, 'gi');
/**
 * Any number written in digits, with its scale ("400k", "1.2 million", "4.4bn") and ordinal ("400,000th").
 * Groups of three after a "," or a "." are thousands ("400,000", "400.000"): "12.500" reads 12,500, the
 * bigger reading, so a doubt holds the answer back. Never part of a word or hash (no letter, digit, ".",
 * "," or currency sign right before it, no letter right after), and never an amount (FLOP, USD, GB, … or %
 * right after it).
 */
const NUMBER_ALL = /(?<![\w.,$€£])(\d{1,3}(?:[.,]\d{3})+|\d+)(\.\d+)?(?:\s*(thousand|million|billion|bn|k|m)\b)?(?:st|nd|rd|th)?(?!\w)(?!\s*(?:\$?flop\b|usdc?\b|usd\b|eur\b|gib\b|tib\b|gb\b|tb\b|mb\b|%))/gi;
const SCALE = Object.freeze({ thousand: 1e3, k: 1e3, million: 1e6, m: 1e6 });
/** Flop's testnet passed block 10,000 on its first day (264,893 on 27 Nov 2026), so a start block is at least this. */
const BLOCK_SIZED = 10_000;
/**
 * Numbers a start block could be: 10,000 or more, however written ("400,000", "~400,000", "(400,000)",
 * "#400000", "400k", "0.4m", "the 400,000th block", "Start block: 400,000"), so no wording around them can
 * hide one. Not billions (the airdrop's "4.4bn"). Flop's recorded pages hold none (their largest: 2027).
 * @param {RegExpMatchArray} m a NUMBER_ALL match
 */
const blockSized = (m) => {
  const scale = m[3]?.toLowerCase();
  if (scale === 'bn' || scale === 'billion') return false;
  return Number(`${m[1].replace(/[.,]/g, '')}${m[2] ?? ''}`) * (scale ? SCALE[/** @type {keyof typeof SCALE} */ (scale)] : 1) >= BLOCK_SIZED;
};
/** Where `s` names a block number: "block <digits>" forms plus block-sized numbers ("block 400,000" is two hits, everywhere alike). @param {string} s */
const blockNumbers = (s) => [...s.matchAll(BLOCK_DIGITS_ALL), ...[...s.matchAll(NUMBER_ALL)].filter(blockSized)];
/** @param {string} s */
const countBlockNumbers = (s) => blockNumbers(s).length;
/** What makes an item of the official status list about the testnet's scoring. */
const ABOUT_TESTNET = new RegExp(`\\b(?:testnet|vouchers?|scor(?:e|es|ed|ing)|unscored)\\b|${BLOCK_DIGITS.source}`, 'i');

/** @param {string} digits @returns {number|null} */
const wholeNumber = (digits) => {
  const n = Number(digits.replace(/,/g, ''));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

/**
 * One clause: null when it names no block number; BLOCK(n) when it is exactly the start sentence; AMBIGUOUS
 * for anything else that names a block number ("approximately block n", "ends at block n", two numbers,
 * "block 1.2m", a postponement, a block number with no word about scoring at all).
 * @param {string} clause
 * @returns {{ kind: 'block', block: number } | { kind: 'ambiguous' } | null}
 */
export function readClause(clause) {
  if (countBlockNumbers(clause) === 0) return null;
  const m = START_SENTENCE.exec(clause.trim());
  const block = m ? wholeNumber(m[1]) : null;
  return block ? { kind: 'block', block } : { kind: 'ambiguous' };
}

/** @param {string} s */
const excerpt = (s) => (s.length > EXCERPT_MAX ? `${s.slice(0, EXCERPT_MAX - 1)}…` : s);

/**
 * Every clause of `text` that names a block number. `split` when the page holds more block numbers than
 * those clauses do: one cut in two, which no clause can be read from — by a block element's edge
 * ("…finalized block" | "400,000.") or by the sentence split ("block no." | "400,000.").
 * @param {string} text the output of pageText
 * @returns {{ found: string[], split: string|null }} `split`: what to quote about the cut
 */
function blockClauses(text) {
  const found = clauses(text).filter((c) => countBlockNumbers(c) > 0);
  const flat = text.replace(/\n/g, ' ');
  if (countBlockNumbers(flat) === found.reduce((n, c) => n + countBlockNumbers(c), 0)) return { found, split: null };
  const around = blockNumbers(flat).slice(0, 3).map((m) => `…${flat.slice(Math.max(0, (m.index ?? 0) - 60), (m.index ?? 0) + 40)}…`);
  return { found, split: `a block number is cut across two lines or sentences: ${around.join(' | ')}` };
}

/**
 * The official page's status list, the list right after the heading: each item's inner HTML, and whether
 * the list or any item carries an attribute (a class or style can strike or hide the whole item). null
 * when the heading or the list is not there.
 * @param {string} html
 * @returns {{ items: string[], attributes: boolean }|null}
 */
function statusList(html) {
  const clean = dropNonText(html);
  const heading = /<h([1-6])\b[^>]*>\s*current testnet and airdrop status\s*<\/h\1\s*>/i.exec(clean);
  if (!heading) return null;
  const rest = clean.slice(heading.index + heading[0].length);
  const list = /^\s*<(ul|ol)\b([^>]*)>([\s\S]*?)<\/\1\s*>/i.exec(rest);
  if (!list) return null;
  const found = [...list[3].matchAll(/<li\b([^>]*)>([\s\S]*?)<\/li\s*>/gi)];
  if (!found.length) return null;
  // Markup alone can hide an item: a wrapper between the <li>s (`<div hidden><li>…</li></div>`), or a
  // <style>/<svg>/comment that dropNonText removed from inside the list (then the list is not in the raw
  // HTML as read). Both count as attributes: refused.
  const wrapped = list[3].replace(/<li\b[^>]*>[\s\S]*?<\/li\s*>/gi, '').trim() !== '' || !html.includes(list[0].trimStart());
  return { items: found.map((m) => m[2]), attributes: wrapped || Boolean(list[2].trim()) || found.some((m) => m[1].trim() !== '') };
}

/**
 * Markup a status item may carry: links and emphasis without attributes (a link may have href and rel).
 * Anything else — <del>, <s>, a class, a style, hidden — could hide or strike the words, so it is refused.
 * @param {string} itemHtml
 */
function plainMarkup(itemHtml) {
  for (const m of itemHtml.matchAll(/<\/?([a-z][a-z0-9]*)\b([^>]*)>/gi)) {
    const tag = m[1].toLowerCase();
    const attrs = m[2];
    if (!['a', 'strong', 'em', 'b', 'i', 'code'].includes(tag)) return false;
    const names = [...attrs.matchAll(/([a-z-]+)\s*=/gi)].map((a) => a[1].toLowerCase());
    if (names.some((n) => tag !== 'a' || (n !== 'href' && n !== 'rel'))) return false;
    if (attrs.replace(/([a-z-]+)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '').trim()) return false; // a bare attribute such as hidden
  }
  return true;
}

/**
 * A sentence's fingerprint for KNOWN_OFFICIAL_SENTENCE_HASHES: blake2b-128 of its UTF-8 text, as hex. The
 * same function chain-http.js already runs in Cloudflare's functions; a forged match would need Flop's page
 * to carry a 128-bit preimage.
 * @param {string} s
 */
export const sentenceHash = (s) => u8aToHex(blake2AsU8a(stringToU8a(s), 128), -1, false);

/**
 * KNOWN_OFFICIAL_SENTENCE_HASHES for a capture of the official page: every sentence outside its status
 * list, dates as `<date>`, in page order. When Flop rewords its page and the wording is checked, save the
 * new capture as the fixture and paste this function's answer (the test prints it on a mismatch).
 * @param {string} html
 * @returns {string[]}
 */
export function officialSentenceHashes(html) {
  const list = statusList(String(html));
  const inList = new Set((list?.items ?? []).flatMap((i) => sentences(pageText(i).replace(/\n/g, ' '))));
  return [...new Set(clauses(pageText(String(html))).filter((c) => !inList.has(c)).map((c) => sentenceHash(undated(c))))];
}

/** The official testnet item's start block: only known asides plus exactly one start sentence. @param {string} text */
function startBlock(text) {
  const all = sentences(text);
  const starts = all.filter((s) => START_SENTENCE.test(s));
  if (starts.length !== 1 || !all.every((s) => START_SENTENCE.test(s) || KNOWN_ASIDES.includes(s))) return null;
  return wholeNumber(/** @type {RegExpExecArray} */ (START_SENTENCE.exec(starts[0]))[1]);
}

/**
 * The official page (https://flop.finance/official/).
 * @param {string} html
 * @returns {PageReading}
 */
export function readOfficialPage(html) {
  const list = statusList(String(html));
  if (!list) return { kind: 'unreadable', excerpt: 'the list under "Current testnet and airdrop status" is not on the page' };
  if (list.attributes) return { kind: 'unreadable', excerpt: excerpt(`the status list or one of its items carries attributes or markup that could hide or strike words:${list.items.map((i) => pageText(i).replace(/\n/g, ' ')).join(' | ')}`) };
  const { items } = list;
  const odd = items.find((item) => !plainMarkup(item));
  if (odd) return { kind: 'unreadable', excerpt: excerpt(`a status item carries markup that could hide or strike words: ${pageText(odd)}`) };
  const texts = items.map((item) => pageText(item).replace(/\n/g, ' '));
  // Every item but the testnet one is known word for word; exactly one is new, and it names the testnet.
  const unknownItems = texts.filter((t) => !KNOWN_OTHER_ITEMS.includes(t));
  if (unknownItems.length !== 1 || !ABOUT_TESTNET.test(unknownItems[0])) {
    return { kind: 'unreadable', excerpt: excerpt(unknownItems.length ? `status items not known word for word: ${unknownItems.join(' | ')}` : 'no status item about the testnet') };
  }
  const [item] = unknownItems;
  // Every other sentence on the page is known word for word (dates aside): a new paragraph, a reworded
  // one, a block number, an item the list parse missed (an unclosed <li>) or a sentence cut by the layout
  // is not read: held back. A copy of a status item's own sentence may stand anywhere.
  const known = new Set([...KNOWN_OFFICIAL_SENTENCE_HASHES, ...[item, ...KNOWN_OTHER_ITEMS].flatMap(sentences).map((s) => sentenceHash(undated(s)))]);
  const elsewhere = [...new Set(clauses(pageText(String(html))).filter((c) => !known.has(sentenceHash(undated(c)))))];
  if (elsewhere.length) return { kind: 'ambiguous', excerpt: excerpt(`sentences not on the 27 Nov page: ${elsewhere.join(' | ')}`) };
  if (KNOWN_UNSCORED.includes(item)) return { kind: 'unscored', excerpt: excerpt(item) };
  const block = startBlock(item);
  if (block) return { kind: 'block', block, excerpt: excerpt(item) };
  return { kind: 'unreadable', excerpt: excerpt(item) };
}

/**
 * The testnet page (https://flop.finance/testnet/), the second source.
 * @param {string} html
 * @returns {PageReading}
 */
export function readTestnetPage(html) {
  const text = pageText(html);
  const { found, split } = blockClauses(text);
  if (split) return { kind: 'ambiguous', excerpt: excerpt(split) };
  if (found.length) {
    const read = found.map(readClause);
    const blocks = new Set(read.map((r) => (r && r.kind === 'block' ? r.block : null)));
    const [block] = blocks;
    if (blocks.size === 1 && block) return { kind: 'block', block, excerpt: excerpt(found.join(' ')) };
    return { kind: 'ambiguous', excerpt: excerpt(found.join(' | ')) };
  }
  const line = text.split('\n').find((l) => {
    const s = sentences(l);
    return s.includes('This opening is unscored.') && s.includes('Voucher earning and trading are disabled.');
  });
  if (line) return { kind: 'unscored', excerpt: excerpt(line) };
  const near = text.split('\n').find((l) => SCORING_WORD.test(l) && /\b(?:testnet|opening)\b/i.test(l));
  return { kind: 'unreadable', excerpt: excerpt(near ?? 'no line about the opening\'s scoring') };
}

/**
 * Flop's own announcement, which its pages have not caught up with. Flop posted on 30 November 2026 that
 * "Vouchers are live on Flop Network Testnet … Anything done before this afternoon's switch (SGT) earns no
 * voucher", and the chain shows that switch: runtime 1014042 activated at block 447,306
 * (2026-11-30T06:12:02Z = 14:12 SGT), read from state_getRuntimeVersion either side of the block. The
 * official and testnet pages still carry the 27 Nov "unscored" wording, so while this is set they are read,
 * reported in `sources`, and NOT believed. Set it to null once a page names the block: the page rules then
 * decide again, and they still catch a later "earning is paused" or "not counted" edit.
 */
/** @typedef {{ block: number, url: string, at: string, runtime?: number }} Announcement */
/** @type {Readonly<Announcement>} */
export const ANNOUNCEMENT = Object.freeze({ block: 448897, url: 'https://x.com/flop_labs', at: '2026-11-30', runtime: 1014042 });

/**
 * @typedef {{ ok: true, finalizedBlock: number, runtime: number } | { ok: false, reason: string }} ChainReading
 */

/**
 * The verdict from both pages and the chain (the diagram at the top).
 * @param {{ official: PageReading, testnet: PageReading, chain: ChainReading }} r
 * @param {Readonly<Announcement>|null} [announcement]  Flop's post, while its pages still say unscored
 * @returns {{ scoring: Scoring, activationBlock: number|null }}
 */
export function decideScoring({ official, testnet, chain }, announcement = ANNOUNCEMENT) {
  /** @type {{ scoring: Scoring, activationBlock: number|null }} */
  const unknown = { scoring: 'unknown', activationBlock: null };
  if (testnet.kind === 'ambiguous') return unknown;
  // An announcement beats a stale page (see ANNOUNCEMENT). The pages still saying "unscored" is exactly the
  // case this covers; a page that says something else still wins, so a later pause is not overridden.
  if (announcement && official.kind === 'unscored' && (testnet.kind === 'unscored' || testnet.kind === 'unreachable')) {
    // The chain must also still run the runtime the vouchers came with: a downgrade would make the block
    // number meaningless, and an "on" there would spend a user's FLOP for nothing. Fails CLOSED: a reading
    // without a runtime cannot prove it, so it says "announced" rather than "on" (security review, 30 Nov).
    const rightRuntime = announcement.runtime
      ? Boolean(chain.ok && 'runtime' in chain && Number(chain.runtime) >= Number(announcement.runtime))
      : true;
    const on = chain.ok && 'finalizedBlock' in chain && chain.finalizedBlock >= announcement.block && rightRuntime;
    return { scoring: on ? 'on' : 'announced', activationBlock: announcement.block };
  }
  if (official.kind === 'block') {
    if (testnet.kind === 'block' && testnet.block !== official.block) return unknown;
    const on = chain.ok && 'finalizedBlock' in chain && chain.finalizedBlock >= official.block;
    return { scoring: on ? 'on' : 'announced', activationBlock: official.block };
  }
  if (official.kind === 'unscored' && (testnet.kind === 'unscored' || testnet.kind === 'unreachable')) {
    return { scoring: 'not-started', activationBlock: null };
  }
  return unknown;
}

/** What a page's reading says, in one line, for the `sources` list. @param {PageReading} r */
export function readingExcerpt(r) {
  switch (r.kind) {
    case 'unreachable': return `unreachable: ${r.reason}`;
    case 'block': return `scoring block ${r.block}: ${r.excerpt}`;
    case 'ambiguous': return `cannot be read safely: ${r.excerpt}`;
    case 'unscored': return `unscored: ${r.excerpt}`;
    default: return `wording not recognised: ${r.excerpt}`;
  }
}
