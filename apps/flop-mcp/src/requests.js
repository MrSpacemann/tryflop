// The request log: one line per change of each ask_flop call, appended to
// requests.jsonl, which every connector process on this computer shares; the last line of an id wins.
// The answer lives in its own 0600 file (answers/<id>.txt); the prompt is never stored, only its
// fingerprint (for "same question again?") and its length. Ids reaching get() come from the AI, so only
// the exact id shape is ever turned into a file name.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

const ID = /^r_[0-9a-z]{1,12}_[0-9a-f]{8}$/;

/** @param {unknown} id @returns {id is string} */
export const validRequestId = (id) => typeof id === 'string' && ID.test(id);

/** @param {number} now @param {string} [randomHex] 8 hex characters */
export const newRequestId = (now, randomHex = randomBytes(4).toString('hex')) => `r_${now.toString(36)}_${randomHex}`;

/**
 * "The same question": same model, system text, answer length and prompt.
 * @param {{ model: string, system?: string, maxTokens: number, prompt: string }} question
 */
export function fingerprint({ model, system, maxTokens, prompt }) {
  return createHash('sha256').update(JSON.stringify([model, system ?? '', maxTokens, prompt])).digest('hex');
}

/**
 * @typedef {'queued'|'running'|'answered'|'failed'|'refused'|'unknown'} RequestStatus
 * @typedef {{ id: string, at: number, status: RequestStatus, fingerprint?: string, model?: string, promptChars?: number,
 *   miner?: string, finishedAt?: number, reason?: string, paidPlanck?: bigint, channel?: string, replayed?: boolean,
 *   answer?: string, pid?: number }} RequestView
 */

/** Append one line in one write (O_APPEND keeps concurrent writers' lines whole). @param {string} file @param {object} line */
function appendLine(file, line) {
  const fd = openSync(file, 'a', 0o600);
  try {
    writeSync(fd, `${JSON.stringify(line)}\n`);
  } finally {
    closeSync(fd);
  }
}

export class RequestLog {
  /** @param {{ file: string, answersDir: string, now: () => number }} options */
  constructor({ file, answersDir, now }) {
    this.file = file;
    this.answersDir = answersDir;
    this.now = now;
  }

  /**
   * @param {{ id: string, fingerprint: string, model: string, promptChars: number, miner?: string, pid?: number, status?: 'queued'|'running' }} record
   *   pid: the process asking (housekeeping marks a request whose process is gone as unknown)
   */
  start({ id, fingerprint: print, model, promptChars, miner, pid, status = 'running' }) {
    appendLine(this.file, { id, at: this.now(), status, fingerprint: print, model, promptChars, ...(miner ? { miner } : {}), ...(pid !== undefined ? { pid } : {}) });
  }

  /** A non-final change, e.g. queued → running. @param {string} id @param {{ status: 'queued'|'running' }} patch */
  update(id, { status }) {
    appendLine(this.file, { id, status });
  }

  /**
   * @param {string} id
   * @param {{ status: Exclude<RequestStatus, 'running'|'queued'>, reason?: string, answer?: string, paidPlanck?: bigint, channel?: string, replayed?: boolean, miner?: string }} result
   */
  finish(id, { status, reason, answer, paidPlanck, channel, replayed, miner }) {
    if (answer !== undefined) {
      mkdirSync(this.answersDir, { recursive: true, mode: 0o700 });
      const fd = openSync(join(this.answersDir, `${id}.txt`), 'w', 0o600);
      try {
        writeSync(fd, answer);
      } finally {
        closeSync(fd);
      }
    }
    appendLine(this.file, {
      id, finishedAt: this.now(), status,
      ...(reason ? { reason: reason.slice(0, 500) } : {}),
      ...(paidPlanck !== undefined ? { paidPlanck: paidPlanck.toString() } : {}),
      ...(channel ? { channel } : {}),
      ...(replayed !== undefined ? { replayed } : {}),
      ...(miner ? { miner } : {}),
      ...(answer !== undefined ? { hasAnswer: true } : {}),
    });
  }

  /** Every request, merged per id, in the order first seen. @returns {Map<string, RequestView & { hasAnswer?: boolean }>} */
  all() {
    /** @type {Map<string, any>} */
    const byId = new Map();
    let text = '';
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (error) {
      if (/** @type {any} */ (error).code !== 'ENOENT') throw error;
    }
    for (const row of text.split('\n')) {
      if (!row) continue;
      let line;
      try {
        line = JSON.parse(row);
      } catch {
        continue; // a torn or damaged line: this log drives answers to the user, never money
      }
      if (!line || !validRequestId(line.id)) continue;
      byId.set(line.id, { ...(byId.get(line.id) ?? {}), ...line });
    }
    for (const view of byId.values()) {
      if (typeof view.paidPlanck === 'string') view.paidPlanck = BigInt(view.paidPlanck);
    }
    return byId;
  }

  /** @param {unknown} id @returns {RequestView | undefined} */
  get(id) {
    if (!validRequestId(id)) return undefined;
    const view = this.all().get(id);
    if (!view) return undefined;
    const { hasAnswer, ...rest } = view;
    if (hasAnswer) {
      try {
        rest.answer = readFileSync(join(this.answersDir, `${id}.txt`), 'utf8');
      } catch {
        // the answer file was removed; the status stays
      }
    }
    return rest;
  }

  /**
   * The newest request asked with this fingerprint inside the window of its FINISH (or of its queueing, while
   * it is still queued or running). Timing it from the queue instead let a request that waited behind a settle
   * for over 15 minutes drop out of the "same question" guard, so an immediate repeat was paid for again
   * (review of effcd81, 24 Nov); a request still in flight never ages out.
   * @param {string} print @param {number} windowMs
   */
  recent(print, windowMs) {
    const since = this.now() - windowMs;
    let best;
    for (const view of this.all().values()) {
      if (view.fingerprint !== print) continue;
      const inFlight = view.status === 'queued' || view.status === 'running';
      const when = inFlight ? Number.POSITIVE_INFINITY : (typeof view.finishedAt === 'number' ? view.finishedAt : view.at);
      if (when <= since) continue;
      if (!best || when >= best.when) best = { id: view.id, when };
    }
    return best ? this.get(best.id) : undefined;
  }

  /**
   * The newest request with this fingerprint that ended FAILED after it had already committed money, by its
   * finish time inside the window. The retry cooldown asks this, for two reasons: a request can start long
   * before it ends (a queue behind a settle), so a lookup by `at` misses the failure exactly when it matters;
   * and selecting only the paid failures keeps a later-finishing record of another status from hiding the one
   * that spent (security reviews of 24 Nov).
   * @param {string} print @param {number} windowMs @returns {RequestView | undefined}
   */
  recentPaidFailure(print, windowMs) {
    const since = this.now() - windowMs;
    let best;
    for (const view of this.all().values()) {
      if (view.fingerprint !== print || view.status !== 'failed' || typeof view.finishedAt !== 'number' || view.finishedAt <= since) continue;
      if (!(typeof view.paidPlanck === 'bigint' && view.paidPlanck > 0n)) continue;
      if (!best || view.finishedAt >= /** @type {number} */ (best.finishedAt)) best = view;
    }
    return best ? this.get(best.id) : undefined;
  }

  /** Requests still queued or running, or ended unknown. @returns {RequestView[]} */
  unresolved() {
    return [...this.all().values()].filter((v) => v.status === 'queued' || v.status === 'running' || v.status === 'unknown').map((v) => {
      const { hasAnswer: _ignored, ...rest } = v;
      return rest;
    });
  }
}
