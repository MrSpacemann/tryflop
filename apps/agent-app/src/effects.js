// Runs the machine's effects: saving, chain calls, the faucet, paying miners, timers.
// Rules it enforces (see SPEC.md and test/effects.test.js):
//  - Effects run in the order given. PERSIST is synchronous; if the browser refuses to save,
//    nothing after it runs and the app stops (its safety rests on "saved before sent").
//  - Each request that can spend or grant is sent at most once; failures come back as events.
//  - The unlocked owner key lives only in `unlocked`, is cleared by LOCK_KEY, WIPE, a failed save, or
//    after 5 min.
//  - Direct pay: one LongSession (`live`) at a time, and everything that uses the spend journal or
//    the session key (open, turns, close, reconcile, refunds, the fee sweep) runs in one queue.
import { u8aToHex } from '@polkadot/util';
import { APP, DIRECT, NETWORK } from './config.js';
import { causeText, classifyDirectError } from './direct-core.js';
import { agentRows } from './agents-core.js';
import { wipeState } from './storage.js';
import { pairFromSessionSeed, signText } from './wallet.js';

const SYNC = new Set(['PERSIST', 'LOCK_KEY', 'WIPE', 'SCHEDULE']);
/** What the card says about a turn-off that failed for sure, by who stopped it (agents-core failedBy). */
const REVOKE_REFUSED = Object.freeze({ chain: 'AGENT_REVOKE_FAILED', node: 'AGENT_REVOKE_NOT_ACCEPTED', before: 'AGENT_REVOKE_NOT_SIGNED' });
/**
 * A failure nobody can place (no known `by`) is treated as unknown: it waits for the chain, and never
 * reads "nothing was sent" or "the chain refused" (review, 26 Nov, round 4).
 * @param {{outcome: string, by?: string, message?: string, detail?: string}} sent
 */
const unplaced = (sent) => (sent.outcome === 'failed' && !Object.hasOwn(REVOKE_REFUSED, String(sent.by)) ? { ...sent, outcome: 'unknown' } : sent);
const AUTO_LOCK_MS = 5 * 60_000;
const text = (e) => (e instanceof Error ? e.message : String(e));
/** A send result's message with the node's own reason, for the console. @param {{ message?: string, detail?: string }} r */
const withCause = (r) => `${r.message ?? ''}${r.detail ? ` (cause: ${r.detail})` : ''}`;
/** The fields of a chain session lookup the machine keeps. */
const chainSession = (info) => ({
  ...(info.expiresAtBlock ? { expiresAtBlock: info.expiresAtBlock } : {}),
  ...(info.capPlanck ? { capPlanck: info.capPlanck, perTxPlanck: info.perTxPlanck, dailyPlanck: info.dailyPlanck } : {}),
});

/**
 * @param {{
 *   getCtx: () => import('./machine.js').Ctx,
 *   dispatch: (event: import('./machine.js').Event) => Promise<void>,
 *   persist: (ctx: import('./machine.js').Ctx) => void,
 *   flop: { freeBalance: Function, claimQuickGrant: Function, claimSignedGrant: Function, waitForBalance: Function, grantSession: Function,
 *           findSession: Function, revoke: Function, nodeHealthy: Function, prepareFeeTransfer: Function,
 *           eraPassed: Function, sweepFees: Function, listOwnerSessions: Function, freeBalances: Function,
 *           txIncluded: Function, prepareGrant: Function, prepareRevoke: Function, prepareAgentFeeTransfer: Function,
 *           revokePlain: Function, bestBlock: Function },
 *   direct: { readInfoProof: Function, openDirect: Function, runTurn: Function, closeDirect: Function,
 *           recoverJournal: Function, refundOrphans: Function, releaseDirect: Function, answerFromJournal: Function },
 *   journals: { open: (who: {genesis: string, owner: string}) => Promise<any>,
 *           summary: (who: {genesis: string, owner: string}) => Promise<{unresolved: number, openChannels: number, debitedPlanck: string}>,
 *           wipe: (genesis: string) => Promise<void> },
 *   connectClient: () => Promise<{api: any}>,
 *   registerStats: (payload: {owner: string, delegate: string, signature: string, network: string}) => Promise<void>,
 *   store: Storage | {length: number, key: Function, removeItem: Function},
 *   now: () => number,
 *   setTimer: (fn: () => void, ms: number) => any,
 *   clearTimer: (id: any) => void,
 *   onFatal: (error: Error) => void,
 *   onWiped?: () => void,
 *   onBusy?: (busy: string[]) => void,
 *   onWarn?: (what: string, error: unknown) => void,
 * }} deps
 */
export function createEffectRunner(deps) {
  const { getCtx, dispatch, flop, direct, journals } = deps;
  const pending = new Set();
  const busy = new Map();
  const timers = new Set();
  let fatal = false;
  let autoLock = null;

  const unlocked = {
    pair: null,
    set(pair) {
      this.clear();
      this.pair = pair;
      autoLock = deps.setTimer(() => this.clear(), AUTO_LOCK_MS);
    },
    get() { return this.pair; },
    clear() {
      if (autoLock != null) deps.clearTimer(autoLock);
      autoLock = null;
      if (this.pair) { try { this.pair.lock(); } catch { /* already locked */ } }
      this.pair = null;
    },
  };

  const warn = (what, error) => deps.onWarn?.(what, error);
  const api = async () => (await deps.connectClient()).api;

  // ── Direct pay: the open LongSession, the signed fee transfers, and one queue ──────────────
  /** before: channels the journal held unsettled when this batch opened (its report names only new ones). */
  /** purchases.opened: true from the moment this batch's one purchase passed its last check (it is journaled and signed next). */
  /** @type {null|{session: any, delegate: string, model: string, before?: Set<string>, journal?: any, purchases?: {opened: boolean}}} */
  let live = null;
  /** Signed, not yet sent fee transfers, by hash (memory only: a reload makes them "unknown"). */
  const preparedFees = new Map();
  /** The agent fee transfers signed but not sent yet, by transaction hash (never the app's own map). */
  const preparedAgentFees = new Map();
  /** Agents' limits signed but not sent yet, by transaction hash (memory only: a reload never sends them). */
  const preparedGrants = new Map();
  /** Agents' turn-offs signed but not sent yet, by transaction hash (memory only, likewise). */
  const preparedRevokes = new Map();
  let refunding = false;
  let lane = Promise.resolve();
  /** Run `fn` after everything already queued that touches the journal or the session key. */
  const inLane = (fn) => {
    const run = lane.then(fn, fn);
    lane = run.catch(() => {});
    return run;
  };
  const who = (ctx) => ({ genesis: NETWORK.genesis, owner: ctx.wallet.address });
  let journalCache = null;
  /** One journal object per wallet: the LongSession and the reconcile share its lock. */
  const journalFor = async (ctx) => {
    // Work queued before "Forget this device" still holds the old context: it must never open (and
    // so re-create) the forgotten wallet's journal.
    if (getCtx().wallet?.address !== ctx.wallet?.address) throw new Error('this wallet was forgotten on this device');
    if (journalCache?.owner !== ctx.wallet.address) journalCache = { owner: ctx.wallet.address, journal: await journals.open(who(ctx)) };
    return journalCache.journal;
  };
  /** Whether this batch may have bought a channel: only a purchase hook that never passed says no. */
  const boughtIn = (batch) => batch.purchases?.opened !== false;
  /** Refused before signing: this miner's escrow would pass what is left of the limit (another may cost less). */
  const ESCROW_OVER_LIMIT = /^opening escrow \d+ would pass the lifetime budget/;
  /** Refusals before anything was sent for a turn (the machine puts the task back). */
  const BLOCKED = new Set(['frozen', 'locked', 'fees', 'session_ended', 'budget', 'limits', 'stale_head', 'refused']);
  /**
   * The first allowlisted miner, in list order and not in `skip`, whose signed proof says ready for the
   * model the allowlist names for it (its name, and its hash in the chain's model registry), or null. The
   * channel is pinned to the proof's model hash and, since SDK 0.10.0, that model's chain price sets
   * every turn's cost: a miner proving another model is passed over before anything is bought.
   * @param {ReadonlySet<string>} [skip]  ids of miners that refused this round before anything was bought
   */
  const readyMiner = async (skip = new Set()) => {
    for (const miner of NETWORK.miners) {
      if (skip.has(miner.id)) continue;
      try {
        const proof = await direct.readInfoProof(miner);
        const id = proof.modelIdentity;
        if (id?.requestedSlug !== miner.model || !(id.modelHash instanceof Uint8Array) || u8aToHex(id.modelHash) !== miner.modelHash) {
          throw new Error(`the miner's readiness proof names another model than ${miner.model}`);
        }
        return { miner, ...proof };
      } catch (error) {
        warn(`miner ${miner.id}`, error);
      }
    }
    return null;
  };

  /** The journal's record of a request whose answer was verified and saved, or null. */
  async function answeredInJournal(ctx, requestId) {
    try {
      const request = (await journalFor(ctx)).state().requests?.[requestId];
      return request?.status === 'done' ? request : null;
    } catch (error) {
      warn('journal read', error);
      return null;
    }
  }

  /**
   * The key to sign refunds with (`timeout` is permissionless): the current session key, or a replaced
   * one when only that holds fee money (a new session's key has none until its fee step lands).
   */
  async function refundSigner(chainApi, ctx) {
    const keys = [ctx.session, ...(ctx.retiredKeys ?? [])];
    for (const k of keys) {
      try {
        if ((await flop.freeBalance(chainApi, k.delegate)) >= DIRECT.feeMinPlanck) return pairFromSessionSeed(k.seed);
      } catch (error) {
        warn('refund signer', error);
      }
    }
    return pairFromSessionSeed(ctx.session.seed); // none funded: the current key tries, and the pass is retried
  }

  /** Refund orphaned channels now (callers are in the lane); reports only when something happened. */
  async function refundNow(chainApi, ctx, journal, sessionPair) {
    if (refunding) return;
    refunding = true;
    try {
      const results = await direct.refundOrphans(chainApi, sessionPair, journal);
      if (results.length) await dispatch({ type: 'REFUNDS_DONE', delegate: ctx.session.delegate, results });
    } finally {
      refunding = false;
    }
  }

  /** @type {Record<string, (effect: any) => any>} */
  const handlers = {
    PERSIST: () => deps.persist(getCtx()),
    LOCK_KEY: () => unlocked.clear(),
    WIPE: () => {
      unlocked.clear();
      for (const id of timers) deps.clearTimer(id);
      timers.clear();
      wipeState(/** @type {Storage} */ (deps.store));
      // A batch under way is abandoned (the confirmation named its payments): let go of the
      // journal's one-spender lock, so its writes stop and a restored wallet can spend again.
      live = null;
      journalCache?.journal.release?.().catch((error) => warn('journal release', error));
      journalCache = null;
      preparedFees.clear();
      // This network's spend journals go too (the confirmation said so); best effort, never blocks the wipe.
      journals.wipe(NETWORK.genesis).catch((error) => warn('journal wipe', error));
      fatal = false; // nothing of the old state is left; the next save will show whether storage works
      deps.onWiped?.();
    },
    SCHEDULE: (e) => {
      const id = deps.setTimer(() => { timers.delete(id); dispatch(e.event); }, Math.max(0, e.at - deps.now()));
      timers.add(id);
    },

    READ_BALANCE: async () => {
      const ctx = getCtx();
      if (!ctx.wallet) return;
      try {
        const chainApi = await api();
        const planck = await flop.freeBalance(chainApi, ctx.wallet.address);
        // With an active session, also what it has spent on-chain ("spent so far" on the screen).
        let spent = null;
        if (ctx.session?.status === 'active') {
          try {
            const info = await flop.findSession(chainApi, ctx.wallet.address, ctx.session.delegate);
            if (info.found && info.spentPlanck != null) spent = { delegate: ctx.session.delegate, sessionSpentPlanck: String(info.spentPlanck) };
          } catch (error) {
            warn('session spent', error);
          }
        }
        await dispatch({ type: 'BALANCE', planck: String(planck), address: ctx.wallet.address, ...(spent ?? {}) });
      } catch (error) {
        warn('balance', error);
      }
    },

    // Faucet results name their attempt, session results their session key, enrollment its wallet:
    // the machine ignores a result for something it no longer holds (forgotten meanwhile).
    CLAIM_FAUCET: async (e) => {
      const address = getCtx().wallet.address;
      const { attemptId } = e;
      // A signed claim (testnet's agent lane) needs this wallet's own key, unlocked on the screen just
      // before. Without it nothing is asked, and nothing was sent: "unavailable" puts the claim clock back.
      const signer = NETWORK.quickGrant.signed ? unlocked.get() : null;
      if (NETWORK.quickGrant.signed && signer?.address !== address) {
        await dispatch({ type: 'FAUCET_RESULT', attemptId, status: 'unavailable', error: 'Your wallet was locked before the claim could be signed, so nothing was sent. Enter your passphrase and try again.' });
        return;
      }
      let chainApi;
      try {
        chainApi = await api();
        const before = await flop.freeBalance(chainApi, address);
        await dispatch({ type: 'FAUCET_BASELINE', attemptId, planck: String(before) });
      } catch (error) {
        // Nothing has been sent yet, so this is "unavailable": a retry is safe.
        await dispatch({ type: 'FAUCET_RESULT', attemptId, status: 'unavailable', error: text(error) });
        return;
      }
      if (fatal) return;
      let result;
      try {
        result = signer ? await flop.claimSignedGrant(signer) : await flop.claimQuickGrant(chainApi, address);
      } catch (error) {
        result = { status: 'unknown', error: text(error) };
      }
      await dispatch({ type: 'FAUCET_RESULT', attemptId, ...result });
    },

    WAIT_FOR_BALANCE: async (e) => {
      const address = getCtx().wallet.address;
      try {
        const r = await flop.waitForBalance(await api(), address, BigInt(e.targetPlanck), APP.balanceWaitMs);
        await dispatch(r.arrived ? { type: 'BALANCE_ARRIVED', planck: String(r.planck), address } : { type: 'BALANCE_TIMEOUT', planck: String(r.planck), address });
      } catch (error) {
        warn('balance', error);
        await dispatch({ type: 'BALANCE_TIMEOUT', planck: null, address });
      }
    },

    // A key saved from an earlier try (`reused`) may have landed after all: ask the chain before and,
    // if the chain refuses (SessionAlreadyExists), after sending, so it never loops on "failed".
    SUBMIT_SESSION: async (e) => {
      const ctx = getCtx();
      const { delegate } = ctx.session;
      const pair = unlocked.get();
      if (!pair) {
        await dispatch({ type: 'SESSION_RESULT', delegate, outcome: 'failed', message: 'The wallet locked before signing. Enter your passphrase again.' });
        return;
      }
      let chainApi;
      try {
        chainApi = await api();
      } catch (error) {
        await dispatch({ type: 'SESSION_RESULT', delegate, outcome: 'failed', message: `No connection to Flop, so nothing was sent: ${text(error)}` });
        return;
      }
      // Found and active: adopt it with the chain's own limits. Found but ended (it landed late and ran
      // out): "ended", so the next try uses a fresh key instead of being refused forever.
      const onChain = async () => {
        try {
          const info = await flop.findSession(chainApi, ctx.wallet.address, delegate);
          if (!info.found) return null;
          return info.active ? { outcome: 'ok', ...chainSession(info) } : { outcome: 'ended' };
        } catch (error) {
          warn('session lookup', error);
          return null;
        }
      };
      /** @type {any} */
      let result = e.reused ? await onChain() : null;
      let fromChain = result != null;
      if (!result) {
        try {
          result = await flop.grantSession(chainApi, pair, ctx.session);
        } catch (error) {
          result = { outcome: 'unknown', message: text(error), detail: causeText(error) };
        }
        if (e.reused && result.outcome === 'failed') {
          const seen = await onChain();
          if (seen) [result, fromChain] = [seen, true];
        }
      }
      // A session counts as made only once the chain shows it active. Anything else is unknown, and
      // RECONCILE_SESSION looks again (found and ended → a fresh key; not found → failed).
      if (result.outcome === 'ok' && !fromChain) {
        let info = null;
        try {
          info = await flop.findSession(chainApi, ctx.wallet.address, delegate);
        } catch (error) {
          warn('session lookup', error);
        }
        result = info?.found && info.active
          ? { ...result, ...chainSession(info) }
          : { outcome: 'unknown', ...(result.txHash ? { txHash: result.txHash } : {}), message: 'The session was sent, but the chain does not show it active yet.' };
      }
      // The SDK's own text goes to the console: the screen keeps only a code once the chain check ran.
      if (result.outcome === 'unknown' || result.outcome === 'failed') warn(`session ${result.outcome}`, withCause(result));
      await dispatch({ type: 'SESSION_RESULT', delegate, ...result });
    },

    RECONCILE_SESSION: async () => {
      const ctx = getCtx();
      if (!ctx.session || !ctx.wallet) return;
      const { delegate } = ctx.session;
      try {
        const r = await flop.findSession(await api(), ctx.wallet.address, delegate);
        await dispatch({ type: 'RECONCILE_RESULT', delegate, found: r.found, active: r.active, ...(r.found ? chainSession(r) : {}) });
      } catch (error) {
        await dispatch({ type: 'RECONCILE_RESULT', delegate, found: false, error: text(error) });
      }
    },

    REGISTER_STATS: async () => {
      const ctx = getCtx();
      if (ctx.session?.status !== 'active' || ctx.session.listOnStats === false || !ctx.wallet) return;
      const message = `flop-agent-app/register/v1:${NETWORK.genesis}:${ctx.wallet.address}:${ctx.session.delegate}`;
      try {
        await deps.registerStats({ owner: ctx.wallet.address, delegate: ctx.session.delegate, signature: signText(ctx.session.seed, message), network: NETWORK.name });
        await dispatch({ type: 'STATS_REGISTERED', delegate: ctx.session.delegate });
      } catch (error) {
        warn('stats registration', error); // retried on the next page load
      }
    },

    HEALTH_CHECK: async () => {
      const online = typeof navigator === 'undefined' || navigator.onLine !== false;
      let ok = false;
      if (online) {
        try {
          ok = (await flop.nodeHealthy(await api())) && (await readyMiner()) != null;
        } catch (error) {
          warn('health', error);
        }
      }
      await dispatch({ type: 'HEALTH_RESULT', ok });
    },

    // ── Fee money for the session key ───────────────────────────────────────────────────────
    PREPARE_FEES: async () => {
      const ctx = getCtx();
      if (!ctx.wallet || ctx.session?.status !== 'active') return;
      const { delegate } = ctx.session;
      const failed = (message) => dispatch({ type: 'FEE_RESULT', delegate, outcome: 'failed', message });
      let chainApi;
      try {
        chainApi = await api();
      } catch (error) {
        await failed(`No connection to Flop, so nothing was sent: ${text(error)}`);
        return;
      }
      // Enough already (a reused key, or an earlier transfer that landed): nothing to send.
      try {
        if ((await flop.freeBalance(chainApi, delegate)) >= DIRECT.feeMinPlanck) {
          await dispatch({ type: 'FEE_RESULT', delegate, outcome: 'ok', skipped: true });
          return;
        }
      } catch (error) {
        warn('fee balance', error);
      }
      const pair = unlocked.get();
      if (!pair) {
        await failed('The wallet locked before signing. Enter your passphrase again.');
        return;
      }
      let prepared;
      try {
        prepared = await flop.prepareFeeTransfer(chainApi, pair, delegate, DIRECT.feeFloatPlanck);
      } catch (error) {
        await failed(text(error)); // nothing was signed or sent
        return;
      }
      preparedFees.set(prepared.txHash, prepared);
      // The machine saves the hash, then asks for SEND_FEES.
      await dispatch({ type: 'FEE_PREPARED', delegate, txHash: prepared.txHash, eraBirth: prepared.eraBirth, eraPeriod: prepared.eraPeriod });
    },

    SEND_FEES: async (e) => {
      const delegate = getCtx().session?.delegate;
      const prepared = preparedFees.get(e.txHash);
      preparedFees.delete(e.txHash);
      if (!prepared) {
        await dispatch({ type: 'FEE_RESULT', delegate, outcome: 'unknown', message: 'The page reloaded before the fee transfer was sent; the chain decides.' });
        return;
      }
      const sent = await prepared.send();
      // The SDK's own text goes to the console: FEE_RECONCILED soon replaces the error on screen.
      if (sent.outcome !== 'ok') warn(`fee transfer ${sent.outcome}`, withCause(sent));
      await dispatch({ type: 'FEE_RESULT', delegate, ...sent });
    },

    RECONCILE_FEES: async () => {
      const ctx = getCtx();
      const fee = ctx.session?.fee;
      if (!fee || !ctx.session) return;
      const { delegate } = ctx.session;
      try {
        const chainApi = await api();
        const balance = await flop.freeBalance(chainApi, delegate);
        const passed = fee.eraBirth == null ? true : await flop.eraPassed(chainApi, fee.eraBirth, fee.eraPeriod ?? 64);
        await dispatch({ type: 'FEE_RECONCILED', delegate, balancePlanck: String(balance), eraPassed: passed });
      } catch (error) {
        warn('fee reconcile', error);
        await dispatch({ type: 'FEE_RECONCILED', delegate, balancePlanck: '0', eraPassed: false }); // looked at again in 20 s
      }
    },

    // ── AI agents: limits given to outside programs ────────────────────────────────────────
    /** The chain's own answer: every session this wallet has, plus the fee money on each agent. */
    READ_AGENT_SESSIONS: async () => {
      const ctx = getCtx();
      if (!ctx.wallet) return;
      try {
        const chainApi = await api();
        const read = await flop.listOwnerSessions(chainApi, ctx.wallet.address);
        // This app's own spending keys are not agents; their limits are on their own screen.
        // Every key this app ever made, its current one and the ones still to be swept. A swept key
        // leaves retiredKeys, and its old on-chain limit would otherwise appear as an "AI agent"
        // (review of 059d460, 24 Nov).
        const own = new Set([...(ctx.ownKeys ?? []), ctx.session?.delegate, ...(ctx.retiredKeys ?? []).map((k) => k.delegate)].filter(Boolean));
        const addresses = [...new Set([
          ...read.sessions.map((s) => s.delegate),
          ...(ctx.agents.grants ?? []).map((g) => g.delegate),
        ])].filter((a) => !own.has(a));
        // One multi read for every agent's float, never one call per agent.
        const fees = await flop.freeBalances(chainApi, addresses);
        const rows = agentRows({
          sessions: read.sessions, grants: ctx.agents.grants ?? [], fees,
          ownAddresses: [...own], feeMinPlanck: DIRECT.feeMinPlanck,
          // The key the app still spends with is never an agent (a retired one is shown while counted).
          currentKey: ctx.session && ctx.session.status !== 'revoked' ? ctx.session.delegate : null,
          bestBlock: read.bestBlock, blockMs: read.blockMs, epochLengthBlocks: read.epochLengthBlocks,
        });
        // The chain's own cap counts records whose `active` flag is set; turned-off rows stay in
        // storage for ever, so counting every row would refuse a new limit that is allowed.
        await dispatch({ type: 'AGENTS_LISTED', rows, sessionCount: read.sessions.filter((x) => x.active).length, maxDays: read.maxDays });
      } catch (error) {
        warn('agent sessions', error); // the list keeps what it last read; nothing is signed
      }
    },
    /**
     * The agent's limit, signed but not sent. Look first: a session this wallet already has for that
     * address is taken. The machine saves the hash and era, then asks for SEND_AGENT_SESSION.
     */
    SUBMIT_AGENT_SESSION: async (e) => {
      const ctx = getCtx();
      const failed = (message, code) => dispatch({ type: 'AGENT_SESSION_RESULT', delegate: e.delegate, outcome: 'failed', ...(code ? { code } : {}), message });
      let chainApi;
      try {
        chainApi = await api();
      } catch (error) {
        return failed(`No connection to Flop, so nothing was sent: ${text(error)}`);
      }
      // Look first, before asking for the passphrase: a live session for this address is refused by
      // the chain anyway (`SessionAlreadyExists`), and the user should learn that without typing
      // anything. A revoked or expired row is overwritten happily (proven on devnet, 24 Nov).
      try {
        const known = await flop.findSession(chainApi, ctx.wallet.address, e.delegate);
        if (known.found && known.active) return failed('That address already has a live limit from this wallet.', 'ALREADY_HAS_LIMIT');
      } catch (error) {
        warn('agent session lookup', error); // go on: the chain refuses a duplicate itself
      }
      const pair = unlocked.get();
      if (!pair) return failed('The wallet locked before signing. Enter your passphrase again.');
      let prepared;
      try {
        prepared = await flop.prepareGrant(chainApi, pair, e);
      } catch (error) {
        // Nothing was signed or sent. A stale finalized head is the device clock or the network, never
        // the chain refusing; the limit has no other way to go (its fee money follows it).
        return failed(text(error), classifyDirectError(error) === 'stale_head' ? 'AGENT_STALE_HEAD' : undefined);
      }
      preparedGrants.set(prepared.txHash, prepared);
      await dispatch({ type: 'AGENT_SESSION_PREPARED', delegate: e.delegate, txHash: prepared.txHash, eraBirth: prepared.eraBirth, eraPeriod: prepared.eraPeriod });
    },
    /** Send the limit the machine has saved (hash and era): sent at most once. */
    SEND_AGENT_SESSION: async (e) => {
      const prepared = preparedGrants.get(e.txHash);
      preparedGrants.delete(e.txHash);
      if (!prepared) {
        await dispatch({ type: 'AGENT_SESSION_RESULT', delegate: e.delegate, outcome: 'unknown', message: 'The page reloaded before the limit was sent; the chain decides.' });
        return;
      }
      const result = await prepared.send();
      if (result.outcome === 'failed') {
        const message = result.message ?? '';
        const code = /SessionRotationLimited/i.test(message) ? 'SESSION_ROTATION_LIMITED' : undefined;
        if (code) warn('agent session refused', withCause(result));
        await dispatch({ type: 'AGENT_SESSION_RESULT', delegate: e.delegate, outcome: 'failed', ...(code ? { code } : {}), message });
        return;
      }
      if (result.outcome === 'unknown') warn('agent session unknown', withCause(result));
      await dispatch({ type: 'AGENT_SESSION_RESULT', delegate: e.delegate, ...result });
    },
    /**
     * An unconfirmed limit: live on chain means it landed. Anything else is settled only by its era and
     * the block it would be in: one "not found" from a node that lags, or while it is still in the
     * pool, proves nothing (review, 26 Nov).
     */
    RECONCILE_AGENT_SESSION: async (e) => {
      const ctx = getCtx();
      if (!ctx.wallet) return;
      const grants = ctx.agents?.grants ?? [];
      const grant = [...grants].reverse().find((g) => g.delegate === e.delegate);
      try {
        const chainApi = await api();
        // The era FIRST, then the row: once the era is over nothing can land after it, so a row read
        // afterwards is final. Read the other way round, a limit landing between the two reads was
        // called "never landed" (review, 26 Nov). A limit saved without its era (an older build) has
        // no end to wait for: only the chain's own row can ever settle it, so it is never called lost.
        const passed = grant?.eraBirth == null ? true : await flop.eraPassed(chainApi, grant.eraBirth, grant.eraPeriod ?? 64);
        const r = await flop.findSession(chainApi, ctx.wallet.address, e.delegate);
        if (r.found && r.active) {
          await dispatch({ type: 'AGENT_RECONCILED', delegate: e.delegate, found: true, active: true });
          return;
        }
        let included = null;
        if (passed && grant?.txHash && grant.eraBirth != null) {
          try {
            included = await flop.txIncluded(chainApi, grant.txHash, grant.eraBirth, grant.eraPeriod ?? 64);
          } catch (error) {
            warn('agent session inclusion', error);
          }
        }
        await dispatch({ type: 'AGENT_RECONCILED', delegate: e.delegate, found: r.found, active: false, eraPassed: passed, ...(included == null ? {} : { included }) });
      } catch (error) {
        await dispatch({ type: 'AGENT_RECONCILED', delegate: e.delegate, found: false, error: text(error) });
      }
    },
    /** The agent's fee money: signed before it is sent, so an unknown outcome is settled by balance and era. */
    PREPARE_AGENT_FEES: async (e) => {
      const ctx = getCtx();
      const failed = (message) => dispatch({ type: 'AGENT_FEE_RESULT', delegate: e.delegate, outcome: 'failed', message });
      const pair = unlocked.get();
      if (!pair) return failed('The wallet locked before signing. Enter your passphrase again.');
      let chainApi;
      try {
        chainApi = await api();
      } catch (error) {
        return failed(`No connection to Flop, so nothing was sent: ${text(error)}`);
      }
      // The balance before anything is sent: a top-up is "arrived" when this rises, never because the
      // agent already held enough (review of 059d460, 24 Nov).
      let beforePlanck = null;
      try {
        beforePlanck = await flop.freeBalance(chainApi, e.delegate);
      } catch (error) {
        warn('agent fee balance', error);
      }
      // A top-up is judged on the balance RISING, so without the starting figure its outcome can
      // never be settled honestly: do not sign one (review of f8e6ec9, 24 Nov).
      if (e.topUp && beforePlanck == null) return failed('Could not read the agent\'s balance, so nothing was sent. Try again.');
      // Enough already (a reused key, or an earlier transfer that landed): nothing to send. A top-up
      // asked for by the user sends what the panel said it would, whatever the agent holds.
      if (!e.topUp) {
        if (beforePlanck != null && beforePlanck >= DIRECT.feeMinPlanck) {
          await dispatch({ type: 'AGENT_FEE_RESULT', delegate: e.delegate, outcome: 'ok', skipped: true });
          return;
        }
      }
      let prepared;
      try {
        prepared = await flop.prepareAgentFeeTransfer(chainApi, pair, e.delegate, DIRECT.feeFloatPlanck);
      } catch (error) {
        return failed(text(error)); // nothing was signed or sent
      }
      preparedAgentFees.set(prepared.txHash, prepared);
      await dispatch({
        type: 'AGENT_FEE_PREPARED', delegate: e.delegate, txHash: prepared.txHash,
        eraBirth: prepared.eraBirth, eraPeriod: prepared.eraPeriod,
        ...(beforePlanck == null ? {} : { beforePlanck: String(beforePlanck) }),
      });
    },
    SEND_AGENT_FEES: async (e) => {
      const prepared = preparedAgentFees.get(e.txHash);
      preparedAgentFees.delete(e.txHash);
      if (!prepared) {
        await dispatch({ type: 'AGENT_FEE_RESULT', delegate: e.delegate, outcome: 'unknown', message: 'The page reloaded before the fee money was sent; the chain decides.' });
        return;
      }
      const sent = await prepared.send();
      if (sent.outcome !== 'ok') warn(`agent fee transfer ${sent.outcome}`, withCause(sent));
      await dispatch({ type: 'AGENT_FEE_RESULT', delegate: e.delegate, ...sent });
    },
    RECONCILE_AGENT_FEES: async (e) => {
      try {
        const chainApi = await api();
        const balance = await flop.freeBalance(chainApi, e.delegate);
        const grant = (getCtx().agents?.grants ?? []).find((g) => g.delegate === e.delegate);
        const fee = grant?.fee;
        const passed = fee?.eraBirth == null ? true : await flop.eraPassed(chainApi, fee.eraBirth, fee.eraPeriod ?? 64);
        // The balance alone cannot say "it never arrived": an agent spends what it holds, so no rise
        // proves nothing. Once its era is over, ask the only thing that can answer — the block the
        // transaction would be in. Without this, a transfer that landed for a spending agent was
        // called lost and could be sent twice (security review, 24 Nov).
        let included = null;
        if (passed && fee?.txHash) {
          try {
            included = await flop.txIncluded(chainApi, fee.txHash, fee.eraBirth ?? 0, fee.eraPeriod ?? 64);
          } catch (error) {
            warn('agent fee inclusion', error);
          }
        }
        await dispatch({ type: 'AGENT_FEE_RECONCILED', delegate: e.delegate, balancePlanck: String(balance), eraPassed: passed, ...(included == null ? {} : { included }) });
      } catch (error) {
        warn('agent fee reconcile', error);
        await dispatch({ type: 'AGENT_FEE_RECONCILED', delegate: e.delegate, balancePlanck: '0', eraPassed: false }); // looked at again in 20 s
      }
    },
    /**
     * Turn an agent's limit off: signed but not sent. The machine saves the hash and era, then asks for
     * SEND_AGENT_REVOKE, so an unknown outcome is settled by the chain, never by a guess.
     */
    REVOKE_AGENT_SESSION: async (e) => {
      const failed = (message, code) => dispatch({ type: 'AGENT_REVOKE_RESULT', delegate: e.delegate, ok: false, code, message });
      const pair = unlocked.get();
      if (!pair) return failed('Enter your passphrase to turn the limit off.', 'AGENT_REVOKE_LOCKED');
      let chainApi;
      try {
        chainApi = await api();
      } catch (error) {
        return failed(`No connection to Flop, so nothing was sent: ${text(error)}`, 'AGENT_REVOKE_OFFLINE');
      }
      let prepared;
      try {
        prepared = await flop.prepareRevoke(chainApi, pair, e.delegate);
      } catch (error) {
        // The SDK will not sign a mortal transaction against a stale finalized head (this device's clock
        // off, or finality stalled). A turn-off is the user's brake on an outside spender and moves no
        // money, so then it goes the SDK's own way (review, 26 Nov). Any other refusal sent nothing.
        if (classifyDirectError(error) === 'stale_head') {
          warn('agent revoke: stale finalized head, sent the SDK\'s own way', error);
          // Its wait ends by the chain's blocks, never this device's clock (the very clock that may be
          // wrong now): the best block is saved before it is sent, or it is not sent at all.
          let best;
          try {
            best = await flop.bestBlock(chainApi);
          } catch (readError) {
            return failed(`No answer from Flop, so nothing was sent: ${text(readError)}`, 'AGENT_REVOKE_OFFLINE');
          }
          await dispatch({ type: 'AGENT_REVOKE_PLAIN', delegate: e.delegate, bestBlock: best });
          return;
        }
        return failed(text(error), 'AGENT_REVOKE_NOT_SIGNED'); // nothing was signed or sent
      }
      preparedRevokes.set(prepared.txHash, prepared);
      await dispatch({ type: 'AGENT_REVOKE_PREPARED', delegate: e.delegate, txHash: prepared.txHash, eraBirth: prepared.eraBirth, eraPeriod: prepared.eraPeriod });
    },
    /** Send the turn-off the machine has saved: at most once. */
    SEND_AGENT_REVOKE: async (e) => {
      const prepared = preparedRevokes.get(e.txHash);
      preparedRevokes.delete(e.txHash);
      let sent = prepared ? await prepared.send() : { outcome: 'unknown', message: 'The page reloaded before it was sent; the chain decides.' };
      sent = unplaced(sent);
      if (sent.outcome !== 'ok') warn(`agent revoke ${sent.outcome}`, withCause(sent));
      await dispatch(sent.outcome === 'ok' ? { type: 'AGENT_REVOKE_RESULT', delegate: e.delegate, ok: true }
        : { type: 'AGENT_REVOKE_RESULT', delegate: e.delegate, ok: false, ...(sent.outcome === 'unknown' ? { unknown: true } : { code: REVOKE_REFUSED[sent.by] }), message: sent.message ?? '' });
    },
    /**
     * The turn-off the SDK's own way, once the machine has saved when it was sent: sent at most once.
     * Its "done" shows no events, so the chain's own row decides whether it is off.
     */
    SEND_AGENT_REVOKE_PLAIN: async (e) => {
      const ctx = getCtx();
      const failed = (message, code) => dispatch({ type: 'AGENT_REVOKE_RESULT', delegate: e.delegate, ok: false, code, message });
      const pair = unlocked.get();
      if (!pair) return failed('Enter your passphrase to turn the limit off.', 'AGENT_REVOKE_LOCKED');
      let chainApi;
      try {
        chainApi = await api();
      } catch (error) {
        return failed(`No connection to Flop, so nothing was sent: ${text(error)}`, 'AGENT_REVOKE_OFFLINE');
      }
      let sent;
      try {
        sent = await flop.revokePlain(chainApi, pair, e.delegate);
      } catch (error) {
        sent = { outcome: 'unknown', message: text(error) }; // never re-sent: the row and the clock settle it
      }
      if (sent.outcome === 'ok') {
        try {
          const info = await flop.findSession(chainApi, ctx.wallet.address, e.delegate);
          if (!(info.found && info.chainActive === false)) sent = { outcome: 'unknown', message: 'Flop\'s chain does not show it off yet' };
        } catch (error) {
          sent = { outcome: 'unknown', message: text(error) };
        }
      }
      sent = unplaced(sent);
      if (sent.outcome !== 'ok') warn(`agent revoke (SDK's own way) ${sent.outcome}`, withCause(sent));
      await dispatch(sent.outcome === 'ok' ? { type: 'AGENT_REVOKE_RESULT', delegate: e.delegate, ok: true }
        : { type: 'AGENT_REVOKE_RESULT', delegate: e.delegate, ok: false, ...(sent.outcome === 'unknown' ? { unknown: true } : { code: REVOKE_REFUSED[sent.by] }), message: sent.message ?? '' });
    },
    /**
     * A turn-off whose outcome is unknown. The chain's OWN flag says whether the row is still counted
     * (`active` folds expiry in, so an ended row would read "not active" even when the revoke was
     * refused; review of f8e6ec9). While the row is still active, only the era and the block settle it.
     */
    RECONCILE_AGENT_REVOKE: async (e) => {
      const ctx = getCtx();
      if (!ctx.wallet) return;
      const revoke = [...(ctx.agents?.grants ?? [])].reverse().find((g) => g.delegate === e.delegate)?.revoke;
      try {
        const chainApi = await api();
        // The era first, then the row (as for the limit): a turn-off landing between the reads is seen.
        // One sent the SDK's own way has no saved era: only its row, and 10 minutes, settle it. Saved
        // without either (never: one of the two is saved before the send): nothing to wait for.
        const plain = revoke?.plainAt != null;
        const passed = plain ? false : revoke?.eraBirth == null ? true : await flop.eraPassed(chainApi, revoke.eraBirth, revoke.eraPeriod ?? 64);
        // One sent the SDK's own way: the best block first (as the era is read first for the others).
        let best = null;
        if (plain) {
          try {
            best = await flop.bestBlock(chainApi);
          } catch (error) {
            warn('agent revoke best block', error);
          }
        }
        const info = await flop.findSession(chainApi, ctx.wallet.address, e.delegate);
        if (info.found && info.chainActive === false) {
          await dispatch({ type: 'AGENT_REVOKE_RECONCILED', delegate: e.delegate, off: true });
          return;
        }
        let included = null;
        if (passed && revoke?.txHash) {
          try {
            included = await flop.txIncluded(chainApi, revoke.txHash, revoke.eraBirth, revoke.eraPeriod ?? 64);
          } catch (error) {
            warn('agent revoke inclusion', error);
          }
        }
        await dispatch({ type: 'AGENT_REVOKE_RECONCILED', delegate: e.delegate, off: false,
          ...(plain ? (best == null ? {} : { bestBlock: best }) : { eraPassed: passed }), ...(included == null ? {} : { included }) });
      } catch (error) {
        await dispatch({ type: 'AGENT_REVOKE_RECONCILED', delegate: e.delegate, error: text(error) });
      }
    },

    // ── Paying the miner ────────────────────────────────────────────────────────────────────
    OPEN_DIRECT: () => inLane(async () => {
      const ctx = getCtx();
      if (!ctx.wallet || ctx.session?.status !== 'active') return; // forgotten or revoked meanwhile
      const { delegate } = ctx.session;
      /** `miner`: the miner the open refused (opening buys nothing), so the machine may try the next one. */
      const failed = (kind, message, miner) => dispatch({ type: 'DIRECT_OPEN_FAILED', delegate, kind, ...(message ? { message } : {}), ...(miner ? { miner } : {}) });
      const openFailed = (error, miner) => {
        const kind = classifyDirectError(error);
        return failed(kind === 'too_large' || kind === 'allowance' || kind === 'miner_rejected' || kind === 'turn_refused' ? 'unknown' : kind, text(error), miner);
      };
      if (live) {
        await failed('locked', 'a payment session is already open');
        return;
      }
      let chainApi;
      try {
        chainApi = await api();
      } catch (error) {
        await failed('network', text(error));
        return;
      }
      try {
        const journal = await journalFor(ctx);
        const sessionPair = pairFromSessionSeed(ctx.session.seed);
        // Old orphans first, while nothing else uses the session key (signed by a key holding fee money).
        await refundNow(chainApi, ctx, journal, await refundSigner(chainApi, ctx));
        const onChain = await flop.findSession(chainApi, ctx.wallet.address, delegate);
        if (!onChain.found || !onChain.active) { await failed('session_ended'); return; }
        const left = BigInt(onChain.capPlanck) - BigInt(onChain.spentPlanck);
        if (left <= 0n) { await failed('budget'); return; }
        if ((await flop.freeBalance(chainApi, delegate)) < DIRECT.feeMinPlanck) { await failed('fees'); return; }
        const picked = await readyMiner(new Set(getCtx().spend?.passedOver ?? []));
        if (!picked) { await failed('no_miner'); return; }
        // The SDK's budget is a lifetime ceiling on this journal's debit: allow what the chain still allows.
        const { debitedPlanck } = await journals.summary(who(ctx));
        // Turns true just before this batch's one purchase is journaled and signed (onePurchasePerBatch).
        const purchases = { opened: false };
        let session;
        try {
          session = await direct.openDirect({
            api: chainApi, owner: ctx.wallet.address, sessionPair, journal, miner: picked.miner, purchases,
            enclaveKey: picked.enclaveKey, modelIdentity: picked.modelIdentity, budgetPlanck: BigInt(debitedPlanck) + left,
          });
        } catch (error) {
          await openFailed(error, picked.miner.id);
          return;
        }
        const still = getCtx();
        if (still.wallet?.address !== ctx.wallet.address || still.session?.delegate !== delegate) {
          // Forgotten while it opened: nothing was bought yet (channels open at the first turn).
          await journal.release?.();
          return;
        }
        // Channels already unsettled before this batch: the end-of-batch report names only new ones.
        // (LongSession holds the journal lock now; if the read fails, every orphan counts as new.)
        let before = new Set();
        try {
          before = new Set((journal.state?.().channels ?? []).filter((c) => c.state !== 'closed').map((c) => c.channel));
        } catch (error) {
          warn('journal read', error);
        }
        live = { session, delegate, model: picked.modelIdentity.requestedSlug, before, journal, purchases };
        await dispatch({ type: 'DIRECT_OPENED', delegate, miner: picked.miner.id });
      } catch (error) {
        await openFailed(error);
      }
    }),

    // Every RUN_TURN ends in exactly one TURN_DONE, TURN_FAILED, SPEND_BLOCKED or TURN_UNKNOWN; the
    // outcome is worked out first and dispatched once, outside the try.
    RUN_TURN: (e) => inLane(async () => {
      const ctx = getCtx();
      const task = ctx.tasks.find((t) => t.id === e.taskId);
      if (!task) return; // forgotten meanwhile: nothing left to record
      const delegate = ctx.session?.delegate;
      if (!live || live.delegate !== delegate) {
        await dispatch({ type: 'TURN_UNKNOWN', delegate, taskId: e.taskId, message: 'No open payment session for this task.' });
        return;
      }
      const batch = live;
      let partial = '';
      let outcome;
      try {
        // The SDK hands over each streamed piece once (long-session.js frame()): keep them all.
        const r = await direct.runTurn(batch.session, batch.model, task, e.requestId, (t) => { partial += t; });
        outcome = { type: 'TURN_DONE', delegate, taskId: e.taskId, answer: r.answer, channelId: r.channelId, gn: r.gn, ...(r.finishReason ? { finishReason: r.finishReason } : {}) };
      } catch (error) {
        const kind = classifyDirectError(error);
        // The node's own reason for a refused send sits in the error's cause: logged, never decisive.
        warn(`payment ${kind}`, `${text(error)}${causeText(error) ? ` (cause: ${causeText(error)})` : ''}`);
        // The SDK marks a request done in the journal the moment its answer is verified, before the
        // ack and checkpoint that can still fail: such a turn was answered and paid, whatever the
        // error says, and is never put back in the queue (it would be bought twice). Its answer is
        // the verified one the journal kept: asked again with the same request id, the SDK returns
        // it without sending or paying anything. The streamed text is never taken as verified.
        if (await answeredInJournal(ctx, e.requestId)) {
          try {
            const r = await direct.runTurn(batch.session, batch.model, task, e.requestId);
            outcome = { type: 'TURN_DONE', delegate, taskId: e.taskId, answer: r.answer, channelId: r.channelId, gn: r.gn, ...(r.finishReason ? { finishReason: r.finishReason } : {}) };
          } catch (replayError) {
            warn('replay', replayError);
            outcome = { type: 'TURN_UNKNOWN', delegate, taskId: e.taskId, message: text(error), ...(partial ? { partial } : {}) };
          }
        } else if (kind === 'turn_refused') {
          // The miner's own reason goes to the log, never to the screen (it could write anything there).
          warn('miner refused a question', error);
          outcome = { type: 'TURN_FAILED', delegate, taskId: e.taskId, kind, message: 'The miner refused this question before answering it.' };
        } else if (kind === 'too_large') outcome = { type: 'TURN_FAILED', delegate, taskId: e.taskId, kind, message: text(error) };
        else if (kind === 'allowance' || kind === 'miner_rejected') outcome = { type: 'TURN_FAILED', delegate, taskId: e.taskId, kind, message: text(error), bought: boughtIn(batch) };
        else if (kind === 'budget' && !boughtIn(batch) && ESCROW_OVER_LIMIT.test(text(error))) {
          outcome = { type: 'TURN_FAILED', delegate, taskId: e.taskId, kind, message: text(error), bought: false };
        } else if (BLOCKED.has(kind)) outcome = { type: 'SPEND_BLOCKED', delegate, kind, message: text(error) };
        else if (batch.journal?.hasBegun?.(e.requestId) === false) {
          // It failed in the SDK's checks before it began this request (servable(): the fresh info proof
          // timing out or not JSON, its fetch, the RPC dropping): the question was never sent, so it goes
          // back to the queue and the batch takes the counted waits (review of e6330ca, 24 Nov). A journal
          // that cannot say counts as begun.
          warn('turn failed before it was sent', error);
          outcome = { type: 'TURN_FAILED', delegate, taskId: e.taskId, kind: 'miner_rejected', message: 'Nothing was sent: a check before this question failed.', bought: boughtIn(batch) };
        }
        // Anything else may have been served and paid: never re-run (a lost connection included).
        else outcome = { type: 'TURN_UNKNOWN', delegate, taskId: e.taskId, message: text(error), ...(partial ? { partial } : {}) };
      }
      await dispatch(outcome);
    }),

    // Always ends in SETTLED: when close() fails, the journal is reconciled from the chain instead.
    CLOSE_DIRECT: () => inLane(async () => {
      const ctx = getCtx();
      const batch = live;
      live = null;
      let report = { closed: [], orphaned: [], unresolved: [] };
      const unknown = { closed: [], orphaned: [], unresolved: ['unknown'] }; // CHAIN_PENDING asks the chain again
      let chainApi = null;
      try {
        chainApi = await api();
      } catch (error) {
        warn('settle report', error);
        report = unknown;
      }
      if (batch) {
        try {
          if (chainApi) report = await direct.closeDirect(chainApi, batch.session);
          // No connection for the report: the session still closes (it settles if it can, records an
          // orphan otherwise) and always lets go of the journal lock.
          else await direct.releaseDirect(batch.session);
        } catch (error) {
          warn('close', error);
          try {
            report = chainApi && ctx.wallet ? await direct.recoverJournal(chainApi, await journalFor(ctx)) : unknown;
          } catch (recoverError) {
            warn('settle report', recoverError);
            report = unknown;
          }
        }
      }
      const orphanedNew = batch ? report.orphaned.map((o) => o.channel).filter((c) => !batch.before?.has(c)) : [];
      await dispatch({ type: 'SETTLED', delegate: batch?.delegate ?? ctx.session?.delegate, ...report, orphanedNew });
    }),

    // A task a reload left "unknown" whose verified answer the journal holds: decoded the way the SDK
    // replays it. Nothing is sent or paid (automated review, 24 Nov).
    RESTORE_ANSWERS: () => inLane(async () => {
      const ctx = getCtx();
      // An open batch replays its own answers (RUN_TURN); its LongSession holds the journal lock.
      if (!ctx.wallet || !ctx.session || live) return;
      const { delegate } = ctx.session;
      try {
        // The journal is read only under its lock (src/journal.js held()), given back at once.
        const journal = await journalFor(ctx);
        let requests;
        await journal.acquire();
        try {
          requests = journal.state().requests ?? {};
        } finally {
          await journal.release();
        }
        for (const t of ctx.tasks) {
          const request = t.status === 'unknown' && t.requestId ? requests[t.requestId] : null;
          if (request?.status !== 'done') continue;
          try {
            const r = direct.answerFromJournal(request);
            await dispatch({ type: 'ANSWER_RESTORED', delegate, taskId: t.id, requestId: t.requestId, answer: r.answer, channelId: r.channelId, gn: r.gn, ...(r.finishReason ? { finishReason: r.finishReason } : {}) });
          } catch (error) {
            warn('restore answer', error);
          }
        }
      } catch (error) {
        warn('journal read', error);
      }
    }),

    RECOVER_JOURNAL: () => inLane(async () => {
      const ctx = getCtx();
      if (!ctx.wallet || !ctx.session || live) return; // an open batch reconciles on its own close
      const { delegate } = ctx.session;
      try {
        const report = await direct.recoverJournal(await api(), await journalFor(ctx));
        // `closed` rides along: the reconcile can find a channel the miner settled late, and that is the
        // only chance to take it off the run's "not settled" list (the refund pass then skips it).
        await dispatch({ type: 'RECOVERED', delegate, unresolved: report.unresolved.length, closed: report.closed });
      } catch (error) {
        warn('journal', error);
        await dispatch({ type: 'RECOVERED', delegate, unresolved: 1 }); // looked at again in 30 s
      }
    }),

    REFUND_ORPHANS: () => inLane(async () => {
      const ctx = getCtx();
      // Never while a batch is open: the session key signs one transaction at a time.
      if (!ctx.wallet || !ctx.session || live) return;
      try {
        const chainApi = await api();
        await refundNow(chainApi, ctx, await journalFor(ctx), await refundSigner(chainApi, ctx));
      } catch (error) {
        warn('refund', error);
        await dispatch({ type: 'REFUNDS_FAILED', delegate: ctx.session.delegate }); // the timer is re-armed
      }
    }),

    // A retired key's leftover fee money back to the owner, once no channel is open or orphaned
    // (refunds need it). Best effort: a failure is a notice, never a blocked screen.
    SWEEP_FEES: (e) => inLane(async () => {
      const ctx = getCtx();
      if (!ctx.wallet) return;
      const current = ctx.session?.delegate === e.delegate ? ctx.session : null;
      const key = current ?? (ctx.retiredKeys ?? []).find((k) => k.delegate === e.delegate);
      if (!key) return; // forgotten or already swept meanwhile
      try {
        // The key still in use waits for fee money still on its way to it (read too early, the key would
        // be retired with that money landing on it), from the moment it is being prepared.
        if (current && ['preparing', 'sent', 'unknown'].includes(current.fee?.status)) {
          await dispatch({ type: 'SWEEP_RESULT', delegate: e.delegate, outcome: 'waiting' });
          return;
        }
        // Every key waits for the refunds: they sign with whichever key holds fee money, and a new
        // session's key has none until its own fee step lands (automated review, 24 Nov).
        const { openChannels, unresolved } = await journals.summary(who(ctx));
        if (openChannels > 0 || unresolved > 0) {
          await dispatch({ type: 'SWEEP_RESULT', delegate: e.delegate, outcome: 'waiting' });
          return;
        }
        const chainApi = await api();
        // Nothing worth a transfer (or an earlier sweep already landed): done, nothing is sent.
        if ((await flop.freeBalance(chainApi, e.delegate)) < DIRECT.sweepMinPlanck) {
          await dispatch({ type: 'SWEEP_RESULT', delegate: e.delegate, outcome: 'ok', empty: true });
          return;
        }
        const result = await flop.sweepFees(chainApi, pairFromSessionSeed(key.seed), ctx.wallet.address);
        await dispatch({ type: 'SWEEP_RESULT', delegate: e.delegate, ...(e.retry ? { retry: true } : {}), ...result });
      } catch (error) {
        await dispatch({ type: 'SWEEP_RESULT', delegate: e.delegate, ...(e.retry ? { retry: true } : {}), outcome: 'failed', message: text(error) });
      }
    }),

    // Every result names the session it was for: the machine ignores one for a session it no
    // longer holds. The outcome is dispatched once, outside the try (see RUN_TASK).
    REVOKE_SESSION: async () => {
      const ctx = getCtx();
      if (!ctx.session || !ctx.wallet) return; // forgotten meanwhile: nothing to revoke from here
      const { delegate } = ctx.session;
      const pair = unlocked.get();
      if (!pair) {
        await dispatch({ type: 'REVOKE_RESULT', delegate, ok: false, message: 'Enter your passphrase to revoke.' });
        return;
      }
      let chainApi;
      let outcome;
      try {
        chainApi = await api();
        await flop.revoke(chainApi, pair, delegate);
        // Done only once the chain no longer shows the session active.
        if ((await flop.findSession(chainApi, ctx.wallet.address, delegate)).active) throw new Error('The revoke was sent, but the chain still shows this spending limit active.');
        outcome = { type: 'REVOKE_RESULT', delegate, ok: true };
      } catch (error) {
        outcome = { type: 'REVOKE_RESULT', delegate, ok: false, message: text(error) };
        // An unconfirmed revoke may still have landed: believe the chain, not the error.
        try {
          const info = chainApi ? await flop.findSession(chainApi, ctx.wallet.address, delegate) : null;
          if (info && !info.active) outcome = { type: 'REVOKE_RESULT', delegate, ok: true };
        } catch { /* keep the failure */ }
      }
      await dispatch(outcome);
    },
  };

  function markBusy(type, delta) {
    busy.set(type, (busy.get(type) ?? 0) + delta);
    if (busy.get(type) <= 0) busy.delete(type);
    deps.onBusy?.([...busy.keys()]);
  }

  return {
    unlocked,
    /** @param {import('./machine.js').Effect[]} effects */
    async run(effects) {
      for (const effect of effects) {
        // After a failed save nothing runs any more, except "Forget this device" (WIPE) and locking.
        if (fatal && effect.type !== 'WIPE' && effect.type !== 'LOCK_KEY') continue;
        const handler = handlers[effect.type];
        if (!handler) {
          warn('unknown effect', new Error(effect.type));
          continue;
        }
        if (SYNC.has(effect.type)) {
          try {
            handler(effect);
          } catch (error) {
            if (effect.type === 'PERSIST') {
              fatal = true;
              // Nothing that needs the wallet key can run any more, and the LOCK_KEY that follows a save
              // (the faucet's answer, a failed session) would be skipped: lock it here.
              unlocked.clear();
              deps.onFatal(error);
              return;
            }
            warn(effect.type, error);
          }
          continue;
        }
        markBusy(effect.type, 1);
        const p = Promise.resolve()
          .then(() => handler(effect))
          .catch((error) => warn(effect.type, error))
          .finally(() => { pending.delete(p); markBusy(effect.type, -1); });
        pending.add(p);
      }
    },
    /** Resolves once no effect is in flight (tests, and the end-to-end driver). */
    async idle() {
      while (pending.size) await Promise.allSettled([...pending]);
    },
    get stopped() { return fatal; },
  };
}
