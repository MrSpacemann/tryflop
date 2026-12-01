// The daily run's rules (src/daily.js, SPEC.md "tryflop daily"), with stand-ins for the chain, the faucet and the payer.
// Dates come from a fixed LOCAL time (new Date(y, m, d, h, min)), never the clock, and the day boundary is tested on purpose.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDue, localDay, MODES, runDailyPass, takeLock } from '../src/daily.js';

const FLOP = 10n ** 18n;
const NOON = new Date(2026, 10, 27, 12, 0, 0).getTime();
const miners = [{ id: 'a', model: 'qwen/qwen3-8b' }, { id: 'b', model: 'qwen/qwen3-8b' }];

/** A payer stand-in: `script` answers each ask in turn; it records the run caps it was made with. */
function fakePayer(script) {
  const seen = { asks: [], settles: 0, run: null };
  const make = (run) => {
    seen.run = run;
    return {
      async ask(input) { seen.asks.push(input); const next = script.shift(); if (!next) throw new Error('no more scripted answers'); return typeof next === 'function' ? next(input) : next; },
      async settle() { seen.settles += 1; return { status: 'settled', channel: '0xc1', message: 'Settled.' }; },
    };
  };
  return { seen, make };
}

function deps(over = {}) {
  const payer = fakePayer(over.script ?? [{ status: 'answered', answer: 'ok', miner: 'a', channel: '0xc1', paidPlanck: FLOP }]);
  const d = {
    now: () => NOON, topic: 'volcanoes', miners, grantPlanck: 10n * FLOP, state: over.state ?? {},
    connect: async () => {}, reconcile: async () => ({ frozen: over.frozen ?? false }), finalizedNumber: async () => 300_000n,
    balance: async () => over.balance ?? 10n * FLOP,
    scoring: async () => over.scoring ?? { mode: 'NOT_STARTED', state: 'not-started', activationBlock: null, why: 'not yet' },
    claim: async () => over.claim ?? { outcome: 'granted_now' },
    makePayer: payer.make, log: () => {},
    ...over.deps,
  };
  return { d, payer };
}

test('NOT STARTED: one channel, one short question, settled; the run\'s caps are 1 channel and at most 2 FLOP', async () => {
  const { d, payer } = deps();
  const r = await runDailyPass(d);
  assert.equal(r.status, 'done');
  assert.equal(payer.seen.asks.length, 1);
  assert.equal(payer.seen.asks[0].maxTokens, MODES.NOT_STARTED.maxTokens);
  assert.match(payer.seen.asks[0].prompt, /volcanoes/);
  assert.equal(payer.seen.run.maxChannels, 1);
  assert.ok(payer.seen.run.budgetPlanck <= 2n * FLOP);
  assert.equal(payer.seen.settles, 1);
  assert.equal(d.state.lastPaidAnswer.channel, '0xc1');
});

/** ON's answers: `channels` channels of four answers, each channel bought for `deposit` by its first answer. */
const onAnswers = (channels, deposit) => {
  const script = [];
  for (let c = 1; c <= channels; c += 1) for (let i = 0; i < MODES.ON.questionsPerChannel; i += 1) script.push({ status: 'answered', answer: 'ok', miner: 'a', channel: `0xc${c}`, paidPlanck: i === 0 ? deposit : 0n });
  return script;
};
const SCORING_ON = { mode: 'ON', state: 'on', activationBlock: 1, why: 'on' };

test('ON: up to 8 channels and the day\'s grant, several questions per channel, a settle after each channel', async () => {
  // Six channels of 1.6 FLOP spend 9.6 of the run's 9.95; a seventh does not fit, so the guard refuses it (per_run).
  const { d, payer } = deps({ scoring: SCORING_ON, script: [...onAnswers(6, 16n * FLOP / 10n), { status: 'refused', reason: 'per_run', paidPlanck: 0n }] });
  const r = await runDailyPass(d);
  assert.equal(r.status, 'done');
  assert.equal(payer.seen.run.maxChannels, MODES.ON.maxChannels);
  assert.equal(payer.seen.run.budgetPlanck, 10n * FLOP - FLOP / 20n, 'the grant or what the wallet holds beyond its fee reserve, whichever is less');
  assert.equal(payer.seen.asks.length, 25);
  assert.equal(payer.seen.settles, 7, 'each of the six channels, and the seventh batch after the cap');
});

test('review of 6be8437 (1): ON stopped by its OWN budget is done; by the shared 24 h limit with budget left for a channel: partial', async () => {
  // The reviewer's example: a 10 FLOP grant and 1.68 FLOP channels; five channels leave 1.55 of the run's budget, less
  // than a sixth. Before the fix the day stayed partial and every later trigger bought nothing ("never marked done").
  const deposit = 168n * FLOP / 100n;
  for (const reason of ['budget', 'per_run', 'per_day']) {
    const own = deps({ scoring: SCORING_ON, script: [...onAnswers(5, deposit), { status: 'refused', reason, paidPlanck: 0n }] });
    const r = await runDailyPass(own.d);
    assert.equal(r.status, 'done', `stopped by the run's own budget (${reason}) is done`);
    assert.equal(r.reason, '20 paid answers.');
  }
  // Two channels in, a limit refuses with 6.59 FLOP of the run's budget left: Claude's asks had used the day's limit.
  for (const reason of ['budget', 'per_run', 'per_day']) {
    const shared = deps({ scoring: SCORING_ON, script: [...onAnswers(2, deposit), { status: 'refused', reason, paidPlanck: 0n }] });
    const r = await runDailyPass(shared.d);
    assert.equal(r.status, 'partial', `the day's limit (${reason}) with budget left: a later trigger spends the rest`);
    assert.match(r.reason, /the day's cap stopped the rest for now/);
  }
  // An empty wallet is never "the limit will free up": done.
  const empty = deps({ scoring: SCORING_ON, script: [...onAnswers(2, deposit), { status: 'refused', reason: 'no_flop', paidPlanck: 0n }] });
  assert.equal((await runDailyPass(empty.d)).status, 'done');
  // The run's channel cap reached (the SDK moved to new channels inside a turn): done, whatever budget is left.
  const rolled = [];
  for (let c = 1; c <= MODES.ON.maxChannels; c += 1) rolled.push({ status: 'answered', answer: 'ok', miner: 'a', channel: `0xd${c}`, paidPlanck: FLOP / 2n });
  const capped = deps({ scoring: SCORING_ON, script: [...rolled, { status: 'refused', reason: 'per_run', paidPlanck: 0n }] });
  assert.equal((await runDailyPass(capped.d)).status, 'done');
});

test('the faucet asks for the last grant to be spent first (rollover): this run spends like ON, and says so is remembered', async () => {
  const { d, payer } = deps({ claim: { outcome: 'refused', reason: 'rollover_requires_spend' }, script: [{ status: 'refused', reason: 'per_run' }, { status: 'refused', reason: 'per_run' }] });
  await runDailyPass(d);
  assert.equal(d.state.rolloverNeeded, true);
  assert.equal(payer.seen.run.maxChannels, MODES.ON.maxChannels);
  // A later grant clears it.
  const later = deps({ state: { rolloverNeeded: true }, claim: { outcome: 'granted_now' } });
  await runDailyPass(later.d);
  assert.equal(later.d.state.rolloverNeeded, false);
  assert.equal(later.payer.seen.run.maxChannels, MODES.NOT_STARTED.maxChannels);
});

test('next miner only when nothing was bought for the question; an unknown outcome stops spending (never re-sent)', async () => {
  const notReady = { status: 'refused', reason: 'no_miner', paidPlanck: 0n };
  const ok = (input) => ({ status: 'answered', answer: 'ok', miner: input.miner, channel: '0xc2', paidPlanck: FLOP });
  const moved = deps({ script: [notReady, ok] });
  const r1 = await runDailyPass(moved.d);
  assert.deepEqual(moved.payer.seen.asks.map((a) => a.miner), ['a', 'b']);
  assert.equal(r1.status, 'done');

  const boughtThenFailed = { status: 'failed', reason: 'turn_refused', paidPlanck: FLOP };
  const stopped = deps({ script: [boughtThenFailed] });
  const r2 = await runDailyPass(stopped.d);
  assert.deepEqual(stopped.payer.seen.asks.map((a) => a.miner), ['a'], 'a purchase was made: never moves on to buy again');
  assert.equal(r2.status, 'partial');

  const unknown = deps({ script: [{ status: 'unknown', reason: 'turn_unknown', paidPlanck: FLOP, requestId: 'r_1' }] });
  const r3 = await runDailyPass(unknown.d);
  assert.equal(unknown.payer.seen.asks.length, 1);
  assert.equal(r3.status, 'partial');
  assert.match(r3.reason, /never re-sent/);
});

test('every listed miner refused before buying: partial, nothing bought, the next trigger tries again', async () => {
  const no = { status: 'refused', reason: 'no_miner', paidPlanck: 0n };
  const { d } = deps({ script: [no, no] });
  const r = await runDailyPass(d);
  assert.equal(r.status, 'partial');
  assert.equal(r.spentPlanck, 0n);
  assert.match(r.reason, /No listed miner/);
});

test('a frozen journal (a spend still unconfirmed) buys nothing, but the claim still runs', async () => {
  let claimed = 0;
  const { d, payer } = deps({ frozen: true, deps: { claim: async () => { claimed += 1; return { outcome: 'granted_earlier' }; } } });
  const r = await runDailyPass(d);
  assert.equal(claimed, 1);
  assert.equal(payer.seen.asks.length, 0);
  assert.equal(r.status, 'partial');
});

test('too little FLOP and no claim on its way: done for today (nothing to retry); a claim still on its way: partial', async () => {
  const poor = deps({ balance: FLOP / 10n, claim: { outcome: 'refused', reason: 'ip_cooldown' } });
  assert.equal((await runDailyPass(poor.d)).status, 'done');
  assert.equal(poor.payer.seen.asks.length, 0);
  const waiting = deps({ balance: 0n, claim: { outcome: 'not_arrived' } });
  assert.equal((await runDailyPass(waiting.d)).status, 'partial');
});

test('the network unreachable: failed, nothing claimed or bought', async () => {
  let claimed = 0;
  const { d } = deps({ deps: { connect: async () => { throw new Error('No answer from wss://testnet.flop.network within 60 s'); }, claim: async () => { claimed += 1; return { outcome: 'x' }; } } });
  const r = await runDailyPass(d);
  assert.equal(r.status, 'failed');
  assert.equal(claimed, 0);
});

test('isDue: once per local day; from the chosen time on, or at once after a missed day', () => {
  const at = (h, m = 0, day = 27) => new Date(2026, 10, day, h, m, 0).getTime();
  assert.equal(isDue({ now: at(9, 13), state: { lastCompletedDay: '2026-11-26' }, hour: 9, minute: 14 }), false, 'before the time, yesterday done');
  assert.equal(isDue({ now: at(9, 14), state: { lastCompletedDay: '2026-11-26' }, hour: 9, minute: 14 }), true);
  assert.equal(isDue({ now: at(9, 30), state: { lastCompletedDay: '2026-11-27' }, hour: 9, minute: 14 }), false, 'today done');
  assert.equal(isDue({ now: at(3, 0), state: { lastCompletedDay: '2026-11-25' }, hour: 9, minute: 14 }), true, 'a missed day runs at once');
  assert.equal(isDue({ now: at(3, 0), state: {}, hour: 9, minute: 14 }), true, 'never ran');
  // The boundary itself: one second either side of local midnight.
  const beforeMidnight = new Date(2026, 10, 27, 23, 59, 59).getTime();
  const afterMidnight = new Date(2026, 10, 28, 0, 0, 1).getTime();
  assert.equal(localDay(beforeMidnight), '2026-11-27');
  assert.equal(localDay(afterMidnight), '2026-11-28');
  assert.equal(isDue({ now: afterMidnight, state: { lastCompletedDay: '2026-11-27' }, hour: 9, minute: 14 }), false, 'a new day, before its time');
});

test('takeLock: one run at a time; a dead or 3-hour-old holder is taken over', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tryflop-lock-'));
  const file = join(dir, 'daily.lock');
  const release = takeLock(file, { now: NOON, pid: 100, isAlive: () => true });
  assert.ok(release);
  assert.equal(takeLock(file, { now: NOON + 60_000, pid: 200, isAlive: () => true }), null, 'held by a live run');
  assert.ok(takeLock(file, { now: NOON + 60_000, pid: 200, isAlive: () => false }), 'its process is gone');
  writeFileSync(file, JSON.stringify({ pid: 300, at: NOON }));
  assert.ok(takeLock(file, { now: NOON + 4 * 3_600_000, pid: 200, isAlive: () => true }), 'older than 3 h');
});

test('a busy faucet (faucet_busy) with an empty wallet is a partial day: the +6 h run asks again', async () => {
  const { d } = deps({ balance: 0n, claim: { outcome: 'refused', reason: 'faucet_busy' } });
  assert.equal((await runDailyPass(d)).status, 'partial');
});

test('push-gate review: a claim stamped seconds after yesterday\'s trigger is not skipped for a day — a later trigger claims only', async () => {
  const { claimDue } = await import('../src/daily.js');
  const at = (h, m = 0) => new Date(2026, 10, 28, h, m, 0).getTime();
  const state = { lastCompletedDay: '2026-11-28', nextClaimAt: at(9, 14) + 5_000 };
  assert.equal(claimDue({ now: at(9, 14), state }), true, 'the first trigger, 5 s early: due (claimWithWait waits the 5 s)');
  assert.equal(claimDue({ now: at(8, 40), state }), false, 'more than 30 minutes early: not yet');
  assert.equal(claimDue({ now: at(15, 14), state }), true, 'the +6 h trigger claims');
  assert.equal(claimDue({ now: new Date(2026, 10, 29, 0, 30).getTime(), state }), true, 'after midnight too (a daily time of 18:00 or later puts both retries there)');
  assert.equal(claimDue({ now: at(15, 14), state: { lastCompletedDay: '2026-11-28' } }), false, 'no claim time known');
  // The pass records when the next claim is possible.
  const { d } = deps({ claim: { outcome: 'granted_earlier', nextClaimAt: at(9, 14) + 5_000 } });
  await runDailyPass(d);
  assert.equal(d.state.nextClaimAt, at(9, 14) + 5_000);
});

test('push-gate review 2: a day\'s run whose claim window ends within 30 minutes waits for it and claims in the same run', async () => {
  let now = NOON;
  const claims = [];
  const slept = [];
  const { d, payer } = deps({
    deps: {
      now: () => now,
      sleep: async (ms) => { slept.push(ms); now += ms; },
      claim: async () => {
        claims.push(now);
        return claims.length === 1 ? { outcome: 'granted_earlier', nextClaimAt: NOON + 8_000 } : { outcome: 'granted_now', nextClaimAt: now + 86_400_000 };
      },
    },
  });
  const r = await runDailyPass(d);
  assert.deepEqual(slept, [13_000], 'waited until 5 s past the window');
  assert.equal(claims.length, 2);
  assert.equal(r.claim.outcome, 'granted_now');
  assert.equal(payer.seen.asks.length, 1, 'then spent as usual');
  // A window ending in more than 30 minutes is left to a later trigger.
  const later = deps({ deps: { sleep: async () => { throw new Error('must not wait'); } }, claim: { outcome: 'granted_earlier', nextClaimAt: NOON + 31 * 60_000 } });
  assert.equal((await runDailyPass(later.d)).claim.outcome, 'granted_earlier');
});

test('push-gate review 3: over 30 days the wallet claims every day, whatever the daily time and wherever the first claim landed', async () => {
  const { claimDue, claimWithWait } = await import('../src/daily.js');
  const DAY = 86_400_000;
  for (const [h, m] of [[4, 45], [9, 0], [12, 0], [18, 30], [23, 50]]) {
    for (const firstClaimHour of [h, (h + 6) % 24, (h + 11) % 24]) {
      const state = {};
      // The faucet's view: one grant per rolling 24 h; each claim is stamped 30 s after its trigger (connect, /limits, balance).
      let lastAt = new Date(2026, 10, 27, firstClaimHour, m).getTime() + 30_000;
      state.nextClaimAt = lastAt + DAY;
      const days = new Set();
      let clock = 0;
      const claim = async () => {
        if (clock - lastAt >= DAY) { lastAt = clock + 30_000; days.add(new Date(lastAt).toDateString()); return { outcome: 'granted_now', nextClaimAt: lastAt + DAY }; }
        return { outcome: 'granted_earlier', nextClaimAt: lastAt + DAY };
      };
      for (let d = 1; d <= 30; d += 1) {
        for (const add of [0, 6, 12]) {
          clock = new Date(2026, 10, 27 + d, h, m).getTime() + add * 3_600_000;
          const now = () => clock;
          const sleep = async (ms) => { clock += ms; };
          if (isDue({ now: clock, state, hour: h, minute: m })) {
            const c = await claimWithWait({ claim, now, sleep, log: () => {} });
            state.nextClaimAt = c.nextClaimAt;
            state.lastCompletedDay = localDay(new Date(2026, 10, 27 + d, h, m).getTime() + add * 3_600_000);
          } else if (claimDue({ now: clock, state })) {
            const c = await claimWithWait({ claim, now, sleep, log: () => {} });
            state.nextClaimAt = c.nextClaimAt;
          }
        }
      }
      assert.ok(days.size >= 29, `daily time ${h}:${m}, first claim at ${firstClaimHour}h: ${days.size} claim days in 30`);
    }
  }
});

test('review of ef43de4 (2, 7, 10): a later run the same day never re-sends a question; ON stopped by the day cap stays partial; agent_spend_missing', async () => {
  const answered = (input) => ({ status: 'answered', answer: 'ok', miner: input.miner, channel: '0xc1', paidPlanck: 0n });
  const first = deps({ script: [{ status: 'unknown', reason: 'turn_unknown', paidPlanck: 10n ** 18n, requestId: 'r_1' }] });
  await runDailyPass(first.d);
  assert.equal(first.d.state.askedCount, 1, 'the unknown question counts as sent');
  const second = deps({ state: first.d.state, script: [answered] });
  await runDailyPass(second.d);
  assert.notEqual(second.payer.seen.asks[0].prompt, first.payer.seen.asks[0].prompt, 'the next run asks the NEXT question');
  const on = deps({ scoring: { mode: 'ON', state: 'on', activationBlock: 1, why: 'on' }, script: [answered, { status: 'refused', reason: 'per_day', paidPlanck: 0n }] });
  assert.equal((await runDailyPass(on.d)).status, 'partial');
  const spend = deps({ claim: { outcome: 'refused', reason: 'agent_spend_missing' }, script: [{ status: 'refused', reason: 'per_run' }, { status: 'refused', reason: 'per_run' }] });
  await runDailyPass(spend.d);
  assert.equal(spend.d.state.rolloverNeeded, true, 'Flop\'s own code for "spend the last grant first"');
});

test('review of 2b3a0ff: each question is recorded as sent BEFORE it goes out; ON stopped by the rolling budget with money left stays partial', async () => {
  const saves = [];
  const answered = (input) => ({ status: 'answered', answer: 'ok', miner: input.miner, channel: '0xc1', paidPlanck: 0n });
  const { d } = deps({ script: [answered], deps: { save: (s) => saves.push(s.askedCount) } });
  await runDailyPass(d);
  assert.deepEqual(saves, [1], 'saved before the ask');
  const on = deps({ scoring: { mode: 'ON', state: 'on', activationBlock: 1, why: 'on' }, script: [answered, { status: 'failed', reason: 'budget', paidPlanck: 0n }] });
  assert.equal((await runDailyPass(on.d)).status, 'partial');
});

test('28 Nov: --no-claim leaves the faucet alone and keeps the saved next-claim time; a miner whose deposit does not fit sits out before anything is bought', async () => {
  // The proof wallet got its FLOP from another wallet: the faucet is not asked, and its hold (next claim) stays.
  const held = Date.UTC(2026, 10, 29, 3, 45);
  const sent = deps({ state: { nextClaimAt: held }, claim: { outcome: 'skipped', reason: 'not asked (--no-claim)' } });
  const r = await runDailyPass(sent.d);
  assert.equal(r.status, 'done');
  assert.equal(sent.d.state.nextClaimAt, held);
  // antju2 asks 1.73 FLOP; a wallet holding 1.2 cannot cover it (the SDK's budget refuses before buying): the next,
  // cheaper miner answers. Before, the run stopped at the first refusal.
  const cheap = deps({ balance: 12n * FLOP / 10n, script: [{ status: 'failed', reason: 'budget', paidPlanck: 0n }, { status: 'answered', answer: 'ok', miner: 'b', channel: '0xc2', paidPlanck: 945n * FLOP / 1000n }] });
  const c = await runDailyPass(cheap.d);
  assert.equal(c.status, 'done');
  assert.deepEqual(cheap.payer.seen.asks.map((a) => a.miner), ['a', 'b']);
  // After a purchase the same refusal still stops the run (ON: the run's own budget is spent).
  const after = deps({ scoring: SCORING_ON, script: [...onAnswers(5, 168n * FLOP / 100n), { status: 'refused', reason: 'budget', paidPlanck: 0n }] });
  assert.equal((await runDailyPass(after.d)).status, 'done');
  assert.equal(after.payer.seen.asks.length, 21, 'no second miner tried after buying');
  // --no-claim with too little FLOP says the faucet was not asked (not "could not be asked").
  const low = deps({ balance: 0n, claim: { outcome: 'skipped', reason: 'not asked (--no-claim)' } });
  assert.match((await runDailyPass(low.d)).reason, /the faucet was not asked: --no-claim/);
  // A deposit refusal at the LAST miner ends the run the old way (a cap stop), and wallet_balance moves on like budget.
  const last = deps({ balance: 12n * FLOP / 10n, script: [{ status: 'failed', reason: 'wallet_balance', paidPlanck: 0n }, { status: 'failed', reason: 'per_run', paidPlanck: 0n }] });
  const l = await runDailyPass(last.d);
  assert.deepEqual(last.payer.seen.asks.map((a) => a.miner), ['a', 'b']);
  assert.equal(l.status, 'partial', 'nothing answered');
  // An empty wallet is no reason to try another miner.
  const empty = deps({ balance: 10n * FLOP, script: [{ status: 'refused', reason: 'no_flop', paidPlanck: 0n }] });
  assert.equal((await runDailyPass(empty.d)).status, 'partial', 'nothing answered (unchanged)');
  assert.equal(empty.payer.seen.asks.length, 1, 'no second miner for an empty wallet');
});
