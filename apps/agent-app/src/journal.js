// The spend journal behind every direct payment: the SDK's SpendJournal interface
// (computeChannel.SpendJournal, @flop-labs/sdk 0.9.0 to 0.12.1: spend-journal.js is byte-identical across
// them), kept in IndexedDB instead of the SDK's Node-only FileSpendJournal. Its rules are copied from FileSpendJournal
// (node_modules/@flop-labs/sdk/dist/compute-channel/spend-journal.js):
//  - a purchase is journaled with its signed transaction hash and debited BEFORE it is broadcast;
//  - while any spend is pending or ambiguous, every new purchase is refused (SPENDING_FROZEN);
//  - the lifetime debit never goes down; a spend still pending when the journal is reopened
//    becomes "ambiguous" (it may have been broadcast);
//  - one spender per (genesis, owner): a Web Lock held until release().
// Every write is one IndexedDB transaction with durability "strict" and resolves only once it is
// committed; a failed write leaves the previous state. No SDK import, so Node tests cover it.

const DB_NAME = 'flop-agent-app-journal';
const STORE = 'journals';
/** Done request results kept for replay; older ones are dropped first (same as the SDK). */
const MAX_DONE_REQUESTS = 1024;

/** Same name, code and fields as the SDK's SpendingFrozenError. */
class SpendingFrozenError extends Error {
  /** @param {string[]} txHashes */
  constructor(txHashes) {
    super(`spending is frozen until finalized evidence resolves ${txHashes.join(', ')}`);
    this.name = 'SpendingFrozenError';
    this.code = 'SPENDING_FROZEN';
    this.txHashes = txHashes;
  }
}

/** Same name, code and fields as the SDK's BudgetExceededError. */
class BudgetExceededError extends Error {
  /** @param {bigint} debited @param {bigint} amount @param {bigint} budget */
  constructor(debited, amount, budget) {
    super(`spend of ${amount} would raise the lifetime debit ${debited} past the budget ${budget}`);
    this.name = 'BudgetExceededError';
    this.code = 'BUDGET_EXCEEDED';
    this.debited = debited;
    this.amount = amount;
    this.budget = budget;
  }
}

/** Same name and code as the SDK's JournalLockedError. */
class JournalLockedError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'JournalLockedError';
    this.code = 'JOURNAL_LOCKED';
  }
}

/** @typedef {import('@flop-labs/sdk').computeChannel.SpendJournalState} SpendJournalState */
/** @typedef {import('@flop-labs/sdk').computeChannel.SpendEntry} SpendEntry */
/** @typedef {import('@flop-labs/sdk').computeChannel.ChannelRecord} ChannelRecord */
/** @typedef {import('@flop-labs/sdk').computeChannel.SpendJournal} SdkSpendJournal */

/** @param {SpendJournalState} state */
const unresolved = (state) => state.entries.filter((e) => e.status === 'pending' || e.status === 'ambiguous');

/** @param {IDBFactory} idb @returns {Promise<IDBDatabase>} */
function openDb(idb) {
  return new Promise((resolve, reject) => {
    const request = idb.open(DB_NAME, 1);
    request.onupgradeneeded = () => { request.result.createObjectStore(STORE); };
    request.onsuccess = () => {
      const db = request.result;
      // "Forget this device" deletes the database: never block it by holding a connection open.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => reject(request.error ?? new Error('the browser would not open the spend journal'));
    request.onblocked = () => reject(new Error('the spend journal is busy in another tab'));
  });
}

/** @param {IDBDatabase} db @param {string} key @returns {Promise<any>} */
function readState(db, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const request = tx.objectStore(STORE).get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('the browser would not read the spend journal'));
  });
}

/** Resolves only once the transaction has committed. @param {IDBDatabase} db @param {string} key @param {SpendJournalState} state */
function writeState(db, key, state) {
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(STORE, 'readwrite', { durability: 'strict' });
      tx.oncomplete = () => resolve(undefined);
      tx.onerror = () => reject(tx.error ?? new Error('the browser would not save the spend journal'));
      tx.onabort = () => reject(tx.error ?? new Error('saving the spend journal was aborted'));
      tx.objectStore(STORE).put(state, key);
    } catch (error) {
      try { tx?.abort(); } catch { /* already finished */ }
      reject(error);
    }
  });
}

/** @param {any} state @param {string} genesis @param {string} owner */
function looksLikeJournal(state, genesis, owner) {
  return state && state.version === 1 && state.genesis === genesis && state.owner === owner
    && typeof state.debited === 'string' && /^[0-9]+$/.test(state.debited)
    && Array.isArray(state.entries) && Array.isArray(state.channels)
    && state.requests && typeof state.requests === 'object';
}

/** @implements {SdkSpendJournal} */
export class IdbSpendJournal {
  /**
   * @param {{ idb: IDBFactory, locks: Pick<LockManager, 'request'>, genesis: string, owner: string }} options
   * @returns {Promise<IdbSpendJournal>}
   */
  static async open({ idb, locks, genesis, owner }) {
    if (!/^0x[0-9a-f]{64}$/.test(genesis)) throw new Error('journal genesis must be a 0x-prefixed lowercase 32-byte hash');
    if (!owner) throw new Error('journal owner is required');
    return new IdbSpendJournal(await openDb(idb), locks, genesis, owner);
  }

  /** @param {IDBDatabase} db @param {Pick<LockManager, 'request'>} locks @param {string} genesis @param {string} owner */
  constructor(db, locks, genesis, owner) {
    this.db = db;
    this.locks = locks;
    this.genesis = genesis;
    this.owner = owner;
    this.key = `${genesis}|${owner}`;
    this.lockName = `flop-agent-app-journal|${genesis}|${owner}`;
    /** @type {SpendJournalState|undefined} */
    this.current = undefined;
    /** @type {(() => void)|undefined} */
    this.releaseLock = undefined;
    /**
     * Requests the SDK began (it calls beginRequest just before sending a question): an error for a request
     * not in here came from the checks before it, so nothing was sent for it (review of e6330ca, 24 Nov).
     * In memory only, and never removed: dropRequest also follows a question that may have been sent.
     * Request ids name one attempt (`<task>-<attempt>`).
     * @type {Set<string>}
     */
    this.begun = new Set();
  }

  /** Whether the SDK began this request in this journal object (see `begun`). @param {string} requestId */
  hasBegun(requestId) {
    return this.begun.has(requestId);
  }

  /** Take the one-spender lock for this wallet; throws JOURNAL_LOCKED when another tab holds it. */
  async acquire() {
    if (this.releaseLock) return;
    const got = await new Promise((resolve) => {
      this.locks.request(this.lockName, { ifAvailable: true }, (lock) => {
        if (!lock) { resolve(false); return undefined; }
        return new Promise((done) => { this.releaseLock = () => done(undefined); resolve(true); });
      }).catch(() => resolve(false));
    });
    if (!got) throw new JournalLockedError('another tab or window holds the spend journal lock');
    try {
      this.current = await this.load();
    } catch (error) {
      await this.release();
      throw error;
    }
  }

  async release() {
    const done = this.releaseLock;
    this.releaseLock = undefined;
    this.current = undefined;
    done?.();
  }

  /** @returns {SpendJournalState} */
  state() {
    return this.held();
  }

  /** @param {Omit<SpendEntry, 'status'|'reason'>} entry @param {bigint} budget */
  async reserve(entry, budget) {
    const state = this.held();
    const open = unresolved(state);
    if (open.length > 0) throw new SpendingFrozenError(open.map((e) => e.txHash));
    if (entry.genesis !== state.genesis || entry.owner !== state.owner) throw new Error('spend entry is for another genesis or owner');
    const amount = BigInt(entry.amount);
    if (amount <= 0n) throw new Error('spend amount must be positive');
    if (state.entries.some((e) => e.txHash === entry.txHash)) throw new Error(`transaction ${entry.txHash} is already journaled`);
    const debited = BigInt(state.debited);
    if (debited + amount > budget) throw new BudgetExceededError(debited, amount, budget);
    await this.write({ ...state, debited: (debited + amount).toString(), entries: [...state.entries, { ...entry, status: 'pending' }] });
  }

  /** @param {string} txHash @param {'succeeded'|'failed'|'dead'|'ambiguous'} outcome @param {string} [reason] */
  async resolve(txHash, outcome, reason) {
    const state = this.held();
    const entry = state.entries.find((e) => e.txHash === txHash);
    if (!entry) throw new Error(`transaction ${txHash} is not journaled`);
    if (entry.status !== 'pending' && entry.status !== 'ambiguous') {
      if (entry.status === outcome) return;
      throw new Error(`transaction ${txHash} is already ${entry.status}`);
    }
    // An ambiguous entry's reason is the original send error, a dead spend's root cause: keep it.
    if (reason !== undefined) {
      entry.reason = entry.status === 'ambiguous' && entry.reason !== undefined && entry.reason !== reason
        ? `${reason} (send error: ${entry.reason})` : reason;
    }
    entry.status = outcome;
    await this.write(state);
  }

  /** @param {ChannelRecord} record */
  async putChannel(record) {
    const state = this.held();
    state.channels = [...state.channels.filter((c) => c.channel !== record.channel), structuredClone(record)];
    await this.write(state);
  }

  /** @param {string} requestId @param {string} channel */
  async beginRequest(requestId, channel) {
    const state = this.held();
    if (state.requests[requestId]?.status === 'done') throw new Error(`request ${requestId} is already done`);
    state.requests[requestId] = { status: 'pending', channel };
    await this.write(state);
    // After the write: when it fails, the SDK throws before sending.
    this.begun.add(requestId);
  }

  /** @param {string} requestId */
  async dropRequest(requestId) {
    const state = this.held();
    if (state.requests[requestId]?.status !== 'pending') return;
    delete state.requests[requestId];
    await this.write(state);
  }

  /** @param {ChannelRecord} channel @param {string} requestId @param {unknown} result */
  async commitTurn(channel, requestId, result) {
    const state = this.held();
    state.channels = [...state.channels.filter((c) => c.channel !== channel.channel), structuredClone(channel)];
    state.requests[requestId] = { status: 'done', channel: channel.channel, result };
    const done = Object.keys(state.requests).filter((id) => state.requests[id].status === 'done');
    for (const id of done.slice(0, Math.max(0, done.length - MAX_DONE_REQUESTS))) delete state.requests[id];
    await this.write(state);
  }

  async clearTerminal() {
    const state = this.held();
    state.entries = unresolved(state);
    state.channels = state.channels.filter((c) => c.state !== 'closed');
    await this.write(state);
  }

  /** A deep copy of the state; throws unless this tab holds the lock. @returns {SpendJournalState} */
  held() {
    if (!this.releaseLock || !this.current) throw new Error('spend journal is not locked by this tab');
    return structuredClone(this.current);
  }

  /** @returns {Promise<SpendJournalState>} */
  async load() {
    const saved = await readState(this.db, this.key);
    if (saved === undefined) {
      /** @type {SpendJournalState} */
      const fresh = { version: 1, genesis: this.genesis, owner: this.owner, debited: '0', entries: [], channels: [], requests: {} };
      await this.write(fresh);
      return fresh;
    }
    if (!looksLikeJournal(saved, this.genesis, this.owner)) throw new Error('the saved spend journal is not one for this network and wallet');
    // A spend still pending when the journal was last open may have been broadcast.
    let changed = false;
    for (const e of saved.entries) {
      if (e.status === 'pending') {
        e.status = 'ambiguous';
        e.reason ??= 'process ended before the outcome';
        changed = true;
      }
    }
    if (changed) await this.write(saved);
    return saved;
  }

  /** @param {SpendJournalState} state */
  async write(state) {
    await writeState(this.db, this.key, state);
    this.current = state;
  }
}

/**
 * What "Forget this device" must warn about, read without taking the lock.
 * @param {{ idb: IDBFactory, genesis: string, owner: string }} where
 * @returns {Promise<{ unresolved: number, openChannels: number, debitedPlanck: string }>}
 */
export async function journalSummary({ idb, genesis, owner }) {
  const db = await openDb(idb);
  try {
    const state = await readState(db, `${genesis}|${owner}`);
    if (!looksLikeJournal(state, genesis, owner)) return { unresolved: 0, openChannels: 0, debitedPlanck: '0' };
    return { unresolved: unresolved(state).length, openChannels: state.channels.filter((c) => c.state !== 'closed').length, debitedPlanck: state.debited };
  } finally {
    db.close();
  }
}

/**
 * "Forget this device": delete this network's journals (every wallet on that genesis); other
 * networks' journals stay, like their wallets.
 * @param {IDBFactory} idb @param {string} genesis
 */
export async function wipeJournals(idb, genesis) {
  const db = await openDb(idb);
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite', { durability: 'strict' });
      tx.oncomplete = () => resolve(undefined);
      tx.onerror = () => reject(tx.error ?? new Error('the browser would not delete the spend journal'));
      tx.onabort = () => reject(tx.error ?? new Error('deleting the spend journal was aborted'));
      // Keys are "<genesis>|<owner>".
      const cursorRequest = tx.objectStore(STORE).openCursor();
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) return;
        if (String(cursor.key).startsWith(`${genesis}|`)) cursor.delete();
        cursor.continue();
      };
    });
  } finally {
    db.close();
  }
}
