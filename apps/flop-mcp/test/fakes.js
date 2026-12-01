// Stand-ins for the payer tests: a manual clock, a spend journal that behaves like the SDK's FileSpendJournal
// where the payer can see it (one payer lock per owner, shared by every "process"; pending spends become
// ambiguous when a new process loads them; SPENDING_FROZEN while one is unresolved), and an adapter with the
// same shape as src/flop-node.js whose LongSession plays scripted turns through the journal it is given
// (so the payer's GuardedJournal sees reserve/beginRequest exactly as with the real SDK).
import { hexToU8a } from '@polkadot/util';

const FLOP = 10n ** 18n;

/** A clock the test moves by hand. Timers and sleeps fire in time order as it advances. */
export function manualClock(start = Date.UTC(2026, 10, 24, 12, 0, 0)) {
  let now = start;
  /** @type {Array<{ at: number, fn: () => void, id: number }>} */
  let timers = [];
  let nextId = 1;
  const clock = {
    now: () => now,
    /** @param {number} ms @param {() => void} fn */
    setTimer(ms, fn) {
      const id = nextId++;
      timers.push({ at: now + ms, fn, id });
      return () => { timers = timers.filter((t) => t.id !== id); };
    },
    /** @param {number} ms @param {AbortSignal} [signal] */
    sleep(ms, signal) {
      return new Promise((resolve, reject) => {
        const cancel = clock.setTimer(ms, () => resolve(undefined));
        signal?.addEventListener('abort', () => { cancel(); reject(signal.reason ?? new Error('aborted')); }, { once: true });
      });
    },
    /** Let pending promise work run. */
    async settle() {
      for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
    },
    /** Move time forward, firing due timers in order. @param {number} ms */
    async advance(ms) {
      const end = now + ms;
      await clock.settle();
      for (;;) {
        const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers = timers.filter((t) => t.id !== due.id);
        now = Math.max(now, due.at);
        due.fn();
        await clock.settle();
      }
      now = end;
      await clock.settle();
    },
    pending: () => timers.length,
  };
  return clock;
}

/** The chain-side store every fake "process" shares: journals by owner and the payer locks. */
export function fakeWorld() {
  return {
    /** @type {Map<string, any>} */ journals: new Map(),
    /** @type {Set<string>} */ locks: new Set(),
    /** @type {Array<{ owner: string, delegate: string, kind: string, amount: bigint, channel: string }>} */ spends: [],
  };
}

/** A FileSpendJournal stand-in. `world` holds the durable state; this object is one process's handle. */
export function fakeJournal(world, owner) {
  if (!world.journals.has(owner)) world.journals.set(owner, { version: 1, genesis: '0xgen', owner, debited: '0', entries: [], channels: [], requests: {} });
  let held = false;
  const store = () => world.journals.get(owner);
  const journal = {
    genesis: '0xgen',
    owner,
    async acquire() {
      if (held) return;
      if (world.locks.has(owner)) throw Object.assign(new Error('payer lock held by another process'), { name: 'JournalLockedError', code: 'JOURNAL_LOCKED' });
      world.locks.add(owner);
      held = true;
      for (const e of store().entries) if (e.status === 'pending') { e.status = 'ambiguous'; e.reason = 'process ended before the outcome'; }
    },
    async release() {
      if (held) world.locks.delete(owner);
      held = false;
    },
    state() {
      if (!held) throw new Error('spend journal is not locked by this process');
      return structuredClone(store());
    },
    async reserve(entry, budget) {
      const s = store();
      const open = s.entries.filter((e) => e.status === 'pending' || e.status === 'ambiguous');
      if (open.length) throw Object.assign(new Error(`spending is frozen until finalized evidence resolves ${open[0].txHash}`), { name: 'SpendingFrozenError', code: 'SPENDING_FROZEN' });
      if (BigInt(s.debited) + BigInt(entry.amount) > budget) throw Object.assign(new Error('over budget'), { name: 'BudgetExceededError', code: 'BUDGET_EXCEEDED' });
      s.debited = (BigInt(s.debited) + BigInt(entry.amount)).toString();
      s.entries.push({ ...entry, status: 'pending' });
    },
    async resolve(txHash, outcome) {
      const e = store().entries.find((x) => x.txHash === txHash);
      if (e) e.status = outcome;
    },
    async putChannel(record) {
      const s = store();
      s.channels = [...s.channels.filter((c) => c.channel !== record.channel), structuredClone(record)];
    },
    async beginRequest(requestId, channel) { store().requests[requestId] = { status: 'pending', channel }; },
    async dropRequest(requestId) { if (store().requests[requestId]?.status === 'pending') delete store().requests[requestId]; },
    async commitTurn(channel, requestId, result) { store().requests[requestId] = { status: 'done', channel: channel.channel, result }; },
    async clearTerminal() {},
  };
  return journal;
}

let txCounter = 0;

/**
 * An adapter shaped like src/flop-node.js. `script.turns` is consumed one entry per turn:
 *   { buy?: bigint (open a channel of this escrow first), topUp?: bigint, begin?: boolean (default true),
 *     answer?: string, error?: Error, persist?: boolean (journal records the answer before the error),
 *     orphanOpen?: boolean (record the bought channel as orphaned, then throw `error` before beginRequest),
 *     spendOutcome?: 'succeeded'|'ambiguous'|'pending', hang?: boolean (never returns) }
 * @param {ReturnType<typeof fakeWorld>} world
 */
export function fakeAdapter(world, script = {}) {
  /** @type {any[]} */
  const calls = [];
  /** @type {any} */
  const s = {
    session: { found: true, active: true, expiresAtBlock: 9_000_000, capPlanck: 5n * FLOP, spentPlanck: 0n, perTxPlanck: 2n * FLOP, dailyPlanck: 5n * FLOP, epochSpentPlanck: 0n, epochStartBlock: 1, dailyLeftPlanck: 5n * FLOP, allowedPallets: ['ComputeChannel'] },
    fees: FLOP / 2n,
    minerReady: true,
    /** @type {any[]} */ turns: [],
    closeResult: undefined,
    recover: { unresolved: [], answers: {} },
    channelStates: {},
    ...script,
  };
  const adapter = {
    calls,
    script: s,
    async connect() {
      calls.push('connect');
      if (s.connectUntil) await s.connectUntil;
      return { fake: true, disconnect: async () => {} };
    },
    async readSession() { calls.push('readSession'); return typeof s.session === 'function' ? s.session() : s.session; },
    /** @type {string[]} */ retiredChannels: [],
    /** @type {string[]} */ turnModels: [],
    // `balances` by address (the owner's wallet); any other address is the session key, whose balance is its fee money.
    async freeBalance(_api, address) { return s.balances?.[address] ?? s.fees; },
    async finalizedInfo() { return { number: 1000n, timestampMs: s.chainTimeMs ?? s.clock?.now() ?? Date.now() }; },
    async readInfoProof(miner) {
      calls.push(`readInfoProof:${miner.id}`);
      // `minerReady` is one flag for every miner, or a function of the miner (per-miner outages).
      if (typeof s.minerReady === 'function' ? !s.minerReady(miner) : !s.minerReady) throw new Error(`miner ${miner.id}'s readiness check answered HTTP 530`);
      // `provesModel`: the model the miner's proof names (a miner that switched models), else the listed one.
      const proved = typeof s.provesModel === 'function' ? s.provesModel(miner) : s.provesModel;
      const hash = typeof s.provesHash === 'function' ? s.provesHash(miner) : s.provesHash; // `provesHash`: another model's hash
      return { enclaveKey: new Uint8Array(32), modelIdentity: { requestedSlug: proved ?? miner.model, modelHash: hexToU8a(hash ?? miner.modelHash) } };
    },
    openJournal(_home, _genesis, owner) { return fakeJournal(world, owner); },
    async openBatch({ journal, budgetPlanck, beforeSpend, owner }) {
      calls.push('openBatch');
      await journal.acquire();
      let channel;
      let channelNumber = 0;
      let closed = false;
      /** True once the last channel can no longer serve. */
      let retired = false;
      const bought = [];
      const session = {
        async turn(input, requestId) {
          const step = s.turns.shift();
          if (!step) throw new Error('the test script has no more turns');
          calls.push(`turn:${requestId}`);
          adapter.turnModels.push(input.model);
          const state = journal.state();
          if (state.requests[requestId]?.status === 'done') return { answer: state.requests[requestId].result.answer, channelId: state.requests[requestId].channel, gn: '1', replayed: true };
          if (closed) throw new Error('long session is closed');
          if (retired && step.buy === undefined && !step.error) throw new Error('the test script must buy here: the last channel cannot serve');
          for (const [kind, amount] of [['open', step.buy], ['topUp', step.topUp]]) {
            if (amount === undefined) continue;
            await beforeSpend(kind);
            if (kind === 'open') { channelNumber += 1; channel = `0xc${channelNumber}${requestId.slice(-4)}`; bought.push(channel); retired = false; }
            const txHash = `0xtx${(txCounter += 1)}`;
            await journal.reserve({ kind, genesis: '0xgen', owner, signer: '5Key', channel, accountNonce: '1', amount: amount.toString(), txHash, eraBirth: '1', eraPeriod: '64' }, budgetPlanck);
            world.spends.push({ owner, delegate: '5Key', kind, amount, channel });
            if (step.spendOutcome === 'pending' && step.hang) return new Promise(() => {}); // the process dies here
            await journal.resolve(txHash, step.spendOutcome ?? 'succeeded');
            if (step.spendOutcome === 'ambiguous') throw new Error('disconnected from wss://rpc.devnet.flop.network');
            if (step.spendOutcome === 'failed') throw new Error('flopSessionKeys.DailyCapExceeded: the daily cap would be exceeded');
          }
          if (step.orphanOpen) {
            await journal.putChannel({ channel, miner: '5Miner', sessionSeed: '00', state: 'orphaned', escrow: String(step.buy), maxTurns: 64, turns: 0, endBlock: '900', note: `cannot serve: ${step.error?.message}` });
            retired = true;
            adapter.retiredChannels.push(channel);
            throw step.error;
          }
          if (!channel && !step.error) throw new Error('the test script answered without a channel');
          if (step.takesMs) await s.clock.sleep(step.takesMs);
          if (step.begin !== false) await journal.beginRequest(requestId, channel ?? '0xnone');
          if (step.hang) return new Promise(() => {});
          if (step.until) await step.until;
          if (step.persist) await journal.commitTurn({ channel }, requestId, { answer: step.answer ?? 'persisted answer' });
          if (step.error) {
            const cleanRefusal = step.error.name === 'MinerTurnRejectedError' && !step.framesSeen;
            if (channel && step.begin !== false && !cleanRefusal) { retired = true; adapter.retiredChannels.push(channel); }
            throw step.error;
          }
          await journal.commitTurn({ channel }, requestId, { answer: step.answer });
          return { answer: step.answer, channelId: channel, gn: '440', replayed: false };
        },
        async close() {
          closed = true;
          calls.push('close');
          if (s.closeUntil) await s.closeUntil;
          await journal.release();
          if (s.closeResult) return s.closeResult;
          // Like the SDK: retired channels and channels that served nothing are left for the timeout refund.
          const served = new Set(Object.values(world.journals.get(owner).requests).filter((r) => r.status === 'done').map((r) => r.channel));
          const orphaned = bought.filter((c) => !served.has(c) || adapter.retiredChannels.includes(c)).map((c) => ({ channel: c, endBlock: '900' }));
          return { closed: bought.filter((c) => !orphaned.some((o) => o.channel === c)), orphaned, unresolved: [] };
        },
      };
      return session;
    },
    async runTurn(session, input, requestId) { return session.turn(input, requestId); },
    async closeBatch(session) { return session.close(); },
    async recoverJournal(_api, journal, wanted = []) {
      calls.push('recoverJournal');
      await journal.acquire();
      try {
        const answers = Object.fromEntries(Object.entries(s.recover.answers).filter(([id]) => wanted.includes(id)));
        return { closed: [], orphaned: [], unresolved: s.recover.unresolved, answers };
      } finally {
        await journal.release();
      }
    },
    async refundOrphans() { calls.push('refundOrphans'); return []; },
    async sweepFees() { return { outcome: 'ok' }; },
    async channelState(_api, channel) { return s.channelStates[channel] ?? 'Open'; },
  };
  return adapter;
}
