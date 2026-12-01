// /status.json: has Flop's testnet started scoring? Every verdict is tested on Flop's own pages saved
// byte-for-byte on 27 Nov 2026 (test/fixtures/flop-status/, from https://flop.finance/official/ and
// https://flop.finance/testnet/) and on edited copies of them, with the testnet node's real answers, and with
// transports that fail the way production does (HTTP 429, a node that never answers, a redirect).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { KNOWN_OFFICIAL_SENTENCE_HASHES, KNOWN_OTHER_ITEMS, KNOWN_UNSCORED, decideScoring, officialSentenceHashes, pageText, readClause, readOfficialPage, readTestnetPage, readingExcerpt, sentenceHash } from '../src/scoring-core.js';
import { STATUS_PAGES, createStatusEndpoint, memoryStatusCache, readScoringStatus } from '../src/scoring-status.js';
import { SECURITY_HEADERS } from '../src/headers.js';

const fixture = (name) => readFileSync(new URL(`./fixtures/flop-status/${name}`, import.meta.url), 'utf8');
const OFFICIAL = fixture('official-2026-11-27.html');
const TESTNET = fixture('testnet-2026-11-27.html');
/** The testnet node's answers, 27 Nov 2026 16:26 UTC: [genesis, finalized head] and [genesis, header, runtime]. */
const RPC_HEAD = fixture('rpc-finalized-head.json');
const RPC_HEADER = fixture('rpc-finalized-header.json');
const FINALIZED = 260906; // 0x3fb2a, the header's number
const NETWORK = Object.freeze({ name: 'testnet', rpcHttp: 'https://testnet.example', genesis: '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800' });

const OFFICIAL_SENTENCE = 'Voucher earning starts at the publicly announced finalized block of a future upgrade.';
const TESTNET_SENTENCE = 'Voucher earning and trading are disabled.';
/** The official page with its status sentence replaced (it must be there, or the edit proves nothing). */
const officialWith = (sentence) => {
  assert.ok(OFFICIAL.includes(OFFICIAL_SENTENCE));
  return OFFICIAL.replace(OFFICIAL_SENTENCE, sentence);
};
const testnetWith = (sentence) => {
  assert.ok(TESTNET.includes(TESTNET_SENTENCE));
  return TESTNET.replace(TESTNET_SENTENCE, sentence);
};

const html = (body, status = 200, headers = {}) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });
/** A fetch that never answers until it is aborted, as a hung node or site does. */
const hang = (init) => new Promise((_resolve, reject) => {
  init?.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true });
});

/**
 * A stand-in for the internet: Flop's two pages and the node, each replaceable. `rpc` answers per batch by
 * the methods asked, as the real node does (ids follow the request).
 */
/** @param {{ official?: (init?: any) => any, testnet?: (init?: any) => any, rpc?: (batch: any, init?: any) => any }} [o] */
function internet({ official = () => html(OFFICIAL), testnet = () => html(TESTNET), rpc = realNode() } = {}) {
  const calls = [];
  /** @type {typeof fetch} */
  const fetchImpl = async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (url === STATUS_PAGES.official) return official(init);
    if (url === STATUS_PAGES.testnet) return testnet(init);
    if (url === NETWORK.rpcHttp) return rpc(JSON.parse(String(init?.body)), init);
    throw new Error(`unexpected fetch ${url}`);
  };
  return { fetchImpl, calls };
}

/** The node as recorded: the saved answers, re-numbered to the request's ids. */
/** @param {{ finalizedHex?: string }} [o] */
function realNode({ finalizedHex } = {}) {
  const head = JSON.parse(RPC_HEAD);
  const header = JSON.parse(RPC_HEADER);
  if (finalizedHex) header[1].result.number = finalizedHex;
  return (batch, _init) => {
    const methods = batch.map((c) => c.method);
    const saved = methods.includes('chain_getFinalizedHead') ? head : header;
    assert.deepEqual(methods, methods.includes('chain_getFinalizedHead') ? ['chain_getBlockHash', 'chain_getFinalizedHead'] : ['chain_getBlockHash', 'chain_getHeader', 'state_getRuntimeVersion']);
    if (!methods.includes('chain_getFinalizedHead')) assert.equal(batch[1].params[0], head[1].result, 'the header is read at the finalized hash');
    return new Response(JSON.stringify(saved.map((a, i) => ({ ...a, id: batch[i].id }))), { headers: { 'content-type': 'application/json' } });
  };
}

const read = (net) => readScoringStatus({ announcement: null, fetchImpl: net.fetchImpl, network: /** @type {any} */ (NETWORK), now: () => Date.parse('2026-11-27T16:30:00Z'), timing: { timeoutMs: 200 } });

// ── The pages as Flop published them ──────────────────────────────────────────────────────

test('the recorded official page reads "unscored", quoting Flop\'s own status line', () => {
  const r = readOfficialPage(OFFICIAL);
  assert.equal(r.kind, 'unscored');
  assert.match(/** @type {any} */ (r).excerpt, /^The Testnet opening is unscored\. Voucher earning starts at the publicly announced finalized block of a future upgrade\./);
});

test('the recorded testnet page reads "unscored"', () => {
  const r = readTestnetPage(TESTNET);
  assert.equal(r.kind, 'unscored');
  assert.match(/** @type {any} */ (r).excerpt, /This opening is unscored\..*Voucher earning and trading are disabled\./);
});

test('today, with the real node: not-started, the finalized block and runtime 1014039', async () => {
  const { body, complete } = await read(internet());
  assert.equal(complete, true);
  assert.deepEqual({ ...body, sources: undefined }, {
    network: 'testnet', scoring: 'not-started', activationBlock: null, finalizedBlock: FINALIZED, runtime: 1014039, sources: undefined, checkedAt: '2026-11-27T16:30:00.000Z',
  });
  assert.deepEqual(body.sources.map((s) => s.url), [STATUS_PAGES.official, STATUS_PAGES.testnet, NETWORK.rpcHttp]);
  assert.match(body.sources[0].excerpt, /^unscored: The Testnet opening is unscored/);
  assert.equal(body.sources[2].excerpt, `finalized block ${FINALIZED}, runtime 1014039`);
  for (const s of body.sources) assert.equal(s.checkedAt, '2026-11-27T16:30:00.000Z');
});

test('the answer has exactly the agreed keys, in the agreed types', async () => {
  const { body } = await read(internet());
  assert.deepEqual(Object.keys(body), ['network', 'scoring', 'activationBlock', 'finalizedBlock', 'runtime', 'sources', 'checkedAt']);
  for (const s of body.sources) assert.deepEqual(Object.keys(s), ['url', 'checkedAt', 'excerpt']);
});

// ── Announced, and on ─────────────────────────────────────────────────────────────────────

test('a block number in Flop\'s own wording next to the voucher start: announced, until the chain finalizes it', async () => {
  const later = FINALIZED + 1000;
  const net = internet({ official: () => html(officialWith(`Voucher earning starts at finalized block ${later.toLocaleString('en-US')}.`)) });
  const { body } = await read(net);
  assert.equal(body.scoring, 'announced');
  assert.equal(body.activationBlock, later);
  assert.equal(body.finalizedBlock, FINALIZED);
  assert.match(body.sources[0].excerpt, new RegExp(`^scoring block ${later}: The Testnet opening is unscored\\. Voucher earning starts at finalized block`));
});

test('on: the finalized block reached the announced one (equal counts)', async () => {
  for (const block of [FINALIZED, FINALIZED - 5]) {
    const { body } = await read(internet({ official: () => html(officialWith(`Voucher earning starts at finalized block ${block}.`)) }));
    assert.equal(body.scoring, 'on', String(block));
    assert.equal(body.activationBlock, block);
  }
  const { body } = await read(internet({ official: () => html(officialWith(`Voucher earning starts at finalized block ${FINALIZED + 1}.`)) }));
  assert.equal(body.scoring, 'announced', 'one block short is not on');
});

test('the testnet page alone never announces: a block there while the official page says unscored is unknown', async () => {
  const { body } = await read(internet({ testnet: () => html(testnetWith('Voucher earning begins at block #300,000.')) }));
  assert.equal(body.scoring, 'unknown');
  assert.equal(body.activationBlock, null);
});

test('a stale testnet page cannot outvote a reworded official page (review of the first draft, H1)', async () => {
  const { body } = await read(internet({
    official: () => html(officialWith('Voucher earning is paused until further notice.')),
    testnet: () => html(testnetWith('Voucher earning starts at block 300,000.')),
  }));
  assert.equal(body.scoring, 'unknown');
});

test('the official block with the testnet page reworded, unreachable or naming the same block still counts', async () => {
  const official = () => html(officialWith('Voucher earning starts at finalized block 10.'));
  for (const testnet of [() => html(testnetWith('Voucher earning is live.')), () => html('down', 503), () => html(testnetWith('Voucher earning starts at block 10.'))]) {
    assert.equal((await read(internet({ official, testnet }))).body.scoring, 'on');
  }
});

test('announced stays announced when the node cannot be read (never "on" without the chain)', async () => {
  const official = () => html(officialWith(`Voucher earning starts at finalized block ${FINALIZED - 100}.`));
  /** @type {((batch: any, init?: any) => any)[]} */
  const nodes = [() => new Response('Too many connections', { status: 429 }), (_b, init) => hang(init)];
  for (const rpc of nodes) {
    const { body, complete } = await read(internet({ official, rpc }));
    assert.equal(body.scoring, 'announced');
    assert.equal(body.finalizedBlock, null);
    assert.equal(body.runtime, null);
    assert.equal(complete, true, 'the official page answered: kept the full 10 minutes');
  }
});

test('a node on another chain (a reset) is not read as this chain\'s finalized block', async () => {
  const other = (batch) => new Response(JSON.stringify(batch.map((c) => ({ jsonrpc: '2.0', id: c.id, result: c.method === 'chain_getBlockHash' ? `0x${'11'.repeat(32)}` : `0x${'22'.repeat(32)}` }))));
  const { body } = await read(internet({ official: () => html(officialWith('Voucher earning starts at finalized block 10.')), rpc: other }));
  assert.equal(body.scoring, 'announced');
  assert.equal(body.finalizedBlock, null);
  assert.match(body.sources[2].excerpt, /^unreachable: .*another chain/);
});

test('a node that does not yet have the finalized block (null header) gives no number', async () => {
  const node = realNode();
  const rpc = (batch, init) => (batch.some((c) => c.method === 'chain_getHeader')
    ? new Response(JSON.stringify(batch.map((c, i) => ({ jsonrpc: '2.0', id: c.id, result: i === 0 ? NETWORK.genesis : null }))))
    : node(batch, init));
  const { body } = await read(internet({ rpc }));
  assert.equal(body.finalizedBlock, null);
  assert.equal(body.scoring, 'not-started', 'the pages still decide not-started');
});

// ── Unknown: fail closed ──────────────────────────────────────────────────────────────────

test('a reworded official status line is unknown, not not-started', async () => {
  for (const sentence of [
    'Voucher earning starts with the next upgrade.', // no "future upgrade"
    'Voucher earning has started.',
    'Voucher earning starts on 1 December 2026.',
    'Voucher earning starts at finalized block one million.',
  ]) {
    const page = officialWith(sentence);
    const r = readOfficialPage(page);
    // "unscored" is still on the line in all of these, so only the wording rule can catch them.
    if (r.kind === 'unscored') assert.fail(`read as unscored: ${sentence}`);
    const { body } = await read(internet({ official: () => html(page) }));
    assert.equal(body.scoring, 'unknown', sentence);
  }
  const noUnscored = OFFICIAL.replace('The Testnet opening is unscored.', 'The Testnet opening is live.');
  assert.notEqual(noUnscored, OFFICIAL);
  assert.equal((await read(internet({ official: () => html(noUnscored) }))).body.scoring, 'unknown');
  const noHeading = OFFICIAL.replace('Current testnet and airdrop status', 'Network status');
  assert.notEqual(noHeading, OFFICIAL);
  assert.equal(readOfficialPage(noHeading).kind, 'unreadable');
});

test('a reworded testnet page is unknown even while the official page says unscored', async () => {
  const { body } = await read(internet({ testnet: () => html(testnetWith('Voucher earning is live.')) }));
  assert.equal(body.scoring, 'unknown');
  assert.match(body.sources[1].excerpt, /^wording not recognised/);
});

/** Every one of these said "on" in the first draft (review, C1): a hedge, an aside, a postponement. */
const HEDGED = [
  'Voucher earning will not start at finalized block 300,000 as planned.',
  'Voucher earning starts after block 300,000.',
  'Voucher earning ends at block 300,000.',
  'The unscored opening ends at block 300,000.',
  'Voucher earning starts at block 1.2m.',
  'Voucher earning starts at block 300,000 and is checked again at block 400,000.',
  'Voucher earning was to start at block 300,000.',
  'Voucher earning starts at block 300,000, postponed from block 250,000.',
  'Voucher earning starts at approximately block 300,000.',
  'Voucher earning is expected to start around block 300,000.',
  'Voucher earning starts at block 300,000 at the earliest.',
  'Voucher earning starts at block 300,000 or later.',
  'Voucher earning starts at block 300,000 (TBC).',
  'Voucher earning starts at block 300,000, subject to change.',
  'Voucher earning may start from block 300,000.',
  'Voucher earning would start at block 300,000.',
  'Voucher earning is scheduled for block 300,000.',
  'Voucher earning starts at a later block than block 300,000.',
  'Voucher earning starts one epoch past block 300,000.',
  'Voucher earning starts at block 300,000 + 14,400.',
  'Voucher earning starts at the publicly announced finalized block of a future upgrade (runtime upgrade proposed at block 300,000).',
  'Voucher earning starts at finalized block 300,000. That start is postponed; a new block will be announced.',
];

test('a hedged, qualified or postponed start is unknown, never a block (review, C1)', async () => {
  for (const sentence of HEDGED) {
    const { body } = await read(internet({ official: () => html(officialWith(sentence)), rpc: realNode({ finalizedHex: '0x61a80' }) })); // finalized 400,000
    assert.equal(body.scoring, 'unknown', sentence);
    assert.equal(body.activationBlock, null, sentence);
  }
  for (const sentence of HEDGED.slice(0, 20)) {
    assert.deepEqual(readClause(sentence), { kind: 'ambiguous' }, sentence);
    assert.equal(readTestnetPage(testnetWith(sentence)).kind, 'ambiguous', sentence);
  }
});

test('struck-through or hidden words in the status item are refused, not read', async () => {
  const start = 'Voucher earning starts at finalized block 300,000.';
  for (const marked of [`<a href="#x" class="struck">${start}</a>`, `<a href="#x" style="text-decoration:line-through">${start}</a>`, `<strong class="old">${start}</strong>`, `<del>${start}</del>`, `<s>${start}</s>`, `<span hidden>${start}</span>`, `<span style="display:none">${start}</span>`, `<span class="old">${start}</span>`, `<a href="#" hidden>${start}</a>`]) {
    const { body } = await read(internet({ official: () => html(officialWith(marked)) }));
    assert.equal(body.scoring, 'unknown', marked);
  }
  // A plain link and emphasis are fine.
  const { body } = await read(internet({ official: () => html(officialWith('Voucher earning starts at <strong>finalized block 300,000</strong>.')), rpc: realNode({ finalizedHex: '0x61a80' }) }));
  assert.equal(body.scoring, 'on');
});

test('a scoring block named elsewhere on the official page holds the answer back', async () => {
  const faq = '<p>TechnoCore claims open from block 300,000 and pay out in vouchers.</p>';
  const page = OFFICIAL.replace('<h2>Current testnet and airdrop status</h2>', `${faq}<h2>Current testnet and airdrop status</h2>`);
  assert.notEqual(page, OFFICIAL);
  assert.equal((await read(internet({ official: () => html(page) }))).body.scoring, 'unknown');
});

test('"not-started" needs the status item word for word: an added sentence or a new item is unknown (review, H2)', async () => {
  const item = 'The Testnet opening is unscored. Voucher earning starts at the publicly announced finalized block of a future upgrade. Earlier activity earns no vouchers or backfill. Trading remains disabled.';
  assert.ok(OFFICIAL.includes(item));
  for (const added of [' Scoring has started.', ' Voucher earning is live.', ' The upgrade activates at finalized block 312,000.']) {
    const { body } = await read(internet({ official: () => html(OFFICIAL.replace(item, item + added)) }));
    assert.equal(body.scoring, 'unknown', added);
  }
  const newItem = OFFICIAL.replace(`<li>${item}</li>`, `<li>${item}</li><li>Testnet runtime 1014050 was enacted at finalized block 312,000; voucher earning is on.</li>`);
  assert.notEqual(newItem, OFFICIAL);
  assert.equal((await read(internet({ official: () => html(newItem) }))).body.scoring, 'unknown');
  // Every other item is known word for word too: a changed one is unknown (review of ce3d9a5).
  const devnet = OFFICIAL.replace('Devnet is running and earns nothing', 'Devnet is running and still earns nothing');
  assert.notEqual(devnet, OFFICIAL);
  assert.equal(readOfficialPage(devnet).kind, 'unreadable');
  assert.equal((await read(internet({ official: () => html(devnet) }))).body.scoring, 'unknown');
});

test('a postponement or pause stated anywhere but the testnet line holds the answer back (review of ce3d9a5)', async () => {
  const announced = officialWith('Voucher earning starts at finalized block 400,000.');
  const chain = () => realNode({ finalizedHex: '0x7a120' }); // finalized 500,000
  assert.equal((await read(internet({ official: () => html(announced), rpc: chain() }))).body.scoring, 'on', 'the control: announced and reached');
  const item = 'Devnet is running and earns nothing: no rewards and no airdrop weight.';
  assert.ok(announced.includes(`<li>${item}</li>`));
  for (const page of [
    // A new item in the status list, worded with or without any scoring word.
    announced.replace(`<li>${item}</li>`, `<li>${item}</li><li>The upgrade that starts earning is postponed until further notice.</li>`),
    announced.replace(`<li>${item}</li>`, `<li>${item}</li><li>Earning is paused while we investigate an exploit.</li>`),
    announced.replace(`<li>${item}</li>`, `<li>${item}</li><li>The activation upgrade is off.</li>`),
    // A paragraph or heading elsewhere on the page.
    announced.replace('<h2>Current testnet and airdrop status</h2>', '<p>Update: the scoring upgrade has been postponed; voucher earning has not started.</p><h2>Current testnet and airdrop status</h2>'),
    announced.replace('<h2>Current testnet and airdrop status</h2>', '<h3>Activation delayed</h3><h2>Current testnet and airdrop status</h2>'),
    announced.replace('<h2>Current testnet and airdrop status</h2>', '<p>The upgrade is on hold.</p><h2>Current testnet and airdrop status</h2>'),
    announced.replace('</main>', '<p>We have rolled back the activation upgrade.</p></main>'),
  ]) {
    assert.notEqual(page, announced);
    const r = readOfficialPage(page);
    assert.ok(r.kind === 'unreadable' || r.kind === 'ambiguous', `${r.kind}: ${readingExcerpt(r)}`);
    const { body } = await read(internet({ official: () => html(page), rpc: chain() }));
    assert.equal(body.scoring, 'unknown', readingExcerpt(r));
    assert.equal(body.activationBlock, null);
  }
  // A copy of a status item's own sentence elsewhere (a banner repeating the Devnet line) says nothing new.
  const banner = announced.replace('<h2>Current testnet and airdrop status</h2>', `<p>${item}</p><h2>Current testnet and airdrop status</h2>`);
  assert.equal((await read(internet({ official: () => html(banner), rpc: chain() }))).body.scoring, 'on');
});

test('any sentence the 27 Nov official page did not have holds the answer back, in any words (review of d89ff48)', async () => {
  const announced = officialWith('Voucher earning starts at finalized block 400,000.');
  const chain = () => realNode({ finalizedHex: '0x7a120' }); // finalized 500,000
  const heading = '<h2>Current testnet and airdrop status</h2>';
  for (const page of [
    // No warning word at all: a list of words can never be complete.
    announced.replace(heading, `<p>The activation upgrade is off.</p>${heading}`),
    announced.replace(heading, `<p>The upgrade has been pushed back a week.</p>${heading}`),
    announced.replace(heading, `<p>Earning is in suspension.</p>${heading}`),
    announced.replace(heading, `<p>Flop rolls back the upgrade tonight.</p>${heading}`),
    // A struck-through copy of the start sentence and a new line beside it.
    announced.replace(heading, `<p><del>Voucher earning starts at finalized block 400,000.</del> New block to be announced.</p>${heading}`),
    // A known sentence with one word changed, outside the list.
    announced.replace('There is no launched or tradable mainnet FLOP token', 'There is now a launched mainnet FLOP token'),
    // A last item whose closing tag is left out (optional in HTML): the list parse misses it, the page check does not.
    announced.replace('is not yet wired.</li></ul>', 'is not yet wired.</li><li>The activation upgrade is off.</ul>'),
  ]) {
    assert.notEqual(page, announced);
    const r = readOfficialPage(page);
    assert.ok(r.kind === 'ambiguous' || r.kind === 'unreadable', `${r.kind}: ${readingExcerpt(r)}`);
    const { body } = await read(internet({ official: () => html(page), rpc: chain() }));
    assert.equal(body.scoring, 'unknown', readingExcerpt(r));
  }
  const pushed = readOfficialPage(announced.replace(heading, `<p>The upgrade has been pushed back a week.</p>${heading}`));
  assert.match(/** @type {any} */ (pushed).excerpt, /^sentences not on the 27 Nov page: The upgrade has been pushed back a week\.$/);
});

test('the official page\'s dates may change: "Updated <date>" moves with every edit Flop makes', async () => {
  assert.equal(OFFICIAL.split('2026-11-25').length - 1, 2, 'the recorded page carries its date twice');
  const redated = OFFICIAL.replaceAll('2026-11-25', '2026-12-03');
  assert.equal((await read(internet({ official: () => html(redated) }))).body.scoring, 'not-started');
  const announcedRedated = officialWith('Voucher earning starts at finalized block 400,000.').replaceAll('2026-11-25', '2026-12-03');
  const { body } = await read(internet({ official: () => html(announcedRedated), rpc: realNode({ finalizedHex: '0x7a120' }) }));
  assert.equal(body.scoring, 'on');
  assert.equal(body.activationBlock, 400000);
  // Any other date form is a reworded sentence.
  assert.equal(readOfficialPage(OFFICIAL.replace('Updated 2026-11-25.', 'Updated 3 December 2026.')).kind, 'ambiguous');
});

test('KNOWN_OFFICIAL_SENTENCE_HASHES is exactly every saved official page outside its status list (dates as <date>)', () => {
  // Every capture Flop's wording was accepted from: official-<date>.html, oldest first. To accept a reworded
  // page, ADD its capture beside the older ones (the other tests build on the 27 Nov page) and paste what
  // this test prints on the mismatch.
  const captures = readdirSync(new URL('./fixtures/flop-status/', import.meta.url)).filter((n) => /^official-\d{4}-\d{2}-\d{2}\.html$/.test(n)).sort();
  assert.ok(captures.includes('official-2026-11-27.html'));
  const accepted = [...new Set(captures.flatMap((n) => officialSentenceHashes(fixture(n))))];
  assert.deepEqual([...KNOWN_OFFICIAL_SENTENCE_HASHES], accepted, `paste into src/scoring-core.js:\n${JSON.stringify(accepted)}`);
  // The 27 Nov page computed independently here (the sentences outside its four recorded items), so the
  // helper cannot drift with the rule it feeds.
  const split = (line) => line.split(/(?<=[.;!?])\s+/).map((s) => s.trim()).filter(Boolean);
  const inList = new Set([...KNOWN_OTHER_ITEMS, ...KNOWN_UNSCORED].flatMap(split));
  const outside = [...new Set(pageText(OFFICIAL).split('\n').flatMap(split).filter((s) => !inList.has(s)).map((s) => s.replace(/\b\d{4}-\d{2}-\d{2}\b/g, '<date>')))];
  assert.ok(outside.includes('Updated <date>.') && outside.includes('Current testnet and airdrop status'));
  assert.deepEqual(outside.map(sentenceHash), officialSentenceHashes(OFFICIAL));
  // 128-bit hex, not key-shaped (32 bytes) for the release scan, and no two sentences alike.
  assert.ok(KNOWN_OFFICIAL_SENTENCE_HASHES.every((h) => /^[0-9a-f]{32}$/.test(h)));
  assert.equal(new Set(KNOWN_OFFICIAL_SENTENCE_HASHES).size, KNOWN_OFFICIAL_SENTENCE_HASHES.length);
});

test('markup wrapped around a status item, or removed from inside the list, is refused: it can hide the item (review of 23c9858)', async () => {
  const start = 'Voucher earning starts at finalized block 400,000.';
  const page = officialWith(start);
  const li = page.slice(page.lastIndexOf('<li>', page.indexOf(start)), page.indexOf('</li>', page.indexOf(start)) + 5);
  assert.ok(li.startsWith('<li>The Testnet opening is unscored.') && li.endsWith('</li>'));
  for (const marked of [
    page.replace(li, `<div hidden>${li}</div>`),
    page.replace(li, `<del>${li}</del>`),
    page.replace(li, `<style>ul li:nth-child(2){display:none}</style>${li}`),
    page.replace(li, li.replace('Voucher earning', '<svg></svg>Voucher earning')),
    page.replace(li, li.replace('Voucher earning', '<!-- old -->Voucher earning')),
  ]) {
    assert.notEqual(marked, page);
    assert.equal(readOfficialPage(marked).kind, 'unreadable', marked.slice(marked.indexOf('Devnet') - 20, marked.indexOf('Devnet') + 200));
    assert.equal((await read(internet({ official: () => html(marked), rpc: realNode({ finalizedHex: '0x7a120' }) }))).body.scoring, 'unknown');
  }
  assert.equal((await read(internet({ official: () => html(page), rpc: realNode({ finalizedHex: '0x7a120' }) }))).body.scoring, 'on', 'the same page without it');
});

test('a quoted unknown sentence keeps its date', () => {
  const page = OFFICIAL.replace('<h2>Current testnet and airdrop status</h2>', '<p>Earning moves to 2026-12-15.</p><h2>Current testnet and airdrop status</h2>');
  assert.equal(/** @type {any} */ (readOfficialPage(page)).excerpt, 'sentences not on the 27 Nov page: Earning moves to 2026-12-15.');
});

test('the two pages naming different blocks is unknown', async () => {
  const { body } = await read(internet({
    official: () => html(officialWith('Voucher earning starts at finalized block 300,000.')),
    testnet: () => html(testnetWith('Voucher earning starts at block 300,001.')),
  }));
  assert.equal(body.scoring, 'unknown');
  assert.equal(body.activationBlock, null);
});

test('the official page not answering is unknown: HTTP 503, 429, a redirect, not HTML, a hang', async () => {
  /** @type {[string, (init?: any) => any][]} */
  const cases = [
    ['503', () => html('down', 503)],
    ['429', () => html('slow down', 429)],
    // A redirect that carries an HTML body, as most servers send: the status alone must refuse it.
    ['redirect', () => html(OFFICIAL, 301, { location: 'https://elsewhere.example/' })],
    ['json', () => new Response('{}', { headers: { 'content-type': 'application/json' } })],
    ['hang', (init) => hang(init)],
    ['network error', () => { throw new TypeError('fetch failed'); }],
  ];
  for (const [what, official] of cases) {
    const { body, complete } = await read(internet({ official }));
    assert.equal(body.scoring, 'unknown', what);
    assert.equal(complete, false, what);
    assert.match(body.sources[0].excerpt, /^unreachable: /, what);
  }
});

test('a page that hangs is given up on, and its request is aborted (not left running)', async () => {
  let aborted = false;
  const official = (init) => {
    init?.signal?.addEventListener('abort', () => { aborted = true; }, { once: true });
    return hang(init);
  };
  const { body } = await read(internet({ official }));
  assert.equal(body.scoring, 'unknown');
  assert.match(body.sources[0].excerpt, /did not answer within 200 ms/);
  assert.equal(aborted, true);
});

test('the testnet page not answering leaves the official page to decide', async () => {
  const { body, complete } = await read(internet({ testnet: () => html('down', 503) }));
  assert.equal(body.scoring, 'not-started');
  assert.equal(complete, true);
  assert.equal(body.sources[1].excerpt, 'unreachable: HTTP 503');
});

// A cache-key bump (src/cf-app.js STATUS_CACHE_KEY) is only safe when the answer it promises is the one the
// code now computes: this ties the verdict to the REAL exported constant, so the key and the value move
// together (security review, 30 Nov: the key was bumped while the constant still said 447,306).
test('the endpoint reports the block the announcement names (the cache-key comment promises it)', async () => {
  const { ANNOUNCEMENT } = await import('../src/scoring-core.js');
  assert.equal(ANNOUNCEMENT.block, 448897, 'the voucher campaign activated at 448,896; retainedMint.cutoff is 448,897');
  const unscored = { kind: 'unscored', excerpt: '' };
  const chain = { ok: true, finalizedBlock: ANNOUNCEMENT.block, runtime: ANNOUNCEMENT.runtime };
  const decided = decideScoring(/** @type {any} */ ({ official: unscored, testnet: unscored, chain }), ANNOUNCEMENT);
  assert.equal(decided.scoring, 'on');
  assert.equal(decided.activationBlock, ANNOUNCEMENT.block);
  // One block earlier is not: that is the window a user's work would lose.
  const early = decideScoring(/** @type {any} */ ({ official: unscored, testnet: unscored, chain: { ...chain, finalizedBlock: ANNOUNCEMENT.block - 1 } }), ANNOUNCEMENT);
  assert.equal(early.scoring, 'announced');
});

test('decideScoring: the whole table', () => {
  const unscored = { kind: 'unscored', excerpt: '' };
  const block = (n) => ({ kind: 'block', block: n, excerpt: '' });
  const chain = { ok: true, finalizedBlock: 100, runtime: 1 };
  const noChain = { ok: false, reason: 'x' };
  const cases = [
    [unscored, unscored, chain, 'not-started'],
    [unscored, { kind: 'unreachable', reason: '' }, chain, 'not-started'],
    [unscored, { kind: 'unreadable', excerpt: '' }, chain, 'unknown'],
    [{ kind: 'unreachable', reason: '' }, unscored, chain, 'unknown'],
    [{ kind: 'unreadable', excerpt: '' }, unscored, chain, 'unknown'],
    [block(101), unscored, chain, 'announced'],
    [block(100), unscored, chain, 'on'],
    [block(100), unscored, noChain, 'announced'],
    [block(100), block(100), chain, 'on'],
    [block(100), block(99), chain, 'unknown'],
    [block(50), { kind: 'ambiguous', excerpt: '' }, chain, 'unknown'],
    [unscored, { kind: 'ambiguous', excerpt: '' }, chain, 'unknown'],
    [{ kind: 'unreachable', reason: '' }, block(50), chain, 'unknown'],
    [unscored, block(50), chain, 'unknown'],
    [{ kind: 'unreadable', excerpt: '' }, block(50), chain, 'unknown'],
    [block(50), { kind: 'unreadable', excerpt: '' }, chain, 'on'],
  ];
  // The page rules on their own: `null` says "no announcement", so a page that still says unscored decides.
  for (const [official, testnet, c, want] of cases) {
    assert.equal(decideScoring(/** @type {any} */ ({ official, testnet, chain: c }), null).scoring, want, JSON.stringify([official, testnet, c]));
  }
  // With Flop's 30 Nov announcement set, a page that still says unscored no longer decides while the chain is
  // past the switch; a page that says anything else still wins, so a later pause is not overridden.
  const announced = { block: 448897, url: 'https://x.com/flop_labs', at: '2026-11-30', runtime: 1014042 };
  const past = { ok: true, finalizedBlock: 448897, runtime: 1014042 };
  const before = { ok: true, finalizedBlock: 448896, runtime: 1014042 };
  assert.equal(decideScoring(/** @type {any} */ ({ official: unscored, testnet: unscored, chain: past }), announced).scoring, 'on');
  assert.equal(decideScoring(/** @type {any} */ ({ official: unscored, testnet: unscored, chain: before }), announced).scoring, 'announced');
  assert.equal(decideScoring(/** @type {any} */ ({ official: unscored, testnet: { kind: 'unreachable', reason: '' }, chain: past }), announced).scoring, 'on');
  assert.equal(decideScoring(/** @type {any} */ ({ official: { kind: 'unreadable', excerpt: '' }, testnet: unscored, chain: past }), announced).scoring, 'unknown');
  assert.equal(decideScoring(/** @type {any} */ ({ official: block(500000), testnet: unscored, chain: past }), announced).scoring, 'announced');
  // A chain reading with no runtime cannot prove the vouchers are live, so it must not read "on".
  assert.equal(decideScoring(/** @type {any} */ ({ official: unscored, testnet: unscored, chain: { ok: true, finalizedBlock: 448897 } }), announced).scoring, 'announced');
  // A chain that went backwards to an earlier runtime does not count either.
  assert.equal(decideScoring(/** @type {any} */ ({ official: unscored, testnet: unscored, chain: { ok: true, finalizedBlock: 448897, runtime: 1014040 } }), announced).scoring, 'announced');
});

test('pageText: scripts and styles dropped, block elements on their own lines, entities decoded', () => {
  assert.equal(pageText('<style>p{}</style><p>A&nbsp;&amp;&#x42;</p><script>var x="Voucher earning starts at block 9"</script><li>C<b>D</b></li>'), 'A &B\nCD');
});

test('pageText: a line break inside a paragraph is a space, as a browser shows it (source wrap, <br>, &#10;, a NUL)', () => {
  assert.equal(pageText('<p>Voucher earning starts at finalized\nblock 1,\r\n2<br>3<br/>4&#10;5&#x0A;6\u00007</p><p>next</p>'), 'Voucher earning starts at finalized block 1, 2 3 4 5 6 7\nnext');
});

// ── A block number the layout separates from its words (review of 1dcd78f, M1 and L2) ─────
// Flop's pages are hard-wrapped in the HTML source (testnet-2026-11-27.html, section 01), and the testnet
// page's timeline table has a "Scored phase (planned)" row whose "When" cell is the natural place for the
// start block. Each of these said "on" before: the clause holding the number had no word about scoring.

const ANNOUNCED_312K = () => html(officialWith('Voucher earning starts at finalized block 312,000.'));
const FINALIZED_400K = () => realNode({ finalizedHex: '0x61a80' });

test('a hard-wrapped sentence naming another block on the testnet page is unknown, not "on"', async () => {
  for (const wrapped of ['Voucher earning starts at finalized\nblock 400,000.', 'Voucher earning starts at finalized\n      block 400,000.', 'Voucher earning starts at finalized<br>block 400,000.', 'Voucher earning starts at finalized&#10;block 400,000.']) {
    const { body } = await read(internet({ official: ANNOUNCED_312K, testnet: () => html(TESTNET.replace('</main>', `<p>${wrapped}</p></main>`)), rpc: FINALIZED_400K() }));
    assert.equal(body.scoring, 'unknown', wrapped);
    assert.equal(body.activationBlock, null, wrapped);
  }
});

test('the testnet page\'s timeline naming a block in a cell, a heading\'s paragraph or a split element is unknown', async () => {
  const scoredRow = '<td align="left">Up to about 90 days</td>';
  assert.ok(TESTNET.includes(scoredRow), 'the recorded timeline has the scored phase\'s "When" cell');
  for (const page of [
    TESTNET.replace(scoredRow, '<td align="left">From finalized block 400,000</td>'),
    TESTNET.replace(scoredRow, '<td align="left">From finalized block 312,000</td>'), // the same block in another wording: held back too (known wording only)
    TESTNET.replace('</main>', '<h3>Voucher earning</h3><p>Starts at finalized block 400,000.</p></main>'),
    TESTNET.replace('</main>', '<div>Voucher earning starts at finalized block</div><div>400,000.</div></main>'),
    TESTNET.replace('</main>', '<p>Voucher earning starts at finalized <span>block</span><span>400000</span>.</p></main>'),
  ]) {
    assert.notEqual(page, TESTNET);
    const r = readTestnetPage(page);
    // Ambiguous, or (`<span>block</span><span>400000</span>` read as "block 400000") the start sentence at 400,000.
    assert.ok(r.kind === 'ambiguous' || (r.kind === 'block' && r.block === 400000), `${r.kind}: ${page.slice(page.lastIndexOf('400') - 80, page.lastIndexOf('400') + 20)}`);
    const { body } = await read(internet({ official: ANNOUNCED_312K, testnet: () => html(page), rpc: FINALIZED_400K() }));
    assert.equal(body.scoring, 'unknown');
  }
  const split = readTestnetPage(TESTNET.replace('</main>', '<div>Voucher earning starts at finalized block</div><div>400,000.</div></main>'));
  assert.match(/** @type {any} */ (split).excerpt, /^a block number is cut across two lines or sentences: ….*Voucher earning starts at finalized block 400,000\..*…$/);
});

test('every way a reader recognises a block number holds the answer back (second review of 7708f8a, M1 and L1)', async () => {
  const meta = '<span>Status<b>Live · unscored opening</b></span>';
  assert.ok(TESTNET.includes(meta), 'the recorded info box glues each label to its value: "Status<b>Live …</b>"');
  for (const page of [
    TESTNET.replace(meta, `${meta}<span>Scoring<b>Block 400,000</b></span>`), // "ScoringBlock 400,000" as text; two rows on screen
    TESTNET.replace(meta, `${meta}<span>Scoring from<b>block #400000</b></span>`),
    ...[
      'Voucher earning starts between blocks 400,000 and 401,000.',
      'Voucher earning starts at block&ensp;400,000.',
      'Voucher earning starts at block&emsp;400,000.',
      'Voucher earning starts at block&emsp13;400,000.',
      'Voucher earning starts at block&NewLine;400,000.',
      'Voucher earning starts at block&ZeroWidthSpace;400,000.',
      'Voucher earning starts at block&#8203;400,000.',
      'Voucher earning starts at block​400,000.',
      'Voucher earning starts at block&shy;400,000.',
      'Voucher earning starts at block no. 400,000.',
      'Voucher earning starts at block No 400,000.',
      'Voucher earning starts at height 400,000.',
      'Voucher earning starts at finalized blockheight 400,000.',
      'Voucher earning starts at block numbers 400,000 to 400,010.',
    ].map((sentence) => TESTNET.replace('</main>', `<p>${sentence}</p></main>`)),
  ]) {
    assert.notEqual(page, TESTNET);
    const at = page.lastIndexOf('400');
    // Seen: ambiguous, or (a space entity read as the space it shows) exactly the start sentence at 400,000.
    const r = readTestnetPage(page);
    assert.ok(r.kind === 'ambiguous' || (r.kind === 'block' && r.block === 400000), `${r.kind}: ${page.slice(at - 70, at + 10)}`);
    const { body } = await read(internet({ official: ANNOUNCED_312K, testnet: () => html(page), rpc: FINALIZED_400K() }));
    assert.equal(body.scoring, 'unknown', page.slice(at - 70, at + 10));
  }
  // The real announcement still reads, with emphasis around the number and spaces written as entities.
  for (const start of ['Voucher earning starts at finalized <strong>block 312,000</strong>.', 'Voucher earning starts at finalized&nbsp;block&#160;312,000.', 'Voucher earning starts at finalized block&thinsp;312,000.']) {
    const { body } = await read(internet({ official: () => html(officialWith(start)), rpc: FINALIZED_400K() }));
    assert.equal(body.scoring, 'on', start);
    assert.equal(body.activationBlock, 312000, start);
  }
});

test('a block-sized number holds the answer back however it is written, with no "block <digits>" in sight (third review, M1)', async () => {
  // The testnet chain passed block 10,000 on its first day, so any start block Flop can announce has at least
  // five digits; a list of phrasings ("Start block:", "around ~", "(…)", "–", "…th block") always misses one.
  for (const added of [
    '<li><strong>Start block:</strong> 400,000</li>',
    '<p>Voucher earning now starts around block ~400,000.</p>',
    '<p>Voucher earning starts at block (400,000).</p>',
    '<p>Voucher earning starts at block – 400,000.</p>',
    '<p>Voucher earning starts with the 400,000th finalized block.</p>',
    '<p>Voucher earning starts at #400000.</p>',
    '<p>Voucher earning starts at 400k.</p>',
    '<p>Voucher earning starts at 0.4m.</p>',
    '<p>Activation: 400,000</p>',
    '<li><strong>Start block:</strong> 400.000</li>',
    '<p>Activation: 1.200.000</p>',
  ]) {
    await heldBack(added);
  }
  // The info box glues each label to its value; a value as the box's last row or followed by the next label.
  const meta = '<span>Status<b>Live · unscored opening</b></span>';
  assert.ok(TESTNET.includes(meta));
  for (const row of ['<span>Scoring from<b>400,000</b></span>', '<span>Scoring from<b>400,000</b></span><span>Opened<b>24 November 2026</b></span>', '<span>Scoring<b>4<i>00,000</i></b></span>']) {
    const page = TESTNET.replace(meta, `${meta}${row}`);
    assert.equal(readTestnetPage(page).kind, 'ambiguous', row);
    assert.equal((await read(internet({ official: ANNOUNCED_312K, testnet: () => html(page), rpc: FINALIZED_400K() }))).body.scoring, 'unknown', row);
  }
});

/** The page with `added` appended must hold the official announcement back, on either page. @param {string} added */
async function heldBack(added) {
  const page = TESTNET.replace('</main>', `${added}</main>`);
  assert.equal(readTestnetPage(page).kind, 'ambiguous', added);
  assert.equal((await read(internet({ official: ANNOUNCED_312K, testnet: () => html(page), rpc: FINALIZED_400K() }))).body.scoring, 'unknown', added);
  const official = officialWith('Voucher earning starts at finalized block 312,000.').replace('<h2>Current testnet and airdrop status</h2>', `${added}<h2>Current testnet and airdrop status</h2>`);
  assert.equal(readOfficialPage(official).kind, 'ambiguous', `official: ${added}`);
}

test('amounts, years and small numbers are not block numbers: they hold nothing back', async () => {
  for (const added of [
    '<p>The bug bounty pays up to $100,000.</p>',
    '<p>The bug bounty pays up to €250,000.</p>',
    '<p>Each validator bonds 250,000 FLOP.</p>',
    '<p>Each validator bonds 250,000 $FLOP.</p>',
    '<p>The reserve holds 1,000,000 USDC and 2,000,000 USD.</p>',
    '<p>The genesis pool is 4.4bn FLOP, with a 1.2 billion agent cohort.</p>',
    '<p>Use disks of 3,840 GB or 15,360 GB.</p>',
    '<p>Up to 25% of rewards; 12,000% is a typo.</p>',
    '<p>Mainnet in Q1 2027, after 90 days; 50 seats; 9,999 validators at most.</p>',
    '<p>Runtime 1.4 shipped; 3.84 TB disks; 4.400 seats; version 0.12.1.</p>',
    '<p>The genesis hash is 0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800.</p>',
  ]) {
    const page = TESTNET.replace('</main>', `${added}</main>`);
    assert.equal(readTestnetPage(page).kind, 'unscored', added);
    assert.equal((await read(internet({ testnet: () => html(page) }))).body.scoring, 'not-started', added);
  }
});

test('the start sentence\'s own block-sized number does not hold it back, in each accepted form, on either page', async () => {
  for (const start of ['Voucher earning starts at finalized block 312000.', 'Scoring begins at block #312,000.', 'Voucher earning started at the finalized block number 312,000.']) {
    for (const testnet of [() => html(TESTNET), () => html(TESTNET.replace('</main>', `<p>${start}</p></main>`))]) {
      const { body } = await read(internet({ official: () => html(officialWith(start)), testnet, rpc: FINALIZED_400K() }));
      assert.equal(body.scoring, 'on', start);
      assert.equal(body.activationBlock, 312000, start);
    }
  }
});

test('a hard-wrapped or table-cut block number elsewhere on the official page holds the answer back', async () => {
  for (const extra of ['<p>Scoring may slip past\nblock 500,000.</p>', '<table><tr><td>Voucher earning</td><td>block 500,000</td></tr></table>', '<p>Voucher earning starts at finalized block 312,000.<br>Unless postponed to block 500,000.</p>']) {
    const page = officialWith('Voucher earning starts at finalized block 312,000.').replace('<h2>Current testnet and airdrop status</h2>', `${extra}<h2>Current testnet and airdrop status</h2>`);
    assert.equal(readOfficialPage(page).kind, 'ambiguous', extra);
    assert.equal((await read(internet({ official: () => html(page), rpc: FINALIZED_400K() }))).body.scoring, 'unknown', extra);
  }
  // A copy of the item's own start sentence elsewhere (a banner) is the same statement, so it still counts.
  const banner = officialWith('Voucher earning starts at finalized block 312,000.').replace('<h2>Current testnet and airdrop status</h2>', '<p>Voucher earning starts at finalized block 312,000.</p><h2>Current testnet and airdrop status</h2>');
  assert.equal((await read(internet({ official: () => html(banner), rpc: FINALIZED_400K() }))).body.scoring, 'on');
});

test('an attribute on the status list or one of its items is refused: it can strike or hide the whole item (review, L2)', async () => {
  const start = 'Voucher earning starts at finalized block 312,000.';
  const page = officialWith(start);
  // `li`, not a longer name: "page.replace(item, item.replace(" four times reads to the release scan as a
  // 12-word run of seed-phrase words.
  const li = page.slice(page.lastIndexOf('<li>', page.indexOf(start)), page.indexOf('</li>', page.indexOf(start)));
  assert.ok(li.startsWith('<li>The Testnet opening is unscored.'));
  for (const marked of [
    page.replace(li, li.replace('<li>', '<li style="text-decoration:line-through">')),
    page.replace(li, li.replace('<li>', '<li class="line-through">')),
    page.replace(li, li.replace('<li>', '<li hidden>')),
    page.replace('<h2>Current testnet and airdrop status</h2>\n\n<ul>', '<h2>Current testnet and airdrop status</h2>\n\n<ul class="old">'),
  ]) {
    assert.notEqual(marked, page);
    assert.equal(readOfficialPage(marked).kind, 'unreadable');
    assert.equal((await read(internet({ official: () => html(marked), rpc: FINALIZED_400K() }))).body.scoring, 'unknown');
  }
  assert.equal((await read(internet({ official: () => html(page), rpc: FINALIZED_400K() }))).body.scoring, 'on', 'the same page without the attribute');
});

// ── The endpoint ──────────────────────────────────────────────────────────────────────────

test('the endpoint keeps an answer 10 minutes, so Flop is asked a few times an hour at most', async () => {
  let t = Date.parse('2026-11-27T16:30:00Z');
  const now = () => t;
  const net = internet();
  const endpoint = createStatusEndpoint({ announcement: null, cache: memoryStatusCache(now), fetchImpl: net.fetchImpl, network: /** @type {any} */ (NETWORK), now, log: () => {} });
  const get = () => endpoint(new Request('https://tryflop.com/status.json'));
  const first = await get();
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('content-type'), 'application/json');
  assert.equal(first.headers.get('cache-control'), 'public, max-age=60');
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) assert.equal(first.headers.get(name), value, name);
  assert.equal((await first.json()).scoring, 'not-started');
  const asked = net.calls.length;
  assert.equal(asked, 4, 'two pages and two node requests');
  t += 9 * 60_000;
  await get();
  assert.equal(net.calls.length, asked, 'kept');
  t += 61_000;
  await get();
  assert.equal(net.calls.length, asked * 2, 'read again after 10 minutes');
});

test('an answer without the official page is kept only a minute; a failing node or testnet page alone does not shorten it', async () => {
  let t = 0;
  const now = () => t;
  const flaky = internet({ rpc: () => new Response('Too many connections', { status: 429 }), testnet: () => html('down', 503) });
  const kept = createStatusEndpoint({ announcement: null, cache: memoryStatusCache(now), fetchImpl: flaky.fetchImpl, network: /** @type {any} */ (NETWORK), now, log: () => {} });
  await kept(new Request('https://tryflop.com/status.json'));
  const before = flaky.calls.length;
  t += 9 * 60_000;
  await kept(new Request('https://tryflop.com/status.json'));
  assert.equal(flaky.calls.length, before, 'kept 10 minutes');
  t = 0;
  const net = internet({ official: () => html('down', 503) });
  const endpoint = createStatusEndpoint({ announcement: null, cache: memoryStatusCache(now), fetchImpl: net.fetchImpl, network: /** @type {any} */ (NETWORK), now, log: () => {} });
  await endpoint(new Request('https://tryflop.com/status.json'));
  const asked = net.calls.length;
  t += 59_000;
  await endpoint(new Request('https://tryflop.com/status.json'));
  assert.equal(net.calls.length, asked);
  t += 2_000;
  await endpoint(new Request('https://tryflop.com/status.json'));
  assert.ok(net.calls.length > asked);
});

test('the endpoint: HEAD has no body, other methods are refused, a broken cache still answers', async () => {
  const net = internet();
  const broken = { get: async () => { throw new Error('cache down'); }, put: async () => { throw new Error('cache down'); } };
  const logged = [];
  const endpoint = createStatusEndpoint({ announcement: null, cache: broken, fetchImpl: net.fetchImpl, network: /** @type {any} */ (NETWORK), log: (m) => logged.push(m) });
  const head = await endpoint(new Request('https://tryflop.com/status.json', { method: 'HEAD' }));
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal((await endpoint(new Request('https://tryflop.com/status.json', { method: 'POST', body: '{}' }))).status, 405);
  const asked = net.calls.length;
  const get = await endpoint(new Request('https://tryflop.com/status.json'));
  assert.equal((await get.json()).scoring, 'not-started');
  assert.equal(get.headers.get('cache-control'), 'public, max-age=60', 'a finished read leaves no "reading now" mark behind');
  assert.equal(net.calls.length, asked * 2, 'with nothing kept, the next request reads again');
  assert.ok(logged.length >= 2, 'the cache failures were logged');
});

/** An official page that answers only when `open()` is called, counting how often it was asked. */
function gatedOfficial() {
  /** @type {{ reads: number, open: (value?: unknown) => void, page?: () => Promise<Response> }} */
  const g = { reads: 0, open: () => {} };
  g.page = async () => {
    g.reads += 1;
    await new Promise((r) => { g.open = r; });
    return html(OFFICIAL);
  };
  return g;
}

test('a burst of requests while one reads Flop asks Flop once: the others get "unknown" before the first answer', async () => {
  let t = 0;
  const gate = gatedOfficial();
  const net = internet({ official: gate.page });
  const endpoint = createStatusEndpoint({ announcement: null, cache: memoryStatusCache(() => t), fetchImpl: net.fetchImpl, network: /** @type {any} */ (NETWORK), now: () => t, log: () => {} });
  const ask = () => endpoint(new Request('https://tryflop.com/status.json'));
  const first = ask();
  await new Promise((r) => setTimeout(r, 10));
  for (const r of await Promise.all([ask(), ask(), ask()])) {
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const b = await r.json();
    assert.equal(b.scoring, 'unknown');
    assert.deepEqual(Object.keys(b), ['network', 'scoring', 'activationBlock', 'finalizedBlock', 'runtime', 'sources', 'checkedAt']);
    assert.match(b.sources[0].excerpt, /^not read yet/);
  }
  gate.open();
  assert.equal((await (await first).json()).scoring, 'not-started');
  assert.equal(gate.reads, 1);
});

test('once expired, requests during the next read get the last answer, and Flop is still asked once', async () => {
  let t = 0;
  const gate = gatedOfficial();
  const net = internet({ official: gate.page });
  const endpoint = createStatusEndpoint({ announcement: null, cache: memoryStatusCache(() => t), fetchImpl: net.fetchImpl, network: /** @type {any} */ (NETWORK), now: () => t, log: () => {} });
  const ask = () => endpoint(new Request('https://tryflop.com/status.json'));
  const first = ask();
  await new Promise((r) => setTimeout(r, 10));
  gate.open();
  await first;
  t += 11 * 60_000;
  const second = ask();
  await new Promise((r) => setTimeout(r, 10));
  const meanwhile = await ask();
  assert.equal((await meanwhile.json()).scoring, 'not-started', 'the last answer, past its expiry');
  assert.equal(meanwhile.headers.get('cache-control'), 'no-store');
  gate.open();
  await second;
  assert.equal(gate.reads, 2);
});

test('a read that does not end within its deadline no longer holds the next one back', async () => {
  let t = 0;
  let calls = 0;
  // The first read hangs (its real timeout, 1.5 s, has not passed when the fake clock jumps).
  const net = internet({ official: (init) => { calls += 1; return calls === 1 ? hang(init) : html(OFFICIAL); } });
  const endpoint = createStatusEndpoint({ announcement: null, cache: memoryStatusCache(() => t), fetchImpl: net.fetchImpl, network: /** @type {any} */ (NETWORK), now: () => t, timing: { timeoutMs: 1500 }, log: () => {} });
  const ask = async () => (await (await endpoint(new Request('https://tryflop.com/status.json'))).json()).scoring;
  const stuck = ask();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(await ask(), 'unknown', 'while the read is young');
  assert.equal(calls, 1);
  t += 2 * 1500 + 5_001;
  assert.equal(await ask(), 'not-started', 'past its deadline, a new read');
  assert.equal(calls, 2);
  await stuck;
});

test('pageText stays fast on broken HTML (unclosed tags, a single pass)', () => {
  const started = Date.now();
  pageText('<script'.repeat(20000));
  pageText('<!--'.repeat(20000));
  pageText('<style x'.repeat(20000));
  assert.ok(Date.now() - started < 500, `${Date.now() - started} ms`);
  assert.equal(pageText('a<script>x</script>b<style>y</style>c'), 'a b c');
});

test('Cloudflare: the answer is kept under one fixed key in the Cache API, behind the isolate\'s own copy', async () => {
  const { layeredStatusCache, STATUS_CACHE_KEY } = await import('../src/cf-app.js');
  const stored = new Map();
  const edge = {
    match: async (key) => (stored.has(key) ? new Response(stored.get(key).body) : undefined),
    put: async (key, response) => { stored.set(key, { body: await response.text(), cacheControl: response.headers.get('cache-control') }); },
  };
  const first = layeredStatusCache(edge);
  assert.equal(await first.get(), null);
  const { body } = await read(internet());
  await first.put(body, 600_000);
  assert.deepEqual([...stored.keys()], [STATUS_CACHE_KEY]);
  assert.equal(stored.get(STATUS_CACHE_KEY).cacheControl, 'max-age=600');
  // Another isolate (its own empty copy) finds it in the Cache API.
  assert.deepEqual(await layeredStatusCache(edge).get(), body);
  // No Cache API at all (a stand-in for an address where it stores nothing): the isolate's copy alone.
  const alone = layeredStatusCache(null);
  await alone.put(body, 600_000);
  assert.deepEqual(await alone.get(), body);
});

test('two start sentences, or a second number beside the start on the testnet page, are unknown', async () => {
  const finalized400k = realNode({ finalizedHex: '0x61a80' });
  const two = officialWith('Voucher earning starts at finalized block 300,000. Scoring begins at block 300,001.');
  assert.equal((await read(internet({ official: () => html(two), rpc: finalized400k }))).body.scoring, 'unknown');
  const official = () => html(officialWith('Voucher earning starts at finalized block 300,000.'));
  for (const extra of ['Voucher earning starts at block 300,000. Scoring begins at block 400,000.', 'Voucher earning starts at block 300,000. Scoring may move to block 310,000.']) {
    assert.equal((await read(internet({ official, testnet: () => html(testnetWith(extra)), rpc: finalized400k }))).body.scoring, 'unknown', extra);
  }
});

test('any block number outside the start sentence holds the answer back, even one that looks unrelated (known wording only)', async () => {
  // Whether a sentence is "about scoring" depends on where the layout cuts it (the tests above), so it is
  // not asked. The cost: a block number Flop adds for another reason gives "unknown" until its wording is
  // known here; today neither recorded page names any block number.
  const page = OFFICIAL.replace('<h2>Current testnet and airdrop status</h2>', '<p>Request block 0 with chain_getBlockHash to check the genesis.</p><h2>Current testnet and airdrop status</h2>');
  assert.notEqual(page, OFFICIAL);
  assert.equal((await read(internet({ official: () => html(page) }))).body.scoring, 'unknown');
  assert.equal((await read(internet({ testnet: () => html(testnetWith('Voucher earning and trading are disabled. The explorer starts at block 1.')) }))).body.scoring, 'unknown');
  // "block zero" in words, as the official page says it today, is not a block number.
  assert.match(pageText(OFFICIAL), /Request block zero/);
  assert.equal((await read(internet())).body.scoring, 'not-started');
});
