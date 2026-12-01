// `tryflop daily` (SPEC.md "tryflop daily"): what the scheduler starts every day. This file is the INNER run's rules,
// SDK-free: src/tryflop.js wires the payer (src/payer.js, own wallet), the chain, the faucet claim (src/claim.js) and the
// scoring check (src/scoring.js) in as stand-in-able functions, so tests drive every edge without the network.
// The money rules are the payer's: nothing is ever re-sent, the chain decides an unknown outcome, every purchase is
// checked at the purchase itself (the run's channel cap and budget, the wallet's balance), and a daily run moves to the
// next miner only when nothing was bought for the question.
import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { writePrivateFile } from './home.js';
import { dailyQuestions } from './questions.js';
import { formatFlop, PLANCK_PER_FLOP } from './shared/units.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** A lock older than this belongs to a run that died without removing it (a run takes well under an hour). */
const STALE_LOCK_MS = 3 * HOUR_MS;
/** What the run never locks in a channel: the wallet's own network fees (payer.js WALLET_FEE_RESERVE_PLANCK). */
const FEE_RESERVE = PLANCK_PER_FLOP / 20n;

/** Mode caps (SPEC.md): channels per run and questions per channel. */
export const MODES = Object.freeze({
  /** Before scoring: the least spend that keeps the faucet flowing (one settled paid channel), one short question. */
  NOT_STARTED: Object.freeze({ maxChannels: 1, questionsPerChannel: 1, maxTokens: 300 }),
  /** Scoring on (or the faucet asks for the last grant to be spent first): the day's grant, on real questions. */
  ON: Object.freeze({ maxChannels: 8, questionsPerChannel: 4, maxTokens: 500 }),
});

/** Payer refusals and failures that bought nothing for THIS question and say nothing about other miners. */
/** Refusals that mean "this miner's deposit is more than the run's budget or the wallet holds": a cheaper one may fit. */
const DEPOSIT_TOO_BIG = new Set(['budget', 'per_run', 'wallet_balance']);
const NEXT_MINER = new Set(['no_miner', 'open_failed', 'miner_rejected', 'turn_refused', 'price_ceiling', 'not_sent', 'allowance', 'too_large', 'stale_head', 'busy']);

/**
 * @typedef {{ lastCompletedDay?: string, lastRunAt?: number, lastResult?: string, lastPaidAnswer?: { at: number, miner: string,
 *   channel: string, settled: string }, scoring?: { state: string, activationBlock: number | null, checkedAt: number, why: string },
 *   rolloverNeeded?: boolean, failedDays?: number, lastFailedDay?: string, history?: Array<{ day: string, answers: number, spentPlanck: string }>,
 *   nextClaimAt?: number, askedDay?: string, askedCount?: number }} DailyState
 *   askedDay/askedCount: how many of the day's questions already went out (answered, unknown, or failed after a purchase),
 *   so a later run the same day starts after them and never sends one again (review of ef43de4)
 *   nextClaimAt: when the faucet's 24 h from the last claim end. The scheduler fires at the same minute each day and a claim
 *   is stamped seconds after it, so the next day's first trigger often lands just inside the window: a later trigger the
 *   day's run waits for it (CLAIM_WAIT_MS) and any later trigger claims on its own (claimDue; push-gate reviews, 27 Nov:
 *   without both, the daily run claimed every other day)
 */

/** @param {string} file @returns {DailyState} */
export function readDailyState(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** @param {string} file @param {DailyState} state */
export const writeDailyState = (file, state) => writePrivateFile(file, `${JSON.stringify(state, null, 2)}\n`);

/** The local calendar day of `ms`, as YYYY-MM-DD (the scheduler's day). @param {number} ms */
export function localDay(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Days since 1970 in local time (the question rotation). @param {number} ms */
export const localDayNumber = (ms) => {
  const d = new Date(ms);
  return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS);
};

/**
 * Is a run due? Not when today's run already completed. Otherwise yes once the chosen time of day has come, or at once
 * when a whole day was missed (a computer that slept through it).
 * @param {{ now: number, state: DailyState, hour: number, minute: number }} o
 */
export function isDue({ now, state, hour, minute }) {
  const today = localDay(now);
  if (state.lastCompletedDay === today) return false;
  const d = new Date(now);
  if (d.getHours() * 60 + d.getMinutes() >= hour * 60 + minute) return true;
  const yesterday = localDay(now - DAY_MS);
  return !state.lastCompletedDay || state.lastCompletedDay < yesterday;
}

/** A day's run whose claim is due within this long waits for it, under its lock, and claims in the same run. */
export const CLAIM_WAIT_MS = 30 * 60_000;

/**
 * Should a trigger that runs no full pass (its day is done, or its time has not come) still claim? Yes once the faucet's
 * next possible claim is at most CLAIM_WAIT_MS away, on any day (claimWithWait then waits for it): a claim stamped
 * seconds after a trigger is never pushed to a later trigger, nor a day (push-gate reviews 2 and 3, 27 Nov).
 * @param {{ now: number, state: DailyState }} o
 */
export function claimDue({ now, state }) {
  return Number.isSafeInteger(state.nextClaimAt) && now + CLAIM_WAIT_MS >= /** @type {number} */ (state.nextClaimAt);
}

/**
 * Claim; when the faucet's next possible claim (the 24 h from the last grant, or its own retry time) is at most
 * CLAIM_WAIT_MS away, wait for it ONCE and claim again. Each call goes through claim.js's decision, which reads claim.json
 * afresh: it never sends inside the faucet's window and never re-sends a claim whose outcome is unknown.
 * @param {{ claim: () => Promise<{ outcome: string, reason?: string, nextClaimAt?: number }>, now: () => number,
 *   sleep?: (ms: number) => Promise<unknown>, log: (line: string) => void }} o
 */
export async function claimWithWait({ claim, now, sleep, log }) {
  const first = await claim();
  const next = first.nextClaimAt;
  const waitable = first.outcome === 'granted_earlier' || first.outcome === 'refused_earlier' || first.outcome === 'refused';
  if (!sleep || !waitable || !Number.isSafeInteger(next) || /** @type {number} */ (next) - now() > CLAIM_WAIT_MS) return first;
  const ms = Math.max(0, /** @type {number} */ (next) - now()) + 5_000;
  log(`Flop's faucet can be asked again at ${new Date(/** @type {number} */ (next)).toISOString()}: waiting ${Math.ceil(ms / 1000)} s to claim in this run`);
  await sleep(ms);
  return claim();
}

/**
 * One daily run at a time: an exclusive lock file holding this process's id. A lock whose process is gone, or that is
 * older than 3 hours, is taken over.
 * @param {string} file @param {{ now: number, pid: number, isAlive: (pid: number) => boolean }} o
 * @returns {(() => void) | null} the release, or null when another live run holds it
 */
export function takeLock(file, { now, pid, isAlive }) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(file, 'wx', 0o600);
      writeSync(fd, JSON.stringify({ pid, at: now }));
      closeSync(fd);
      return () => { try { unlinkSync(file); } catch { /* already gone */ } };
    } catch (error) {
      if (/** @type {any} */ (error).code !== 'EEXIST') throw error;
      let held;
      try {
        held = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        held = null;
      }
      const alive = held && Number.isInteger(held.pid) && held.pid !== pid && isAlive(held.pid) && now - Number(held.at) < STALE_LOCK_MS;
      if (alive) return null;
      try { unlinkSync(file); } catch { /* raced: try again */ }
    }
  }
  return null;
}

/**
 * @typedef {{ question: string, status: string, reason?: string, miner?: string, channel?: string, answer?: string,
 *   paidPlanck?: bigint, requestId?: string }} AskedQuestion
 * @typedef {{ status: 'done'|'partial'|'skipped'|'failed', reason: string, mode?: 'ON'|'NOT_STARTED', scoringWhy?: string,
 *   claim?: { outcome: string, reason?: string }, asked: AskedQuestion[], settled?: { status: string, channel?: string, message: string }[],
 *   balancePlanck?: bigint, spentPlanck: bigint }} DailyResult
 */

/**
 * The run itself (after the lock and the due check: src/tryflop.js holds those). Every dependency is injected.
 * @param {{
 *   now: () => number,
 *   topic: string,
 *   miners: readonly { id: string, model: string }[],
 *   grantPlanck: bigint,
 *   state: DailyState,
 *   connect: () => Promise<void>,
 *   reconcile: () => Promise<{ frozen: boolean }>,
 *   finalizedNumber: () => Promise<bigint>,
 *   balance: () => Promise<bigint>,
 *   scoring: (ourFinalized: bigint | null) => Promise<{ mode: 'ON'|'NOT_STARTED', state: string, activationBlock: number | null, why: string }>,
 *   claim: () => Promise<{ outcome: string, reason?: string, nextClaimAt?: number }>,
 *   sleep?: (ms: number) => Promise<unknown>,
 *   makePayer: (run: { maxChannels: number, budgetPlanck: bigint }) => { ask: (input: any) => Promise<any>, settle: () => Promise<any> },
 *   save?: (state: DailyState) => void,
 *   log: (line: string) => void,
 * }} deps
 * @returns {Promise<DailyResult>}
 */
export async function runDailyPass(deps) {
  const { now, topic, miners, grantPlanck, state, log } = deps;
  /** @type {DailyResult} */
  const result = { status: 'failed', reason: '', asked: [], spentPlanck: 0n };
  try {
    await deps.connect();
  } catch (error) {
    result.reason = `Flop's network could not be reached (${brief(error)}).`;
    return result;
  }
  let frozen = false;
  try {
    ({ frozen } = await deps.reconcile());
  } catch (error) {
    log(`reconcile: ${brief(error)}`);
  }
  let finalized = null;
  try {
    finalized = await deps.finalizedNumber();
  } catch (error) {
    log(`finalized head: ${brief(error)}`);
  }
  const scoring = await deps.scoring(finalized);
  result.mode = scoring.mode;
  result.scoringWhy = scoring.why;
  state.scoring = { state: scoring.state, activationBlock: scoring.activationBlock, checkedAt: now(), why: scoring.why };

  // CLAIM: Flop's faucet, for this wallet, under the claim diagram's rules (never twice within a day, never re-sent).
  let claim;
  try {
    // The scheduler fires at the same minute every day and a claim is stamped seconds after it, so today's window often
    // ends moments after this run starts: wait for it here instead of skipping a day's grant.
    claim = await claimWithWait({ claim: deps.claim, now, sleep: deps.sleep, log });
  } catch (error) {
    claim = { outcome: 'error', reason: brief(error) };
  }
  result.claim = claim;
  // A claim not asked for (`daily --no-claim`: the FLOP came from elsewhere) changes nothing the faucet decides.
  if (claim.outcome !== 'skipped') state.nextClaimAt = Number.isSafeInteger(/** @type {any} */ (claim).nextClaimAt) ? /** @type {any} */ (claim).nextClaimAt : undefined;
  if (claim.outcome === 'granted_now' || claim.outcome === 'granted_earlier') state.rolloverNeeded = false;
  // Flop's faucet names it `agent_spend_missing` ("the next grant needs a finalized spend of the last one", flop.network
  // /llms.txt, read 27 Nov 2026); any reason naming a rollover counts too.
  if ((claim.outcome === 'refused' || claim.outcome === 'refused_earlier') && /agent_spend_missing|rollover/i.test(claim.reason ?? '')) state.rolloverNeeded = true;

  if (frozen) {
    result.status = 'partial';
    result.reason = 'A payment is still being confirmed on Flop\'s chain, so nothing new was bought this time.';
    return result;
  }
  let balance;
  try {
    balance = await deps.balance();
  } catch (error) {
    result.reason = `The wallet's balance could not be read (${brief(error)}).`;
    return result;
  }
  result.balancePlanck = balance;
  // The mode's caps. Before scoring, one channel keeps the faucet flowing; if the faucet asked for the last grant to be
  // spent first (rollover), the day's grant is spent like in ON (it earns nothing until scoring starts: status says so).
  const spendAll = scoring.mode === 'ON' || state.rolloverNeeded === true;
  const mode = spendAll ? MODES.ON : MODES.NOT_STARTED;
  const usable = balance - FEE_RESERVE;
  const budget = spendAll ? (usable < grantPlanck ? usable : grantPlanck) : (usable < 2n * PLANCK_PER_FLOP ? usable : 2n * PLANCK_PER_FLOP);
  if (budget < PLANCK_PER_FLOP / 2n) {
    // Done for today only when no more FLOP can come today (the faucet refused, or already gave today's grant); a
    // faucet that was not serving, an unreadable chain or a claim still on its way is retried 6 and 12 hours later
    // (review, 27 Nov: the faucet sat at its floor for all of 26 Nov).
    const busy = claim.reason === 'faucet_busy'; // the faucet asked for a retry later today (claim.js BUSY_RETRY_MS)
    const settledForToday = !busy && ['refused', 'refused_earlier', 'granted_earlier', 'granted_now'].includes(claim.outcome);
    result.status = settledForToday ? 'done' : 'partial';
    const why = claim.outcome === 'held' || claim.outcome === 'not_arrived' ? ' (a faucet claim is still on its way)'
      : claim.outcome === 'skipped' ? ' (the faucet was not asked: --no-claim)'
        : settledForToday ? '' : ' (the faucet could not be asked; a later run tries again)';
    result.reason = `The wallet holds ${formatFlop(balance)} FLOP: too little to buy an answer yet${why}.`;
    return result;
  }

  const payer = deps.makePayer({ maxChannels: mode.maxChannels, budgetPlanck: budget });
  // The day's questions after those an earlier run already sent today: none is ever sent twice.
  const day = localDay(now());
  const already = state.askedDay === day && Number.isSafeInteger(state.askedCount) ? /** @type {number} */ (state.askedCount) : 0;
  const questions = dailyQuestions(topic, localDayNumber(now()), already + mode.maxChannels * mode.questionsPerChannel).slice(already);
  // After the run: questions answered, plus the one an unknown or failed-after-purchase turn used; a question refused
  // before anything was sent (no miner, the caps) is not counted, so the next run asks it.
  const consumed = () => { state.askedDay = day; state.askedCount = already + q + (stop === 'unknown' || stop === 'failed' ? 1 : 0); };
  /** @type {{ status: string, channel?: string, message: string }[]} */
  const settled = [];
  let stop = '';
  let stopReason = '';
  let q = 0;
  let minerIndex = 0;
  for (let channel = 0; channel < mode.maxChannels && !stop && q < questions.length; channel += 1) {
    let answeredHere = 0;
    for (let i = 0; i < mode.questionsPerChannel && q < questions.length; i += 1) {
      const question = questions[q];
      let answered = false;
      // Recorded as sent before it can be: a run stopped while this question is out (a re-install, a crash) never sends
      // it again; a question that then turns out never to have left is only skipped (review of 2b3a0ff).
      state.askedDay = day;
      state.askedCount = already + q + 1;
      deps.save?.(state);
      // Next miner only when nothing was bought for this question, and only before this channel served anything.
      while (!answered && minerIndex < miners.length) {
        const miner = miners[minerIndex];
        const r = await payer.ask({ prompt: question, maxTokens: mode.maxTokens, miner: miner.id });
        /** @type {AskedQuestion} */
        const entry = { question, status: r.status, reason: r.reason, miner: r.miner ?? miner.id, channel: r.channel, requestId: r.requestId, paidPlanck: r.paidPlanck ?? 0n };
        if (r.status === 'answered') entry.answer = r.answer;
        result.asked.push(entry);
        result.spentPlanck += r.paidPlanck ?? 0n;
        if (r.status === 'answered') {
          answered = true;
          answeredHere += 1;
          log(`answered by ${entry.miner} on channel ${entry.channel} (request ${r.requestId}${(r.paidPlanck ?? 0n) > 0n ? `, bought the channel for ${formatFlop(r.paidPlanck)} FLOP` : ''})`);
          continue;
        }
        // The payer's own words (fixed texts and its own checks' reasons; never a miner's raw text).
        log(`${miner.id}: ${r.status} (${r.reason}): ${String(r.message ?? '').replace(/\s+/g, ' ').slice(0, 400)}`);
        const boughtNothing = (r.paidPlanck ?? 0n) === 0n;
        // This miner's deposit does not fit what is left (the run's budget, the wallet) and nothing was bought this run
        // yet: a cheaper miner may fit, so it sits out (28 Nov: antju2 asks 1.73 FLOP, ecamli-testnet 0.945).
        if (boughtNothing && answeredHere === 0 && result.spentPlanck === 0n && DEPOSIT_TOO_BIG.has(String(r.reason)) && minerIndex + 1 < miners.length) { minerIndex += 1; continue; }
        if (r.reason === 'per_run' || r.reason === 'per_day' || r.reason === 'no_flop' || r.reason === 'wallet_balance' || r.reason === 'budget') { stop = 'cap'; stopReason = String(r.reason); break; }
        if (boughtNothing && answeredHere === 0 && NEXT_MINER.has(String(r.reason))) { minerIndex += 1; continue; }
        // Unknown, or failed after a purchase: never re-sent; the chain decides. Stop spending this run.
        stop = r.status === 'unknown' ? 'unknown' : 'failed';
        break;
      }
      if (!answered) { if (!stop) stop = 'no_miner'; break; }
      q += 1;
    }
    if (answeredHere > 0 || stop) {
      try {
        settled.push(await payer.settle());
      } catch (error) {
        settled.push({ status: 'unknown', message: brief(error) });
      }
    }
  }
  result.settled = settled;
  consumed();
  const answers = result.asked.filter((a) => a.status === 'answered').length;
  if (answers > 0) {
    const last = [...result.asked].reverse().find((a) => a.status === 'answered');
    const settle = [...settled].reverse().find((s) => s.channel === last?.channel);
    state.lastPaidAnswer = { at: now(), miner: String(last?.miner), channel: String(last?.channel), settled: settle?.status ?? 'unknown' };
  }
  if (stop === 'unknown') {
    result.status = 'partial';
    result.reason = 'An answer\'s outcome is not confirmed yet; it is never re-sent. Flop\'s chain decides, and the next run checks.';
  } else if (answers === 0) {
    result.status = 'partial';
    result.reason = stop === 'no_miner' ? 'No listed miner could take a question right now; nothing was bought. The next run tries again.' : 'No question was answered this time.';
  } else if (spendAll && DAY_LIMIT_REASONS.has(stopReason) && channelsOf(result.asked) < mode.maxChannels && budget - result.spentPlanck >= oneChannel(result.asked)) {
    // ON, stopped by a spending cap although this run's own budget could still pay one more channel and it had channels
    // left: the rolling 24 h limit (Claude's own asks share it) was full, and a later trigger spends the rest once it
    // frees. A run stopped by its own budget is done: the next trigger would buy nothing, and the day would never end
    // (review of 6be8437). The reasons alone cannot tell the two apart (the SDK's `budget` and the guard's `per_run` both
    // stand for the smaller of the run's budget and the day's limit). Claude's asks during the run count against the
    // run in the payer (its ledger since the run began) but not in `spentPlanck`: that case is partial too, on purpose,
    // since they used the shared day's limit, and the later triggers try again once it frees (at most two more a day).
    result.status = 'partial';
    result.reason = `${answers} paid answer${answers === 1 ? '' : 's'}; the day's cap stopped the rest for now.`;
  } else {
    result.status = 'done';
    result.reason = `${answers} paid answer${answers === 1 ? '' : 's'}.`;
  }
  return result;
}

/** The payer's refusals that can mean the rolling 24 h limit (shared with Claude's asks) is full. */
const DAY_LIMIT_REASONS = new Set(['per_day', 'budget', 'per_run']);

/** The channels this run used. @param {{ channel?: string }[]} asked */
const channelsOf = (asked) => new Set(asked.filter((a) => a.channel).map((a) => a.channel)).size;

/**
 * What one more channel costs, as this run saw it: the largest single payment it made (a channel's escrow), and never
 * less than the payer's own floor for a purchase (0.5 FLOP).
 * @param {{ paidPlanck?: bigint }[]} asked
 */
function oneChannel(asked) {
  let most = PLANCK_PER_FLOP / 2n;
  for (const a of asked) if ((a.paidPlanck ?? 0n) > most) most = /** @type {bigint} */ (a.paidPlanck);
  return most;
}

/** @param {unknown} error */
function brief(error) {
  return String(/** @type {any} */ (error)?.message ?? error).replace(/\s+/g, ' ').slice(0, 200);
}
