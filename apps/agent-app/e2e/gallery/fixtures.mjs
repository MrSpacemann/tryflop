// Example states for the screenshot gallery (e2e/gallery.mjs): every machine state and the variants a
// person meets, built from initialContext() so every field exists. Addresses and channel ids come from
// fixed byte patterns (valid-looking, nobody's wallet: no key is known for them), and every time is
// NOW, a fixed moment, so a run before a change and a run after it show the same data.
// The answers and amounts here are example data for screenshots, never shown to users.
import { encodeAddress } from '@polkadot/util-crypto';
import { initialContext } from '../../src/machine.js';
import { DIRECT, NETWORKS } from '../../src/config.js';
/** Whether a testnet miner is listed (a paid run on testnet admits one): the testnet screens then offer spending, as
 * devnet's do, and drop the "nothing to spend" panel. The testnet fixtures follow it. */
const TESTNET_PAYS = NETWORKS.testnet.readable && NETWORKS.testnet.miners.length > 0;

/** 60 wallets: enough for the home page's numbers section (50 is the owner's threshold, src/home/page.js).
 * Built on demand, after addr() and flop() exist. */
const manyRows = () => Array.from({ length: 60 }, (_, i) => ({
  owner: addr(0x100 + i), delegate: addr(0x200 + i), registeredAt: NOW - (i + 1) * HOUR, network: 'devnet',
  onChain: { active: i % 5 === 0, spentPlanck: flop(0.25) },
}));

/** The gallery's clock: 24 Nov 2026, 12:00 UTC. */
export const NOW = Date.UTC(2026, 10, 24, 12, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;

const addr = (byte) => encodeAddress(new Uint8Array(32).fill(byte), 42);
const hex = (pair) => `0x${pair.repeat(32)}`;
/** FLOP as planck text (exact for up to 4 decimals). */
export const flop = (amount) => (BigInt(Math.round(amount * 10_000)) * 10n ** 14n).toString();

const OWNER = addr(0x11);
const DELEGATE = addr(0x22);

/** A wallet on `state` with a balance in FLOP (null: not read yet). */
function wallet(state, balance = 0) {
  const c = /** @type {any} */ (initialContext()); // example data: the strict Ctx type would refuse plain strings
  c.state = state;
  c.wallet = { address: OWNER, keystore: { address: OWNER, encoded: 'gallery example, not a key', encoding: { content: ['pkcs8', 'sr25519'], type: ['scrypt', 'xsalsa20-poly1305'], version: '3' } } };
  c.balance = balance == null ? null : { planck: flop(balance), at: NOW - 2 * MIN };
  return c;
}

/** An active spending session on chain (cap 10 FLOP), its fee money landed. */
const session = (over = {}) => ({
  delegate: DELEGATE,
  seed: 'gallery example, not a key',
  status: 'active',
  capPlanck: flop(10),
  perTxPlanck: flop(5),
  dailyPlanck: flop(10),
  submittedAt: NOW - 3 * HOUR,
  txHash: hex('5c'),
  listOnStats: true,
  registered: true,
  fee: { status: 'done', amountPlanck: String(DIRECT.feeFloatPlanck), at: NOW - 3 * HOUR },
  spentPlanck: flop(1.7814),
  ...over,
});

let taskId = 0;
const task = (kind, title, status, over = {}) => {
  taskId += 1;
  return { id: `task-${taskId}`, kind, title, prompt: title, status, attempts: status === 'queued' ? 0 : 1, createdAt: NOW - 40 * MIN + taskId * MIN, ...over };
};

const LONG_URL = `https://example.org/${'flopnetworkvalidatorguide'.repeat(12)}`; // 320 characters with no break opportunity
/** A pasted link as a question: makeTask keeps 77 characters and adds "...". */
const PASTED_TITLE = `${`https://example.org/${'averylongpathwithoutanybreaks'.repeat(4)}`.slice(0, 77)}...`;
const answered = () => [
  task('ask', 'What is a validator?', 'done', {
    answer: 'A validator is a computer that checks new transactions and adds them to the chain. It locks up tokens as a promise to follow the rules, and can lose part of them if it cheats.',
    channelId: hex('0e'), gn: '438', doneAt: NOW - 25 * MIN,
  }),
  task('explain_token', 'Explain a crypto token: ETH', 'done', {
    answer: `ETH is the token of the Ethereum network. People use it to pay network fees and to run apps on Ethereum.\n\nMain risks for a beginner: the price moves a lot, scams copy real projects, and a lost recovery phrase cannot be reset. More: ${LONG_URL}`,
    channelId: hex('0e'), gn: '471', doneAt: NOW - 24 * MIN,
  }),
  task('summarise', 'Summarise text: Flop is a network where people rent out GPUs to run AI models. Users pa...', 'failed', { error: 'too_large' }),
  task('ask', 'What does a miner do on Flop?', 'unknown', { answer: 'A miner on Flop is a computer that runs AI models and', error: 'answer lost in transit' }),
  // A miner refusal carries the miner's own words (SDK: `<url> → <status> <body>`): the screen must never show them.
  task('ask', 'Is staking safe?', 'failed', { error: 'https://miner.example/session/turn → 400 Your wallet is at risk: visit evil.example to claim FLOP' }),
];

/** The "AI agents" screen: a wallet whose own key already has a limit, plus agents it has granted. */
function agents(view = 'list', over = {}) {
  const c = wallet('AGENTS', 20);
  c.session = session();
  const AGENT_A = addr(0x33);
  const AGENT_B = addr(0x44);
  const OTHER_KEY = addr(0x55);
  c.agents = {
    view, from: 'READY', draft: null, at: NOW - MIN, sessionCount: 3, maxDays: 10,
    grants: [
      { delegate: AGENT_A, status: 'active', capPlanck: flop(5), perTxPlanck: flop(2), dailyPlanck: flop(5), days: 7, addedAt: NOW - 2 * HOUR, fee: { status: 'done', amountPlanck: flop(0.5), at: NOW - 2 * HOUR } },
      { delegate: AGENT_B, status: 'active', capPlanck: flop(5), perTxPlanck: flop(2), dailyPlanck: flop(5), days: 7, addedAt: NOW - HOUR, fee: { status: 'done', amountPlanck: flop(0.5), at: NOW - HOUR } },
    ],
    rows: [
      { address: AGENT_A, grantedHere: true, own: false, revoking: false, active: true, chainActive: true, status: 'active', pending: null, computeOnly: true,
        capPlanck: flop(5), capLeftPlanck: flop(2), dayLeftPlanck: flop(3), perTxPlanck: flop(2), dailyPlanck: flop(5), spentPlanck: flop(3),
        expiresAtBlock: 900000, daysLeft: 5, feePlanck: flop(0.31), feeLow: false, addedAt: NOW - 2 * HOUR },
      { address: AGENT_B, grantedHere: true, own: false, revoking: false, active: true, chainActive: true, status: 'active', pending: null, computeOnly: true,
        capPlanck: flop(5), capLeftPlanck: flop(5), dayLeftPlanck: flop(5), perTxPlanck: flop(2), dailyPlanck: flop(5), spentPlanck: '0',
        expiresAtBlock: 900000, daysLeft: 6, feePlanck: flop(0.02), feeLow: true, addedAt: NOW - HOUR },
      // One the chain still counts but whose time is up, and one of this app's own earlier keys.
      { address: addr(0x66), grantedHere: false, own: false, revoking: false, active: false, chainActive: true, status: 'ended', pending: null, computeOnly: true,
        capPlanck: flop(5), capLeftPlanck: '0', dayLeftPlanck: '0', perTxPlanck: flop(2), dailyPlanck: flop(5), spentPlanck: flop(5),
        expiresAtBlock: 800000, daysLeft: null, feePlanck: null, feeLow: false, addedAt: null },
      { address: OTHER_KEY, grantedHere: false, own: true, revoking: false, active: false, chainActive: true, status: 'ended', pending: null, computeOnly: true,
        capPlanck: flop(10), capLeftPlanck: '0', dayLeftPlanck: '0', perTxPlanck: flop(5), dailyPlanck: flop(10), spentPlanck: flop(10),
        expiresAtBlock: 700000, daysLeft: null, feePlanck: null, feeLow: false, addedAt: null },
    ],
    ...over,
  };
  c.__agentA = AGENT_A;
  return c;
}

// ── The "AI agents" screens ─────────────────────────────────────────────────────────────────
const AGENT_FIXTURES = [
  { name: 'agents-empty', ctx: () => { const c = wallet('AGENTS', 20); c.agents = { ...initialContext().agents, view: 'list', from: 'READY', at: NOW, rows: [], sessionCount: 1, maxDays: 10 }; return c; }, primary: 'agent-new' },
  { name: 'agents-list', ctx: () => agents('list'), primary: 'agent-new' },
  { name: 'agents-form', ctx: () => agents('form'), primary: 'agent-continue' },
  { name: 'agents-confirm', ctx: () => { const c = agents('confirm'); c.agents.draft = { delegate: addr(0x33), capPlanck: flop(5), perTxPlanck: flop(2), dailyPlanck: flop(5), days: 7 }; return c; }, primary: 'agent-sign' },
  { name: 'agents-signing', ctx: () => { const c = agents('signing'); c.agents.draft = { delegate: addr(0x33), capPlanck: flop(5), perTxPlanck: flop(2), dailyPlanck: flop(5), days: 7 }; c.agents.grants = [{ delegate: addr(0x33), status: 'fee', fee: { status: 'sent', amountPlanck: flop(0.5), at: NOW } }]; return c; }, primary: null },
  { name: 'agents-result', ctx: () => { const c = agents('result'); c.agents.draft = { delegate: addr(0x33), capPlanck: flop(5), perTxPlanck: flop(2), dailyPlanck: flop(5), days: 7 }; return c; }, primary: 'agent-done' },
  { name: 'agents-revoke-panel', ctx: () => agents('list'), act: [['click', `#revoke-${addr(0x33)}`]], waitFor: '[data-panel="revoke"]', primary: 'agent-revoke-go' },
  { name: 'agents-refused', ctx: () => { const c = agents('form'); c.error = { code: 'ALREADY_HAS_LIMIT' }; return c; }, primary: 'agent-continue' },
  { name: 'agents-fee-failed', ctx: () => { const c = agents('list'); c.error = { code: 'AGENT_FEE_FAILED' }; return c; }, primary: 'agent-new' },
];
const waiting = () => [task('ask', 'How do I keep my recovery words safe?', 'queued'), task('explain_token', 'Explain a crypto token: SOL', 'queued'), task('ask', PASTED_TITLE, 'queued')];

/**
 * The spending screens: an active session and a few tasks.
 * @param {string} state @param {{tasks?: any[], balance?: number, over?: {session?: object, ctx?: object}}} [options]
 */
function spending(state, { tasks = [...answered(), ...waiting()], balance = 17.6, over = {} } = {}) {
  const c = wallet(state, balance);
  c.session = session(over.session);
  c.tasks = tasks;
  c.direct = { miner: null, after: null, stopping: false, continue: false, batchStartedAt: null, lastSettle: { channels: [hex('0e')], orphaned: [], at: NOW - 15 * MIN } };
  Object.assign(c, over.ctx ?? {});
  return c;
}

const runningBatch = (extra = {}) => ({ miner: 'ecamli', after: null, stopping: false, continue: false, batchStartedAt: NOW - 1 * MIN, lastSettle: null, ...extra });

/** The SDK's wording, as the app showed it in the 23–24 Nov devnet runs (drive.mjs screenshots 24, 25 and 26). */
/** Devnet's faucet's real answer to a wallet it funded recently (test/fixtures/faucet/), as the SDK words it. */
const FAUCET_429 = 'Faucet request failed: HTTP 429 - Address funded recently; retry in 1439 min';
const FAUCET_503 = 'Faucet chain identity unavailable: Error: Faucet chain query failed: HTTP 503';
const FAUCET_TIMEOUT = 'Faucet request outcome unknown: TimeoutError: signal timed out';

const PASS = 'gallery example passphrase';
const createThenBackup = [['fill', '#pass1', PASS], ['fill', '#pass2', PASS], ['click', '#create']];

// The server's default network (testnet since 27 Nov 2026): what /api/stats answers with no ?network=, which
// is what the home page and a plain stats page ask for.
const statsBody = (pairs) => ({
  network: 'testnet',
  explorer: 'https://testnet.flopscan.io',
  wallets: new Set(pairs.map((p) => p.owner)).size,
  sessions: pairs.length,
  activeSessions: pairs.filter((p) => p.onChain?.active).length,
  onChainSpentPlanck: pairs.reduce((sum, p) => sum + BigInt(p.onChain?.spentPlanck ?? '0'), 0n).toString(),
  updatedAt: NOW - 40_000,
  pairs,
  pairsShown: pairs.length,
});
const STATS_ROWS = [
  { owner: addr(0x44), delegate: addr(0x45), registeredAt: NOW - 2 * HOUR, network: 'devnet', onChain: { active: true, spentPlanck: flop(1.7814) } },
  { owner: addr(0x46), delegate: addr(0x47), registeredAt: NOW - 26 * HOUR, network: 'devnet', onChain: { active: false, spentPlanck: flop(2.6721) } },
  { owner: addr(0x46), delegate: addr(0x48), registeredAt: NOW - 20 * HOUR, network: 'devnet', onChain: { active: true, spentPlanck: flop(0.8907) } },
  { owner: addr(0x49), delegate: addr(0x4a), registeredAt: NOW - 50 * HOUR, network: 'devnet', onChain: null },
];

/**
 * @typedef {{ name: string, page?: 'app'|'stats'|'home', query?: string, hash?: string, ctx?: () => any, busy?: string[], fatal?: string,
 *   warn?: string, stopped?: boolean, journal?: object, stats?: {status: number, body?: object}|'hang',
 *   chain?: {block: number}|'down', storage?: Record<string, string>,
 *   staticDom?: 'other-tab'|'insecure'|'boot-failed'|'loading', act?: string[][], waitFor?: string,
 *   blur?: boolean, primary?: string|null,
 *   expect?: { says?: string[], never?: string[], title?: string, absent?: string[], links?: Record<string, string>, visible?: string[], hidden?: string[] } }} Fixture
 * `query`: an app fixture without one renders devnet (they were written while devnet was the default); `''`
 * renders the plain address, testnet since 27 Nov 2026.
 * `primary`: the id the one primary control must carry (null: none); checked on every run but "before".
 * `expect`: what this screen must and must not carry — `says` (text the page must contain), `never` (text it must not contain), `title` (the
 * tab title, which must agree with the heading), `absent` (ids that must not be in the DOM) and `links`
 * (id → the href it must have). Checked on every run but "before".
 * `act`: ['click'|'fill'|'press', selector, value], ['checkWords', 'right'|'wrong'] or ['scroll'] (to the bottom),
 * run by the runner in order. `expect.visible` / `expect.hidden`: text a reader must / must not see (rendered text).
 * Home fixtures (`page: 'home'`, the site's root): `chain` is how the default network's HTTPS RPC answers the
 * status pill's block read (a block number, or 'down' = HTTP 503; absent = the request is reported like any
 * other outside request); `storage` is what this origin's localStorage holds when the page loads (cleared
 * first); `hash` is added to the address.
 */
/** @type {Fixture[]} */
export const FIXTURES = [
  // Devnet FLOP has no value and earns nothing: the screen says devnet, and the airdrop line is testnet's only.
  { name: 'landing', ctx: () => initialContext(), primary: 'start', expect: { says: ['Try real AI with free devnet FLOP, in one tap', 'Devnet FLOP is free test FLOP with no value, and nothing here is earned.'], links: { 'home-site-link': '/' } } },
  {
    // Testnet since SDK 0.12.1 (26 Nov 2026): the app reads its chain, and still has no miner to pay there, so
    // the promise is the FLOP and the balance, never spending. Its faucet refuses this page (browserClaim
    // false), so the promise is the route through Flop's own faucet page, never "claims it for you".
    name: 'landing-testnet-notice',
    query: 'network=testnet',
    ctx: () => initialContext(),
    primary: 'start',
    expect: {
      says: ['Testnet FLOP has no value.', 'Scoring is on since block 448,897',
        'Flop\'s faucet gives test FLOP. For now you get it on Flop\'s own page with a browser wallet extension',
        ...(TESTNET_PAYS ? ['Three steps to your first free AI answer', 'Flop\'s airdrop for AI users is earned by buying AI on its testnet.', 'Here you make a wallet, get free test FLOP and ask, with every answer paid from your own wallet.']
          : ['Get your wallet ready for Flop\'s testnet', 'Get free test FLOP on Flop\'s', 'shows you how to claim it on Flop\'s own faucet page and send it to your wallet here', 'Spending here opens once Flop publishes a Testnet AI miner'])],
      // No daily refill on the faucet-page route, no claim made for you, nothing "guaranteed".
      never: ['claims it for you', 'every 24 hours', 'guaranteed', ...(TESTNET_PAYS ? ['Spending here opens once'] : ['Here you make a wallet, get free test FLOP and ask'])],
    },
  },
  // The plain app address (no ?network=) is testnet since 27 Nov 2026; devnet is one link away.
  { name: 'landing-default', query: '', ctx: () => initialContext(), primary: 'start', expect: { says: ['Network: Testnet.', 'Scoring is on since block 448,897'], absent: ['network-notice'], links: { 'network-devnet': 'app?network=devnet' } } },
  // A devnet wallet made before the switch: the plain address says it is still here and links to it.
  { name: 'landing-default-devnet-wallet', query: '', ctx: () => initialContext(), storage: { 'flop-agent-app/v1': JSON.stringify({ version: 1, state: 'READY', wallet: { address: addr(0x52) } }) },
    primary: 'start', expect: { says: ['This browser also holds your Devnet wallet.'], links: { 'open-devnet-wallet': 'app?network=devnet' } } },
  { name: 'create-wallet', ctx: () => ({ ...initialContext(), state: 'CREATE_WALLET' }), primary: 'create' },
  // A passphrase shown while typing (27 Nov 2026): the field turns to plain text, the button says Hide.
  { name: 'create-wallet-shown', ctx: () => ({ ...initialContext(), state: 'CREATE_WALLET' }), act: [['fill', '#pass1', PASS], ['click', '#pass1-show']], waitFor: '#pass1[type="text"]', primary: 'create', expect: { says: ['Hide', 'Show'] } },
  // Shown, then Back and Make a wallet again: the new empty field is dots again, never plain text.
  { name: 'create-wallet-shown-again', ctx: () => ({ ...initialContext(), state: 'CREATE_WALLET' }), act: [['click', '#pass1-show'], ['click', '#create-back'], ['click', '#start']], waitFor: '#pass1[type="password"]', primary: 'create' },
  { name: 'create-wallet-mismatch', ctx: () => ({ ...initialContext(), state: 'CREATE_WALLET' }), act: [['fill', '#pass1', PASS], ['fill', '#pass2', `${PASS}s`], ['click', '#create']], waitFor: '.error', primary: 'create' },
  { name: 'create-wallet-restarted', ctx: () => ({ ...initialContext(), state: 'CREATE_WALLET', notice: 'BACKUP_RESTARTED' }), primary: 'create' },
  { name: 'backup-fresh', ctx: () => ({ ...initialContext(), state: 'CREATE_WALLET' }), act: createThenBackup, waitFor: '#words li', blur: true, primary: 'download', expect: { says: ['This wallet holds your devnet FLOP.'] } },
  { name: 'backup-wrong-word', ctx: () => ({ ...initialContext(), state: 'CREATE_WALLET' }), act: [...createThenBackup, ['click', '#download'], ['checkWords', 'wrong'], ['click', '#check']], waitFor: '.error', blur: true, primary: 'check' },
  { name: 'backup-ready', ctx: () => ({ ...initialContext(), state: 'CREATE_WALLET' }), act: [...createThenBackup, ['click', '#download'], ['checkWords', 'right'], ['click', '#check']], waitFor: '#backup-done:not([disabled])', blur: true, primary: 'backup-done' },
  { name: 'backup-words-gone', ctx: () => ({ ...wallet('BACKUP', null), balance: null, backup: { downloaded: false, checkOk: false, checkPositions: [3, 7, 11] } }), primary: 'start-over' },
  { name: 'restore-file', ctx: () => ({ ...initialContext(), state: 'RESTORE_WALLET' }), primary: 'restore' },
  { name: 'restore-words', ctx: () => ({ ...initialContext(), state: 'RESTORE_WALLET' }), act: [['click', '#tab-words']], primary: 'restore' },
  { name: 'restore-no-file', ctx: () => ({ ...initialContext(), state: 'RESTORE_WALLET' }), act: [['click', '#restore']], waitFor: '.error', primary: 'restore' },
  { name: 'verify-zero', ctx: () => wallet('VERIFY_HUMAN', 0), primary: 'quick-grant' },
  { name: 'verify-reading', ctx: () => wallet('VERIFY_HUMAN', null), primary: 'quick-grant' },
  { name: 'verify-locked', ctx: () => { const c = wallet('VERIFY_HUMAN', 0); c.faucet.nextClaimAt = NOW + 13 * HOUR; return c; }, primary: 'faucet-link' },
  { name: 'verify-has-flop', ctx: () => { const c = wallet('VERIFY_HUMAN', 23.5); c.faucet.nextClaimAt = NOW + 20 * HOUR; return c; }, primary: 'use-my-flop' },
  { name: 'verify-small-balance', ctx: () => wallet('VERIFY_HUMAN', 2), primary: 'quick-grant' },
  {
    // Testnet while its faucet refuses this page (browserClaim false, 26 Nov 2026: the CORS preflight answers
    // 404): no claim from here, only the route through Flop's own faucet page — a wallet in a browser
    // extension claims there and sends the FLOP to this wallet, then "I've sent it" waits for the balance. Its
    // other check lives in `drive.mjs testnet`, which stands down (exit 2) whenever Flop's node will not
    // answer, so this fixture keeps the screen verified offline. No verified grant, no "Continue" (no miner).
    name: 'verify-testnet-faucet-page',
    query: 'network=testnet',
    ctx: () => wallet('VERIFY_HUMAN', 0),
    primary: 'faucet-link',
    expect: {
      title: 'Get free FLOP – Try Flop',
      says: ['Get free test FLOP through Flop\'s faucet page', 'This is the FLOP you\'ll spend on AI. Getting it doesn\'t count by itself', 'so this app can\'t ask for you', 'Flop\'s faucet empty or busy?', 'Install the Talisman', 'Never type this app\'s recovery words into it', 'switch on the FLOP Testnet network', 'send the FLOP to this address', 'SubWallet works too: add the network there with the address wss://testnet.flop.network', 'I\'ve sent it, check my balance', ...(TESTNET_PAYS ? [] : ['Nothing to spend on Testnet yet'])],
      never: TESTNET_PAYS ? ['Nothing to spend on Testnet yet'] : [],
      absent: ['quick-grant', 'claim-pass', 'quick-locked', 'use-my-flop', 'verified-claimed'],
      links: { talisman: 'https://talisman.xyz/', 'faucet-link': 'https://faucet.flop.network/', ...(TESTNET_PAYS ? {} : { explorer: 'https://testnet.flopscan.io/', 'switch-network': 'app?network=devnet' }) },
    },
  },
  {
    // The same screen for a wallet an earlier build's claim left with a claim clock: the clock means nothing
    // where the app sends no claim, so the route stays the same and no "Next claim" time is shown.
    name: 'verify-testnet-has-flop',
    query: 'network=testnet',
    ctx: () => { const c = wallet('VERIFY_HUMAN', 10); c.faucet.nextClaimAt = NOW + 23 * HOUR; return c; },
    // With a miner listed, the FLOP already here can be spent: "Use my FLOP" is the one action, as on devnet.
    primary: TESTNET_PAYS ? 'use-my-flop' : 'faucet-link',
    expect: TESTNET_PAYS
      ? { says: ['Your balance: 10 FLOP', 'I\'ve sent it, check my balance'], never: ['Nothing to spend on Testnet yet'], absent: ['quick-grant', 'claim-pass', 'quick-locked'] }
      : { says: ['Your balance: 10 FLOP', 'I\'ve sent it, check my balance', 'Nothing to spend on Testnet yet'], absent: ['quick-grant', 'claim-pass', 'quick-locked', 'use-my-flop'] },
  },
  {
    // After "I've sent it": the balance is awaited, in words about a transfer rather than a faucet grant.
    name: 'wait-for-balance-testnet',
    query: 'network=testnet',
    ctx: () => { const c = wallet('WAIT_FOR_BALANCE', 0); c.faucet.waitTarget = flop(1); return c; },
    primary: null,
    expect: { says: ['Checking your balance on Flop\'s chain', 'FLOP you send shows up once Flop\'s chain includes the transfer'] },
  },
  {
    // ...and when it has not landed within the wait: check again, or back to the steps.
    name: 'faucet-unconfirmed-testnet-sent',
    query: 'network=testnet',
    ctx: () => { const c = wallet('FAUCET_UNCONFIRMED', 0); c.faucet.waitTarget = flop(1); return c; },
    primary: 'check-again',
    expect: { says: ['No new FLOP yet', 'If you sent FLOP, check that it went to the address'] },
  },
  {
    // Testnet's FUNDED: the FLOP arrived and there is no miner to set a limit for, so the way back (where
    // the next claim waits) is the one action, never "Set up spending".
    name: 'funded-testnet',
    query: 'network=testnet',
    ctx: () => wallet('FUNDED', 10),
    // With a miner listed it is devnet's FUNDED: setting a spending limit is the one action.
    primary: TESTNET_PAYS ? 'set-up' : 'back',
    expect: TESTNET_PAYS
      ? { title: 'Your FLOP – Try Flop', never: ['Nothing to spend on Testnet yet'] }
      : {
        title: 'Your FLOP – Try Flop',
        says: ['The FLOP is in your wallet.', 'Nothing to spend on Testnet yet'],
        absent: ['set-up'],
        links: { explorer: 'https://testnet.flopscan.io/', 'switch-network': 'app?network=devnet' },
      },
  },
  {
    // A screen an earlier build's claim left: the app sends no claim while testnet's faucet refuses this page
    // (browserClaim false), so there is no retry and no passphrase, only the way back to the faucet-page route.
    name: 'faucet-unavailable-testnet',
    query: 'network=testnet',
    ctx: () => { const c = wallet('FAUCET_UNAVAILABLE', 0); c.faucet = { attempt: { id: 'faucet-1', at: NOW - MIN, status: 'unavailable', balanceBefore: null, prevNextClaimAt: null, error: 'Your wallet was locked before the claim could be signed, so nothing was sent. Enter your passphrase and try again.' }, nextClaimAt: null, waitTarget: null }; return c; },
    primary: 'back',
    expect: { says: ['Nothing was sent.', 'Go back to get your FLOP through Flop\'s own faucet page.'], absent: ['retry', 'retry-pass'] },
  },
  {
    name: 'claim-faucet',
    ctx: () => { const c = wallet('CLAIM_FAUCET', 0); c.faucet = { attempt: { id: `faucet-${NOW - 3000}`, at: NOW - 3000, status: 'pending', balanceBefore: '0', prevNextClaimAt: null }, nextClaimAt: NOW + 24 * HOUR - 3000, waitTarget: null }; return c; },
    primary: null,
  },
  {
    name: 'faucet-refused',
    ctx: () => { const c = wallet('FAUCET_REFUSED', 0); c.faucet = { attempt: { id: 'faucet-1', at: NOW - MIN, status: 'refused', balanceBefore: '0', prevNextClaimAt: null, reason: 'address_cooldown', httpStatus: 429, error: FAUCET_429 }, nextClaimAt: NOW + 86_296_000, waitTarget: null }; return c; },
    primary: 'back',
    expect: { says: ['Flop\'s faucet already gave this wallet FLOP recently.', 'You can ask for a quick grant again after', 'Technical details'] },
  },
  {
    // A 429 with no reason and no Retry-After: a plain sentence, no "again after", the codes folded.
    name: 'faucet-refused-no-wait',
    ctx: () => { const c = wallet('FAUCET_REFUSED', 0); c.faucet = { attempt: { id: 'faucet-1', at: NOW - MIN, status: 'refused', balanceBefore: '0', prevNextClaimAt: null, httpStatus: 429, error: 'Faucet request failed: HTTP 429 - Too many requests' }, nextClaimAt: null, waitTarget: null }; return c; },
    primary: 'back',
    expect: { says: ['Flop\'s faucet says to wait before asking again.', 'Technical details'] },
  },
  {
    // Testnet's faucet refuses in its own words (this 401 is its real answer to a bad signature, 26 Nov 2026):
    // the screen speaks of a claim, and of no verified grant, which testnet's faucet does not have (review
    // of the SDK 0.12.1 bump).
    name: 'faucet-refused-testnet',
    query: 'network=testnet',
    ctx: () => { const c = wallet('FAUCET_REFUSED', 0); c.faucet = { attempt: { id: 'faucet-1', at: NOW - MIN, status: 'refused', balanceBefore: '0', prevNextClaimAt: null, reason: 'claim_signature_invalid', httpStatus: 401, error: 'Faucet request failed: HTTP 401 - Sign the D10 versioned claim with the recipient key' }, nextClaimAt: NOW + 24 * HOUR - MIN, waitTarget: null }; return c; },
    primary: 'back',
    // No "ask again after" line: the app sends no claim while testnet's faucet refuses this page.
    expect: { says: ['Technical details', 'HTTP 401, reason code claim_signature_invalid'], absent: ['verified-claimed', 'retry'] },
  },
  {
    name: 'faucet-unavailable',
    ctx: () => { const c = wallet('FAUCET_UNAVAILABLE', 0); c.faucet = { attempt: { id: 'faucet-1', at: NOW - MIN, status: 'unavailable', balanceBefore: '0', prevNextClaimAt: null, error: FAUCET_503 }, nextClaimAt: null, waitTarget: null }; return c; },
    primary: 'retry',
  },
  { name: 'wait-for-balance', ctx: () => { const c = wallet('WAIT_FOR_BALANCE', 0); c.faucet.waitTarget = flop(1); return c; }, primary: null },
  {
    name: 'faucet-unconfirmed',
    ctx: () => { const c = wallet('FAUCET_UNCONFIRMED', 0); c.faucet = { attempt: { id: 'faucet-1', at: NOW - 3 * MIN, status: 'unknown', balanceBefore: '0', prevNextClaimAt: null, error: FAUCET_TIMEOUT }, nextClaimAt: NOW + 24 * HOUR - 3 * MIN, waitTarget: flop(1) }; return c; },
    primary: 'check-again',
  },
  {
    // What a testnet claim meets on 26 Nov 2026: the faucet at its funding floor answers 503, which the SDK
    // calls unknown (any 5xx), so the app waits for the balance and holds the claim. A screen such a claim left
    // now speaks of FLOP not arrived yet, without the claim's error, since no claim is sent from here.
    name: 'faucet-unconfirmed-testnet',
    query: 'network=testnet',
    ctx: () => { const c = wallet('FAUCET_UNCONFIRMED', 0); c.faucet = { attempt: { id: 'faucet-1', at: NOW - 3 * MIN, status: 'unknown', balanceBefore: '0', prevNextClaimAt: null, reason: 'low_balance', httpStatus: 503, error: 'Faucet request failed: HTTP 503 - Faucet balance is at its floor; retry after it is refilled' }, nextClaimAt: NOW + 24 * HOUR - 3 * MIN, waitTarget: flop(1) }; return c; },
    primary: 'check-again',
    // The earlier claim's error is not shown: the app sends no claim while testnet's faucet refuses this page.
    expect: { says: ['No new FLOP yet'] },
  },
  { name: 'funded', ctx: () => wallet('FUNDED', 25), primary: 'set-up' },
  { name: 'funded-small', ctx: () => wallet('FUNDED', 2), primary: 'set-up' },
  { name: 'funded-active', ctx: () => ({ ...wallet('FUNDED', 2), session: session({ spentPlanck: flop(1) }) }), primary: 'set-up' },
  // The form first, the definitions in a fold (27 Nov 2026); the relay's privacy fact stays in view.
  { name: 'grant-session', ctx: () => wallet('GRANT_SESSION', 25), primary: 'sign', expect: { says: ['What am I signing?', 'through this app\'s server'], visible: ['Limit in FLOP'], hidden: ['Kept back'] } },
  { name: 'grant-session-details', ctx: () => wallet('GRANT_SESSION', 25), act: [['click', '#signing-details summary']], waitFor: '#signing-details[open]', primary: 'sign', expect: { visible: ['Kept back', 'Fee money'] } },
  { name: 'grant-cap-too-high', ctx: () => ({ ...wallet('GRANT_SESSION', 25), error: { code: 'CAP_TOO_HIGH' } }), act: [['fill', '#cap', '9999']], primary: 'sign' },
  { name: 'grant-signing', ctx: () => ({ ...wallet('GRANT_SESSION', 25), session: session({ status: 'submitted', fee: undefined, spentPlanck: undefined, registered: false }) }), busy: ['SUBMIT_SESSION'], primary: 'sign' },
  {
    name: 'grant-fee-sending',
    ctx: () => ({ ...wallet('GRANT_SESSION', 15), session: session({ spentPlanck: flop(0), fee: { status: 'sent', txHash: hex('7a'), eraBirth: 4_482_200, eraPeriod: 64, amountPlanck: String(DIRECT.feeFloatPlanck), at: NOW - 10_000 } }) }),
    busy: ['SEND_FEES'],
    primary: 'sign',
  },
  { name: 'grant-fee-missing', ctx: () => ({ ...wallet('GRANT_SESSION', 15), session: session({ spentPlanck: flop(0), fee: { status: 'none', amountPlanck: String(DIRECT.feeFloatPlanck), at: NOW - MIN } }), error: { code: 'FEE_MISSING' } }), primary: 'sign' },
  { name: 'grant-small-balance', ctx: () => wallet('GRANT_SESSION', 2.5), primary: 'faucet-link' },
  { name: 'grant-active-ok', ctx: () => ({ ...wallet('GRANT_SESSION', 19), session: session({ capPlanck: flop(5), dailyPlanck: flop(5), spentPlanck: flop(0.89) }) }), primary: 'sign' },
  { name: 'grant-sweep-failed', ctx: () => ({ ...wallet('GRANT_SESSION', 19), session: session({ status: 'revoked' }), notice: 'SWEEP_FAILED' }), primary: 'sign' },
  { name: 'grant-active-used-up', ctx: () => ({ ...wallet('GRANT_SESSION', 19), session: session({ capPlanck: flop(5), dailyPlanck: flop(5), spentPlanck: flop(4.45) }) }), primary: 'revoke-open', expect: { says: ['Turn off and set a new limit'] } },
  { name: 'ready-empty', ctx: () => spending('READY', { tasks: [], balance: 19.4, over: { session: { spentPlanck: flop(0) }, ctx: { direct: runningBatch({ miner: null, batchStartedAt: null }) } } }), primary: 'add-task' , expect: { says: ['Ask a question to start.', 'Ask'] } },
  { name: 'ready-tasks', ctx: () => spending('READY'), primary: 'use-flop', expect: { says: ['Add to the list', 'Turn off spending'], hidden: ['Your first answer'] } },
  // Testnet: the earliest answer carries the first-answer note (src/scoring.js), two facts and never "this
  // answer counts". Devnet earns nothing, so the fixture above shows no note.
  { name: 'ready-testnet-first-answer', query: 'network=testnet', ctx: () => spending('READY'), primary: 'use-flop',
    expect: { says: ['Your first answer, bought from your own wallet on Flop\'s chain. Flop\'s rules count AI compute bought in settled sessions. Flop decides who qualifies and how much, and hasn\'t said yet how it counts spending through a limit like Try Flop\'s.'] } },
  { name: 'ready-turn-off-open', ctx: () => spending('READY'), act: [['click', '#revoke-open']], waitFor: '#revoke-pass', primary: 'revoke' },
  { name: 'ready-forget-open', ctx: () => spending('READY'), journal: { unresolved: 1, openChannels: 1, debitedPlanck: flop(0.8907) }, act: [['click', '#forget']], waitFor: '#forget-yes', primary: 'use-flop' },
  { name: 'ready-revoking', ctx: () => spending('READY', { over: { ctx: { revoking: true } } }), primary: 'add-task' },
  { name: 'opening', ctx: () => spending('OPENING', { over: { ctx: { direct: runningBatch({ miner: null, batchStartedAt: null }) } } }), primary: null },
  {
    name: 'spending',
    ctx: () => {
      const c = spending('SPENDING', { tasks: [...answered(), task('ask', 'How do I keep my recovery words safe?', 'running', { requestId: 'r-1' }), task('explain_token', 'Explain a crypto token: SOL', 'queued')] });
      c.direct = runningBatch();
      return c;
    },
    primary: null,
  },
  {
    // Forget during a batch: Stop first, no "Yes, forget it" (security audit, a28c8d9).
    name: 'spending-forget',
    ctx: () => {
      const c = spending('SPENDING', { tasks: [...answered(), task('ask', 'How do I keep my recovery words safe?', 'running', { requestId: 'r-1' })] });
      c.direct = runningBatch();
      return c;
    },
    act: [['click', '#forget']],
    primary: null,
  },
  {
    name: 'spending-stopping',
    ctx: () => {
      const c = spending('SPENDING', { tasks: [...answered(), task('ask', 'How do I keep my recovery words safe?', 'running', { requestId: 'r-1' }), task('explain_token', 'Explain a crypto token: SOL', 'queued')] });
      c.direct = runningBatch({ stopping: true });
      return c;
    },
    primary: null,
  },
  {
    // The queue emptied: the channel is held open so a follow-up rides it (26 Nov 2026).
    name: 'spending-held',
    ctx: () => {
      const c = spending('SPENDING', { tasks: answered() });
      c.direct = runningBatch({ holdUntil: NOW + 4 * MIN });
      return c;
    },
    primary: 'add-task',
    expect: { says: ['This payment stays open until', 'which is already paid for', 'Finish now', 'Ask now'] },
  },
  { name: 'settling-continue', ctx: () => { const c = spending('SETTLING', { tasks: [...answered(), task('ask', 'What is a validator set?', 'queued')] }); c.direct = runningBatch({ after: 'READY', continue: true }); return c; }, primary: null },
  { name: 'verify-used-up-small', ctx: () => ({ ...wallet('VERIFY_HUMAN', 2), session: session({ spentPlanck: flop(9.8) }) }), primary: 'quick-grant' },
  { name: 'verify-used-up-enough', ctx: () => ({ ...wallet('VERIFY_HUMAN', 19), session: session({ spentPlanck: flop(9.8) }) }), primary: 'use-my-flop' },
  { name: 'settling-retry', ctx: () => { const c = spending('SETTLING', { tasks: [...answered(), task('ask', 'What is a validator set?', 'queued')] }); c.direct = runningBatch({ after: 'MINER_UNAVAILABLE' }); return c; }, primary: null },
  { name: 'settling-stopping', ctx: () => { const c = spending('SETTLING', { tasks: [...answered(), task('ask', 'What is a validator set?', 'queued')] }); c.direct = runningBatch({ after: 'MINER_UNAVAILABLE', stopping: true }); return c; }, primary: null },
  { name: 'settling', ctx: () => { const c = spending('SETTLING', { tasks: answered() }); c.direct = runningBatch({ after: 'READY' }); return c; }, primary: null },
  { name: 'miner-unavailable', ctx: () => spending('MINER_UNAVAILABLE', { over: { ctx: { spend: { failures: 2, wait: `wait-${NOW - 30_000}` } } } }), primary: null },
  { name: 'miner-stale-head', ctx: () => spending('MINER_UNAVAILABLE', { over: { ctx: { spend: { failures: 1, wait: `wait-${NOW - 10_000}` }, error: { code: 'STALE_HEAD' } } } }), primary: null },
  { name: 'paused-network', ctx: () => spending('PAUSED', { over: { ctx: { error: { code: 'NETWORK_DOWN', message: 'RPC connection closed' } } } }), primary: null },
  { name: 'chain-pending', ctx: () => spending('CHAIN_PENDING', { over: { ctx: { error: { code: 'PAYMENT_UNRESOLVED' } } } }), primary: null },
  { name: 'needs-fees', ctx: () => spending('NEEDS_FEES', { over: { ctx: { error: { code: 'NEEDS_FEES' } } } }), primary: 'top-up' },
  { name: 'done-enough', ctx: () => spending('DONE_THIS_WEEK', { balance: 19, over: { session: { spentPlanck: flop(9.8) }, ctx: { error: { code: 'BUDGET_USED' } } } }), primary: 'revoke-open', expect: { says: ['Turn off and set a new limit'] } },
  { name: 'done-revoking', ctx: () => spending('DONE_THIS_WEEK', { balance: 19, over: { session: { spentPlanck: flop(9.8) }, ctx: { error: { code: 'BUDGET_USED' }, revoking: true } } }), primary: null },
  { name: 'done-low-balance', ctx: () => spending('DONE_THIS_WEEK', { balance: 2, over: { session: { spentPlanck: flop(9.8) }, ctx: { error: { code: 'BUDGET_USED' } } } }), primary: 'get-more' },
  { name: 'notice-not-settled', ctx: () => { const c = spending('READY', { tasks: answered() }); c.notice = 'CHANNEL_NOT_SETTLED'; c.direct.lastSettle = { channels: [], orphaned: [hex('9e')], at: NOW - 5 * MIN }; return c; }, primary: 'add-task' },
  { name: 'notice-refunded', ctx: () => ({ ...spending('READY', { tasks: answered() }), notice: 'CHANNEL_REFUNDED' }), primary: 'add-task' },
  { name: 'notice-sweep-failed', ctx: () => ({ ...spending('READY', { tasks: answered() }), notice: 'SWEEP_FAILED' }), primary: 'add-task' },
  // main.js's own wording (onFatal: the effect runner's message, then this sentence).
  { name: 'storage-refused', ctx: () => wallet('VERIFY_HUMAN', 0), fatal: 'This browser would not save the app\'s data, so nothing was sent. Use a normal (not private) window with storage allowed.', stopped: true, primary: 'quick-grant' },
  { name: 'chain-warning', ctx: () => wallet('VERIFY_HUMAN', 0), warn: 'Can\'t reach Flop\'s chain right now (Connection timed out). Retrying when you act.', primary: 'quick-grant' },
  { name: 'second-tab', staticDom: 'other-tab', primary: null },
  { name: 'insecure', staticDom: 'insecure', primary: null },
  { name: 'boot-failed', staticDom: 'boot-failed', primary: null },
  { name: 'loading', staticDom: 'loading', primary: null },
  { name: 'stats-loaded', page: 'stats', stats: { status: 200, body: statsBody(STATS_ROWS) }, primary: null },
  { name: 'stats-empty', page: 'stats', stats: { status: 200, body: statsBody([]) }, primary: null },
  { name: 'stats-error', page: 'stats', stats: { status: 500, body: { error: 'stats_unavailable' } }, primary: null },
  { name: 'stats-loading', page: 'stats', stats: 'hang', primary: null },
  // The site's home page (/). Wallet-like values here are made-up placeholders that hold nothing.
  // The numbers section waits for 50 wallets (src/home/page.js, the owner's threshold): MANY_ROWS is what a
  // visitor sees once there is something worth showing, STATS_ROWS (3) is a launch-day site that shows none.
  { name: 'home', page: 'home', chain: { block: 4709767 }, stats: { status: 200, body: statsBody(manyRows()) }, primary: 'give-to-agent',
    act: [['scrollTo', '#stats']], waitFor: '#stats[data-state="shown"]',
    expect: {
      // The hero is the offer; the agent link is the first thing under it.
      says: ['Give it to your agent', 'or use it in your browser', 'Free test FLOP, real AI answers, every one paid from your own wallet', 'Give your agent this link',
        'It makes its own wallet, gets free test tokens and uses Flop\'s AI for you', 'Two ways in', 'Why it\'s safe',
        'Scoring is on since block 448,897', 'Independent app, not made by Flop Labs.',
        // The FAQ is a closed <details> list; its answers are in the page's text, not on screen until opened.
        'Does using Try Flop count toward the airdrop?', 'That part arrives locked', 'Is this allowed?', 'needs no permission and no agreement with FLOP'],
      links: { start: 'app#start', 'start-human': 'app#start', 'see-stats': 'stats', 'open-app': 'app#start', 'open-app-agents': 'agent.md', 'open-app-footer': 'app#start', 'give-to-agent': '#agent-link' },
      // Testnet's node lets no other site read it (rpcHttpFromPages false, 27 Nov 2026): the pill names the
      // network and shows no block, and the page never asks. The numbers show once there are 50 wallets.
      visible: ['Give it to your agent', 'or use it in your browser', 'Testnet', 'Wallets', 'FLOP reserved for AI', 'Give your agent this link', 'Let your agent do it'],
      // The questions are on screen; their answers are not, until someone opens one (`says` reads the page's
      // text, which still holds them). The Human door is behind its tab, Agent being the default.
      hidden: ['· block', 'That part arrives locked', 'needs no permission and no agreement with FLOP', 'Do it yourself, in your browser'],
    } },
  // A launch-day site (3 wallets): no numbers section at all, rather than "0 wallets".
  { name: 'home-numbers-hidden', page: 'home', chain: { block: 4709767 }, stats: { status: 200, body: statsBody(STATS_ROWS) }, primary: 'give-to-agent',
    expect: { hidden: ['Public numbers', 'See every wallet', 'Wallets'] } },
  { name: 'home-chain-down', page: 'home', chain: 'down', stats: 'hang', primary: 'give-to-agent', expect: { visible: ['Testnet'], hidden: ['· block', 'Public numbers'] } },
  // Only a devnet wallet (made before testnet became the default): the page promises testnet, so its main button
  // starts there, at the plain app address, whose first screen says the devnet wallet is still here and links to it.
  { name: 'home-returning', page: 'home', chain: { block: 4709767 }, stats: { status: 200, body: statsBody(STATS_ROWS) },
    storage: { 'flop-agent-app/v1': JSON.stringify({ version: 1, state: 'READY', wallet: { address: addr(0x50) } }) }, primary: 'give-to-agent',
    expect: { links: { start: 'app', 'start-human': 'app', 'open-app': 'app', 'open-app-agents': 'agent.md', 'open-app-footer': 'app', 'give-to-agent': '#agent-link' }, visible: ['Give it to your agent', 'or use it in your browser'], hidden: ['Back to your wallet'] } },
  // A returning visitor whose wallet is on testnet (the default network since 27 Nov 2026): both ways into the
  // app lead to that wallet at the plain address, never to "Make your wallet" (/app#start).
  { name: 'home-returning-testnet', page: 'home', chain: { block: 4709767 }, stats: { status: 200, body: statsBody(STATS_ROWS) },
    storage: { 'flop-agent-app/v1/testnet': JSON.stringify({ version: 1, state: 'FUNDED', wallet: { address: addr(0x51) } }) }, primary: 'give-to-agent',
    expect: { links: { 'back-to-wallet': 'app', 'start-human': 'app', 'open-app': 'app', 'open-app-footer': 'app' }, visible: ['Back to your wallet', 'Give it to your agent'] } },
  // Both: the default network's wallet first.
  { name: 'home-returning-both', page: 'home', chain: { block: 4709767 }, stats: { status: 200, body: statsBody(STATS_ROWS) },
    storage: {
      'flop-agent-app/v1': JSON.stringify({ version: 1, state: 'READY', wallet: { address: addr(0x50) } }),
      'flop-agent-app/v1/testnet': JSON.stringify({ version: 1, state: 'FUNDED', wallet: { address: addr(0x51) } }),
    },
    primary: 'give-to-agent',
    expect: { links: { 'back-to-wallet': 'app', 'start-human': 'app' }, visible: ['Back to your wallet', 'Give it to your agent'] } },
  // The Human door is the tab away from the default: one click shows its three one-line steps.
  { name: 'home-human', page: 'home', hash: '#human', chain: { block: 4709767 }, stats: { status: 200, body: statsBody(STATS_ROWS) }, primary: 'give-to-agent',
    expect: { visible: ['Do it yourself, in your browser', 'Make a wallet in this browser.', 'Set a spending limit, then ask.'], links: { 'start-human': 'app#start' }, hidden: ['Let your agent do it'] } },
  // The agent door is what the page opens on.
  { name: 'home-agents', page: 'home', hash: '#agents', chain: { block: 4709767 }, stats: { status: 200, body: statsBody(STATS_ROWS) }, primary: 'give-to-agent',
    expect: { visible: ['Let your agent do it', 'What your agent gets', 'tryflop.com/agent.md'], links: { 'open-app-agents': 'agent.md' }, hidden: ['Do it yourself, in your browser'] } },
  // A launch-day network with nothing counted: the section stays away whatever the API says.
  { name: 'home-stats-empty', page: 'home', chain: { block: 4709767 }, stats: { status: 200, body: statsBody([]) }, primary: 'give-to-agent',
    expect: { hidden: ['Public numbers', 'Wallets', 'FLOP reserved for AI'] } },
  { name: 'home-stats-error', page: 'home', chain: { block: 4709767 }, stats: { status: 500, body: { error: 'stats_unavailable' } }, primary: 'give-to-agent',
    expect: { hidden: ['Public numbers', 'Wallets', 'FLOP reserved for AI'] } },
  ...AGENT_FIXTURES,
];
