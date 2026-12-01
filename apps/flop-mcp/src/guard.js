// Local limits on top of the chain's. GuardedJournal wraps the SDK's spend journal:
// LongSession signs every purchase, calls journal.reserve(entry, budget) with its exact amount, and only
// then broadcasts it (long-session.js JournaledSubmitter.submit, byte-identical in 0.9.0 and 0.12.1). A refusal here therefore means
// nothing was sent, and the account and session nonces are read fresh at the next prepare.
//  - per answer: what one ask_flop call may commit in total (its open plus any top-ups);
//  - per rolling 24 h: from ledger.jsonl, written BEFORE the SDK reserves (a crash over-counts, never
//    under-counts); a spend the SDK then refuses gets a void line;
//  - the chain session's own terms (its remaining cap, per-payment and daily limits), from the fresh read
//    beforeSpend takes just before each purchase: the exact amount is compared with them here, so a purchase
//    the chain must refuse is never broadcast (a broadcast the chain refuses still costs its network fee and
//    uses up the SDK's never-refunded lifetime debit and this ledger's day). Each read is good for one
//    purchase only.
// The lifetime limit is the SDK's own budgetPlanck (its journal's debit never goes down).
import { closeSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';
import { formatFlop } from './shared/units.js';

/** @typedef {import('@flop-labs/sdk').computeChannel.SpendJournal} SpendJournal */
/** @typedef {import('@flop-labs/sdk').computeChannel.SpendEntry} SpendEntry */
/** @typedef {import('@flop-labs/sdk').computeChannel.ChannelRecord} ChannelRecord */
/**
 * @typedef {{ at: number, requestId: string, txHash: string, kind: 'open'|'topUp', channel: string, amount: string }
 *   | { at: number, txHash: string, void: true }} LedgerLine
 */
/**
 * The granted session's remaining allowance, read fresh from the chain before each purchase. For tryflop's own wallet
 * (`own: true`) the same three numbers mean: what the wallet holds beyond its fee reserve, one channel's ceiling, and
 * what this daily run may still spend (SPEC.md "Asking as the wallet itself").
 */
/** @typedef {{ capLeftPlanck: bigint, perTxPlanck: bigint, dailyLeftPlanck: bigint, own?: boolean }} ChainLimits */

const DAY_MS = 86_400_000;

export class LimitError extends Error {
  /** @param {'per_ask'|'per_day'|'no_request'|'ledger_damaged'|'chain_cap'|'chain_per_tx'|'chain_per_day'|'no_chain_check'|'per_batch'|'wallet_balance'|'per_channel'|'per_run'} which @param {string} message */
  constructor(which, message) {
    super(message);
    this.name = 'LimitError';
    this.code = 'CONNECTOR_LIMIT';
    this.which = which;
  }
}

/** @param {any} line @returns {line is LedgerLine} */
function wellFormed(line) {
  if (!line || typeof line !== 'object' || !Number.isFinite(line.at) || typeof line.txHash !== 'string') return false;
  if (line.void === true) return true;
  return typeof line.amount === 'string' && /^[0-9]+$/.test(line.amount) && typeof line.requestId === 'string';
}

/**
 * Every ledger line. A torn last line (the process stopped mid-write) is ignored; damage anywhere else
 * refuses, because skipping a line could under-count the day.
 * @param {string} file @returns {LedgerLine[]}
 */
export function readLedger(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (/** @type {any} */ (error).code === 'ENOENT') return [];
    throw error;
  }
  const rows = text.split('\n');
  const lines = [];
  for (const [index, row] of rows.entries()) {
    if (row === '') continue;
    let line;
    try {
      line = JSON.parse(row);
    } catch {
      line = undefined;
    }
    if (wellFormed(line)) {
      lines.push(line);
      continue;
    }
    if (index === rows.length - 1) continue; // torn last line: no newline after it
    throw new LimitError('ledger_damaged', `The spend ledger ${file} has a damaged line (${index + 1}); no new purchase is made until it is fixed.`);
  }
  return lines;
}

/** Append one line and flush it to disk before returning. @param {string} file @param {LedgerLine} line */
export function appendLedger(file, line) {
  const fd = openSync(file, 'a', 0o600);
  try {
    writeSync(fd, `${JSON.stringify(line)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** FLOP committed in the 24 hours before `now` (voided spends excluded). @param {LedgerLine[]} lines @param {number} now */
export function dayTotal(lines, now) {
  const voided = new Set(lines.filter((l) => 'void' in l).map((l) => l.txHash));
  let total = 0n;
  for (const line of lines) {
    if ('void' in line || voided.has(line.txHash) || line.at <= now - DAY_MS) continue;
    total += BigInt(line.amount);
  }
  return total;
}

/** @implements {SpendJournal} */
export class GuardedJournal {
  /**
   * @param {SpendJournal} inner  the SDK's FileSpendJournal (or a stand-in in tests)
   * @param {{ ledgerFile: string, maxPerDayPlanck: bigint, now: () => number, onReserved?: (kind: 'open'|'topUp') => void }} options
   *   onReserved: told after each purchase the SDK journaled (it is broadcast next; its outcome may still be unknown)
   */
  constructor(inner, { ledgerFile, maxPerDayPlanck, now, onReserved = () => {} }) {
    this.inner = inner;
    this.onReserved = onReserved;
    this.ledgerFile = ledgerFile;
    this.maxPerDayPlanck = maxPerDayPlanck;
    this.now = now;
    /** @type {{ requestId: string, maxPlanck: bigint, reserved: Array<{ txHash: string, amount: bigint, kind: 'open'|'topUp', channel: string, at: number }>, started: boolean } | undefined} */
    this.current = undefined;
    /** @type {ChainLimits | undefined} */
    this.chainLimits = undefined;
  }

  get genesis() { return this.inner.genesis; }

  get owner() { return this.inner.owner; }

  /**
   * The granted session's remaining allowance, from the fresh chain read `beforeSpend` takes right before
   * each purchase. It is good for exactly one purchase: reserve consumes it, and a later purchase that
   * never got its own read is refused rather than judged by an older one.
   * @param {ChainLimits} limits
   */
  setChainLimits(limits) {
    this.chainLimits = limits;
  }

  /** The ask_flop call whose purchases the next reserves belong to. @param {string} requestId @param {bigint} maxPlanck */
  begin(requestId, maxPlanck) {
    if (this.current) throw new Error(`request ${this.current.requestId} is already open in the spend guard`);
    this.current = { requestId, maxPlanck, reserved: [], started: false };
  }

  /** Close the call: what it reserved, and whether its turn may have reached the miner. */
  end() {
    const current = this.current;
    this.current = undefined;
    return { reserved: current?.reserved ?? [], started: current?.started ?? false };
  }

  /** @param {Omit<SpendEntry, 'status'|'reason'>} entry @param {bigint} budget */
  async reserve(entry, budget) {
    const current = this.current;
    if (!current) throw new LimitError('no_request', 'A purchase outside any ask_flop call was refused.');
    const at = this.now(); // signed, not yet broadcast: never later than the open on chain
    const amount = BigInt(entry.amount);
    // The granted session's own terms, against the exact amount: the chain would refuse a broadcast above
    // any of them, and that still costs its fee and the SDK's never-refunded debit. The read is one-shot: a
    // purchase without its own fresh read is refused (fail closed) instead of judged by an older one.
    const limits = this.chainLimits;
    this.chainLimits = undefined;
    if (!limits) throw new LimitError('no_chain_check', 'The spending limit on Flop\'s chain could not be checked before this purchase, so nothing was bought.');
    if (limits.own) {
      if (amount > limits.capLeftPlanck) {
        throw new LimitError('wallet_balance', `This purchase would lock ${formatFlop(amount)} FLOP, but the wallet holds only ${formatFlop(limits.capLeftPlanck > 0n ? limits.capLeftPlanck : 0n)} FLOP beyond what it keeps for network fees.`);
      }
      if (amount > limits.perTxPlanck) {
        throw new LimitError('per_channel', `This purchase would lock ${formatFlop(amount)} FLOP, more than one channel may hold (${formatFlop(limits.perTxPlanck)} FLOP).`);
      }
      if (amount > limits.dailyLeftPlanck) {
        throw new LimitError('per_run', `This purchase would lock ${formatFlop(amount)} FLOP, more than this run may still spend (${formatFlop(limits.dailyLeftPlanck > 0n ? limits.dailyLeftPlanck : 0n)} FLOP).`);
      }
    } else if (amount > limits.capLeftPlanck) {
      throw new LimitError('chain_cap', `This purchase would commit ${formatFlop(amount)} FLOP, but only ${formatFlop(limits.capLeftPlanck)} FLOP of your wallet's spending limit is left.`);
    }
    if (!limits.own && amount > limits.perTxPlanck) {
      throw new LimitError('chain_per_tx', `This purchase would commit ${formatFlop(amount)} FLOP, more than the ${formatFlop(limits.perTxPlanck)} FLOP per-payment limit your wallet granted.`);
    }
    if (!limits.own && amount > limits.dailyLeftPlanck) {
      throw new LimitError('chain_per_day', `This purchase would commit ${formatFlop(amount)} FLOP, more than the ${formatFlop(limits.dailyLeftPlanck)} FLOP left of your wallet's daily limit on Flop's chain.`);
    }
    const mine = current.reserved.reduce((sum, r) => sum + r.amount, 0n);
    if (mine + amount > current.maxPlanck) {
      throw new LimitError('per_ask', `This answer would commit ${formatFlop(mine + amount)} FLOP, more than its limit of ${formatFlop(current.maxPlanck)} FLOP.`);
    }
    const day = dayTotal(readLedger(this.ledgerFile), this.now());
    if (day + amount > this.maxPerDayPlanck) {
      throw new LimitError('per_day', `Today's limit on this computer is ${formatFlop(this.maxPerDayPlanck)} FLOP and ${formatFlop(day)} FLOP is already committed; this purchase (${formatFlop(amount)} FLOP) would pass it.`);
    }
    appendLedger(this.ledgerFile, { at: this.now(), requestId: current.requestId, txHash: entry.txHash, kind: entry.kind, channel: entry.channel, amount: entry.amount });
    try {
      await this.inner.reserve(entry, budget);
    } catch (error) {
      try {
        appendLedger(this.ledgerFile, { at: this.now(), txHash: entry.txHash, void: true });
      } catch {
        // The ledger keeps the line: it over-counts the day, which only refuses sooner.
      }
      throw error;
    }
    current.reserved.push({ txHash: entry.txHash, amount, kind: entry.kind, channel: entry.channel, at });
    this.onReserved(entry.kind);
  }

  /** @param {string} requestId @param {string} channel */
  async beginRequest(requestId, channel) {
    // Marked first: from here on the turn may reach the miner, so it is never retried automatically.
    if (this.current && this.current.requestId === requestId) this.current.started = true;
    return this.inner.beginRequest(requestId, channel);
  }

  acquire() { return this.inner.acquire(); }

  release() { return this.inner.release(); }

  state() { return this.inner.state(); }

  /** @param {Parameters<SpendJournal['resolve']>} args */
  resolve(...args) { return this.inner.resolve(...args); }

  /** @param {ChannelRecord} record */
  putChannel(record) { return this.inner.putChannel(record); }

  /** @param {string} requestId */
  dropRequest(requestId) { return this.inner.dropRequest(requestId); }

  /** @param {ChannelRecord} channel @param {string} requestId @param {unknown} result */
  commitTurn(channel, requestId, result) { return this.inner.commitTurn(channel, requestId, result); }

  clearTerminal() { return this.inner.clearTerminal(); }
}
