// Screens: one per machine state, built with DOM nodes (text is always a text node, never HTML,
// so an AI answer or a faucet message can never inject markup). The UI owns only what must not be
// saved: the recovery phrase while backing up, passphrases while typing, form drafts.
import { APP, DEFAULT_NETWORK, DIRECT, MAX_BATCH_SECONDS, NETWORK, NETWORKS, NETWORK_NOTICE } from './config.js';
import { TEMPLATES, makeTask } from './tasks.js';
import { scoringWords } from './scoring.js';
import { hasSavedWallet } from './home/saved-wallet.js';
import { formatFlop, planckToNumber, toPlanck } from './units.js';
import { agentScreen, agentErrorText } from './ui-agents.js';
import { agentsOpenable } from './machine.js';
import {
  checkWordsMatch, encryptBackup, newMnemonic, newSessionKey, pairFromMnemonic, parseBackupText,
  pickCheckWords, unlockBackup, validatePassphrase, WalletError,
} from './wallet.js';

/** The app's public name (the header, the tab title). It moved together with the host strings on
 * 24 Nov 2026, when tryflop.com started serving the app. Keep the two together if either changes again. */
const APP_NAME = 'Try Flop';

/**
 * The words that depend on the network. Devnet FLOP has no value and earns nothing (the home page says so
 * too), so on devnet the app neither says "testnet FLOP" nor says anything about the airdrop. On testnet the
 * airdrop words follow where Flop's scoring stands (src/scoring.js): they name Flop's rule and never say an
 * answer counts, since Flop has not said how it treats spending through a capped session key.
 * @param {{name: string, readable?: boolean, miners?: readonly unknown[]}} network
 */
export function networkWords(network) {
  if (network.name === 'testnet') {
    const words = scoringWords();
    const canSpend = Boolean(network.readable) && (network.miners?.length ?? 0) > 0;
    return {
      // An answer is promised only where a miner can be paid.
      landingTitle: canSpend ? 'Three steps to your first free AI answer' : 'Get your wallet ready for Flop\'s testnet',
      // The app's own line, with Flop's open question: this screen is where someone commits to a wallet.
      honest: words.appStatus,
      flopName: 'testnet FLOP',
      // No airdrop here: Flop has not published which account it credits.
      backupIntro: 'This wallet holds your test FLOP and pays for your answers on Flop\'s chain.',
      pitch: words.pitch,
      faucetValue: words.faucet,
      firstAnswer: words.firstAnswer,
    };
  }
  return {
    landingTitle: 'Try real AI with free devnet FLOP, in one tap',
    honest: 'Devnet FLOP is free test FLOP with no value, and nothing here is earned.',
    flopName: 'devnet FLOP',
    backupIntro: 'This wallet holds your devnet FLOP.',
    pitch: null,
    faucetValue: null,
    firstAnswer: null,
  };
}
const WORDS = networkWords(NETWORK);
/** The backup screen's warning; step 3 asks for 3 of the words, so it names the two places that may. */
export const BACKUP_WARNING = 'Never share them, and never type them into any other site or app. Only Try Flop asks for them: in step 3 below, and if you restore this wallet.';

/**
 * What this build can actually do on the selected network. Two independent facts, and a screen may only
 * offer what both allow: Flop publishing a service (config.js) AND this build being able to read that
 * network's chain (`readable`). A claim is a chain read plus a faucet call, so a live faucet on a chain
 * this build cannot read is still not something the app can ask for — and a tap that can only end in a
 * misleading "the faucet can't be reached" is worse than no tap (25 Nov 2026: testnet's faucet went live
 * while testnet ran runtime 1014035, which the then-pinned SDK 0.9.0 refused; SDK 0.12.1 reads it).
 */
const CAN_CLAIM = NETWORK.readable && NETWORK.faucet !== '';
/** Spending needs an allowlisted miner to pay, on a chain this build can read. */
const CAN_SPEND = NETWORK.readable && NETWORK.miners.length > 0;
/** The claim is signed by the wallet's own key (testnet's agent lane), so its screens ask for the passphrase. */
const SIGNED_CLAIM = NETWORK.quickGrant.signed;
/**
 * The app may send the claim itself: the faucet takes it from this page (config.js `browserClaim`). Where it
 * does not, the funding screen shows the route through the faucet's own page instead, and the machine starts
 * no claim (src/machine.js IN_APP_CLAIM).
 */
const IN_APP_CLAIM = CAN_CLAIM && NETWORK.quickGrant.browserClaim;

/** @param {string} tag @param {Record<string, any>} [props] @param {...any} children */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value') /** @type {any} */ (el).value = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '');
const when = (ms) => new Date(ms).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' });
/** Thousands separators for display only (never for text that gets parsed back). */
const group = (text) => text.replace(/^(\d+)/, (w) => w.replace(/\B(?=(\d{3})+(?!\d))/g, ','));
const flop = (planck) => `${group(formatFlop(BigInt(planck ?? '0')))} FLOP`;

/** Plain-English text for every error code the machine or the wallet can produce. */
export function explain(error) {
  if (!error) return null;
  const m = {
    CHECK_WORDS_WRONG: 'Those words don\'t match. Look at your written list again: the number is the word\'s position.',
    WRONG_PASSPHRASE: 'That passphrase doesn\'t open this backup.',
    NOT_A_BACKUP: error.message ?? 'That file isn\'t a wallet backup from this app.',
    BAD_WORDS: 'Those 12 words aren\'t a valid recovery phrase. Check each word and their order.',
    TOO_SHORT: 'Use a passphrase of at least 12 characters.',
    TOO_SIMPLE: 'That passphrase is too simple: use at least 6 different characters (a few unrelated words work well).',
    TOO_COMMON: 'That passphrase is mostly common words or patterns (like "password", "1234", "qwerty" or this app\'s name), which guessers try first. Use a few unrelated words.',
    MISMATCH: 'The two passphrases are different.',
    CAP_TOO_HIGH: `That limit is more than your balance minus ${flop(APP.feeReservePlanck)} (kept for your own fees) and the ${flop(DIRECT.feeFloatPlanck)} of fee money your spending key needs.`,
    CAP_TOO_LOW: `Choose a limit of at least ${flop(DIRECT.maxChannelPlanck)}: one batch of tasks can reserve up to that much.`,
    BALANCE_UNKNOWN: 'Your balance isn\'t loaded yet. Wait a moment and try again.',
    SESSION_FAILED: 'The spending limit wasn\'t set up.',
    SESSION_UNCONFIRMED: 'We sent the spending limit but couldn\'t confirm it yet. We\'re checking Flop\'s chain before doing anything else.',
    SESSION_ENDED: 'That spending limit had already ended on Flop\'s chain. Sign again to set a new one.',
    SESSION_NOT_FOUND: 'The spending limit never reached the chain. Sign again: the same spending key is reused, so you can\'t end up with two.',
    SESSION_NEEDED: 'Set a spending limit first.',
    FEE_FAILED: 'Your spending key\'s fee money wasn\'t sent.',
    FEE_UNCONFIRMED: 'We sent your spending key its fee money but couldn\'t confirm it yet. We\'re checking Flop\'s chain; it is never sent twice.',
    FEE_NOT_SENT: 'The fee money never reached the chain (its time window passed). Sign again to send it.',
    FEE_MISSING: 'Your spending key needs its fee money first. Sign to finish setting up.',
    NEEDS_FEES: 'Your spending key needs a little FLOP for network fees.',
    BUDGET_USED: 'Your spending limit is used up.',
    LIMITS: 'Your per-payment limit is below what this miner asks. Turn off spending and set it up again with a higher limit.',
    PAYMENT_UNRESOLVED: 'An earlier payment isn\'t settled on Flop\'s chain yet. Nothing new is bought until it is; we check every 30 seconds.',
    NETWORK_DOWN: 'Flop\'s network isn\'t answering.',
    STALE_HEAD: 'Flop\'s network looks behind, or this device\'s clock is off. Check that your clock is set automatically; we keep checking.',
    CHAIN_REFUSED: 'Flop\'s chain refused the payment, so nothing was spent.',
    locked: 'Enter your passphrase to finish.',
    REVOKE_FAILED: 'Turning off spending didn\'t go through.',
    TASK: 'Type or paste something first.',
  }[error.code];
  // For these the specific reason matters (e.g. "nothing was sent" vs "the chain refused").
  const withReason = new Set(['SESSION_FAILED', 'SESSION_UNCONFIRMED', 'REVOKE_FAILED', 'FEE_FAILED', 'CHAIN_REFUSED', 'NETWORK_DOWN']);
  if (m && withReason.has(error.code) && error.message && error.message !== m) return `${m} (${error.message})`;
  if (m) return m;
  // The agent screen's own codes surface here too: a refused Revoke, or a background agent check that
  // fails while the user is on another screen. They must not print as bare codes.
  const agentText = agentErrorText({ code: error.code });
  if (agentText && agentText !== 'Something went wrong.') return agentText;
  return error.message ?? `Something went wrong (${error.code}).`;
}

/** Plain-English text for the one-off notices the machine leaves (null when there is none). */
export function noticeText(code) {
  return {
    CHANNEL_NOT_SETTLED: 'The miner didn\'t settle the last payment. Its reserved FLOP comes back to your wallet once the payment\'s time is up: we ask the chain for the refund while this page is open, or the next time you open the app.',
    CHANNEL_REFUNDED: 'An unsettled payment\'s reserved FLOP went back to your wallet.',
    SWEEP_FAILED: 'The fee money left on your old spending key couldn\'t be sent back right now. We try again the next time you open the app.',
    BACKUP_RESTARTED: 'The page reloaded before your backup was finished, so we started over. The unfinished wallet was never used.',
    TAP_LIMIT: `One tap starts at most ${APP.maxBatchesPerTap} batches (each buys at most one payment channel), and this one reached that. Your other tasks are still waiting: run them again to go on.`,
  }[code] ?? null;
}

/**
 * The notice to show, or null. SWEEP_FAILED promises a retry "the next time you open the app", which
 * only happens while this device still holds a key to sweep: a sweep that fails after "Forget this
 * device" leaves the notice in the machine (SWEEP_RESULT keeps no owner check; a machine card fixes
 * that), so the screens drop it there (automated review, 7ed038f).
 */
export function noticeFor(ctx) {
  if (!noticeText(ctx?.notice)) return null;
  if (ctx.notice === 'SWEEP_FAILED' && !(ctx.wallet && (ctx.session || ctx.retiredKeys?.length))) return null;
  return ctx.notice;
}

/**
 * The miner the limit summary names: the one serving the batch, or the last batch, else the only one
 * listed. With several listed and no batch yet, none: any of them may answer.
 * @param {{ direct?: { miner?: string|null } }} ctx
 * @param {readonly import('./config.js').Miner[]} [miners]
 */
export function minerShown(ctx, miners = NETWORK.miners) {
  return miners.find((m) => m.id === ctx.direct?.miner) ?? (miners.length === 1 ? miners[0] : null);
}

/** The error a spend screen shows under its status panel, unless the panel already says it. */
const BANNER_SAYS = Object.freeze({ NEEDS_FEES: 'NEEDS_FEES', DONE_THIS_WEEK: 'BUDGET_USED', MINER_UNAVAILABLE: 'STALE_HEAD', CHAIN_PENDING: 'PAYMENT_UNRESOLVED' });
export function statusError(state, error) {
  return error && BANNER_SAYS[state] === error.code ? null : (error ?? null);
}

// ── One source per state for titles, status, steps and the primary action ─────────────────────
const ASK = 'Ask the AI';
/** The h1 of every state; FUNDED's screen adds the amount, the spending screens share one title. */
export const SCREEN_TITLES = Object.freeze({
  LANDING: WORDS.landingTitle,
  CREATE_WALLET: 'Make your wallet',
  BACKUP: 'Back up your wallet',
  RESTORE_WALLET: 'Restore your wallet',
  VERIFY_HUMAN: 'Get free FLOP',
  CLAIM_FAUCET: 'Asking Flop\'s faucet',
  FAUCET_REFUSED: 'The faucet said no',
  FAUCET_UNAVAILABLE: 'Flop\'s faucet can\'t be reached',
  WAIT_FOR_BALANCE: 'Waiting for your FLOP',
  FAUCET_UNCONFIRMED: 'Not confirmed yet',
  FUNDED: 'Your FLOP',
  GRANT_SESSION: 'Set your AI spending limit',
  AGENTS: 'Give an AI agent a limit',
  READY: ASK, OPENING: ASK, SPENDING: ASK, SETTLING: ASK, MINER_UNAVAILABLE: ASK, PAUSED: ASK, CHAIN_PENDING: ASK, NEEDS_FEES: ASK, DONE_THIS_WEEK: ASK,
});

/** The h1 a state's screen actually renders, and so the tab title. A network this build cannot claim on
 * says "Getting FLOP": "Get free FLOP" would promise what the panel below denies (testnet, where the
 * faucet is live but the chain is not readable; 25 Nov 2026). `SCREEN_TITLES` still holds the plain map
 * the tests check against `STATES`. */
export const screenTitle = (state) => (state === 'VERIFY_HUMAN' && !CAN_CLAIM ? 'Getting FLOP'
  : state === 'LANDING' ? WORDS.landingTitle : SCREEN_TITLES[state]);

const STEP = Object.freeze({
  CREATE_WALLET: 1, BACKUP: 1, RESTORE_WALLET: 1,
  VERIFY_HUMAN: 2, CLAIM_FAUCET: 2, FAUCET_REFUSED: 2, FAUCET_UNAVAILABLE: 2, WAIT_FOR_BALANCE: 2, FAUCET_UNCONFIRMED: 2, FUNDED: 2,
  GRANT_SESSION: 3,
});
/** The setup step a screen belongs to (1 wallet, 2 free FLOP, 3 spending limit), or null. @returns {1|2|3|null} */
export const stepOf = (state) => STEP[state] ?? null;

/**
 * The least balance that can set a new limit: the smallest limit (one batch's most), the session key's
 * fee money and the FLOP kept for the owner's own fees, the same sums machine.js checks on signing.
 */
export const SETUP_MIN_PLANCK = DIRECT.maxChannelPlanck + DIRECT.feeFloatPlanck + APP.feeReservePlanck;

const hhmm = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const balanceOf = (ctx) => (ctx.balance ? BigInt(ctx.balance.planck) : null);
const queuedCount = (ctx) => (ctx.tasks ?? []).filter((t) => t.status === 'queued').length;
/**
 * The measured devnet prices of a batch's channel, which the miner's capacity sets: 0.8907 FLOP for 15
 * minutes on ecamli (23 Nov), 0.00119 FLOP on lecca and 1.4339 FLOP on noeud (26 Nov); shown only there.
 */
const devnetBatchCost = () => (NETWORK.name === 'devnet' ? ' (on devnet about 0.001 to 1.4 FLOP, set by the miner)' : '');
/** How long one batch may run before the tasks still waiting start a new one (MAX_BATCH_SECONDS, 5.5 minutes). */
const batchMinutes = () => (MAX_BATCH_SECONDS / 60).toLocaleString('en', { maximumFractionDigits: 1 });

/**
 * When the current miner wait ends, from the wait's own tag (`wait-<ms>`, machine.js backoff), or null.
 * @returns {number|null}
 */
export function nextTryAt(ctx) {
  const tag = /^wait-(\d+)$/.exec(ctx?.spend?.wait ?? '');
  const n = ctx?.spend?.failures ?? 0;
  if (!tag || n < 1 || n > APP.backoffSeconds.length) return null;
  return Number(tag[1]) + APP.backoffSeconds[n - 1] * 1000;
}

/**
 * The status panel: what is happening now and what it means for your FLOP. Null on screens without one.
 * @returns {null | {tone: 'neutral'|'working'|'success'|'warning'|'danger', title: string, detail: string|null}}
 */
export function statusFor(ctx, now) {
  const balance = balanceOf(ctx);
  const tasks = ctx.tasks ?? [];
  const waiting = queuedCount(ctx);
  switch (ctx.state) {
    // One panel per view of the agent screen: what is happening, and what it means for your FLOP.
    case 'AGENTS': {
      const a = ctx.agents ?? {};
      const rows = a.rows ?? null;
      const live = (rows ?? []).filter((r) => r.status === 'active').length;
      switch (a.view) {
        case 'form':
          return { tone: 'neutral', title: 'A limit is a capped permission on Flop\'s chain.', detail: 'The agent can pay for AI answers within it and nothing else.' };
        case 'confirm':
          return { tone: 'neutral', title: 'Check what it can do before you sign.', detail: null };
        case 'signing':
          return { tone: 'working', title: 'Giving it a limit on Flop\'s chain', detail: 'Nothing is sent twice: if the chain does not answer, this screen checks before trying again.' };
        case 'result':
          return { tone: 'success', title: 'Its limit is on.', detail: rows == null ? null : 'Read from Flop\'s chain.' };
        default:
          return rows == null
            ? { tone: 'working', title: 'Reading your limits from Flop\'s chain…', detail: null }
            : { tone: 'neutral', title: rows.length ? `${plural(rows.length, 'limit')} on AI agents, ${live} of them live.` : 'No AI agent can spend from this wallet yet.', detail: null };
      }
    }
    case 'VERIFY_HUMAN':
      return balance == null
        ? { tone: 'neutral', title: 'Reading your balance from Flop\'s chain…', detail: null }
        : { tone: 'neutral', title: `Your balance: ${flop(balance)}`, detail: `Read from Flop's chain at ${hhmm(ctx.balance.at)}.` };
    // On these screens the panel adds to the screen's title instead of repeating it.
    case 'CLAIM_FAUCET':
      return { tone: 'working', title: 'Waiting for the faucet\'s answer', detail: 'We send this request once. If the answer gets lost, we check your balance instead of asking again.' };
    case 'FAUCET_REFUSED':
      return { tone: 'warning', title: faucetReason(ctx.faucet?.attempt).text, detail: null };
    case 'FAUCET_UNAVAILABLE':
      return IN_APP_CLAIM
        ? { tone: 'warning', title: 'Nothing was sent, so trying again is safe.', detail: null }
        : { tone: 'warning', title: 'Nothing was sent.', detail: 'Go back to get your FLOP through Flop\'s own faucet page.' };
    case 'WAIT_FOR_BALANCE':
      return { tone: 'working', title: 'Checking your balance on Flop\'s chain', detail: `For up to ${Math.round(APP.balanceWaitMs / 1000)} seconds. ${IN_APP_CLAIM ? 'Faucet grants can take a while to land.' : 'FLOP you send shows up once Flop\'s chain includes the transfer.'}` };
    case 'FAUCET_UNCONFIRMED':
      // Where the app sends no claim, what is awaited is the user's own transfer (or a grant an earlier claim left).
      return IN_APP_CLAIM
        ? { tone: 'warning', title: 'The grant may still arrive', detail: 'Faucet grants can queue for a while. We never ask for the same grant twice.' }
        : { tone: 'warning', title: 'No new FLOP yet', detail: 'A transfer can take a minute to land. If you sent FLOP, check that it went to the address on the "Get free FLOP" screen, then check again.' };
    case 'FUNDED':
      if (!CAN_SPEND) return { tone: 'success', title: 'The FLOP is in your wallet.', detail: `Read from Flop's ${NETWORK.label} chain${ctx.balance ? ` at ${hhmm(ctx.balance.at)}` : ''}. Nothing is spent: there is no miner here for this app to pay yet.` };
      if (ctx.session?.status === 'active' && !limitUsedUp(ctx.session)) return { tone: 'success', title: 'Your spending limit is already set.', detail: 'Go on to your spending limit and your tasks.' };
      if (balance != null && balance < SETUP_MIN_PLANCK) return { tone: 'warning', title: `A spending limit needs at least ${flop(SETUP_MIN_PLANCK)}.`, detail: 'Get a little more FLOP on Flop\'s faucet page, then reload this page.' };
      if (ctx.session?.status === 'active') return { tone: 'success', title: 'Enough for a new spending limit.', detail: 'Your current limit is used up: turn it off, then set a new one.' };
      return { tone: 'success', title: 'Enough to set a spending limit.', detail: null };
    case 'READY':
      if (ctx.revoking) return { tone: 'working', title: 'Turning off spending on Flop\'s chain…', detail: 'Tasks wait until this is done.' };
      if (!waiting) return { tone: 'neutral', title: 'Ask a question to start.', detail: `Asking pays an AI miner from your wallet. Each batch reserves up to ${flop(DIRECT.maxChannelPlanck)}${devnetBatchCost()}, and questions you add while it runs are answered in it for up to ${batchMinutes()} minutes; any still waiting then start a new batch.` };
      return { tone: 'neutral', title: `Ready. ${plural(waiting, 'task')} waiting.`, detail: `One tap runs ${waiting === 1 ? 'it' : 'them'}, paid to an AI miner from your wallet. Each batch reserves up to ${flop(DIRECT.maxChannelPlanck)}${devnetBatchCost()}; tasks still waiting after ${batchMinutes()} minutes start a new batch, all within your spending limit.` };
    case 'OPENING':
      return { tone: 'working', title: 'Finding a miner and opening the payment', detail: ctx.direct?.stopping ? 'Stopping: no task will be asked in this batch.' : `A batch reserves up to ${flop(DIRECT.maxChannelPlanck)} from your wallet, within your spending limit.` };
    case 'SPENDING': {
      // The queue emptied: the channel stays open so a follow-up rides it (a channel pays the miner its
      // whole escrow at settle, however many answers it carried).
      if (heldOpen(ctx, now)) return { tone: 'neutral', title: `This payment stays open until ${hhmm(ctx.direct.holdUntil)}`, detail: 'A task you add now is answered in this payment, which is already paid for. Then it settles on Flop\'s chain, or now with "Finish now".' };
      if (heldOpen(ctx)) return { tone: 'working', title: 'Closing this payment', detail: 'Its time is up, so it settles on Flop\'s chain next. A task you add now waits for your next tap.' };
      const running = tasks.find((t) => t.status === 'running');
      const more = waiting ? `${plural(waiting, 'more task')} waiting.` : 'No more tasks waiting.';
      return { tone: 'working', title: running ? `Answering "${running.title}"` : 'Answering your tasks', detail: ctx.direct?.stopping ? `Stopping after this answer. ${more}` : more };
    }
    case 'SETTLING':
      return { tone: 'working', title: 'Settling the payment on Flop\'s chain', detail: `The miner settles within about ${Math.ceil(DIRECT.settleAllowanceSeconds / 60)} minutes. Keep this page open.${ctx.direct?.stopping ? ' No new batch will open after this one.' : ''}` };
    case 'MINER_UNAVAILABLE': {
      const n = ctx.spend?.failures ?? 0;
      const which = n >= 1 ? ` (try ${n} of ${APP.backoffSeconds.length})` : '';
      const at = nextTryAt(ctx);
      const minutes = Math.round(APP.backoffSeconds[Math.min(Math.max(n, 1), APP.backoffSeconds.length) - 1] / 60);
      const next = at != null ? `Next try at ${hhmm(at)}${which}.` : `Next try in about ${plural(minutes, 'minute')}${which}.`;
      if (ctx.error?.code === 'STALE_HEAD') return { tone: 'warning', title: 'Nothing was paid: Flop\'s network looks behind', detail: `This device's clock may be off, or Flop's chain is catching up. Check that your clock is set automatically. ${next}` };
      return { tone: 'warning', title: 'No AI miner can take a payment right now', detail: `Nothing was paid. ${next}` };
    }
    case 'PAUSED':
      return { tone: 'warning', title: 'Paused', detail: `Nothing new is bought until Flop's network and an AI miner answer again. We check every ${Math.round(APP.healthRetryMs / 1000)} seconds.` };
    case 'CHAIN_PENDING':
      return { tone: 'working', title: 'Checking an earlier payment first', detail: 'An earlier payment isn\'t settled on Flop\'s chain yet, so nothing new is bought until it is. We check every 30 seconds.' };
    case 'NEEDS_FEES':
      return { tone: 'warning', title: 'Your spending key needs fee money', detail: `Each payment's network fee comes from a little FLOP your spending key holds. Send it ${flop(DIRECT.feeFloatPlanck)} from your wallet to go on.` };
    case 'DONE_THIS_WEEK':
      if (ctx.revoking) return { tone: 'working', title: 'Turning off spending on Flop\'s chain…', detail: 'Then you can set a new spending limit.' };
      return {
        tone: 'neutral',
        title: 'Your spending limit is used up',
        detail: balance != null && balance >= SETUP_MIN_PLANCK
          ? 'More FLOP in your wallet doesn\'t raise a limit that is already set. Turn this limit off, then set a new one.'
          : `More FLOP in your wallet doesn't raise a limit that is already set. A new limit needs at least ${flop(SETUP_MIN_PLANCK)}${balance != null ? `; you have ${flop(balance)}` : ''}. Get more FLOP first.`,
      };
    default:
      return null;
  }
}

/**
 * The earliest answered task, which carries the first-answer note (testnet only), or null. A pure pick over the
 * tasks the app keeps: it stays under the same answer across reloads, but storage keeps only the newest answers
 * (src/storage.js), so after that many it moves to the oldest one kept. A note, not a record: nothing depends on it.
 * @param {ReadonlyArray<{id: string, status: string, doneAt?: number|null, createdAt: number}>} tasks
 * @returns {string|null}
 */
export function firstAnswerId(tasks) {
  let first = null;
  for (const t of tasks) {
    if (t.status !== 'done') continue;
    const at = t.doneAt ?? t.createdAt;
    if (first === null || at < first.at) first = { id: t.id, at };
  }
  return first?.id ?? null;
}

/** A task's chip. @param {'queued'|'running'|'done'|'failed'|'unknown'} status */
export function taskBadge(status) {
  return {
    queued: { label: 'Waiting', tone: 'neutral' },
    running: { label: 'Answering', tone: 'working' },
    done: { label: 'Answered', tone: 'success' },
    failed: { label: 'Not charged', tone: 'warning' },
    unknown: { label: 'Outcome unknown', tone: 'warning' },
  }[status] ?? { label: status, tone: 'neutral' };
}

/**
 * A faucet refusal as a plain sentence, with the HTTP status, reason code and (when replaced) the
 * faucet's own words kept for a folded "Technical details". Devnet's faucet answers a wallet it funded
 * in the last 24 hours with HTTP 429, reason `address_cooldown` and "Address funded recently; retry in
 * 1439 min" (test/fixtures/faucet/); any other 429 only says to wait. Other refusals keep the faucet's
 * own sentence, since we have no capture to word them from.
 * @param {null|{reason?: string, error?: string, httpStatus?: number}} attempt
 */
export function faucetReason(attempt) {
  // The SDK's own prefix: "Faucet request failed: HTTP 429 - …".
  const words = String(attempt?.error ?? '').replace(/^Faucet request failed: HTTP \d+ - /, '').trim();
  const sentence = words ? `${words[0].toUpperCase()}${words.slice(1)}${/[.?!]$/.test(words) ? '' : '.'}` : 'The faucet gave no reason.';
  const plain = attempt?.httpStatus !== 429 ? null
    : attempt.reason === 'address_cooldown' ? 'Flop\'s faucet already gave this wallet FLOP recently.'
      : 'Flop\'s faucet says to wait before asking again.';
  const codes = [attempt?.httpStatus ? `HTTP ${attempt.httpStatus}` : null, attempt?.reason ? `reason code ${attempt.reason}` : null].filter(Boolean);
  const details = codes.length ? `${codes.join(', ')}${plain && words ? `: "${words}"` : ''}` : null;
  return { text: plain ?? sentence, details };
}

/** A batch holding its channel open for a follow-up: nothing running, the hold set and, given `now`, not yet over. */
const heldOpen = (ctx, now = null) => ctx.state === 'SPENDING' && ctx.direct?.holdUntil != null && !(ctx.tasks ?? []).some((t) => t.status === 'running')
  && (now == null || now < ctx.direct.holdUntil);

/**
 * What the question box's button does: "Ask" adds the task and starts the batch when nothing is waiting in
 * READY; "Ask now" while a batch holds its channel open; otherwise it only adds to the list.
 * @returns {{label: string, event: 'ASK'|'ADD_TASK'}}
 */
export function composerMode(ctx, now) {
  const tasks = ctx.tasks ?? [];
  if (ctx.state === 'READY' && !ctx.revoking && !tasks.some((t) => t.status === 'queued' || t.status === 'running')) return { label: 'Ask', event: 'ASK' };
  if (heldOpen(ctx, now)) return { label: 'Ask now', event: 'ADD_TASK' };
  return { label: 'Add to the list', event: 'ADD_TASK' };
}

/**
 * The answers a screen reader should hear about: each new one once, never those already there when the page
 * loaded (`seen` null on the first render).
 * @param {{tasks?: any[]}} ctx @param {Set<string>|null} seen
 * @returns {{say: string[], seen: Set<string>}}
 */
export function answersToAnnounce(ctx, seen) {
  const done = (ctx.tasks ?? []).filter((t) => t.status === 'done');
  if (!seen) return { say: [], seen: new Set(done.map((t) => t.id)) };
  const fresh = done.filter((t) => !seen.has(t.id));
  return { say: fresh.map((t) => `Answer ready: ${t.title}`), seen: new Set([...seen, ...fresh.map((t) => t.id)]) };
}

/** The passphrase fields that SET a passphrase; every other one unlocks the wallet with the saved one. */
const NEW_SECRETS = new Set(['pass1', 'pass2', 'restore-new1', 'restore-new2']);
/** What a password manager should do with a passphrase field: offer a new one, or fill the saved one. */
export const secretAutocomplete = (id) => (NEW_SECRETS.has(id) ? 'new-password' : 'current-password');

/** Whether this screen offers "Turn off spending" (the machine's REVOKABLE, and nothing in flight). */
const revokeOffered = (ctx) => REVOKABLE_HERE.has(ctx.state) && ctx.session?.status === 'active' && !ctx.revoking && !feeUnconfirmed(ctx.session);
const quickGrantOpen = (ctx, now) => ctx.faucet?.attempt?.status !== 'pending' && (ctx.faucet?.nextClaimAt == null || now >= ctx.faucet.nextClaimAt);
/** Too little left of an active limit for one more batch, as last read from the chain. */
const limitUsedUp = (s) => s?.status === 'active' && s.spentPlanck != null && BigInt(s.capPlanck) - BigInt(s.spentPlanck) < DIRECT.maxChannelPlanck;

/**
 * "Stop" in the words of the moment, or null where it would do nothing. The machine takes the same
 * STOP event in all four states (SPEC: OPENING ends the batch before any purchase, SETTLING opens no
 * batch by itself afterwards). While settling a batch opens by itself after a batch that hit its time
 * limit (`continue`), after a miner refusal (`after` MINER_UNAVAILABLE, whose wait opens one) or before
 * the next miner is tried (`after` NEXT_MINER); once pressed (`stopping`) the button stays, disabled, and
 * says what will happen.
 * @returns {{label: string, disabled: boolean}|null}
 */
export function stopControl(ctx) {
  const stopping = Boolean(ctx.direct?.stopping);
  const label = {
    OPENING: stopping ? 'Stopping: no task will be asked' : 'Stop this batch',
    SPENDING: heldOpen(ctx) ? 'Finish now' : stopping ? 'Stopping after this answer…' : 'Stop after this answer',
    SETTLING: stopping ? 'No new batch after this one' : 'Don\'t start another batch',
    MINER_UNAVAILABLE: 'Stop waiting',
  }[ctx.state];
  if (!label) return null;
  if (ctx.state === 'SETTLING') {
    const waiting = ctx.tasks.some((t) => t.status === 'queued');
    const opensNext = ctx.direct?.continue || ctx.direct?.after === 'MINER_UNAVAILABLE' || ctx.direct?.after === 'NEXT_MINER';
    if (!(waiting && (stopping || opensNext))) return null;
  }
  return { label, disabled: stopping && ctx.state !== 'MINER_UNAVAILABLE' };
}

/**
 * The id of the screen's one primary control, chosen by what can work from here: never a button that
 * leads into a loop or a dead end. Null on waiting screens.
 * @param {{revokeOpen?: boolean, wordsShown?: boolean, agentRevoke?: string|null, agentFee?: string|null}} view
 * @param {number} now
 * @returns {string|null}
 */
export function primaryAction(ctx, view, now) {
  if (view?.revokeOpen && revokeOffered(ctx)) return 'revoke';
  const balance = balanceOf(ctx);
  const enough = balance != null && balance >= SETUP_MIN_PLANCK;
  switch (ctx.state) {
    case 'LANDING': return 'start';
    case 'CREATE_WALLET': return 'create';
    case 'BACKUP':
      if (view?.wordsShown === false) return 'start-over';
      if (!ctx.backup?.downloaded) return 'download';
      return ctx.backup.checkOk ? 'backup-done' : 'check';
    case 'RESTORE_WALLET': return 'restore';
    case 'VERIFY_HUMAN': {
      // "Continue" only where it leads somewhere that works: an active limit with room left, or enough for
      // a new one (a used-up limit only loops back to "limit used up"), and only where a miner can be paid.
      // This is the screen's own condition (`usable && CAN_SPEND && (ready || enough)`), so the id marked is
      // always the panel that is actually rendered.
      if (CAN_SPEND && balance != null && balance >= APP.minUsablePlanck && ((ctx.session?.status === 'active' && !limitUsedUp(ctx.session)) || enough)) return 'use-my-flop';
      // A network this build cannot claim on (testnet until 26 Nov 2026): no grant can be sent from here, and
      // when Flop has published a faucet with a page of its own, that page is the one useful step — so the
      // link the read-only panel renders is marked and nothing else is.
      if (!CAN_CLAIM) return NETWORK.faucet ? 'faucet-link' : null;
      // A faucet that refuses this page (testnet, 26 Nov 2026): its own page is where the FLOP comes from.
      if (!IN_APP_CLAIM) return 'faucet-link';
      if (quickGrantOpen(ctx, now)) return 'quick-grant';
      // The quick grant is used for today. Flop's own page helps only where it offers a grant this app
      // cannot ask for (devnet's verified grant); testnet's page offers the same 10 FLOP lane, already used.
      return NETWORK.quickGrant.verified ? 'faucet-link' : null;
    }
    case 'FAUCET_REFUSED': return 'back';
    case 'FAUCET_UNAVAILABLE': return IN_APP_CLAIM ? 'retry' : 'back';
    case 'FAUCET_UNCONFIRMED': return 'check-again';
    case 'AGENTS': {
      // A card's own panel, once open, is that screen's main action (as the turn-off panel is).
      if (view?.agentRevoke) return 'agent-revoke-go';
      if (view?.agentFee) return 'agent-fee-go';
      switch (ctx.agents?.view) {
        case 'form': return 'agent-continue';
        case 'confirm': return 'agent-sign';
        case 'result': return 'agent-done';
        case 'signing': return null; // nothing to press while it signs
        default: return 'agent-new';
      }
    }
    // With no miner to pay, a spending limit leads nowhere: the screen offers only the way back.
    case 'FUNDED': return CAN_SPEND ? 'set-up' : 'back';
    case 'GRANT_SESSION': {
      const s = ctx.session;
      if (s?.status === 'active') return s.fee?.status === 'done' && limitUsedUp(s) && revokeOffered(ctx) ? 'revoke-open' : 'sign';
      if (s?.status === 'submitted' || s?.status === 'unknown') return 'sign';
      // Where this build cannot claim, the low-balance screen below shows the reason and no way to act on
      // it (faucetHelp() is not rendered), so it has no main action to mark.
      if (balance != null && !enough && !CAN_CLAIM) return null;
      return balance != null && !enough ? 'faucet-link' : 'sign';
    }
    case 'READY':
      return !ctx.revoking && queuedCount(ctx) > 0 && !(ctx.tasks ?? []).some((t) => t.status === 'running') ? 'use-flop' : 'add-task';
    case 'SPENDING': return heldOpen(ctx, now) ? 'add-task' : null;
    case 'NEEDS_FEES': return 'top-up';
    // While a turn-off runs there is nothing to press: its result decides the next screen.
    case 'DONE_THIS_WEEK': return ctx.revoking ? null : enough && revokeOffered(ctx) ? 'revoke-open' : 'get-more';
    default: return null;
  }
}

/** Revoke waits while the fee transfer to the session key is unconfirmed (the machine refuses it). */
/** Fee money being prepared, sent or unconfirmed: no Revoke meanwhile (src/machine.js feeInFlight). */
const feeUnconfirmed = (session) => ['preparing', 'sent', 'unknown'].includes(session?.fee?.status);

/** While a batch is under way: no new tap, no task removal. */
const BATCH = new Set(['OPENING', 'SPENDING', 'SETTLING']);

/**
 * "Yes, forget it" acts now, or asks to Stop first: during a batch the spend journal may be writing a
 * purchase, and wiping it would lose the record its refund needs (review of a28c8d9, 24 Nov). A frozen
 * app (the browser refused to save) keeps it: then it is the only way out.
 * @param {string|undefined} state @param {boolean} stopped
 */
export const forgetNow = (state, stopped) => stopped || !BATCH.has(state ?? '');
/**
 * One-shot view bits that never outlive the screen they were set on (called when the state changes).
 * @param {{ localError: any, copied: boolean, listOnStats: boolean|null, drafts: Record<string, string>, reveal?: Record<string, boolean>, confirmForget: boolean, forgetJournal: any }} view
 */
export function leaveScreen(view, sameScreen = false) {
  view.localError = null;
  view.copied = false;
  view.listOnStats = null;
  // Typed passphrases and recovery words never outlive the screen they were typed on. On the same screen
  // (a state change under one title, e.g. PAUSED → READY) a field still showing keeps what is being typed;
  // render() drops a draft the moment its field is gone.
  if (!sameScreen) for (const id of Object.keys(view.drafts)) if (id !== 'task-input') delete view.drafts[id];
  // A passphrase shown with "Show" goes back to dots with it.
  if (!sameScreen) view.reveal = {};
  // The Forget box read the payment summary when it opened; a batch starting or ending can change it, so
  // it closes and a new click reads it again (review of e6330ca, 24 Nov).
  view.confirmForget = false;
  view.forgetJournal = null;
}
/** Resting states where "Revoke" is offered (the machine's REVOKABLE). */
const REVOKABLE_HERE = new Set(['READY', 'GRANT_SESSION', 'PAUSED', 'DONE_THIS_WEEK', 'NEEDS_FEES', 'CHAIN_PENDING']);

/** The visible label of the task box, per kind of task. */
const TASK_LABEL = Object.freeze({ ask: 'Your question', explain_token: 'Token name or ticker', summarise: 'Text to summarise' });

/**
 * The app's address for a network (the app lives at /app; / is the site's home page, which forwards an
 * old `/?network=…` link here). The default network has no parameter.
 */
const networkHref = (name) => (name === DEFAULT_NETWORK ? 'app' : `app?network=${encodeURIComponent(name)}`);
/** The stats page for this page's network. */
const statsHref = NETWORK.name === DEFAULT_NETWORK ? 'stats.html' : `stats.html?network=${encodeURIComponent(NETWORK.name)}`;

/**
 * @param {HTMLElement} root
 * @param {{ dispatch: (e: any) => Promise<void>, unlockFor: (pair: any) => void, now: () => number,
 *   journalSummary?: () => Promise<null|{unresolved: number, openChannels: number, debitedPlanck: string}> }} app
 */
export function mount(root, app) {
  /** Memory-only view state. */
  const view = {
    mnemonic: null,
    drafts: /** @type {Record<string, string>} */ ({}),
    /** Passphrase fields the user chose to show (never saved; cleared with the passphrase). */
    reveal: /** @type {Record<string, boolean>} */ ({}),
    localError: null,
    busy: /** @type {string[]} */ ([]),
    warning: null,
    fatal: null,
    /** Why the banner is up: 'runtime' (this build cannot read the chain) or 'storage' (the browser refused
     * to save). Screens that report on the chain must not confuse the two (review of 8a50c64). */
    /** @type {null|'runtime'|'storage'} */
    fatalKind: null,
    /** The app runs nothing more (the browser refused to save): the screen is frozen, only the footer works. */
    stopped: false,
    confirmForget: false,
    /** @type {null|{unresolved: number, openChannels: number}} */ forgetJournal: null,
    /** @type {boolean|null} */ listOnStats: null,
    revokeOpen: false,
    restoreTab: 'file',
    restoreFile: null,
    copied: false,
    taskKind: 'ask',
    /** The screen's title changed: move focus to the new h1 unless the focused control survived. */
    screenChanged: false,
    /** An id to focus after the next redraw (a panel opened or closed). */
    focusNext: /** @type {string|null} */ (null),
    /** What the live regions said last, so a redraw never repeats it. */
    announced: '',
    announcedWarning: '',
    announcedNotice: '',
    /** The answers already announced (null until the first render). */
    answersSeen: /** @type {Set<string>|null} */ (null),
    alerted: '',
  };
  let ctx = null;

  const draft = (id) => view.drafts[id] ?? '';
  // A passphrase field lets a password manager fill and save it, and can be shown while typing.
  const input = (id, props = {}) => {
    const secret = props.type === 'password';
    return h(props.multiline ? 'textarea' : 'input', {
      id, value: draft(id), autocomplete: 'off', spellcheck: 'false', ...props, multiline: null,
      // Shown as text, a phone would capitalise or correct it, and the wallet would be locked with that.
      ...(secret ? { type: view.reveal[id] ? 'text' : 'password', autocomplete: secretAutocomplete(id), autocapitalize: 'none', autocorrect: 'off', 'data-secret': 'true' } : {}),
      oninput: (e) => { view.drafts[id] = e.target.value; },
    });
  };
  /** A labelled field; its hint is tied to the control (aria-describedby) when the control has an id. */
  const field = (label, control, hint) => {
    const hintId = hint && control?.id ? `${control.id}-hint` : null;
    if (hintId) control.setAttribute('aria-describedby', hintId);
    const labelled = h('label', { class: 'field' }, h('span', {}, label), control, hint ? h('small', { class: 'hint', id: hintId }, hint) : null);
    if (control?.getAttribute?.('data-secret') !== 'true') return labelled;
    const id = control.id;
    const shown = Boolean(view.reveal[id]);
    // A hidden name for the saved entry, so a password manager keeps each network's wallet apart.
    return h('div', { class: 'secret-field' },
      h('input', { type: 'text', autocomplete: 'username', value: `Try Flop ${NETWORK.label} wallet`, hidden: true, readonly: true, tabindex: '-1', 'aria-hidden': 'true' }),
      labelled,
      button([shown ? 'Hide' : 'Show', h('span', { class: 'sr-only' }, ` ${label.toLowerCase()}`)], () => { view.reveal[id] = !shown; render(ctx); },
        { class: 'text', id: `${id}-show`, 'aria-pressed': String(shown), 'aria-controls': id }));
  };
  const button = (text, onclick, props = {}) => h('button', { type: 'button', onclick, ...props }, text);
  // Errors are read out by the page's own alert region (render), not by a box rebuilt on every redraw.
  const errorBox = (err) => (err ? h('p', { class: 'error' }, explain(err)) : null);
  /** The screen's one h1; focus lands here after a screen change. */
  const title = (text, props = {}) => h('h1', { tabindex: '-1', id: 'screen-title', ...props }, text);
  /**
   * One choice among a few, as buttons that say whether they are pressed.
   * @param {string} label @param {Array<[string, string, string]>} options [value, text, id]
   */
  const segmented = (label, options, selected, onPick) => h('div', { class: 'segmented', role: 'group', 'aria-label': label },
    options.map(([value, text, id]) => button(text, () => onPick(value), { id, 'aria-pressed': String(value === selected) })));
  /** The id of this screen's one primary control (primaryAction), for the class below. */
  const primaryId = () => primaryAction(ctx, {
    revokeOpen: view.revokeOpen, wordsShown: Boolean(view.mnemonic),
    agentRevoke: view.agentRevoke, agentFee: view.agentFee,
  }, app.now());
  /** id plus class for a control: "primary" when it is the screen's primary action. */
  const as = (id, extra = '') => ({ id, class: [primaryId() === id ? 'primary' : '', extra].filter(Boolean).join(' ') || null });
  /** The address with a Copy button. */
  const addressRow = () => h('div', { class: 'address-row' }, h('code', { id: 'address' }, ctx.wallet.address),
    button(view.copied ? 'Copied' : 'Copy', async () => {
      try { await navigator.clipboard?.writeText(ctx.wallet.address); view.copied = true; } catch { view.copied = false; }
      render(ctx);
    }, { id: 'copy-address' }));
  /** A link to Flop's own faucet page, in a new tab. */
  const faucetLink = () => h('a', {
    href: `${NETWORK.faucet}/`, target: '_blank', rel: 'noopener noreferrer', ...as('faucet-link', 'button'),
    // Remembers the balance before the trip (src/machine.js FAUCET_PAGE_OPENED); the link opens either way.
    onclick: () => { app.dispatch({ type: 'FAUCET_PAGE_OPENED' }); },
    onauxclick: () => { app.dispatch({ type: 'FAUCET_PAGE_OPENED' }); },
  },
    'Open Flop\'s faucet ↗', h('span', { class: 'sr-only' }, ' (opens a new tab)'));
  /** Where FLOP comes from when this screen has no way back to "Get free FLOP" (owner item 1). It promises
   * that reloading shows the grant, so it is only offered where this build can claim AND read a balance:
   * with no faucet that address would be `${''}/`, this app's own page, and on a network this build cannot
   * read (testnet, 25 Nov 2026) the reload would show nothing. */
  const faucetHelp = () => (!CAN_CLAIM ? null : h('section', { class: 'panel' },
    h('h2', {}, 'Get more FLOP'),
    h('p', {}, IN_APP_CLAIM
      ? 'Request a grant for this address on Flop\'s faucet page, then reload this page: it reads your balance again.'
      : 'Claim FLOP on Flop\'s faucet page with a browser wallet extension, send it to this address, then reload this page: it reads your balance again.'),
    addressRow(),
    h('div', { class: 'actions' }, faucetLink())));
  /** The other open networks this browser holds a wallet for (read-only; nothing is loaded or set aside). */
  const otherWallets = () => {
    /** @type {Pick<Storage, 'getItem'>} */
    let storage = { getItem: () => null };
    try { storage = globalThis.localStorage ?? storage; } catch { /* storage blocked: none to offer */ }
    return Object.values(NETWORKS).filter((n) => n.name !== NETWORK.name && n.status === 'live' && hasSavedWallet(storage, n.name));
  };
  /** Where this app can pay a miner meanwhile (devnet on 27 Nov 2026): the first other open network it can read
   * and pay on. Not "the default network": that is testnet itself since 27 Nov, and a link to this very page
   * would lead nowhere. Null when there is none. */
  const tryElsewhere = () => {
    const other = Object.values(NETWORKS).find((n) => n.name !== NETWORK.name && n.status === 'live' && n.readable && n.miners.length > 0);
    return other ? ['You can also ', h('a', { href: networkHref(other.name), id: 'switch-network' }, `try it on ${other.label}`), ` meanwhile; this ${NETWORK.label} wallet stays saved here.`] : null;
  };
  /** A network with no miner this app can pay (testnet, 26 Nov 2026): the FLOP stays in the wallet, and where
   * to look meanwhile. Rendered only where CAN_SPEND is false. */
  const noMinerPanel = () => h('section', { class: 'panel' },
    h('h2', {}, `Nothing to spend on ${NETWORK.label} yet`),
    h('p', {}, `Flop has published no AI miner on ${NETWORK.label} that this app can pay, so your FLOP stays in your wallet. Spending opens when one is listed and this app is updated.`),
    h('p', {},
      NETWORK.explorer ? ['Follow the chain on ', h('a', { href: `${NETWORK.explorer}/`, id: 'explorer', target: '_blank', rel: 'noopener noreferrer' }, `Flop's ${NETWORK.label} explorer ↗`), '. '] : null,
      tryElsewhere()));
  /** What is happening now, in one panel (statusFor). */
  const statusPanel = (status) => (status ? h('section', { class: 'status', 'data-tone': status.tone },
    h('p', { class: status.tone === 'working' ? 'title spinner' : 'title', id: 'banner' }, status.title),
    status.detail ? h('p', {}, status.detail) : null) : null);
  /** The three setup steps, the current one marked. @param {number} step */
  const stepTrack = (step) => h('ol', { class: 'track', 'aria-label': 'Setup steps' }, ['Wallet', 'Free FLOP', 'Spending limit'].map((name, i) => {
    const n = i + 1;
    return h('li', { class: n < step ? 'done' : n === step ? 'current' : 'todo', 'aria-current': n === step ? 'step' : null },
      name, n < step ? h('span', { class: 'sr-only' }, ' (done)') : null);
  }));
  const busy = (type) => view.busy.includes(type);
  const clearSecrets = (...ids) => { for (const id of ids) { delete view.drafts[id]; delete view.reveal[id]; } };

  /** A user action starts afresh: an error it causes is read out even if the last one said the same. */
  function freshAlert() {
    view.alerted = '';
    const region = document.getElementById('announce-alert');
    if (region) region.textContent = '';
  }

  async function act(fn) {
    view.localError = null;
    freshAlert();
    try {
      await fn();
    } catch (e) {
      view.localError = e instanceof WalletError ? { code: e.code, message: e.message } : { code: 'ERROR', message: e instanceof Error ? e.message : String(e) };
      render(ctx);
    }
  }

  function passphrasePair(id1, id2) {
    const p = draft(id1);
    const reason = validatePassphrase(p);
    if (reason) throw new WalletError(/** @type {any} */ (reason), reason === 'TOO_SHORT' ? 'Use a passphrase of at least 12 characters.' : 'That passphrase is too simple.');
    if (id2 && p !== draft(id2)) throw new WalletError(/** @type {any} */ ('MISMATCH'), 'The two passphrases are different.');
    return p;
  }

  // ── Screens ─────────────────────────────────────────────────────────────────────────────
  const screens = {
    LANDING: () => [
      title(screenTitle('LANDING'), { class: 'display' }),
      // On the faucet-page route no "every 24 hours": a repeat grant needs the last one spent on AI, and the
      // browser wallet only passes its FLOP on (the launch copy's rule).
      // The lead is the app's promise, so it follows what this build can actually do here (reviews of
      // 46da77a and of the 24 Nov merge). Four truths: a network to claim and spend on (devnet), one to
      // claim on with no miner to spend on yet (testnet, 26 Nov 2026), one whose faucet is live but whose
      // chain this build cannot read (testnet, 25 Nov), and one with no faucet at all.
      !NETWORK.faucet
        ? h('p', { class: 'lead', id: 'lead' }, `Flop has opened its ${NETWORK.label}, but there is no faucet to get test FLOP from and no AI miner to spend it on yet. This app can make you a wallet on ${NETWORK.label} and keeps it in this browser; spending here starts once Flop publishes them and this app is updated to read ${NETWORK.label}'s chain.`)
        : !CAN_CLAIM
          ? h('p', { class: 'lead', id: 'lead' }, `Flop's ${NETWORK.label} faucet is live: its own page requests 10 test FLOP per wallet per 24 hours, signed with a browser wallet extension. This build of the app cannot read ${NETWORK.label}'s chain yet, so it cannot claim the FLOP for you or show your balance, and spending opens once Flop publishes a ${NETWORK.label} miner and this app can read the chain.`)
          : !CAN_SPEND
            ? h('p', { class: 'lead', id: 'lead' }, `Get free test FLOP on Flop's ${NETWORK.label}: this app ${!IN_APP_CLAIM ? 'shows you how to claim it on Flop\'s own faucet page and send it to your wallet here' : SIGNED_CLAIM ? 'claims it for you, signed by your own wallet' : 'asks Flop\'s faucet for it for you'}${IN_APP_CLAIM ? ', at most once every 24 hours' : ''}, then shows your balance from the chain. Spending here opens once Flop publishes a ${NETWORK.label} AI miner this app can pay. Your wallet is made and kept in this browser.`)
            : h('p', { class: 'lead', id: 'lead' }, WORDS.pitch
              // Testnet: what is in it for the reader, in Flop's own rule, then what happens here.
              ? `${WORDS.pitch} Here you make a wallet, get free test FLOP and ask, with every answer paid from your own wallet. Your keys stay in this browser.`
              : `Get free ${WORDS.flopName} and spend it on real AI answers, paid from your own wallet, without giving anyone your keys. Your wallet is made and kept in this browser.`),
      h('p', { class: 'honest' }, WORDS.honest),
      // A wallet this browser holds on another network (a devnet wallet made before testnet became the default on
      // 27 Nov 2026): without this, the plain address showed only "Make a wallet" and the old one looked gone.
      otherWallets().map((n) => h('p', { class: 'notice', id: `wallet-on-${n.name}` }, `This browser also holds your ${n.label} wallet. `,
        h('a', { href: networkHref(n.name), id: `open-${n.name}-wallet` }, `Open your ${n.label} wallet`))),
      h('div', { class: 'actions' },
        button('Make a wallet', () => app.dispatch({ type: 'START' }), as('start')),
        button('Restore from a backup', () => app.dispatch({ type: 'HAVE_BACKUP' }), as('have-backup'))),
      h('p', { class: 'muted', id: 'network' }, ...networkLine()),
      h('h2', {}, 'How it works'),
      // The steps follow what this network actually offers: the promise below the headline would otherwise
      // be made again here — `drive.mjs` reads the whole testnet landing for it, not only the lead.
      h('ol', { class: 'how' },
        h('li', {}, h('strong', {}, 'Make a wallet in this browser. '), 'You write down 12 recovery words and keep an encrypted backup file.'),
        CAN_CLAIM
          ? h('li', {}, h('strong', {}, !IN_APP_CLAIM ? 'Get free test FLOP. ' : 'Get free FLOP '), !IN_APP_CLAIM
            // No amount for this route: Flop's page offers its own lanes (its /limits, 30 Nov 2026: anonymous 25
            // FLOP, agent 1 then 10), and we have never watched a browser wallet claim there (browserClaim false
            // hides what it shows). A number here would be a guess shown as a promise.
            ? 'Flop\'s faucet gives test FLOP. For now you get it on Flop\'s own page with a browser wallet extension and send it here.'
            : SIGNED_CLAIM
              // Its agent lane pays 1 FLOP first and 10 once that grant has paid a miner for inference
              // (faucet /limits `agent.grantFlop` 1, `refillFlop` 10, `rolloverRequiresSpend` true, read 30 Nov).
              ? 'from Flop\'s own faucet: 1 test FLOP on the first claim, 10 once that first one has paid a miner for AI. Your wallet signs the request when you enter your passphrase.'
              : 'from Flop\'s own faucet.')
          : NETWORK.faucet
            ? h('li', {}, h('strong', {}, `Claim test FLOP at Flop's faucet. `), `Its ${NETWORK.label} page requests 10 test FLOP per wallet per 24 hours, signed with a browser wallet extension; this build cannot read ${NETWORK.label}'s chain yet, so it will not claim for you.`)
            : h('li', {}, h('strong', {}, 'Wait for a faucet. '), `Flop has not published a ${NETWORK.label} one yet: the wallet you make here is ready for it, and nothing on this page spends.`),
        CAN_SPEND
          ? h('li', {}, h('strong', {}, 'Set a spending limit, then ask. '), 'Each batch of tasks pays an AI miner from your wallet, and Flop\'s chain refuses anything above your limit.')
          : h('li', {}, h('strong', {}, 'Spend it when a miner opens. '), `Flop has published no AI miner on ${NETWORK.label} that this app can pay yet; once one is listed${NETWORK.readable ? '' : ' and this app can read the chain'}, a batch of tasks pays it from your wallet and Flop's chain refuses anything above your limit.`)),
      h('h2', {}, 'What stays with you'),
      h('ul', { class: 'facts' },
        h('li', {}, 'Your keys are made and kept in this browser. This app\'s server never receives them.'),
        h('li', {}, 'Payments are capped on Flop\'s chain: the app can\'t spend more than the limit you set.'),
        h('li', {}, 'You can turn spending off whenever no batch is running.')),
    ],

    CREATE_WALLET: () => [
      title(SCREEN_TITLES.CREATE_WALLET),
      noticeLine(),
      h('p', {}, 'Your wallet is created in this browser. Choose a passphrase: it locks your backup file and this device\'s copy. We never see it and can\'t reset it, so keep it somewhere safe.'),
      field('Passphrase', input('pass1', { type: 'password' }), 'At least 12 characters. A few unrelated words work well.'),
      field('Type it again', input('pass2', { type: 'password' })),
      errorBox(view.localError),
      h('div', { class: 'actions' },
        button('Create my wallet', () => act(async () => {
          const pass = passphrasePair('pass1', 'pass2');
          const mnemonic = newMnemonic();
          const keystore = encryptBackup(mnemonic, pass);
          view.mnemonic = mnemonic;
          clearSecrets('pass1', 'pass2');
          await app.dispatch({ type: 'WALLET_CREATED', address: keystore.address, keystore, checkPositions: pickCheckWords() });
        }), as('create')),
        button('Back', () => app.dispatch({ type: 'BACK' }), { class: 'text', id: 'create-back' })),
    ],

    BACKUP: () => {
      const b = ctx.backup;
      if (!view.mnemonic) {
        return [
          title(SCREEN_TITLES.BACKUP),
          statusPanel({ tone: 'warning', title: 'The recovery words are no longer on screen.', detail: 'They are never saved, so this unfinished wallet can\'t be backed up. Start again to make a new one; nothing was ever sent to it.' }),
          h('div', { class: 'actions' }, button('Start again', () => app.dispatch({ type: 'START_OVER' }), as('start-over'))),
        ];
      }
      const words = view.mnemonic.split(' ');
      const done = (yes) => (yes ? [' ', h('span', { class: 'chip', 'data-tone': 'success' }, 'Done')] : null);
      const why = !b.downloaded && !b.checkOk ? 'Continue opens once the backup file is downloaded and the 3 words match.'
        : !b.downloaded ? 'Continue opens once the backup file is downloaded.' : !b.checkOk ? 'Continue opens once the 3 words match.' : null;
      return [
        title(SCREEN_TITLES.BACKUP),
        h('p', {}, `${WORDS.backupIntro} If you lose this browser and your backup, nobody can recover it, not even us.`),
        h('h2', {}, '1. Write down these 12 words, in order'),
        h('ol', { class: 'words', id: 'words' }, words.map((w) => h('li', {}, w))),
        h('p', { class: 'notice', 'data-tone': 'warning' }, h('strong', {}, 'Anyone with these words controls the wallet. '), BACKUP_WARNING),
        h('h2', {}, '2. Download the encrypted backup file', done(b.downloaded)),
        h('p', { class: 'muted' }, 'It is locked with your passphrase. It also opens in Polkadot.js, Talisman and SubWallet.'),
        button(b.downloaded ? 'Download it again' : 'Download backup file', () => {
          const blob = new Blob([JSON.stringify(ctx.wallet.keystore, null, 2)], { type: 'application/json' });
          const a = h('a', { href: URL.createObjectURL(blob), download: `flop-wallet-backup-${ctx.wallet.address.slice(0, 8)}.json` });
          document.body.append(a);
          a.click();
          a.remove();
          app.dispatch({ type: 'BACKUP_DOWNLOADED' });
        }, as('download')),
        h('h2', {}, '3. Type back 3 of the words', done(b.checkOk)),
        h('div', { class: 'checkwords' }, b.checkPositions.map((p) => field(`Word ${p}`, input(`check${p}`)))),
        b.checkOk ? h('p', { class: 'ok' }, 'The words match.') : button('Check the words', () => {
          freshAlert();
          const ok = checkWordsMatch(view.mnemonic, b.checkPositions, b.checkPositions.map((p) => draft(`check${p}`)));
          app.dispatch({ type: 'CHECK_WORDS', ok });
        }, as('check')),
        errorBox(ctx.error),
        h('div', { class: 'actions' }, button('Continue', () => {
          view.mnemonic = null;
          clearSecrets(...b.checkPositions.map((p) => `check${p}`));
          app.dispatch({ type: 'BACKUP_DONE' });
        }, { ...as('backup-done'), disabled: !(b.downloaded && b.checkOk), 'aria-describedby': why ? 'backup-done-why' : null })),
        why ? h('p', { class: 'hint', id: 'backup-done-why' }, why) : null,
      ];
    },

    RESTORE_WALLET: () => [
      title(SCREEN_TITLES.RESTORE_WALLET),
      h('p', {}, 'Bring back a wallet made with this app, from its backup file or its 12 recovery words. Both stay in this browser.'),
      segmented('How to restore', [['file', 'From the backup file', 'tab-file'], ['words', 'From the 12 words', 'tab-words']], view.restoreTab, (choice) => { view.restoreTab = choice; render(ctx); }),
      view.restoreTab === 'file' ? [
        field('Backup file', h('input', { type: 'file', id: 'restore-file', accept: '.json,application/json', onchange: (e) => { view.restoreFile = e.target.files?.[0] ?? null; } }), 'The .json file you downloaded when you made the wallet.'),
        field('Passphrase', input('restore-pass', { type: 'password' }), 'The passphrase that locks that file.'),
      ] : [
        field('Your 12 words, in order', input('restore-words', { multiline: true, rows: 3 }), 'Separate the words with spaces.'),
        field('New passphrase for this device', input('restore-new1', { type: 'password' }), 'At least 12 characters. It locks this device\'s copy.'),
        field('Type it again', input('restore-new2', { type: 'password' })),
      ],
      errorBox(view.localError ?? ctx.error),
      h('div', { class: 'actions' },
        button('Restore', () => act(async () => {
          let keystore;
          let address;
          if (view.restoreTab === 'file') {
            if (!view.restoreFile) throw new WalletError('NOT_A_BACKUP', 'Choose your backup file first.');
            keystore = parseBackupText(await view.restoreFile.text());
            const pair = unlockBackup(keystore, draft('restore-pass'));
            address = pair.address; // the standard (prefix 42) form, whatever the file stored
            pair.lock();
          } else {
            const pass = passphrasePair('restore-new1', 'restore-new2');
            pairFromMnemonic(draft('restore-words'));
            keystore = encryptBackup(draft('restore-words'), pass);
            address = keystore.address;
          }
          clearSecrets('restore-pass', 'restore-words', 'restore-new1', 'restore-new2');
          await app.dispatch({ type: 'RESTORED', address, keystore });
        }), as('restore')),
        button('Back', () => app.dispatch({ type: 'BACK' }), { class: 'text', id: 'restore-back' })),
    ],

    VERIFY_HUMAN: () => {
      const balance = ctx.balance ? BigInt(ctx.balance.planck) : null;
      const next = ctx.faucet.nextClaimAt;
      const quickOk = ctx.faucet.attempt?.status !== 'pending' && (next == null || app.now() >= next);
      const active = ctx.session?.status === 'active';
      const ready = active && !limitUsedUp(ctx.session); // an active limit with room for another batch
      const usable = balance != null && balance >= APP.minUsablePlanck;
      const enough = balance != null && balance >= SETUP_MIN_PLANCK;
      // The faucet's amounts are devnet facts (its own /limits, 13 Nov); other networks get no number.
      const devnet = NETWORK.name === 'devnet';
      // A balance this build cannot read is not "being read" (review of 8a50c64): the status panel would
      // otherwise promise a read that is not happening.
      const panel = view.fatalKind === 'runtime' && ctx.balance == null
        ? { tone: 'warning', title: 'Your balance can\'t be read with this build of the app.', detail: null }
        : statusFor(ctx, app.now());
      // A network this build cannot claim on. Say which of the two situations it is — Flop published no
      // faucet at all, or it published one this build cannot ask — and link only a page that really is one.
      // Testnet was the second until this build learned its signed agent claim (26 Nov 2026): its faucet is live, named on Flop's official links page, and
      // `GET https://faucet.flop.network/` really is a claim page in a browser (an HTML page offering
      // "Agent claim: 10 FLOP per 24 hours", signed through a browser wallet extension; a client that does
      // not ask for HTML gets a one-line text hint instead, which is what a plain curl sees). An older build
      // could not ask it: its anonymous `POST /fund` is a 404 there (that page uses the signed agent lane),
      // and it could not read testnet's chain at all (runtime 1014035), where a claim starts.
      if (!CAN_CLAIM) {
        const faucet = Boolean(NETWORK.faucet);
        return [
          // Main's own heading for this screen: "Get free FLOP" would be a promise the panel below denies.
          title(screenTitle(ctx.state)),
          statusPanel(panel),
          h('section', { class: 'panel' },
            h('h2', {}, faucet ? `Flop's ${NETWORK.label} faucet is live` : `Flop has not published a ${NETWORK.label} faucet yet`),
            h('p', {}, faucet
              ? `Its own page requests 10 test FLOP per wallet per 24 hours, signed with a browser wallet extension (Polkadot.js, Talisman or SubWallet), and it needs a wallet you can sign with there. This build of the app cannot read ${NETWORK.label}'s chain yet, so it cannot claim the FLOP for you or show your balance.`
              : `There is no faucet to ask on ${NETWORK.label}, so this app cannot get you test FLOP there.`),
            faucet ? h('div', { class: 'actions' }, faucetLink()) : null,
            h('p', { class: 'muted' }, `Nothing on ${NETWORK.label} can be spent yet either: Flop has published no AI miner there, so spending opens when one is listed and this app is updated to read its chain.`),
            h('p', {},
              NETWORK.explorer ? ['Follow the chain on ', h('a', { href: `${NETWORK.explorer}/`, id: 'explorer', target: '_blank', rel: 'noopener noreferrer' }, `Flop's ${NETWORK.label} explorer ↗`), '. '] : null,
              tryElsewhere())),
          usable && CAN_SPEND && (ready || enough) ? h('section', { class: 'panel' },
            h('h2', {}, ready ? 'Your spending limit is already set' : active ? 'You have enough for a new limit' : 'You have enough to start'),
            h('p', {}, ready ? 'Go on to your spending limit and your tasks.' : active ? 'Your current limit is used up. Go on to turn it off and set a new one.' : 'Go on to set a spending limit.'),
            h('div', { class: 'actions' }, button(`Continue with my ${flop(balance)}`, () => app.dispatch({ type: 'USE_MY_FLOP' }), as('use-my-flop')))) : null,
        ];
      }
      // The grant panels below are safe to offer here: reaching this line means CAN_CLAIM, so the faucet is
      // published AND this build can read the chain. "Continue" still needs somewhere to spend it — with no
      // allowlisted miner that tap can only end in MINER_UNAVAILABLE → PAUSED, which is not an offer worth
      // making, so such a network (testnet, 26 Nov 2026) says so in a panel of its own instead.
      const amount = NETWORK.quickGrant.flop;
      // The faucet refuses requests from this page (testnet, 26 Nov 2026: its CORS preflight answers 404), so
      // the app sends none. Its own page still grants, to a wallet a browser extension holds; that wallet then
      // sends the FLOP here. The recovery words of this app's wallet never go anywhere on this route.
      if (!IN_APP_CLAIM) {
        return [
          title(screenTitle(ctx.state)),
          statusPanel(panel),
          usable && CAN_SPEND && (ready || enough) ? h('section', { class: 'panel' },
            h('h2', {}, ready ? 'Your spending limit is already set' : active ? 'You have enough for a new limit' : 'You have enough to start'),
            h('p', {}, ready ? 'Go on to your spending limit and your tasks.' : active ? 'Your current limit is used up. Go on to turn it off and set a new one.' : 'Go on to set a spending limit.'),
            h('div', { class: 'actions' }, button(`Continue with my ${flop(balance)}`, () => app.dispatch({ type: 'USE_MY_FLOP' }), as('use-my-flop')))) : null,
          h('section', { class: 'panel', id: 'faucet-route' },
            h('h2', {}, `Get free test FLOP through Flop's faucet page`),
            WORDS.faucetValue ? h('p', { id: 'faucet-value' }, WORDS.faucetValue) : null,
            h('p', {}, `Flop's ${NETWORK.label} faucet only takes requests on its own page for now, so this app can't ask for you: you get the FLOP there with a browser wallet extension and send it here. The first time takes a few minutes.`),
            // Talisman lists "FLOP Testnet" among its own networks (its network list, 25 Nov 2026), off until
            // switched on; SubWallet does not list it, so there the network is added by its address.
            h('ol', { class: 'stepped' },
              h('li', {}, h('p', {}, 'Install the ', h('a', { href: 'https://talisman.xyz/', id: 'talisman', target: '_blank', rel: 'noopener noreferrer' }, 'Talisman ↗'), ' browser extension and make a new wallet in it. Never type this app\'s recovery words into it, or anywhere else.')),
              h('li', {}, h('p', {}, `Open Flop's faucet, connect that wallet and request test FLOP.`), faucetLink()),
              h('li', {}, h('p', {}, 'In Talisman, switch on the FLOP Testnet network (Manage networks), then send the FLOP to this address. Keep about 0.05 FLOP back for the fee.'), addressRow()),
              h('li', {}, h('p', {}, 'Come back here.'), button('I\'ve sent it, check my balance', () => app.dispatch({ type: 'VERIFIED_CLAIMED' }), as('sent-check')))),
            h('p', { class: 'muted' }, `SubWallet works too: add the network there with the address ${NETWORK.rpc}.`),
            // The home page used to carry this; it belongs on the screen where someone is sending FLOP.
            h('p', { class: 'muted', id: 'faucet-where' }, `Your balance shows here once it lands, and on Flop's explorer.`),
            // Flop's faucet refuses grants while its balance is low (llms.txt); it said "daily cap reached",
            // 0 FLOP left, at 13:41 UTC on 27 Nov 2026. The refusal shows on Flop's page, not here.
            h('p', { class: 'muted', id: 'faucet-empty' }, 'Flop\'s faucet empty or busy? Nothing was lost: it never takes anything, and it pauses while its balance is low and refills, so try again later.')),
          CAN_SPEND ? null : noMinerPanel(),
        ];
      }
      // A signed claim (testnet's agent lane) is signed by the wallet's own key: the passphrase unlocks it for
      // this one request, and the machine locks it again as soon as the faucet answers.
      const claim = SIGNED_CLAIM
        ? [
          field('Passphrase', input('claim-pass', { type: 'password' }), 'Your wallet signs the request. The signature only asks Flop\'s faucet for FLOP: it can\'t move any.'),
          errorBox(view.localError),
          h('div', { class: 'actions' }, button(`Sign and get ${amount} FLOP`, () => act(async () => {
            const pair = unlockBackup(ctx.wallet.keystore, draft('claim-pass'));
            clearSecrets('claim-pass');
            app.unlockFor(pair);
            await app.dispatch({ type: 'QUICK_GRANT' });
          }), as('quick-grant'))),
        ]
        : h('div', { class: 'actions' }, button(`Get ${amount} FLOP`, () => app.dispatch({ type: 'QUICK_GRANT' }), as('quick-grant')));
      return [
        title(screenTitle(ctx.state)),
        statusPanel(panel),
        usable && CAN_SPEND && (ready || enough) ? h('section', { class: 'panel' },
          h('h2', {}, ready ? 'Your spending limit is already set' : active ? 'You have enough for a new limit' : 'You have enough to start'),
          h('p', {}, ready ? 'Go on to your spending limit and your tasks.' : active ? 'Your current limit is used up. Go on to turn it off and set a new one.' : 'Go on to set a spending limit.'),
          h('div', { class: 'actions' }, button(`Continue with my ${flop(balance)}`, () => app.dispatch({ type: 'USE_MY_FLOP' }), as('use-my-flop')))) : null,
        usable && CAN_SPEND && !ready && !enough ? h('p', { class: 'notice' },
          `A spending limit needs at least ${flop(SETUP_MIN_PLANCK)}: the smallest limit (${flop(DIRECT.maxChannelPlanck)}), ${flop(DIRECT.feeFloatPlanck)} of fee money for your spending key and ${flop(APP.feeReservePlanck)} kept for your own fees. Get a little more first.`) : null,
        h('section', { class: 'panel' },
          h('h2', {}, SIGNED_CLAIM ? `Agent claim: ${amount} FLOP` : `Quick grant: ${amount} FLOP, no checks`),
          h('p', {}, SIGNED_CLAIM
            ? `Flop's ${NETWORK.label} faucet gives each wallet ${amount} test FLOP on the first claim, then 10 once that first grant has paid a miner for AI, at most once every 24 hours, signed by the wallet itself. Enter your passphrase and this app signs and sends the request for you.`
            : `Flop's ${devnet ? 'devnet ' : ''}faucet gives each wallet ${amount} FLOP once a day, with no checks.`),
          quickOk
            ? claim
            : h('p', { class: 'muted', id: 'quick-locked' }, `Next ${SIGNED_CLAIM ? 'claim' : 'quick grant'}: ${when(next)}. Until then we don't ask again, so a lost answer can never turn into a double request.`)),
        NETWORK.quickGrant.verified ? h('section', { class: 'panel' },
          h('h2', {}, devnet ? 'Verified grant: 500 to 2,000 FLOP a week' : 'Verified grant'),
          h('p', {}, 'Flop\'s own faucet checks you are a real person (Self, BrightID, or an Ethereum wallet with a Human Passport or Guild score) and pays your wallet directly. We never see your documents.'),
          h('ol', { class: 'stepped' },
            h('li', {}, h('p', {}, 'Copy your address.'), addressRow()),
            h('li', {}, h('p', {}, 'Open Flop\'s faucet, choose "Verified human", paste your address, verify and request.'), faucetLink()),
            h('li', {}, h('p', {}, 'Come back here.'), button('I\'ve claimed it, check my balance', () => app.dispatch({ type: 'VERIFIED_CLAIMED' }), as('verified-claimed')))),
          devnet ? h('p', { class: 'muted' }, 'On devnet, BrightID is switched off on Flop\'s faucet and Self can\'t finish there; the route left is an Ethereum wallet with a Human Passport or Guild score (checked 13 Nov).') : null) : null,
        CAN_SPEND ? null : noMinerPanel(),
      ];
    },

    CLAIM_FAUCET: () => [title(SCREEN_TITLES.CLAIM_FAUCET), statusPanel(statusFor(ctx, app.now()))],

    FAUCET_REFUSED: () => {
      const reason = faucetReason(ctx.faucet.attempt);
      return [
        title(SCREEN_TITLES.FAUCET_REFUSED),
        statusPanel(statusFor(ctx, app.now())),
        // A refusal costs nothing: Flop's testnet faucet answers a busy queue with 503 `faucet_busy`, which
        // reserves nothing, so the person reading "the faucet said no" should not think they lost a day or a
        // request. agent.md tells agents the same words; this is where a person reads it (30 Nov 2026).
        h('p', { id: 'faucet-nothing-lost' }, 'Nothing was lost: Flop\'s faucet refused before it took or reserved anything, so nothing was charged. Try again later.'),
        // Worded for the network's own lanes: testnet's is a signed claim and has no verified grant beside it.
        // Where the app sends no claim (IN_APP_CLAIM false) there is nothing here to ask again.
        ctx.faucet.nextClaimAt && IN_APP_CLAIM ? h('p', {}, `You can ask for a ${SIGNED_CLAIM ? 'claim' : 'quick grant'} again after ${when(ctx.faucet.nextClaimAt)}.${NETWORK.quickGrant.verified ? ' The verified grant on Flop\'s page is separate.' : ''}`) : null,
        reason.details ? h('details', { class: 'meta', id: 'faucet-details' }, h('summary', {}, 'Technical details'), h('p', {}, reason.details)) : null,
        h('div', { class: 'actions' }, button('Back to Get free FLOP', () => app.dispatch({ type: 'BACK' }), as('back'))),
      ];
    },

    FAUCET_UNAVAILABLE: () => [
      title(SCREEN_TITLES.FAUCET_UNAVAILABLE),
      statusPanel(statusFor(ctx, app.now())),
      // An earlier claim's own words; not shown where the app sends no claim, since they may ask for a retry
      // this screen no longer offers.
      ctx.faucet.attempt?.error && IN_APP_CLAIM ? h('p', { class: 'meta' }, `Details: ${ctx.faucet.attempt.error}`) : null,
      // A signed claim locked the wallet key again when the faucet answered: a retry signs anew. Where the app
      // sends no claim (IN_APP_CLAIM false; a screen an earlier claim left) there is no retry, only the way back.
      SIGNED_CLAIM && IN_APP_CLAIM ? field('Passphrase', input('retry-pass', { type: 'password' }), 'Your wallet signs the request again.') : null,
      SIGNED_CLAIM && IN_APP_CLAIM ? errorBox(view.localError) : null,
      h('div', { class: 'actions' },
        !IN_APP_CLAIM ? null : SIGNED_CLAIM
          ? button('Sign and try again', () => act(async () => {
            const pair = unlockBackup(ctx.wallet.keystore, draft('retry-pass'));
            clearSecrets('retry-pass');
            app.unlockFor(pair);
            await app.dispatch({ type: 'RETRY' });
          }), as('retry'))
          : button('Try again', () => app.dispatch({ type: 'RETRY' }), as('retry')),
        button('Back to Get free FLOP', () => app.dispatch({ type: 'BACK' }), as('back'))),
    ],

    WAIT_FOR_BALANCE: () => [title(SCREEN_TITLES.WAIT_FOR_BALANCE), statusPanel(statusFor(ctx, app.now()))],

    FAUCET_UNCONFIRMED: () => [
      title(SCREEN_TITLES.FAUCET_UNCONFIRMED),
      statusPanel(statusFor(ctx, app.now())),
      // The faucet's own words, as on the refused and unavailable screens: an answer that cannot rule out a
      // grant still says why (26 Nov 2026, testnet: "HTTP 503 - Faucet balance is at its floor; retry after
      // it is refilled"). They never decide anything: the balance does.
      // An earlier claim's own words; not shown where the app sends no claim, since they may ask for a retry
      // this screen no longer offers.
      ctx.faucet.attempt?.error && IN_APP_CLAIM ? h('p', { class: 'meta' }, `Details: ${ctx.faucet.attempt.error}`) : null,
      ctx.faucet.nextClaimAt && IN_APP_CLAIM ? h('p', {}, `So that you are never paid twice or blocked, we won't ask for a ${SIGNED_CLAIM ? 'claim' : 'quick grant'} again before ${when(ctx.faucet.nextClaimAt)}.`) : null,
      h('div', { class: 'actions' },
        button('Check again', () => app.dispatch({ type: 'CHECK_AGAIN' }), as('check-again')),
        button('Back to Get free FLOP', () => app.dispatch({ type: 'BACK' }), as('back'))),
    ],

    FUNDED: () => {
      const balance = ctx.balance ? BigInt(ctx.balance.planck) : null;
      const ready = ctx.session?.status === 'active' && !limitUsedUp(ctx.session); // a limit with room left
      // No miner this app can pay (testnet, 26 Nov 2026): a spending limit would lead nowhere, so the screen
      // shows the FLOP that arrived and the way back to the faucet hub (the next claim waits there).
      if (!CAN_SPEND) {
        return [
          title(balance != null ? `You have ${flop(balance)}` : SCREEN_TITLES.FUNDED),
          statusPanel(statusFor(ctx, app.now())),
          noMinerPanel(),
          h('div', { class: 'actions' }, button('Back to Get free FLOP', () => app.dispatch({ type: 'BACK' }), as('back'))),
        ];
      }
      return [
        title(balance != null ? `You have ${flop(balance)}` : SCREEN_TITLES.FUNDED),
        statusPanel(statusFor(ctx, app.now())),
        ready ? null : h('p', {}, `Next, set a spending limit. It lets this app pay for AI for you, up to the limit, for ${APP.sessionDays} days, while your main key stays locked.`),
        !ready && balance != null && balance < SETUP_MIN_PLANCK ? faucetHelp() : null,
        h('div', { class: 'actions' }, button(ready ? 'Continue' : 'Set up spending', () => app.dispatch({ type: 'SET_UP_SPENDING' }), as('set-up'))),
      ];
    },

    GRANT_SESSION: () => {
      const balance = ctx.balance ? BigInt(ctx.balance.planck) : null;
      const kept = APP.feeReservePlanck + DIRECT.feeFloatPlanck;
      const max = balance != null && balance > kept ? balance - kept : 0n;
      const s = ctx.session;
      const active = s?.status === 'active';
      const sending = s?.status === 'submitted' || s?.status === 'unknown';
      // Small by default: the session key lives in this browser. The user can raise it up to
      // balance − 1 FLOP − the session key's fee money.
      if (view.drafts.cap == null) view.drafts.cap = formatFlop(max < APP.defaultCapPlanck ? max : APP.defaultCapPlanck, 4).replace('<', '');
      if (view.listOnStats == null) view.listOnStats = s?.listOnStats ?? true;
      const step = (label, state) => h('li', { class: state }, label);
      const sessionStep = !s ? null : active ? step('Spending limit set on Flop\'s chain', 'done')
        : s.status === 'submitted' ? step('Setting the spending limit on Flop\'s chain…', 'doing')
          : s.status === 'unknown' ? step('Checking Flop\'s chain for the spending limit…', 'doing') : step('Spending limit not set yet', 'todo');
      const fee = s?.fee?.status;
      const feeStep = !active ? null : fee === 'done' ? step('Fee money sent to your spending key', 'done')
        : busy('PREPARE_FEES') || busy('SEND_FEES') || fee === 'preparing' || fee === 'sent' ? step('Sending your spending key its fee money…', 'doing')
          : fee === 'unknown' ? step('Checking Flop\'s chain for the fee money…', 'doing') : step('Fee money not sent yet', 'todo');
      const working = busy('SUBMIT_SESSION') || busy('RECONCILE_SESSION') || busy('PREPARE_FEES') || busy('SEND_FEES') || busy('RECONCILE_FEES');
      const row = (term, ...detail) => [h('dt', {}, term), h('dd', {}, ...detail)];
      const sign = (label) => button(label, () => act(async () => {
        const cap = active ? BigInt(s.capPlanck) : toPlanck(draft('cap') || '0');
        const pair = unlockBackup(ctx.wallet.keystore, draft('grant-pass'));
        clearSecrets('grant-pass');
        app.unlockFor(pair);
        await app.dispatch({ type: 'SIGN_SESSION', capPlanck: String(cap), newKey: newSessionKey(), listOnStats: view.listOnStats !== false });
      }), { ...as('sign'), disabled: working || ctx.revoking });

      // Too little FLOP for any limit (and no way back from here): say how much, and where it comes from.
      if (!active && !sending && balance != null && balance < SETUP_MIN_PLANCK) {
        return [
          title(SCREEN_TITLES.GRANT_SESSION),
          statusPanel({ tone: 'warning', title: `A spending limit needs at least ${flop(SETUP_MIN_PLANCK)}.`, detail: `You have ${flop(balance)}. The smallest limit is ${flop(DIRECT.maxChannelPlanck)}, plus ${flop(DIRECT.feeFloatPlanck)} of fee money for your spending key and ${flop(APP.feeReservePlanck)} kept for your own fees.` }),
          faucetHelp(),
        ];
      }

      if (active) {
        const cap = BigInt(s.capPlanck);
        const spent = s.spentPlanck != null ? BigInt(s.spentPlanck) : null;
        // As primaryAction rules: fee money landed, less left than one batch can reserve, and turning off is on offer.
        const usedUp = fee === 'done' && spent != null && cap - spent < DIRECT.maxChannelPlanck && revokeOffered(ctx);
        return [
          title(SCREEN_TITLES.GRANT_SESSION),
          h('section', { class: 'panel' },
            h('h2', {}, 'Your spending limit is on Flop\'s chain'),
            h('dl', { class: 'facts-list' },
              row('Limit', flop(cap)),
              row('Used', spent != null ? `${flop(spent)}, as last read from Flop's chain` : 'Not read from the chain yet'),
              row('Per payment', `At most ${flop(BigInt(s.perTxPlanck))}`)),
            usedUp && spent != null ? h('p', { class: 'notice', 'data-tone': 'warning' },
              `Only ${flop(cap - spent)} is left, less than one batch can reserve (${flop(DIRECT.maxChannelPlanck)}). Turn this limit off to set a new one.`) : null),
          field('Passphrase', input('grant-pass', { type: 'password' }), fee === 'done' ? 'Unlocks your wallet for a moment; nothing new is signed.' : 'Unlocks your wallet once to send your spending key its fee money.'),
          h('ul', { class: 'steps', 'aria-busy': working ? 'true' : null }, sessionStep, feeStep),
          errorBox(view.localError ?? ctx.error),
          usedUp
            ? [view.revokeOpen ? revokePanel() : h('div', { class: 'actions' }, turnOffButton()), h('div', { class: 'actions' }, sign('Use this limit anyway'))]
            : [h('div', { class: 'actions' }, sign(fee === 'done' ? 'Continue with this limit' : 'Sign and finish')), !working && !feeUnconfirmed(s) ? turnOff() : null],
        ];
      }

      return [
        title(SCREEN_TITLES.GRANT_SESSION),
        // One line of what is allowed, then the form; every definition in a fold (UX review, 26 Nov). What the
        // relay can see stays in view.
        h('p', {}, `You sign once with your passphrase: this app may spend up to the limit you choose, on AI answers only, for ${APP.sessionDays} days. Your questions reach the miner through this app's server.`),
        field('Limit in FLOP', input('cap', { inputmode: 'decimal' }), `Between ${flop(DIRECT.maxChannelPlanck)} and ${flop(max)}. A smaller limit risks less.`),
        field('Passphrase', input('grant-pass', { type: 'password' })),
        h('label', { class: 'check' },
          h('input', { type: 'checkbox', id: 'list-on-stats', checked: view.listOnStats !== false, onchange: (e) => { view.listOnStats = e.target.checked; } }),
          h('span', {}, 'List my wallet on this app\'s public stats page (your address and your spending key\'s address, which are public on Flop\'s chain anyway).')),
        s ? h('ul', { class: 'steps', 'aria-busy': working || sending ? 'true' : null }, sessionStep, feeStep) : null,
        errorBox(view.localError ?? ctx.error),
        h('div', { class: 'actions' }, sign('Sign and set up')),
        // Kept open across re-renders (a keystroke, "Show") once the user opened it.
        h('details', { class: 'fold', id: 'signing-details', open: Boolean(view.signingOpen), ontoggle: (e) => { view.signingOpen = e.target.open; } }, h('summary', {}, 'What am I signing?'),
        h('dl', { class: 'facts-list' },
          row('Limit', 'The most this app can spend for you in total. You choose it above.'),
          row('Per payment', `At most ${flop(APP.perTxLimitPlanck)}, or your limit if it is lower.`),
          row('Lasts', `${APP.sessionDays} days, unless you turn spending off earlier.`),
          row('Pays for', 'AI compute only (Flop\'s compute channels). Nothing else.'),
          row('Fee money', `${flop(DIRECT.feeFloatPlanck)} moves to your spending key for network fees. What is left comes back when you turn spending off.`),
          row('Kept back', `${flop(APP.feeReservePlanck)} stays in your wallet for your own fees.`)),
        h('p', { class: 'muted' }, `Each batch of tasks reserves up to ${flop(DIRECT.maxChannelPlanck)}${devnetBatchCost()} and pays an AI miner from your wallet, however many tasks it answers in its ${batchMinutes()} minutes; tasks still waiting then start a new batch. Payments settle on Flop's chain, in your name.`),
        h('p', { class: 'muted' }, 'Your tasks reach the miner through this app\'s server, which passes them on and keeps nothing; like any relay, it can see them on the way. Answers are kept only in this browser.')),
      ];
    },

    // "Give an AI agent a limit": its own module (src/ui-agents.js), so this file only names it.
    AGENTS: () => agentScreen(ctx, view, { h, input, field, button, act, draft, clearSecrets, app, busy, render, as, statusPanel, statusFor }),

    READY: () => spendScreen(),
    OPENING: () => spendScreen(),
    SPENDING: () => spendScreen(),
    SETTLING: () => spendScreen(),
    MINER_UNAVAILABLE: () => spendScreen(),
    PAUSED: () => spendScreen(),
    CHAIN_PENDING: () => spendScreen(),
    NEEDS_FEES: () => spendScreen(),
    DONE_THIS_WEEK: () => spendScreen(),
  };

  function taskComposer() {
    const t = TEMPLATES[view.taskKind];
    const mode = composerMode(ctx, app.now());
    return h('section', { class: 'panel' },
      h('h2', {}, 'Add a task'),
      segmented('Kind of task', Object.entries(TEMPLATES).map(([kind, tpl]) => [kind, tpl.label, `kind-${kind}`]), view.taskKind, (kind) => { view.taskKind = kind; render(ctx); }),
      field(TASK_LABEL[view.taskKind] ?? t.label,
        input('task-input', { multiline: view.taskKind !== 'explain_token', rows: view.taskKind === 'summarise' ? 6 : 2, placeholder: t.placeholder, maxlength: t.maxChars }),
        `Up to ${group(String(t.maxChars))} characters.`),
      errorBox(view.localError),
      h('div', { class: 'actions' }, button(mode.label, () => act(async () => {
        const task = makeTask(/** @type {any} */ (view.taskKind), draft('task-input'), crypto.randomUUID(), app.now());
        delete view.drafts['task-input'];
        await app.dispatch({ type: mode.event, task });
      }), as('add-task'))));
  }

  /**
   * A task in the waiting list or among the answers: its chip, its title, what happened.
   * @param {any} t @param {boolean} [first]  the first answer, which carries the network's first-answer note
   */
  function taskItem(t, first = false) {
    const badge = taskBadge(t.status);
    const line = {
      running: 'A miner usually answers within a minute.',
      // Our own words only: a refusal's error text can carry a miner's own text.
      failed: 'Not charged: this task was refused before it was answered. A shorter or different task may work.',
      unknown: t.answer ? 'The answer was cut off; above is what arrived. This batch\'s payment may still settle, so we did not ask again.' : 'No complete answer came back. This batch\'s payment may still settle, so we did not ask again.',
    }[t.status];
    return h('article', { class: `answer ${t.status}`, 'data-task': t.id },
      h('div', { class: 'answer-head' },
        h('span', { class: t.status === 'running' ? 'chip spinner' : 'chip', 'data-tone': badge.tone }, badge.label),
        h('h3', {}, t.title)),
      t.answer != null ? h('p', { class: 'text' }, t.answer || '(empty answer)') : null,
      line ? h('p', { class: 'muted' }, line) : null,
      t.status === 'done' ? h('p', { class: 'meta' }, `Answered ${when(t.doneAt ?? t.createdAt)}. `,
        t.channelId ? h('a', { href: `${NETWORK.explorer}/channels/${encodeURIComponent(t.channelId)}`, target: '_blank', rel: 'noopener noreferrer', id: `payment-${t.id}` },
          'View the payment ↗', h('span', { class: 'sr-only' }, ' (opens a new tab)')) : null) : null,
      // Two facts, how it was paid and what Flop's rules count; never that this answer counts.
      first && t.status === 'done' && WORDS.firstAnswer ? h('p', { class: 'muted', id: 'first-answer' }, WORDS.firstAnswer) : null,
      t.status === 'queued' && !BATCH.has(ctx.state) ? button('Remove', () => app.dispatch({ type: 'REMOVE_TASK', taskId: t.id }), { class: 'text', id: `remove-${t.id}` }) : null);
  }

  /** The limit, how much of it is used (as last read from the chain), who answers, the last settled batch. */
  function limitSummary() {
    const s = ctx.session;
    if (!s) return null;
    const cap = BigInt(s.capPlanck);
    const spent = s.spentPlanck != null ? BigInt(s.spentPlanck) : null;
    const last = ctx.direct?.lastSettle;
    const channelLink = (id, i) => h('a', { href: `${NETWORK.explorer}/channels/${encodeURIComponent(id)}`, target: '_blank', rel: 'noopener noreferrer', id: `settled-${i}` },
      `payment ${short(id)} ↗`, h('span', { class: 'sr-only' }, ' (opens a new tab)'));
    const miner = minerShown(ctx);
    return h('section', { class: 'limit' },
      h('h2', {}, 'Your spending limit'),
      spent != null ? [
        h('meter', { min: '0', max: String(planckToNumber(cap)), 'aria-label': 'Used from your spending limit', value: planckToNumber(spent < cap ? spent : cap) }),
        h('p', {}, h('strong', {}, `${flop(spent)} of ${flop(cap)} used`), ', as last read from Flop\'s chain. It is read again after each batch and when the page loads.'),
      ] : h('p', {}, `Limit: ${flop(cap)}. The amount used is not read from the chain yet.`),
      miner ? h('p', { class: 'muted' }, `Answers come from the model ${miner.model} on the community miner ${miner.id}.`) : null,
      last?.channels?.length ? h('p', { class: 'muted', id: 'last-settle' }, 'Last batch settled on Flop\'s chain: ', last.channels.map((id, i) => [i ? ', ' : '', channelLink(id, i)])) : null);
  }

  /** The nine spending states: one screen whose status panel says what is happening. */
  function spendScreen() {
    const waiting = ctx.tasks.filter((t) => t.status === 'queued' || t.status === 'running');
    const finished = ctx.tasks.filter((t) => t.status !== 'queued' && t.status !== 'running').reverse();
    const queued = ctx.tasks.filter((t) => t.status === 'queued').length;
    const firstId = WORDS.firstAnswer ? firstAnswerId(ctx.tasks) : null;
    return [
      title(SCREEN_TITLES[ctx.state]),
      statusPanel(statusFor(ctx, app.now())),
      stopButton(),
      noticeLine(),
      errorBox(statusError(ctx.state, ctx.error)),
      ctx.state === 'NEEDS_FEES' ? topUpBox() : null,
      ctx.state === 'DONE_THIS_WEEK'
        ? (view.revokeOpen && revokeOffered(ctx) ? revokePanel()
          // Not "Get more FLOP" while a turn-off runs: leaving now would hide its result.
          : h('div', { class: 'actions' }, turnOffButton(), button('Get more FLOP', () => app.dispatch({ type: 'GET_MORE' }), { ...as('get-more'), disabled: Boolean(ctx.revoking) })))
        : null,
      // The question box first: on a phone the limit summary pushed it some 800 px down (UX review, 26 Nov).
      taskComposer(),
      limitSummary(),
      waiting.length ? h('section', {}, h('h2', {}, `Waiting (${waiting.length})`), waiting.map((t) => taskItem(t))) : null,
      ctx.state === 'READY' && queued && !ctx.revoking
        ? h('div', { class: 'actions' }, button(`Run ${plural(queued, 'task')}`, () => app.dispatch({ type: 'USE_MY_FLOP' }), as('use-flop', 'big'))) : null,
      finished.length ? h('section', {}, h('h2', {}, `Answers (${finished.length})`), finished.map((t) => taskItem(t, t.id === firstId))) : null,
      ctx.state === 'DONE_THIS_WEEK' ? null : turnOff(),
    ];
  }

  /** The Stop button `stopControl()` asks for, if any. */
  function stopButton() {
    const stop = stopControl(ctx);
    return stop ? h('div', { class: 'actions' }, button(stop.label, () => app.dispatch({ type: 'STOP' }), { id: 'stop', disabled: stop.disabled })) : null;
  }

  /** The machine's notice: on every screen, with its tone. */
  function noticeLine() {
    const text = noticeText(noticeFor(ctx));
    if (!text) return null;
    const tone = { CHANNEL_REFUNDED: 'success', CHANNEL_NOT_SETTLED: 'warning', SWEEP_FAILED: 'warning' }[ctx.notice] ?? null;
    return h('p', { class: 'notice', 'data-tone': tone, id: 'notice' }, text);
  }

  /** NEEDS_FEES: one more owner signature sends the session key its fee money. */
  function topUpBox() {
    const working = busy('PREPARE_FEES') || busy('SEND_FEES') || busy('RECONCILE_FEES');
    return h('section', { class: 'panel' },
      h('h2', {}, 'Send your spending key its fee money'),
      h('p', {}, `This sends ${flop(DIRECT.feeFloatPlanck)} from your wallet to your spending key.${NETWORK.name === 'devnet' ? ' On devnet each payment\'s network fee is about 0.011 FLOP.' : ''}`),
      field('Passphrase', input('fee-pass', { type: 'password' })),
      errorBox(view.localError),
      h('div', { class: 'actions' }, button(working ? 'Sending…' : 'Send the fee money', () => act(async () => {
        const pair = unlockBackup(ctx.wallet.keystore, draft('fee-pass'));
        clearSecrets('fee-pass');
        app.unlockFor(pair);
        await app.dispatch({ type: 'TOP_UP_FEES' });
      }), { ...as('top-up'), disabled: working || ctx.revoking })));
  }

  /** The "Turn off spending" opener: the screen's primary when the limit is used up, a quiet text button otherwise. */
  function turnOffButton() {
    if (!revokeOffered(ctx)) return null;
    const primary = primaryId() === 'revoke-open';
    // As the main button (the limit is used up) it says where it leads: turning off goes on to a new limit.
    return button(primary ? 'Turn off and set a new limit' : 'Turn off spending', () => { view.revokeOpen = true; view.focusNext = 'revoke-pass'; render(ctx); }, { id: 'revoke-open', class: primary ? 'primary' : 'text' });
  }

  /** "Turn off spending" at the foot of a screen: its opener, its panel once opened, or the line while it runs. */
  function turnOff() {
    if (ctx.revoking && REVOKABLE_HERE.has(ctx.state) && ctx.session?.status === 'active') return h('p', { class: 'spinner' }, 'Turning off spending on Flop\'s chain…');
    if (!revokeOffered(ctx)) return null;
    return view.revokeOpen ? revokePanel() : h('p', {}, turnOffButton());
  }

  function revokePanel() {
    return h('section', { class: 'panel', 'aria-labelledby': 'revoke-title' },
      h('h2', { id: 'revoke-title' }, 'Turn off spending'),
      h('p', {}, 'This ends the app\'s permission to spend on Flop\'s chain. What is left of your spending key\'s fee money is sent back to your wallet.'),
      field('Passphrase', input('revoke-pass', { type: 'password' })),
      errorBox(view.localError),
      h('div', { class: 'actions' },
        button('Turn off spending', () => act(async () => {
          const pair = unlockBackup(ctx.wallet.keystore, draft('revoke-pass'));
          clearSecrets('revoke-pass');
          app.unlockFor(pair);
          view.revokeOpen = false;
          await app.dispatch({ type: 'REVOKE' });
        }), as('revoke')),
        button('Cancel', () => { view.revokeOpen = false; view.focusNext = 'revoke-open'; clearSecrets('revoke-pass'); render(ctx); }, { id: 'revoke-cancel' })));
  }

  /** "Network: Devnet. …" plus a way to the other networks (or why there is none yet). */
  function networkLine() {
    const others = Object.values(NETWORKS).filter((n) => n.name !== NETWORK.name);
    return [
      `Network: ${NETWORK.label}. `,
      NETWORK.name === 'devnet' ? 'This is a test version on Flop\'s devnet: devnet FLOP has no value and earns nothing. ' : '',
      NETWORK.name === 'testnet' ? 'Testnet FLOP has no value. ' : '',
      ...others.map((n) => (n.status === 'live' ? h('a', { href: networkHref(n.name), id: `network-${n.name}` }, `Switch to ${n.label}`) : `${n.label}: not open yet.`)),
    ];
  }

  function header() {
    return h('header', {},
      h('a', { href: networkHref(NETWORK.name), class: 'brand', id: 'home-link' },
        h('img', { src: 'favicon.svg', alt: '', width: '22', height: '22' }),
        APP_NAME),
      h('span', { class: 'net-chip' }, NETWORK.label),
      ctx?.wallet ? h('span', { class: 'who', title: ctx.wallet.address },
        h('span', { class: 'mono' }, short(ctx.wallet.address)), ctx.balance ? [' ', h('strong', {}, flop(ctx.balance.planck))] : null) : null,
      NETWORK_NOTICE ? h('p', { class: 'notice', 'data-tone': 'warning', id: 'network-notice' }, NETWORK_NOTICE) : null);
  }

  function footer() {
    // While frozen (saving refused) this is the only way out, even before a wallet exists.
    const canForget = Boolean(ctx?.wallet) || view.stopped;
    const canAgents = agentsOpenable(ctx);
    return h('footer', {},
      // The site's home page lives at /; the logo stays a link to the app itself.
      h('a', { href: '/', id: 'home-site-link' }, 'Home'),
      h('a', { href: statsHref, id: 'stats-link' }, 'Public stats'),
      // Giving an agent a limit is a wallet action, not part of setting up this app's own spending,
      // so its way in lives here and works from any resting screen. Hidden while setup owns the key
      // (that screen's own results are handled by the setup states only, so opening it would drop
      // them) and on a network this build cannot read: the same rule OPEN_AGENTS asks.
      canAgents ? button('AI agents', () => app.dispatch({ type: 'OPEN_AGENTS' }), { class: 'text', id: 'open-agents' }) : null,
      h('span', {}, 'Independent app, not made by Flop Labs.'),
      canForget && !view.confirmForget ? button('Forget this device', () => {
        view.confirmForget = true;
        view.forgetJournal = null;
        view.focusNext = 'forget-cancel';
        render(ctx);
        app.journalSummary?.().then((summary) => { view.forgetJournal = summary; render(ctx); }).catch(() => {});
      }, { class: 'text', id: 'forget' }) : null,
      canForget && view.confirmForget ? forgetPanel() : null);
  }

  /** "Forget this device", confirmed in a danger panel that says what is deleted and what is not. */
  function forgetPanel() {
    const sessionActive = ctx?.session?.status === 'active';
    const pending = view.forgetJournal ? view.forgetJournal.unresolved + view.forgetJournal.openChannels : 0;
    return h('section', { class: 'status confirm', 'data-tone': 'danger', 'aria-labelledby': 'forget-title' },
      h('h2', { id: 'forget-title', class: 'title' }, ctx?.wallet ? `Forget this ${NETWORK.label} wallet on this device?` : 'Clear everything this app saved on this device?'),
      ctx?.wallet
        ? h('p', {}, `This deletes everything this app saved here for ${NETWORK.label}, including any older copy it kept. Wallets on other Flop networks stay. Only your backup file or your 12 words can bring this wallet back.`)
        : h('p', {}, 'This also clears any older copy it kept.'),
      sessionActive && view.stopped ? h('p', {}, 'Your spending limit stays active on Flop\'s chain until it ends.') : null,
      sessionActive && !view.stopped ? h('p', {}, 'Your spending limit stays active on Flop\'s chain after this. Turn off spending first if you won\'t use this app again.') : null,
      forgetNow(ctx?.state, view.stopped) ? null : h('p', {}, h('strong', { id: 'forget-stop-first' }, 'A payment is in progress: press Stop first, or let it settle. Forgetting now would lose the record this browser needs to get its FLOP back.')),
      pending > 0 ? h('p', {}, h('strong', { id: 'forget-journal' }, `This device also holds the recovery data of ${plural(pending, 'payment')} not settled yet; forgetting it can cost their reserved FLOP.`)) : null,
      h('div', { class: 'actions' },
        !view.stopped && revokeOffered(ctx)
          ? button('Turn off spending first', () => { view.confirmForget = false; view.revokeOpen = true; view.focusNext = 'revoke-pass'; render(ctx); }, { id: 'forget-revoke-first' }) : null,
        // During a batch the spend journal may be writing a purchase: Stop first (security audit, a28c8d9).
        forgetNow(ctx?.state, view.stopped)
          ? button('Yes, forget it', () => { view.confirmForget = false; view.mnemonic = null; app.dispatch({ type: 'FORGET_DEVICE' }); }, { class: 'danger solid', id: 'forget-yes' })
          : null,
        button('Cancel', () => { view.confirmForget = false; view.focusNext = 'forget'; render(ctx); }, { id: 'forget-cancel' })));
  }

  /** Tell screen readers what changed: the status line politely, a new error at once. Never the same text twice. */
  function announce() {
    const polite = document.getElementById('announce');
    const alert = document.getElementById('announce-alert');
    const status = statusFor(ctx, app.now())?.title ?? '';
    const warning = view.warning ?? '';
    const notice = noticeText(noticeFor(ctx)) ?? '';
    // Each part is said when it changes, never again with the other.
    const parts = [];
    if (status !== view.announced) { if (status) parts.push(status); view.announced = status; }
    if (warning !== view.announcedWarning) { if (warning) parts.push(warning); view.announcedWarning = warning; }
    if (notice !== view.announcedNotice) { if (notice) parts.push(notice); view.announcedNotice = notice; }
    // Only once the saved state is drawn, so a reload never reads out the answers it already holds.
    if (ctx) {
      const answers = answersToAnnounce(ctx, view.answersSeen);
      view.answersSeen = answers.seen;
      parts.unshift(...answers.say);
    }
    if (polite && parts.length) polite.textContent = parts.join('. ');
    // The user's own new mistake first, even when an older error box stands higher on the page.
    const shown = (view.localError ? explain(view.localError) : '') || (root.querySelector('.error')?.textContent ?? '');
    if (alert && shown !== view.alerted) { alert.textContent = shown; view.alerted = shown; }
  }

  /**
   * Re-render the whole screen, keeping focus and the cursor where the user was typing. Focus moves
   * only when its control is gone: into a panel that just opened, back to its opener, or to the new
   * screen's title. All of it now, never on a later frame (a deferred focus would race the user).
   */
  function render(next) {
    if (next) ctx = next;
    if (!ctx) return;
    const active = /** @type {HTMLInputElement|null} */ (document.activeElement);
    const focusId = active?.id;
    const sel = focusId && 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null;
    const step = stepOf(ctx.state);
    // replaceChildren would print a null as the word "null", so drop empty slots first.
    root.replaceChildren(...[
      header(),
      view.fatal ? h('p', { class: 'error fatal' }, view.fatal) : null,
      view.warning ? h('p', { class: 'warnline' }, view.warning) : null,
      h('main', { 'data-state': ctx.state, class: view.stopped ? 'stopped' : null, inert: view.stopped },
        step ? stepTrack(step) : null,
        ...(screens[ctx.state] ?? (() => [h('p', {}, ctx.state)]))()),
      footer(),
    ].filter(Boolean));
    const notice = document.getElementById('notice') ? null : noticeLine();
    if (notice) {
      const heading = root.querySelector('main h1');
      const below = heading?.nextElementSibling?.classList.contains('status') ? heading.nextElementSibling : heading;
      if (below) below.after(notice);
      else root.querySelector('main')?.prepend(notice);
    }
    const wanted = view.focusNext ? document.getElementById(view.focusNext) : null;
    const kept = focusId ? /** @type {HTMLInputElement|null} */ (document.getElementById(focusId)) : null;
    let placed = false;
    if (wanted) {
      wanted.focus();
      placed = document.activeElement === wanted;
    } else if (kept) {
      // The same control, rebuilt: keep the reader's place (no scrolling to it), except on a new screen.
      kept.focus({ preventScroll: !view.screenChanged });
      placed = document.activeElement === kept; // a control rebuilt disabled cannot hold focus
      try { if (placed && sel) kept.setSelectionRange(sel[0], sel[1]); } catch { /* not a text input */ }
    }
    if (!placed && (view.screenChanged || (active && active !== document.body))) {
      // The focused control is gone or disabled, or the screen changed: the title, never the top of the
      // page. A new screen scrolls to its title; within a screen the reader's place stays put.
      /** @type {HTMLElement|null} */ (root.querySelector('main h1'))?.focus({ preventScroll: !view.screenChanged });
    }
    // A typed secret lives exactly as long as its field is on the page, through every redraw.
    for (const id of Object.keys(view.drafts)) if (id !== 'task-input' && !document.getElementById(id)) delete view.drafts[id];
    for (const id of Object.keys(view.reveal)) if (!document.getElementById(id)) delete view.reveal[id];
    view.focusNext = null;
    view.screenChanged = false;
    // The tab says what the screen says: on a network with no faucet that is "Getting FLOP", never
    // "Get free FLOP" (review of a11c9eb).
    document.title = ctx.state === 'LANDING' ? APP_NAME : `${screenTitle(ctx.state) ?? APP_NAME} – ${APP_NAME}`;
    announce();
  }

  return {
    render,
    setBusy(types) { view.busy = types; render(); },
    warn(text) { view.warning = text; render(); },
    /** A red banner, or none. @param {string|null} text */
    fatal(text, kind = null) { view.fatal = text; view.fatalKind = text ? kind : null; render(); },
    /**
     * Nothing will run any more (the browser refused to save): freeze the screen (dimmed, not
     * clickable) instead of showing work that isn't happening. The footer stays usable.
     * @param {boolean} stopped
     */
    setStopped(stopped) { view.stopped = stopped; render(); },
    /** The screen that changes after a transition resets one-shot view bits. */
    onStateChange(prev, next) {
      if (prev !== next) {
        const sameScreen = SCREEN_TITLES[prev] === SCREEN_TITLES[next];
        if (!sameScreen) {
          view.screenChanged = true;
          // An open turn-off panel (and the passphrase typed into it) never follows the user to another screen.
          view.revokeOpen = false;
        }
        // One-shot bits and the Forget box (its payment summary may be stale) end with the state; typed
        // secrets end with their screen.
        leaveScreen(view, sameScreen);
      }
    },
  };
}
