// The payer: everything that moves money, one operation at a time (SPEC.md, both diagrams).
//  - ask(): validate, join or answer a repeated question, queue (≤ 8 waiting), then in the queue:
//    preflight → open a batch (LongSession; the payer lock may be busy: wait ≤ 2 min) → a turn through the
//    GuardedJournal (local limits) → answered / failed (not charged) / unknown (never re-sent).
//  - The batch settles 60 s after the last answer, 330 s after its channel opened, on settle(), when another
//    model is asked, after an unknown turn, or at stop(). Settling takes minutes and holds the queue.
//  - housekeeping (at start, every 60 s, every 30 s while a payment is unresolved, never during a batch):
//    reconcile the journal, copy answers it kept into the log, mark requests of a dead process unknown,
//    refund orphaned channels past their window.
// status() and result() read without waiting for the queue.
import { appendFileSync, readFileSync } from 'node:fs';
import { u8aToHex } from '@polkadot/util';
import { join } from 'node:path';
import { DIRECT, MAX_BATCH_SECONDS } from './shared/config.js';
import { formatFlop, PLANCK_PER_FLOP, toPlanck } from './shared/units.js';
import { readClaimRecord } from './claim.js';
import { requestDone, sessionProblem } from './flop-core.js';
import { dayTotal, GuardedJournal, LimitError, readLedger } from './guard.js';
import { turnOutcome, userMessage } from './outcome.js';
import { fingerprint, newRequestId, RequestLog } from './requests.js';

export const TIMINGS = Object.freeze({
  queueMax: 8,
  lockWaitMs: 120_000,
  lockRetryMs: 5_000,
  dedupWindowMs: 900_000,
  /** A repeat of a question whose failed attempt had bought a channel waits this long: its retry buys another. */
  retryCooldownMs: 60_000,
  staleWaitsMs: Object.freeze([10_000, 20_000, 40_000]),
  housekeepingMs: 60_000,
  frozenHousekeepingMs: 30_000,
  /** The official MCP client closes stdin, sends SIGTERM 2 s later and SIGKILL 2 s after that (client/stdio, 2.4.0). */
  shutdownGraceMs: 3_000,
});
/** Below the cheapest channel measured (0.59 FLOP for 600 s, 23 Nov): a cap left under it buys nothing. */
const MIN_LEFT_PLANCK = PLANCK_PER_FLOP / 2n;
/**
 * tryflop's own wallet pays its network fees itself: it never locks this much in a channel (DIRECT.feeMinPlanck, the
 * minimum the session key's fee money may fall to on the flop-mcp route: the existential deposit plus a few fees).
 */
export const WALLET_FEE_RESERVE_PLANCK = DIRECT.feeMinPlanck;
/** Below this a wallet cannot buy even the cheapest channel measured and still pay its fees. */
export const WALLET_MIN_BUY_PLANCK = MIN_LEFT_PLANCK + WALLET_FEE_RESERVE_PLANCK;

/**
 * @typedef {{ status: 'answered'|'failed'|'refused'|'unknown', reason: string, message: string, requestId?: string,
 *   answer?: string, paidPlanck?: bigint, channel?: string, miner?: string, model?: string, replayed?: boolean, settlesBy?: number }} AskResult
 * @typedef {{ prompt: string, model?: string, maxFlop?: string, maxTokens: number, system?: string, miner?: string }} AskInput
 *   miner: only this allowlisted miner (by id) may answer (tryflop's daily run tries them one at a time)
 */

/** A short, single-line message for logs and status (never a stack). @param {unknown} error */
const brief = (error) => String(/** @type {any} */ (error)?.message ?? error).replace(/\s+/g, ' ').slice(0, 200);

/** @param {string} reason @param {string} message @returns {AskResult} */
const refused = (reason, message) => ({ status: 'refused', reason, message });

/** @param {number} pid */
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {any} */ (error).code === 'EPERM';
  }
}

export class Payer {
  /**
   * @param {{ adapter: typeof import('./flop-node.js'), home: import('./home.js').Home, settings: import('./home.js').Settings,
   *   key: { address: string, pair: import('@polkadot/keyring/types').KeyringPair }, network: import('./shared/config.js').NetworkConfig,
   *   payersRoot: string, clock: { now(): number, sleep(ms: number, signal?: AbortSignal): Promise<unknown>, setTimer(ms: number, fn: () => void): () => void },
   *   log: (line: string) => void, isAlive?: (pid: number) => boolean, own?: boolean,
   *   miners?: readonly import('./shared/config.js').Miner[], run?: { maxChannels: number, budgetPlanck: bigint } }} deps
   *   own: tryflop's route: `key` is the wallet itself and `settings.owner` its address; it pays its own fees, and no
   *   session is read (SPEC.md "Asking as the wallet itself"). miners: who may be paid (default: the network's list).
   *   run: a daily run's caps, checked at each purchase: at most `maxChannels` channels and `budgetPlanck` in all
   */
  constructor({ adapter, home, settings, key, network, payersRoot, clock, log, isAlive = processAlive, own = false, miners, run }) {
    if (own && settings.owner !== key.address) throw new Error('tryflop pays from its own wallet: the owner must be the wallet');
    this.own = own;
    this.miners = miners ?? network.miners;
    this.run = run;
    /** Channels this payer bought (counted when the SDK journals a purchase, right before it is broadcast). */
    this.channelsAllowed = 0;
    /** When this payer started: a daily run's own spend is what the ledger shows from here on. */
    this.startedAt = clock.now();
    this.adapter = adapter;
    this.home = home;
    this.settings = settings;
    this.key = key;
    this.network = network;
    this.payersRoot = payersRoot;
    this.clock = clock;
    this.log = log;
    this.isAlive = isAlive;
    this.requests = new RequestLog({ file: home.requestsFile, answersDir: home.answersDir, now: () => clock.now() });
    /** @type {Promise<unknown>} */
    this.tail = Promise.resolve();
    this.waiting = 0;
    /** @type {Map<string, { promise: Promise<AskResult>, requestId: string, signal?: AbortSignal }>} */
    this.inflight = new Map();
    /** @type {any} */
    this.batch = undefined;
    /** @type {any} */
    this.settlingBatch = undefined;
    /** @type {Promise<any> | undefined} */
    this.settlePromise = undefined;
    this.frozen = false;
    this.stopping = false;
    /** @type {Map<string, { ready: boolean, checkedAt: number, problem?: string }>} */
    this.minerChecks = new Map();
    /** @type {any} */
    this.api = undefined;
    /** @type {Promise<any> | undefined} */
    this.connecting = undefined;
    /** @type {Promise<any> | undefined} */
    this.closing = undefined;
    this.connection = 'not connected yet';
    /** @type {(() => void) | undefined} */
    this.cancelHousekeeping = undefined;
  }

  /** Run `op` after every money operation queued before it. @template T @param {() => Promise<T>} op @returns {Promise<T>} */
  enqueue(op) {
    const run = this.tail.then(op);
    this.tail = run.catch(() => {});
    return run;
  }

  /** The chain connection: one per process, shared by everyone who needs it while it is being made. */
  ensureApi() {
    if (this.api) return Promise.resolve(this.api);
    if (!this.connecting) {
      this.connecting = this.adapter.connect(this.network).then((api) => {
        this.api = api;
        this.connection = 'ok';
        return api;
      }, (error) => {
        this.connection = brief(error);
        throw error;
      }).finally(() => { this.connecting = undefined; });
    }
    return this.connecting;
  }

  /** Connect (a failure is kept for status and retried later), then the first housekeeping. */
  async start() {
    await this.ensureApi().catch((error) => this.log(`connect: ${brief(error)}`));
    await this.housekeep();
  }

  // ── Asking ────────────────────────────────────────────────────────────────────────────────

  /**
   * @param {AskInput} input
   * @param {{ signal?: AbortSignal, progress?: (message: string) => void }} [options]
   * @returns {Promise<AskResult>}
   */
  ask(input, { signal, progress = () => {} } = {}) {
    const ceiling = this.settings.maxFlopPerAsk;
    let maxPlanck = ceiling;
    if (input.maxFlop !== undefined) {
      let wanted;
      try {
        wanted = toPlanck(input.maxFlop);
      } catch {
        wanted = -1n;
      }
      if (wanted <= 0n || wanted > ceiling) {
        return Promise.resolve(refused('max_flop', `max_flop must be more than 0 and at most ${formatFlop(ceiling)} FLOP (maxFlopPerAsk in config.json). Nothing was bought.`));
      }
      maxPlanck = wanted;
    }
    // The model first, then the miners that serve it: when no model is named, the default model's own miners
    // are the only ones tried, so an outage of the default can never quietly buy another model's answer. A named
    // miner (tryflop's daily run picks them one at a time) is the only one tried, with its own model.
    if (input.miner !== undefined && !this.miners.some((m) => m.id === input.miner)) {
      return Promise.resolve(refused('model_unknown', `No allowlisted Flop miner is called "${String(input.miner).slice(0, 40)}". Nothing was bought.`));
    }
    const named = input.miner === undefined ? undefined : this.miners.find((m) => m.id === input.miner);
    const model = named?.model ?? input.model ?? this.miners[0]?.model;
    const miners = named ? [named] : model === undefined ? [] : this.miners.filter((m) => m.model === model);
    if (!miners.length) {
      const models = [...new Set(this.miners.map((m) => m.model))].join(', ') || 'none';
      return Promise.resolve(refused('model_unknown', `No allowlisted Flop miner serves ${model === undefined ? 'any model' : `"${model}"`}. Models available: ${models}. Nothing was bought.`));
    }
    const print = fingerprint({ model, system: input.system, maxTokens: input.maxTokens, prompt: input.prompt });
    const joined = this.inflight.get(print);
    // A call whose own client cancelled it is not joined: the new ask must not inherit "cancelled".
    if (joined && !joined.signal?.aborted) return joined.promise;
    const earlier = this.requests.recent(print, TIMINGS.dedupWindowMs);
    if (earlier?.status === 'answered' && earlier.answer !== undefined) {
      const minutes = Math.max(1, Math.round((this.clock.now() - (earlier.finishedAt ?? earlier.at)) / 60_000));
      return Promise.resolve({
        status: 'answered', reason: 'repeat', requestId: earlier.id, answer: earlier.answer, paidPlanck: 0n, channel: earlier.channel,
        miner: earlier.miner, model, replayed: true,
        message: `The same question was answered ${minutes} minute(s) ago; this is that answer, not bought again.`,
      });
    }
    if (earlier?.status === 'unknown') {
      return Promise.resolve({
        status: 'unknown', reason: 'repeat_unknown', requestId: earlier.id,
        message: `${userMessage({ kind: 'unknown', reason: 'turn_unknown' }, { requestId: earlier.id })} This exact question was asked recently, so it was not sent again.`,
      });
    }
    // Another call's request still waiting here (this process, its client cancelled it) never blocks this
    // ask: that call is dropped before anything is bought when its turn comes.
    const queuedHere = this.inflight.get(print);
    const cancelledHere = earlier?.status === 'queued' && queuedHere?.requestId === earlier.id && queuedHere.signal?.aborted === true;
    if (!cancelledHere && (earlier?.status === 'running' || earlier?.status === 'queued')) {
      return Promise.resolve(refused('running_elsewhere', `This exact question is being asked right now (request ${earlier.id}), maybe in another Claude session. Nothing new was bought; call flop_result with that id.`));
    }
    // A question whose last attempt failed AFTER buying a channel is not retried at once: each retry can buy
    // another channel (run of 24 Nov 10:03 UTC: one question, three channels). A failed attempt that bought
    // nothing never waits: retrying it is free.
    // The newest FAILED-AND-PAID attempt of this exact question, by its finish time: a lookup by start time
    // would miss one that waited minutes, and one that picks any record could be shadowed by a later failure
    // that spent nothing (security reviews of 24 Nov).
    const lastFailure = this.requests.recentPaidFailure(print, TIMINGS.retryCooldownMs);
    // A clean miner refusal keeps the channel open (long-session.js: "the channel serves on"), so a retry that
    // would join that very batch costs nothing and must not wait: the wait and the 60 s idle close end
    // together, and waiting would let the close take the channel first (review, 24 Nov). The exception is
    // tied to that batch only — this process's own attempt, same model, still open and still able to take a
    // turn, same channel when both name one — so it can never let a purchase through (security review).
    const batchTakesThisRetry = Boolean(this.batch) && !this.batch.ending && this.batch.model === model && !this.batchPastDeadline();
    const retryReusesThisChannel = lastFailure?.reason === 'turn_refused'
      && lastFailure.pid === process.pid
      && batchTakesThisRetry
      && (lastFailure.channel === undefined || this.batch.channel === lastFailure.channel);
    if (lastFailure && !retryReusesThisChannel) {
      const since = this.clock.now() - /** @type {number} */ (lastFailure.finishedAt);
      if (since < TIMINGS.retryCooldownMs) {
        const seconds = Math.ceil((TIMINGS.retryCooldownMs - since) / 1000);
        return Promise.resolve(refused('retry_soon', `This exact question failed ${Math.max(1, Math.round(since / 1000))} second(s) ago and that attempt had already bought a channel, so asking again right away can buy another one. Nothing was bought now; try again in ${seconds} seconds, or call flop_result with ${lastFailure.id}.`));
      }
    }
    if (this.stopping) return Promise.resolve(refused('stopping', 'The connector is shutting down. Nothing was bought.'));
    if (this.waiting >= TIMINGS.queueMax) return Promise.resolve(refused('busy', 'Too many questions are already waiting. Nothing was bought; try again in a minute.'));

    const requestId = newRequestId(this.clock.now());
    this.requests.start({ id: requestId, fingerprint: print, model, promptChars: input.prompt.length, pid: process.pid, status: 'queued' });
    this.waiting += 1;
    const run = this.enqueue(async () => {
      this.waiting -= 1;
      return this.askOp({ ...input, model }, { requestId, maxPlanck, miners, signal, progress });
    }).catch((error) => {
      this.log(`ask ${requestId}: unexpected ${brief(error)}`);
      this.requests.finish(requestId, { status: 'unknown', reason: 'internal error' });
      return /** @type {AskResult} */ ({ status: 'unknown', reason: 'internal', requestId, message: userMessage({ kind: 'unknown', reason: 'internal' }, { requestId }) });
    }).finally(() => {
      // Only this call's own entry: a newer ask for the same question may already have replaced it.
      if (this.inflight.get(print)?.requestId === requestId) this.inflight.delete(print);
    });
    this.inflight.set(print, { promise: run, requestId, signal });
    return run;
  }

  /**
   * @param {AskInput & { model: string }} input
   * @param {{ requestId: string, maxPlanck: bigint, miners: any[], signal?: AbortSignal, progress: (m: string) => void }} context
   * @returns {Promise<AskResult>}
   */
  async askOp(input, { requestId, maxPlanck, miners, signal, progress }) {
    /** @param {AskResult} result @param {object} [extra] */
    const end = (result, extra = {}) => {
      if (result.status === 'answered') {
        this.requests.finish(requestId, { status: 'answered', answer: result.answer, paidPlanck: result.paidPlanck, channel: result.channel, miner: result.miner, replayed: result.replayed });
      } else {
        this.requests.finish(requestId, { status: result.status === 'refused' ? 'refused' : result.status, reason: result.reason, ...(result.paidPlanck ? { paidPlanck: result.paidPlanck } : {}), ...extra });
      }
      return { requestId, ...result };
    };
    if (signal?.aborted) return end(refused('cancelled', 'Cancelled before anything was bought.'));
    if (this.stopping) return end(refused('stopping', 'The connector is shutting down. Nothing was bought.'));
    this.requests.update(requestId, { status: 'running' });
    // A batch that ended in an unknown turn cannot serve again: close it before serving anyone (L2).
    const cancelled = () => end(refused('cancelled', 'Cancelled before anything was bought for this question.'));
    // A question for a named miner (tryflop's daily run) never goes to a batch open on another one.
    const otherMiner = input.miner !== undefined && this.batch && this.batch.miner.id !== input.miner;
    if (this.batch && (this.batch.ending || this.batch.model !== input.model || this.batchPastDeadline() || otherMiner)) await this.settleOp();
    if (signal?.aborted) return cancelled();
    if (!this.batch) {
      const opened = await this.openBatchFor(input.model, miners, { signal, progress });
      if (opened) return end(opened);
    }
    const batch = this.batch;
    if (signal?.aborted) {
      this.armIdle(batch); // a batch opened for nothing still closes on its own
      return cancelled();
    }
    batch.lastActivityAt = this.clock.now();
    batch.cancelIdle?.();
    const turnInput = { model: batch.slug, prompt: input.prompt, system: input.system, maxTokens: input.maxTokens };

    for (let attempt = 0; ; attempt += 1) {
      batch.guard.begin(requestId, maxPlanck);
      progress('Waiting for the miner\'s answer…');
      try {
        const turn = await this.adapter.runTurn(batch.session, turnInput, requestId);
        const { reserved } = batch.guard.end();
        this.noteSpends(batch, reserved);
        return end(this.answered(batch, turn, reserved.reduce((sum, r) => sum + r.amount, 0n)));
      } catch (error) {
        const { reserved, started } = batch.guard.end();
        this.noteSpends(batch, reserved);
        const state = batch.guard.state();
        const statusOf = (/** @type {string} */ tx) => state.entries.find((e) => e.txHash === tx)?.status;
        const unresolvedSpend = reserved.some((r) => ['pending', 'ambiguous'].includes(String(statusOf(r.txHash))));
        const outcome = turnOutcome(error, {
          started, unresolvedSpend, journalDone: requestDone(state, requestId), staleRetriesLeft: TIMINGS.staleWaitsMs.length - attempt,
        });
        if (outcome.kind === 'answered') {
          // The SDK journal holds the verified answer: its replay buys nothing (a 0 limit makes sure).
          batch.guard.begin(requestId, 0n);
          try {
            const turn = await this.adapter.runTurn(batch.session, turnInput, requestId);
            return end(this.answered(batch, { ...turn, replayed: true }, reserved.reduce((sum, r) => sum + r.amount, 0n)));
          } finally {
            batch.guard.end();
          }
        }
        if (outcome.kind === 'retry') {
          progress('Flop\'s chain is running behind; waiting before trying again (nothing was signed)…');
          await this.clock.sleep(TIMINGS.staleWaitsMs[attempt], signal).catch(() => {});
          if (signal?.aborted) {
            this.armIdle(batch);
            return cancelled();
          }
          continue;
        }
        const committed = reserved.filter((r) => statusOf(r.txHash) === 'succeeded');
        const boughtUnservedPlanck = committed.filter((r) => r.kind === 'open').reduce((sum, r) => sum + r.amount, 0n);
        // A channel this attempt bought that is already recorded as unusable: the batch has nothing left to serve with.
        const opened = new Set(committed.filter((r) => r.kind === 'open').map((r) => r.channel));
        const boughtOrphaned = state.channels.some((c) => opened.has(c.channel) && c.state === 'orphaned');
        const clockSkewMs = outcome.reason === 'stale_head' ? await this.clockSkew() : 0;
        if (outcome.kind === 'failed') {
          // The per-batch guard refused a second purchase in this batch, so the batch has nothing to serve with: the next question settles it first and starts a new one.
          // The same when the channel it bought cannot serve: without this, the next question would
          // be refused as a second purchase in a batch that cannot serve (review, 26 Nov).
          if (outcome.reason === 'per_batch' || boughtOrphaned) batch.ending = true;
          this.armIdle(batch);
          // An answer that was not charged may still have bought a channel. The SDK may keep it for the next
          // question or not, and records which only later, so the message states both endings and promises
          // neither (SPEC.md).
          return end({ status: 'failed', reason: outcome.reason, paidPlanck: committed.reduce((s, r) => s + r.amount, 0n), message: userMessage(outcome, { requestId, clockSkewMs, boughtUnservedPlanck, boughtOrphaned }) });
        }
        batch.ending = true; // this batch cannot serve again: the next question closes it first
        void this.settleBatch(batch);
        const message = userMessage(outcome, { requestId, clockSkewMs, boughtUnservedPlanck, boughtOrphaned });
        return end({ status: 'unknown', reason: outcome.reason, message }, { reason: outcome.reason });
      }
    }
  }

  /** @returns {AskResult} */
  answered(batch, turn, paidPlanck) {
    batch.answered.add(turn.channelId);
    batch.channel = turn.channelId;
    this.armIdle(batch);
    const settlesBy = this.settlesBy(batch);
    const bought = paidPlanck > 0n ? `This question bought a channel (${formatFlop(paidPlanck)} FLOP escrow); questions in the next few minutes share it.` : 'It used the channel already bought for this batch (no new cost).';
    return {
      status: 'answered', reason: 'answered', answer: turn.answer, paidPlanck, channel: turn.channelId, miner: batch.miner.id, model: batch.slug,
      replayed: Boolean(turn.replayed), settlesBy, message: bought,
    };
  }

  /** Remember the batch's purchases: a new channel restarts the 330 s clock. */
  noteSpends(batch, reserved) {
    const state = batch.guard.state();
    for (const spend of reserved) {
      if (spend.kind !== 'open') continue;
      // A purchase that failed at finality never took any FLOP.
      if (state.entries.find((e) => e.txHash === spend.txHash)?.status === 'failed') continue;
      batch.bought.add(spend.channel);
      // The window runs from the open on chain; the spend was signed just before it (M1).
      batch.channelOpenedAt = spend.at;
      batch.cancelDeadline?.();
      const left = Math.max(0, spend.at + MAX_BATCH_SECONDS * 1000 - this.clock.now());
      batch.cancelDeadline = this.clock.setTimer(left, () => { void this.settleBatch(batch); });
    }
  }

  batchPastDeadline() {
    const b = this.batch;
    return Boolean(b?.channelOpenedAt) && this.clock.now() >= b.channelOpenedAt + MAX_BATCH_SECONDS * 1000;
  }

  settlesBy(batch) {
    const idle = batch.lastActivityAt + this.settings.idleSettleSeconds * 1000;
    return batch.channelOpenedAt ? Math.min(idle, batch.channelOpenedAt + MAX_BATCH_SECONDS * 1000) : idle;
  }

  armIdle(batch) {
    batch.lastActivityAt = this.clock.now();
    const armedAt = batch.lastActivityAt;
    batch.cancelIdle?.();
    batch.cancelIdle = this.clock.setTimer(this.settings.idleSettleSeconds * 1000, () => {
      void this.enqueue(async () => {
        if (this.batch !== batch) return null;
        if (batch.lastActivityAt !== armedAt) { this.armIdle(batch); return null; }
        return this.settleOp();
      });
    });
  }

  async clockSkew() {
    try {
      const { timestampMs } = await this.adapter.finalizedInfo(await this.ensureApi());
      return this.clock.now() - timestampMs;
    } catch {
      return 0;
    }
  }

  /**
   * PREFLIGHT and OPENING_BATCH. Returns a refusal, or undefined with this.batch set.
   * @param {string} model @param {any[]} miners @param {{ signal?: AbortSignal, progress: (m: string) => void }} options
   * @returns {Promise<AskResult | undefined>}
   */
  async openBatchFor(model, miners, { signal, progress }) {
    let api;
    try {
      api = await this.ensureApi();
    } catch (error) {
      return refused('network', `Flop's network could not be reached (${brief(error)}). Nothing was bought.`);
    }
    const { owner } = this.settings;
    if (this.own) {
      progress('Checking the wallet…');
      let free;
      try {
        free = await this.adapter.freeBalance(api, owner);
      } catch (error) {
        return refused('network', `Flop's chain could not be read (${brief(error)}). Nothing was bought; try again.`);
      }
      if (free < WALLET_MIN_BUY_PLANCK) {
        return refused('no_flop', `The wallet ${owner} holds ${formatFlop(free)} FLOP; buying an answer needs at least ${formatFlop(WALLET_MIN_BUY_PLANCK)} (a channel plus network fees). Nothing was bought; the daily run claims Flop's free test FLOP for it.`);
      }
      if (this.run && this.channelsAllowed >= this.run.maxChannels) {
        return refused('per_run', `This run already bought its ${this.run.maxChannels} channel(s). Nothing more was bought.`);
      }
    } else {
      progress('Checking your spending limit…');
      let problem;
      let fees;
      try {
        problem = sessionProblem(await this.adapter.readSession(api, owner, this.key.address), { minLeftPlanck: MIN_LEFT_PLANCK });
        fees = await this.adapter.freeBalance(api, this.key.address);
      } catch (error) {
        return refused('network', `Flop's chain could not be read (${brief(error)}). Nothing was bought; try again.`);
      }
      const SESSION_REASON = { missing: 'session_missing', inactive: 'session_inactive', too_broad: 'session_too_broad', cap_used: 'cap_used' };
      if (problem) return refused(SESSION_REASON[problem], this.sessionMessage(problem));
      if (fees < DIRECT.feeMinPlanck) {
        return refused('fees', `The session key holds ${formatFlop(fees)} FLOP for network fees (it needs at least ${formatFlop(DIRECT.feeMinPlanck)}). Send it 0.5 FLOP from your wallet: ${this.key.address}. Nothing was bought.`);
      }
    }
    try {
      const today = dayTotal(readLedger(this.home.ledgerFile), this.clock.now());
      if (today >= this.settings.maxFlopPerDay) {
        return refused('per_day', `Today's limit on this computer (${formatFlop(this.settings.maxFlopPerDay)} FLOP, maxFlopPerDay in config.json) is used up. Nothing was bought.`);
      }
    } catch (error) {
      return refused('ledger_damaged', `${brief(error)} Nothing was bought.`);
    }
    progress('Checking the miner…');
    let chosen;
    for (const miner of miners) {
      try {
        const identity = await this.adapter.readInfoProof(miner, this.network.genesis);
        // The channel is pinned to the proof's model hash and, since SDK 0.10.0, that model's chain price sets
        // every turn's cost: a miner proving another model (name or registry hash) than its listed one is not
        // ready for this one. What the miner wrote goes to the log only: miner text never reaches Claude raw.
        const proved = identity.modelIdentity;
        const hash = proved?.modelHash instanceof Uint8Array ? u8aToHex(proved.modelHash) : undefined;
        if (proved?.requestedSlug !== miner.model || hash !== miner.modelHash) {
          this.log(`miner ${miner.id}: readiness proof names model ${JSON.stringify(String(proved?.requestedSlug).slice(0, 80))} ${hash ?? '(no hash)'}, not ${miner.model} ${miner.modelHash}`);
          throw new Error(`its readiness proof names another model than ${miner.model}`);
        }
        this.minerChecks.set(miner.id, { ready: true, checkedAt: this.clock.now() });
        chosen = { miner, ...identity };
        break;
      } catch (error) {
        this.minerChecks.set(miner.id, { ready: false, checkedAt: this.clock.now(), problem: brief(error) });
      }
    }
    if (!chosen) {
      const why = miners.map((m) => `${m.id}: ${this.minerChecks.get(m.id)?.problem ?? 'not ready'}`).join('; ');
      return refused('no_miner', `No Flop miner for ${model} is ready right now (${why}). Nothing was bought; try again later.`);
    }

    const guard = new GuardedJournal(this.adapter.openJournal(this.home, this.network.genesis, owner, this.payersRoot), {
      ledgerFile: this.home.ledgerFile, maxPerDayPlanck: this.settings.maxFlopPerDay, now: () => this.clock.now(),
      // A run's channels are counted once the SDK journaled the purchase: AFTER its own pre-sign checks (a stale
      // finalized head refuses inside prepare, after beforeSpend), so a refused attempt never uses up the run's one
      // channel before the stale-head retry (push-gate review, 27 Nov). Journaled counts even if its outcome is unknown.
      onReserved: (kind) => { if (kind === 'open') this.channelsAllowed += 1; },
    });
    /** @param {'open'|'topUp'} kind */
    const beforeSpendOwn = async (kind) => {
      // The wallet's free balance, fresh, right before this purchase: the guard compares the exact amount with it.
      // A failed read throws, so nothing is signed (fail closed).
      const free = await this.adapter.freeBalance(api, owner);
      const runLeft = this.runLeftPlanck(guard);
      if (kind === 'open' && free - WALLET_FEE_RESERVE_PLANCK < MIN_LEFT_PLANCK) {
        throw new LimitError('wallet_balance', `The wallet holds ${formatFlop(free)} FLOP, too little for a channel and its network fees.`);
      }
      guard.setChainLimits({ capLeftPlanck: free - WALLET_FEE_RESERVE_PLANCK, perTxPlanck: DIRECT.maxChannelPlanck, dailyLeftPlanck: runLeft, own: true });
    };
    /** @param {'open'|'topUp'} kind */
    const beforeSpend = async (kind) => {
      if (this.own) return beforeSpendOwn(kind);
      const view = await this.adapter.readSession(api, owner, this.key.address);
      // The 0.5 FLOP floor is for buying a NEW channel. A top-up keeps a channel this batch already bought
      // serving; held to the floor, it could not. The guard below still checks its exact amount (review, 26 Nov).
      const now = sessionProblem(view, { minLeftPlanck: kind === 'open' ? MIN_LEFT_PLANCK : 0n });
      // Worded like the chain's own refusals, so the shared classifier reads them (nothing is sent).
      if (now === 'missing') throw new Error('flopSessionKeys.SessionNotFound: the spending limit for this key is gone');
      if (now === 'inactive') throw new Error('flopSessionKeys.SessionExpired: the spending limit for this key has ended');
      if (now === 'too_broad') throw new Error('flopSessionKeys.PalletNotAllowed: the spending limit allows more than compute payments');
      if (now === 'cap_used') throw new Error('flopSessionKeys.SpendingCapExceeded: less than 0.5 FLOP of the spending limit is left');
      // The exact terms the chain will enforce, fresh, for the guarded journal's check of the exact amount
      // (it refuses before the SDK broadcasts anything above them; one read covers one purchase).
      guard.setChainLimits({
        capLeftPlanck: view.capPlanck - view.spentPlanck,
        perTxPlanck: view.perTxPlanck,
        // Not dailyCap - epochSpent: the chain clears epochSpent only on the session's next payment, so an
        // ended epoch still stores yesterday's number (flop-core.dailyLeftPlanck explains).
        dailyLeftPlanck: view.dailyLeftPlanck,
      });
    };
    // One batch buys at most one channel — the rule the agent app enforces with onePurchasePerBatch, which
    // cannot be used here as it stands: it latches on the ATTEMPT, and a purchase this connector's own limits
    // refuse before signing leaves the batch with nothing, still open and allowed to try again (a nearly used
    // spending limit, a used-up day). This counts what the batch actually BOUGHT, so any second purchase in a
    // batch is refused before it is signed, whatever asked for it (review of b3f21b5, 24 Nov).
    const beforeSpendOnce = async (kind) => {
      if (kind === 'open' && (this.batch?.bought.size ?? 0) > 0) {
        throw new LimitError('per_batch', 'This batch already bought its channel, and one batch buys at most one; a second channel was not bought.');
      }
      // A daily run's hard cap on channels, at the purchase itself (the SDK calls this right before it journals and
      // signs); a channel counts once the SDK journals its purchase (onReserved above).
      if (kind === 'open' && this.run && this.channelsAllowed >= this.run.maxChannels) {
        throw new LimitError('per_run', `This run may buy ${this.run.maxChannels} channel(s) and already did; no more was bought.`);
      }
      await beforeSpend(kind); // the session (or wallet) check and the fresh limits, for this purchase
    };
    const deadline = this.clock.now() + TIMINGS.lockWaitMs;
    for (;;) {
      try {
        const session = await this.adapter.openBatch({
          api, owner, sessionPair: this.key.pair, journal: guard, miner: chosen.miner, enclaveKey: chosen.enclaveKey,
          modelIdentity: chosen.modelIdentity, budgetPlanck: this.budgetFor(), beforeSpend: beforeSpendOnce, own: this.own,
        });
        this.batch = {
          session, guard, model, slug: chosen.modelIdentity.requestedSlug, miner: chosen.miner, answered: new Set(), bought: new Set(), ending: false,
          channel: undefined, channelOpenedAt: undefined, lastActivityAt: this.clock.now(), openedAt: this.clock.now(),
        };
        return undefined;
      } catch (error) {
        const locked = /** @type {any} */ (error)?.code === 'JOURNAL_LOCKED';
        if (locked && this.clock.now() < deadline && !signal?.aborted && !this.stopping) {
          progress('Another Claude session is paying with this wallet; waiting for it…');
          await this.clock.sleep(TIMINGS.lockRetryMs);
          continue;
        }
        if (locked) return refused('busy', 'Another Claude session on this computer has been paying with this wallet for over 2 minutes (or a crashed run left its lock behind; flop_status shows the lock folder). Nothing was bought; try again in a few minutes.');
        this.log(`open batch: ${brief(error)}`);
        return refused('open_failed', 'Flop\'s chain did not let the batch start (the miner or its model is not admitted right now). Nothing was bought; try again later.');
      }
    }
  }

  /**
   * What the SDK's own lifetime budget is set to for the next batch. flop-mcp: maxFlopTotal (config.json). tryflop: what
   * the ledger shows was ever reserved (the journal's never-decreasing debit, counted the same way) plus what this run
   * or this day may still spend, so the SDK itself refuses an escrow above that before it calls beforeSpend.
   */
  budgetFor() {
    if (!this.own) return this.settings.maxFlopTotal;
    const lines = readLedger(this.home.ledgerFile);
    const voided = new Set(lines.filter((l) => 'void' in l).map((l) => l.txHash));
    let ever = 0n;
    for (const line of lines) if (!('void' in line) && !voided.has(line.txHash)) ever += BigInt(line.amount);
    return ever + this.runLeftPlanck();
  }

  /**
   * What may still be spent now: the day's local limit minus the ledger's last 24 h, and for a daily run also its own
   * budget minus what it reserved. @param {GuardedJournal} [guard]
   */
  runLeftPlanck(guard) {
    void guard;
    const now = this.clock.now();
    const lines = readLedger(this.home.ledgerFile);
    const dayLeft = this.settings.maxFlopPerDay - dayTotal(lines, now);
    if (!this.run) return dayLeft > 0n ? dayLeft : 0n;
    const voided = new Set(lines.filter((l) => 'void' in l).map((l) => l.txHash));
    let runSpent = 0n;
    for (const line of lines) {
      if (!('void' in line) && !voided.has(line.txHash) && line.at >= this.startedAt) runSpent += BigInt(line.amount);
    }
    const runLeft = this.run.budgetPlanck - runSpent;
    const left = runLeft < dayLeft ? runLeft : dayLeft;
    return left > 0n ? left : 0n;
  }

  /** @param {'missing'|'inactive'|'too_broad'|'cap_used'} problem */
  sessionMessage(problem) {
    const address = this.key.address;
    return {
      missing: `Your wallet has not given this connector's key a spending limit yet. In your wallet, grant ${address} a limit for compute only (ComputeChannel). Nothing was bought.`,
      inactive: `The spending limit your wallet gave this connector's key (${address}) has ended (expired or revoked). Grant a new one from your wallet. Nothing was bought.`,
      too_broad: `The spending limit on this connector's key allows more than compute payments, so the connector will not use it. Grant ${address} a limit for compute only (ComputeChannel). Nothing was bought.`,
      cap_used: 'Less than 0.5 FLOP of your spending limit is left. Grant a new limit from your wallet. Nothing was bought.',
    }[problem];
  }

  // ── Settling ──────────────────────────────────────────────────────────────────────────────

  /** Settle `batch` when its turn in the queue comes, unless it is no longer the open one (timers, unknown turns). */
  settleBatch(batch) {
    return this.enqueue(() => (this.batch === batch ? this.settleOp() : Promise.resolve(null)));
  }

  /** Settle whatever batch is open (flop_settle); a settle already queued or running is joined. */
  settle() {
    if (this.closing) return this.closing;
    if (!this.settlePromise) {
      this.settlePromise = this.enqueue(() => this.settleOp()).finally(() => { this.settlePromise = undefined; });
    }
    return this.settlePromise;
  }

  /** @returns {Promise<{ status: 'nothing'|'settled'|'left_for_refund'|'unknown', channel?: string, message: string }>} */
  settleOp() {
    const batch = this.batch;
    if (!batch) return Promise.resolve({ status: /** @type {const} */ ('nothing'), message: 'No batch is open, so there is nothing to settle.' });
    this.closing = this.closeBatch(batch).finally(() => { this.closing = undefined; });
    return this.closing;
  }

  /** @returns {Promise<{ status: 'nothing'|'settled'|'left_for_refund'|'unknown', channel?: string, message: string }>} */
  async closeBatch(batch) {
    this.batch = undefined;
    batch.cancelIdle?.();
    batch.cancelDeadline?.();
    this.settlingBatch = batch;
    let summary;
    try {
      summary = await this.adapter.closeBatch(batch.session);
    } catch (error) {
      this.log(`settle: ${brief(error)}`);
      return { status: 'unknown', channel: batch.channel, message: 'The batch\'s close could not be confirmed; flop_status shows what Flop\'s chain says.' };
    } finally {
      this.settlingBatch = undefined;
    }
    this.frozen = summary.unresolved.length > 0;
    const served = [...batch.answered];
    if (!served.length) {
      const bought = [...batch.bought];
      if (!bought.length) return { status: 'nothing', message: 'The batch bought nothing that needed settling.' };
      return { status: 'left_for_refund', channel: bought[0], message: `The channel bought for this batch (${bought[0]}) served no answer; its escrow comes back to your wallet after its window (the connector asks for it).` };
    }
    const channel = batch.channel;
    if (summary.closed.includes(channel)) return { status: 'settled', channel, message: `Settled on Flop's chain: channel ${channel}.` };
    return { status: 'left_for_refund', channel, message: `Channel ${channel} was not settled by the miner; its unused escrow comes back to your wallet after the channel's window (the connector asks for it).` };
  }

  // ── Housekeeping ──────────────────────────────────────────────────────────────────────────

  /** Run one housekeeping pass in the queue (and schedule the next). */
  housekeep() {
    return this.enqueue(() => this.housekeepOp());
  }

  scheduleHousekeeping() {
    this.cancelHousekeeping?.();
    this.cancelHousekeeping = undefined;
    if (this.stopping) return;
    this.cancelHousekeeping = this.clock.setTimer(this.frozen ? TIMINGS.frozenHousekeepingMs : TIMINGS.housekeepingMs, () => { void this.housekeep(); });
  }

  async housekeepOp() {
    try {
      if (this.stopping || this.batch) return;
      // Requests of a process that is gone: never sent (queued) or unknown (running). Needs no lock.
      for (const request of this.requests.unresolved()) {
        if (request.pid === undefined || this.isAlive(request.pid)) continue;
        if (request.status === 'queued') this.requests.finish(request.id, { status: 'refused', reason: 'the connector stopped before this question was sent' });
        if (request.status === 'running') this.requests.finish(request.id, { status: 'unknown', reason: 'the connector stopped in the middle of this question' });
      }
      const api = await this.ensureApi();
      const journal = this.adapter.openJournal(this.home, this.network.genesis, this.settings.owner, this.payersRoot);
      try {
        const report = await this.adapter.recoverJournal(api, journal, this.requests.unresolved().map((r) => r.id));
        this.frozen = report.unresolved.length > 0;
        for (const [id, found] of Object.entries(report.answers)) {
          this.requests.finish(id, { status: 'answered', answer: found.answer, channel: found.channelId, replayed: true });
        }
      } catch (error) {
        if (/** @type {any} */ (error)?.code === 'JOURNAL_LOCKED') return; // another session is paying: next time
        this.log(`housekeeping (journal): ${brief(error)}`); // the refunds below still run
      }
      for (const refund of await this.adapter.refundOrphans(api, this.key.pair, journal)) {
        if (refund.outcome === 'refunded' || refund.outcome === 'unknown') {
          appendFileSync(join(this.home.dir, 'refunds.jsonl'), `${JSON.stringify({ channel: refund.channel, at: this.clock.now(), confirmed: refund.outcome === 'refunded' })}\n`, { mode: 0o600 });
        }
        if (refund.outcome === 'failed' || refund.outcome === 'unknown') this.log(`refund ${refund.channel}: ${refund.outcome}`);
      }
    } catch (error) {
      this.log(`housekeeping: ${brief(error)}`);
    } finally {
      this.scheduleHousekeeping();
    }
  }

  /** Channels the connector sent a timeout refund for: channel → confirmed (true) or not (false). */
  refundedChannels() {
    /** @type {Map<string, boolean>} */
    const refunds = new Map();
    try {
      for (const line of readFileSync(join(this.home.dir, 'refunds.jsonl'), 'utf8').split('\n').filter(Boolean)) {
        const { channel, confirmed } = JSON.parse(line);
        refunds.set(channel, refunds.get(channel) === true || confirmed !== false);
      }
    } catch {
      // no refunds yet
    }
    return refunds;
  }

  // ── Reading ───────────────────────────────────────────────────────────────────────────────

  /** claim.json as `flop-mcp claim` left it, or the problem reading it (never "never claimed" for a damaged file). */
  claimRecord() {
    try {
      const { claim, forward } = readClaimRecord(this.home.claimFile);
      return { claim, forward };
    } catch (error) {
      return { problem: brief(error) };
    }
  }

  /** @param {unknown} requestId */
  result(requestId) {
    return this.requests.get(requestId);
  }

  async status() {
    const { settings } = this;
    let usedToday;
    let committedTotal = 0n;
    let ledgerProblem;
    try {
      const lines = readLedger(this.home.ledgerFile);
      usedToday = dayTotal(lines, this.clock.now());
      const voided = new Set(lines.filter((l) => 'void' in l).map((l) => l.txHash));
      for (const line of lines) if (!('void' in line) && !voided.has(line.txHash)) committedTotal += BigInt(line.amount);
    } catch (error) {
      ledgerProblem = brief(error);
    }
    const open = this.batch ?? this.settlingBatch;
    /** @type {any} */
    const report = {
      own: this.own,
      network: this.network.name, sandbox: process.env.FLOP_MCP_SANDBOX ?? 'none', keyAddress: this.key.address, owner: settings.owner, payersRoot: this.payersRoot,
      connection: this.connection, session: null, sessionProblem: null, feeMoneyPlanck: undefined,
      limits: { perAskPlanck: settings.maxFlopPerAsk, perDayPlanck: settings.maxFlopPerDay, usedTodayPlanck: usedToday, totalPlanck: settings.maxFlopTotal, committedPlanck: committedTotal, ledgerProblem },
      batch: open ? { state: this.batch ? 'open' : 'settling', channel: open.channel, settlesBy: this.batch ? this.settlesBy(open) : undefined } : { state: 'idle' },
      frozen: this.frozen,
      // On a network whose faucet takes this key's own signed claim (testnet), where `flop-mcp claim` stands.
      faucet: this.network.quickGrant?.signed ? this.claimRecord() : undefined,
      ownerBalancePlanck: undefined,
      miners: this.miners.map((m) => ({ id: m.id, model: m.model, ...(this.minerChecks.get(m.id) ?? { ready: false, checkedAt: 0, problem: 'not checked yet' }) })),
      channels: [],
    };
    let api;
    try {
      api = await this.ensureApi();
    } catch {
      report.connection = this.connection; // why it failed
      return report;
    }
    report.connection = this.connection; // a fresh process (flop-mcp status) connects just now
    try {
      if (this.own) {
        // The wallet is the owner: no session to read, and its fee money is its own balance.
        report.ownerBalancePlanck = await this.adapter.freeBalance(api, settings.owner);
      } else {
        report.session = await this.adapter.readSession(api, settings.owner, this.key.address);
        report.sessionProblem = sessionProblem(report.session, { minLeftPlanck: MIN_LEFT_PLANCK });
        report.feeMoneyPlanck = await this.adapter.freeBalance(api, this.key.address);
        report.ownerBalancePlanck = await this.adapter.freeBalance(api, settings.owner);
      }
      const refunded = this.refundedChannels();
      const served = [...new Set([...this.requests.all().values()].filter((r) => r.status === 'answered' && r.channel).map((r) => String(r.channel)))].slice(-5);
      for (const channel of served) {
        let outcome;
        if (this.batch?.answered.has(channel)) outcome = 'open';
        else if (this.settlingBatch?.answered.has(channel)) outcome = 'settling';
        else {
          const state = await this.adapter.channelState(api, channel);
          const refund = refunded.get(channel);
          const closedOutcome = refund === undefined ? 'settled' : refund ? 'refunded' : 'closed';
          outcome = state === 'Closed' || state === 'gone' ? closedOutcome : state === 'Open' ? 'waiting_refund' : 'unknown';
        }
        report.channels.push({ channel, outcome });
      }
    } catch (error) {
      report.connection = brief(error);
    }
    return report;
  }

  // ── Stopping ──────────────────────────────────────────────────────────────────────────────

  /** Stop taking questions; give an open batch the grace period to start its close; then let go. @param {number} [graceMs] */
  async stop(graceMs = TIMINGS.shutdownGraceMs) {
    this.stopping = true;
    this.cancelHousekeeping?.();
    this.cancelHousekeeping = undefined;
    if (this.batch) void this.settleBatch(this.batch);
    const cancelWait = new AbortController();
    await Promise.race([this.tail, this.clock.sleep(graceMs, cancelWait.signal).catch(() => {})]);
    cancelWait.abort();
    this.batch?.cancelIdle?.();
    this.batch?.cancelDeadline?.();
    await this.api?.disconnect?.().catch(() => {});
  }
}
