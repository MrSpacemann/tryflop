// tryflop's INNER commands: everything that touches the wallet or Flop's chain (SPEC.md "tryflop"). bin/tryflop.mjs
// loads this only after ensureSandboxed() — inside macOS's sandbox, or natively on Windows and Linux. The commands that
// manage the operating system (setup, the scheduler's daily wrapper, uninstall) are src/outer.js, which starts these.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { readAgentSettings, newAgentSettings, settingsFrom, verifiedGrantOpen, writeAgentSettings } from './agent-settings.js';
import { decidedClaim, nextClaimAt, runClaimFlow } from './claim.js';
import { claimDue, claimWithWait, isDue, localDay, readDailyState, runDailyPass, takeLock, writeDailyState } from './daily.js';
import { writePrivateFile } from './files.js';
import { wordsGate } from './gate.js';
import { walletHome } from './layout.js';
import { minersFor } from './miners.js';
import { forPlatform, momentsToNotify } from './moments.js';
import { homeRoot, humanRoot, payersRoot } from './roots.js';
import { fetchScoringStatus, parseScoringStatus, scoringMode, STATUS_URL } from './scoring.js';
import { DIRECT, NETWORKS } from './shared/config.js';
import { formatFlop, PLANCK_PER_FLOP } from './shared/units.js';
import { appendAnswer, humanFiles, statusLine, utcTime, writeStatusFile } from './statusfile.js';
import { createWallet, loadWallet, restoreWallet, walletAddress, walletWords, WalletError } from './wallet.js';

/** tryflop's network unless --network says otherwise: Flop's public testnet ("all that matters is testnet"). */
export const DEFAULT_NETWORK = 'testnet';
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const DAY_MS = 86_400_000;

/**
 * @typedef {{ out: { write(text: string): unknown }, err: { write(text: string): unknown }, env: NodeJS.ProcessEnv,
 *   stdin?: NodeJS.ReadableStream & { isTTY?: boolean, setRawMode?: (on: boolean) => unknown } }} Io
 */

/** @param {unknown} error */
const brief = (error) => String(/** @type {any} */ (error)?.message ?? error).replace(/\s+/g, ' ').slice(0, 300);

/** The real clock (timers never keep the process alive on their own). */
const realClock = {
  now: () => Date.now(),
  /** @param {number} ms @param {AbortSignal} [signal] */
  sleep: (ms, signal) => new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  }),
  /** @param {number} ms @param {() => void} fn */
  setTimer: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

/**
 * Parse `--network` (and any other options), and find the network and its wallet folder.
 * @param {string[]} args @param {Io} io @param {Record<string, any>} [options]
 * @returns {{ values: Record<string, any>, network: import('./shared/config.js').NetworkConfig, home: import('./layout.js').WalletHome } | number}
 */
function setupFor(args, io, options = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: { network: { type: 'string', default: DEFAULT_NETWORK }, ...options }, strict: true, allowPositionals: false }));
  } catch (error) {
    io.err.write(`tryflop: ${brief(error)}\n`);
    return 2;
  }
  const name = String(values.network);
  if (!Object.hasOwn(NETWORKS, name) || NETWORKS[/** @type {'devnet'|'testnet'} */ (name)].status !== 'live') {
    io.err.write(`tryflop: there is no open Flop network called "${name.slice(0, 40)}" (testnet or devnet).\n`);
    return 2;
  }
  const network = NETWORKS[/** @type {'devnet'|'testnet'} */ (name)];
  return { values, network, home: walletHome(homeRoot(io.env), network.name) };
}

/** Log lines: stderr and <wallet folder>/tryflop.log (0600). Never a word, a key or a prompt. @param {Io} io @param {string} dir */
function logger(io, dir) {
  return (/** @type {string} */ line) => {
    const text = `tryflop ${new Date().toISOString()} ${line}\n`;
    io.err.write(text);
    try {
      appendFileSync(join(dir, 'tryflop.log'), text, { mode: 0o600 });
    } catch {
      // stderr still has it
    }
  };
}

/**
 * The payer for this wallet (SPEC.md "Asking as the wallet itself"): the wallet pays its own fees; a day's purchases
 * stay within the faucet's daily grant, one channel within DIRECT.maxChannelPlanck.
 * @param {{ network: any, home: any, wallet: { address: string, pair: any }, io: Io, log: (line: string) => void }} o
 */
async function ownPayer({ network, home, wallet, io, log }) {
  const [{ Payer }, adapter] = await Promise.all([import('./payer.js'), import('./flop-node.js')]);
  const grant = BigInt(network.quickGrant?.flop ?? 10) * PLANCK_PER_FLOP;
  const settings = { owner: wallet.address, maxFlopPerAsk: DIRECT.maxChannelPlanck, maxFlopPerDay: grant, maxFlopTotal: grant, idleSettleSeconds: 60 };
  const payer = new Payer({ adapter, home, settings, key: wallet, network, payersRoot: payersRoot(io.env), clock: realClock, log, own: true, miners: minersFor(network) });
  return { payer, adapter, grant };
}

/**
 * The claim for this wallet (src/claim.js, `own`): testnet's signed agent lane only.
 * @returns {(() => Promise<{ outcome: string, reason?: string }>) | null} null on a network without that lane
 */
function walletClaim({ network, home, wallet, adapter, api, say }) {
  if (!network.faucet) return null;
  // Testnet: the agent lane, signed by the wallet itself. Devnet: the anonymous lane (an address; nothing signed).
  const signed = Boolean(network.quickGrant?.signed);
  return async () => {
    /** @type {{ outcome: string, reason?: string, nextClaimAt?: number }} */
    let result = { outcome: 'not_sent' };
    await runClaimFlow({
      network, keyAddress: wallet.address, owner: wallet.address, recordFile: home.claimFile, yes: false, own: true,
      chain: {
        freeBalance: (address) => adapter.finalizedBalance(api, address),
        finalizedNumber: () => adapter.finalizedNumber(api),
        findExtrinsic: (txHash, from, to) => adapter.findExtrinsic(api, txHash, from, to),
        transferFee: async () => { throw new Error('the wallet route sends nothing on'); },
        prepareTransfer: async () => { throw new Error('the wallet route sends nothing on'); },
        lock: async () => { throw new Error('the wallet route sends nothing on'); },
      },
      faucet: signed
        ? { ready: () => adapter.faucetReady(network), claim: (nonce) => adapter.claimAgentGrant(wallet.pair, network, nonce) }
        : { ready: async () => ({ open: true, status: 'open' }), claim: () => adapter.claimAnonymousGrant(api, wallet.address, network) },
      clock: realClock,
      confirm: async () => false,
      say,
      onResult: (r) => {
        // Read the way the claim decision reads it (an old faucet_busy record is a refusal retried after 30 minutes).
        const c = /** @type {any} */ (decidedClaim(r.claim));
        const next = nextClaimAt(r.claim);
        // When the faucet can be asked next: 24 h after a grant or a claim still on its way, or a refusal's retry time.
        // (never reached the faucet: unavailable → at once, i.e. the next trigger tries again)
        result = { outcome: r.outcome, ...(c?.reason ? { reason: c.reason } : {}), ...(next !== undefined ? { nextClaimAt: next } : {}) };
      },
    });
    return result;
  };
}

// ── wallet-init (setup's sandboxed part) ──────────────────────────────────────────────────────────────────────

/** Make the wallet, or keep the one here. Prints one JSON line: { address, created }. Never the words. @param {string[]} args @param {Io} io */
export async function runWalletInit(args, io) {
  const s = setupFor(args, io);
  if (typeof s === 'number') return s;
  try {
    const { address } = await createWallet(s.home, s.network);
    io.out.write(`${JSON.stringify({ address, created: true })}\n`);
  } catch (error) {
    if (!(error instanceof WalletError && error.code === 'EXISTS')) throw error;
    io.out.write(`${JSON.stringify({ address: walletAddress(s.home, s.network), created: false })}\n`);
  }
  return 0;
}

// ── settings-set (setup's and uninstall's writes, made inside the sandbox) ─────────────────────────────────────

/** Write the settings the outer process hands over (checked field by field); prints "ok". @param {string[]} args @param {Io} io */
export async function runSettingsSet(args, io) {
  const s = setupFor(args, io, { json: { type: 'string' } });
  if (typeof s === 'number') return s;
  let settings = null;
  try {
    settings = settingsFrom(JSON.parse(String(s.values.json ?? '')));
  } catch {
    settings = null;
  }
  if (!settings) {
    io.err.write('tryflop: settings-set needs --json with valid settings.\n');
    return 2;
  }
  writeAgentSettings(s.home.dir, s.home.tryflopFile, settings);
  io.out.write('ok\n');
  return 0;
}

// ── claim ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** tryflop claim: this wallet asks Flop's testnet faucet for its free test FLOP (once a day; never re-sent). @param {string[]} args @param {Io} io */
export async function runClaim(args, io) {
  const s = setupFor(args, io);
  if (typeof s === 'number') return s;
  const { network, home } = s;
  if (!network.faucet) {
    io.err.write(`tryflop: Flop publishes no faucet for ${network.name}.\n`);
    return 2;
  }
  let wallet;
  try {
    wallet = await loadWallet(home, network);
  } catch (error) {
    io.err.write(`tryflop: ${brief(error)}\n`);
    return 1;
  }
  // One claim at a time: the daily run claims under this same lock, so the two can never both read "no claim yet" and
  // both send one (review, 27 Nov).
  const release = takeLock(home.lockFile, { now: Date.now(), pid: process.pid, isAlive: processAlive });
  if (!release) {
    io.err.write('tryflop: a daily run is going right now and claims by itself; nothing was sent. Run "status" in a while.\n');
    return 1;
  }
  const adapter = await import('./flop-node.js');
  let api;
  try {
    api = await adapter.connect(network);
  } catch (error) {
    release();
    io.err.write(`tryflop: Flop's ${network.name} could not be reached (${brief(error)}). Nothing was sent; try again later.\n`);
    return 1;
  }
  try {
    let outcome = { outcome: 'not_sent' };
    const claim = /** @type {() => Promise<{ outcome: string }>} */ (walletClaim({ network, home, wallet, adapter, api, say: (line) => io.out.write(`${line}\n`) }));
    outcome = await claim();
    return outcome.outcome === 'granted_now' || outcome.outcome === 'granted_earlier' ? 0 : 1;
  } finally {
    release();
    await api.disconnect().catch(() => {});
  }
}

// ── daily-run (what the scheduler's daily wrapper starts) ──────────────────────────────────────────────────────

/**
 * One daily run (SPEC.md "tryflop daily"): lock, due check, the pass, then the records the human reads. Prints ONE
 * JSON line last, for src/outer.js: { result, reason, moments: [{ kind, text }], line }.
 * @param {string[]} args @param {Io} io @param {{ isAlive?: (pid: number) => boolean }} [deps]
 */
export async function runDailyRun(args, io, { isAlive = processAlive } = {}) {
  const s = setupFor(args, io, { force: { type: 'boolean', default: false }, 'no-claim': { type: 'boolean', default: false } });
  if (typeof s === 'number') return s;
  const { network, home, values } = s;
  const report = (/** @type {object} */ o) => io.out.write(`${JSON.stringify(o)}\n`);
  let wallet;
  try {
    wallet = await loadWallet(home, network);
  } catch (error) {
    io.err.write(`tryflop: ${brief(error)}\n`);
    report({ result: 'no_wallet', reason: brief(error), moments: [] });
    return 1;
  }
  const log = logger(io, home.dir);
  const settings = readAgentSettings(home.tryflopFile) ?? newAgentSettings();
  const human = humanRoot(io.env);
  mkdirSync(human, { recursive: true, mode: 0o700 }); // made by the sandbox on macOS; Windows and Linux have none (review, 27 Nov)
  const now = Date.now();
  const release = takeLock(home.lockFile, { now, pid: process.pid, isAlive });
  if (!release) {
    report({ result: 'skipped', reason: 'Another daily run is going.', moments: [] });
    return 0;
  }
  const state = readDailyState(home.dailyFile);
  try {
    if (!values.force && !isDue({ now, state, hour: settings.hour, minute: settings.minute })) {
      if (values['no-claim'] || !claimDue({ now, state })) {
        report({ result: 'skipped', reason: 'Today\'s run is done (or its time has not come yet).', moments: [] });
        return 0;
      }
      // Today's spending is done, but the faucet's 24 h ended after the day's first trigger: claim only.
      const adapter = await import('./flop-node.js');
      /** @type {{ outcome: string, reason?: string, nextClaimAt?: number }} */
      let claimed = { outcome: 'not_sent', reason: 'Flop\'s network could not be reached' };
      try {
        const api = await adapter.connect(network);
        try {
          const claim = walletClaim({ network, home, wallet, adapter, api, say: log });
          if (claim) claimed = await claimWithWait({ claim, now: () => Date.now(), sleep: (ms) => realClock.sleep(ms), log });
        } finally {
          await api.disconnect().catch(() => {});
        }
      } catch (error) {
        log(`claim pass: ${brief(error)}`);
      }
      // Nothing decided (the network or chain could not be reached): keep the old time, so the next trigger tries again.
      if (!['not_sent', 'unreadable', 'error'].includes(claimed.outcome) || claimed.nextClaimAt !== undefined) state.nextClaimAt = claimed.nextClaimAt;
      writeDailyState(home.dailyFile, state);
      report({ result: 'claimed', reason: claimWords(claimed), moments: [] });
      return 0;
    }
    const { payer, adapter, grant } = await ownPayer({ network, home, wallet, io, log });
    let api;
    let result;
    /** @type {bigint | undefined} */
    let balance;
    try {
      result = await runDailyPass({
        now: () => Date.now(), topic: settings.topic, miners: minersFor(network), grantPlanck: grant, state,
        connect: async () => { api = await payer.ensureApi(); },
        reconcile: async () => { await payer.housekeep(); return { frozen: payer.frozen }; },
        finalizedNumber: () => adapter.finalizedNumber(api),
        balance: () => adapter.finalizedBalance(api, wallet.address),
        scoring: async (ours) => {
          let status = null;
          try {
            status = parseScoringStatus(await fetchScoringStatus(io.env.FLOP_MCP_STATUS_URL || STATUS_URL));
          } catch (error) {
            log(`scoring status: ${brief(error)}`);
          }
          return scoringMode(status, ours);
        },
        claim: async () => {
          // --no-claim: the FLOP came from elsewhere (another wallet sent it); the faucet is not asked at all.
          if (values['no-claim']) return { outcome: 'skipped', reason: 'not asked (--no-claim)' };
          const claim = walletClaim({ network, home, wallet, adapter, api, say: log });
          return claim ? claim() : { outcome: 'not_sent', reason: 'no signed faucet lane on this network' };
        },
        sleep: (ms) => realClock.sleep(ms),
        save: (s) => writeDailyState(home.dailyFile, s),
        makePayer: (run) => {
          payer.run = run;
          return payer;
        },
        log,
      });
      if (api) balance = await adapter.finalizedBalance(api, wallet.address).catch(() => undefined);
    } finally {
      await payer.stop(0).catch(() => {});
    }
    const day = localDay(now);
    for (const asked of result.asked) {
      if (asked.status !== 'answered' || !asked.answer) continue;
      try {
        appendAnswer(human, day, { at: Date.now(), question: asked.question, answer: asked.answer, miner: String(asked.miner), channel: String(asked.channel) }, network.name);
      } catch (error) {
        log(`answers file: ${brief(error)}`);
      }
    }
    // The record: completed days, failed days in a row (the "needs you" moment), and two weeks of history.
    state.lastRunAt = now;
    state.lastResult = `${result.status}: ${result.reason}`;
    if (result.status === 'done') {
      state.lastCompletedDay = day;
      state.failedDays = 0;
    } else if (result.status === 'failed' && state.lastFailedDay !== day) {
      state.failedDays = (state.failedDays ?? 0) + 1;
      state.lastFailedDay = day;
    }
    const answers = result.asked.filter((a) => a.status === 'answered').length;
    const history = (state.history ?? []).filter((h) => h.day !== day);
    const todayBefore = (state.history ?? []).find((h) => h.day === day);
    history.push({ day, answers: answers + (todayBefore?.answers ?? 0), spentPlanck: String(result.spentPlanck + BigInt(todayBefore?.spentPlanck ?? '0')) });
    state.history = history.slice(-14);
    writeDailyState(home.dailyFile, state);

    const moments = await newMoments({ now, state, settings, result, network, home, log });
    balance ??= result.balancePlanck;
    const line = statusLine({ daily: settings.daily, lastPaidAnswer: state.lastPaidAnswer, scoringState: state.scoring?.state, address: wallet.address, balancePlanck: balance });
    try {
      writeStatusFile(join(human, humanFiles(network.name).status), {
        now, line, address: wallet.address, network: network.name,
        result: `${utcTime(now)}: ${result.reason}`,
        why: result.scoringWhy ?? 'not checked',
        claim: claimWords(result.claim),
        nextRun: settings.daily === 'on' ? `every day at ${String(settings.hour).padStart(2, '0')}:${String(settings.minute).padStart(2, '0')} (this computer's time), or when it wakes up after that` : 'not scheduled (setup was told no daily run); run "tryflop daily" by hand',
        humanDir: human,
      });
    } catch (error) {
      log(`status file: ${brief(error)}`);
    }
    report({ result: result.status, reason: result.reason, moments, line });
    return result.status === 'failed' ? 1 : 0;
  } finally {
    release();
  }
}

/** @param {{ outcome: string, reason?: string } | undefined} claim */
function claimWords(claim) {
  if (!claim) return 'not checked';
  const words = /** @type {Record<string, string>} */ ({
    granted_now: 'claimed today', granted_earlier: 'already claimed in the last 24 hours',
    held: 'a claim is on its way (never sent twice)', not_arrived: 'a claim is on its way (never sent twice)',
    refused: claim.reason === 'faucet_busy' ? 'Flop\'s faucet was busy and reserved nothing; the next run asks again' : `refused by Flop's faucet (${claim.reason ?? 'no reason given'}); tried again tomorrow`,
    refused_earlier: `refused by Flop's faucet earlier (${claim.reason ?? 'no reason given'}); tried again later`,
    not_sent: 'not asked this time (the faucet was not serving)', unreadable: 'not asked (Flop\'s chain could not be read)',
    skipped: 'not asked (--no-claim: the FLOP came from elsewhere)',
  });
  return words[claim.outcome] ?? claim.outcome;
}

/**
 * Which human moments this run brings, recorded in moments.json so each is shown once (src/moments.js).
 * @returns {Promise<import('./moments.js').Moment[]>}
 */
async function newMoments({ now, state, settings, result, network, home, log }) {
  /** @type {import('./moments.js').MomentsSeen} */
  let seen = {};
  let first = false;
  try {
    seen = JSON.parse(readFileSync(home.momentsFile, 'utf8'));
  } catch {
    first = true;
  }
  // The weekly line starts a week after the first run, never on day one.
  if (first || seen.weekly === undefined) seen.weekly = now;
  let verified = false;
  if (network.faucet && network.quickGrant?.signed) {
    try {
      const response = await fetch(`${network.faucet}/`, { headers: { accept: 'text/html' }, redirect: 'error', signal: AbortSignal.timeout(10_000) });
      const html = response.status === 200 ? (await response.text()).slice(0, 300_000) : '';
      verified = verifiedGrantOpen(html);
    } catch (error) {
      log(`faucet page: ${brief(error)}`);
    }
  }
  const week = (state.history ?? []).filter((h) => Date.parse(`${h.day}T12:00:00`) >= now - 7 * DAY_MS);
  const spent = week.reduce((sum, h) => sum + BigInt(h.spentPlanck), 0n);
  const moments = momentsToNotify({
    now, seen, backupShown: settings.backupShownAt !== undefined, walletAgeMs: now - Date.parse(settings.createdAt),
    faucetConnectionRefused: result.claim?.outcome === 'refused' && /^ip_/.test(result.claim.reason ?? ''),
    verifiedGrantOpen: verified, scoringOn: result.mode === 'ON', failedDays: state.failedDays ?? 0,
    week: { answers: week.reduce((n, h) => n + h.answers, 0), spentFlop: formatFlop(spent), scoringOn: result.mode === 'ON' },
  });
  for (const m of moments) {
    seen[m.kind] = now;
    m.text = forPlatform(m.text, process.platform);
  }
  // The outer process shows its own words for each kind and rebuilds the weekly line from these numbers.
  const weekFacts = { answers: week.reduce((n, h) => n + h.answers, 0), spentPlanck: String(spent), scoringOn: result.mode === 'ON' };
  for (const m of moments) if (m.kind === 'weekly') /** @type {any} */ (m).week = weekFacts;
  try {
    writePrivateFile(home.momentsFile, `${JSON.stringify(seen)}\n`);
  } catch (error) {
    log(`moments file: ${brief(error)}`);
  }
  return moments;
}

/** @param {number} pid */
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {any} */ (error).code === 'EPERM';
  }
}

// ── status ────────────────────────────────────────────────────────────────────────────────────────────────────

/** tryflop status: the one line, then the details from the chain. @param {string[]} args @param {Io} io */
export async function runStatus(args, io) {
  const s = setupFor(args, io);
  if (typeof s === 'number') return s;
  const { network, home } = s;
  let wallet;
  try {
    wallet = await loadWallet(home, network);
  } catch (error) {
    io.err.write(`tryflop: ${brief(error)}\n`);
    return 1;
  }
  const settings = readAgentSettings(home.tryflopFile) ?? newAgentSettings();
  const state = readDailyState(home.dailyFile);
  const { payer } = await ownPayer({ network, home, wallet, io, log: () => {} });
  const { formatStatus } = await import('./format.js');
  try {
    const report = await payer.status();
    io.out.write(`${statusLine({ daily: settings.daily, lastPaidAnswer: state.lastPaidAnswer, scoringState: state.scoring?.state, address: wallet.address, balancePlanck: report.ownerBalancePlanck })}\n\n`);
    if (state.lastResult) io.out.write(`Last daily run: ${state.lastRunAt ? utcTime(state.lastRunAt) : '?'} — ${state.lastResult}\n`);
    if (settings.backupShownAt === undefined) io.out.write(`Backup: not looked at yet. The human runs "${process.platform === 'win32' ? '~/.tryflop/bin/tryflop.cmd' : '~/.tryflop/bin/tryflop'} backup" themselves, in their own terminal (never through an AI agent).\n`);
    io.out.write(`${formatStatus(report)}\n`);
  } finally {
    await payer.api?.disconnect?.().catch(() => {});
  }
  return 0;
}

// ── serve (the MCP server Claude Code starts) ─────────────────────────────────────────────────────────────────

/** tryflop serve: Claude's ask_flop paid from this wallet. stdout carries only MCP messages. @param {string[]} args @param {Io} io */
export async function runServe(args, io) {
  for (const method of /** @type {const} */ (['log', 'info', 'debug', 'warn'])) {
    console[method] = (...parts) => { io.err.write(`${parts.map(String).join(' ')}\n`); };
  }
  const s = setupFor(args, io);
  if (typeof s === 'number') return s;
  const { network, home } = s;
  let wallet;
  try {
    wallet = await loadWallet(home, network);
  } catch (error) {
    io.err.write(`tryflop: ${brief(error)}\n`);
    return 1;
  }
  const log = logger(io, home.dir);
  const { payer } = await ownPayer({ network, home, wallet, io, log });
  const { serve } = await import('./server.js');
  const handle = serve(payer, { network: network.name, version: VERSION, own: true });
  log(`serving ${network.name} (wallet ${wallet.address}, sandbox ${io.env.FLOP_MCP_SANDBOX ?? 'none'})`);
  void payer.start();
  return new Promise((resolve) => {
    let stopping = false;
    /** @param {string} why */
    const stop = async (why) => {
      if (stopping) return;
      stopping = true;
      log(`stopping (${why})`);
      await payer.stop();
      await handle.close().catch(() => {});
      resolve(0);
      if (process.stdout.writableLength) await new Promise((done) => { process.stdout.once('drain', done); setTimeout(done, 500).unref(); });
      process.exit(0);
    };
    process.stdin.once('end', () => { void stop('stdin closed'); });
    process.stdin.once('close', () => { void stop('stdin closed'); });
    process.once('SIGTERM', () => { void stop('SIGTERM'); });
    process.once('SIGINT', () => { void stop('SIGINT'); });
  });
}

// ── backup and restore (a person at a terminal only) ──────────────────────────────────────────────────────────

/** Read one line from a terminal; with `hidden`, nothing is echoed. @param {Io} io @param {boolean} hidden @returns {Promise<string>} */
function readLine(io, hidden) {
  const input = /** @type {any} */ (io.stdin ?? process.stdin);
  return new Promise((resolve) => {
    let text = '';
    if (hidden && input.setRawMode) input.setRawMode(true);
    input.setEncoding?.('utf8');
    input.resume();
    const done = (/** @type {string} */ value) => {
      input.removeListener('data', onData);
      if (hidden && input.setRawMode) input.setRawMode(false);
      input.pause();
      io.out.write('\n');
      resolve(value);
    };
    const onData = (/** @type {string} */ chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done(text);
        if (ch === '\u0003') return done(''); // Ctrl-C cancels
        if (ch === '\u007f' || ch === '\b') text = text.slice(0, -1);
        else text += ch;
      }
    };
    input.on('data', onData);
  });
}

/** tryflop backup: shows the 12 words to the person at this terminal, on a screen that is cleared afterwards. @param {string[]} args @param {Io} io */
export async function runBackup(args, io) {
  const s = setupFor(args, io);
  if (typeof s === 'number') return s;
  const gate = wordsGate({ stdinTTY: Boolean((io.stdin ?? process.stdin).isTTY), stdoutTTY: Boolean(/** @type {any} */ (io.out).isTTY), env: io.env });
  if (gate) {
    io.err.write(`tryflop: ${gate}\n`);
    return 2;
  }
  let words;
  try {
    words = walletWords(s.home, s.network);
  } catch (error) {
    io.err.write(`tryflop: ${brief(error)}\n`);
    return 1;
  }
  io.out.write('Your Try Flop wallet\'s 12 recovery words restore it on any computer (tryflop restore), and anyone who sees them can take its FLOP.\nNobody from Try Flop or Flop will ever ask for them. Make sure no one, and no AI agent, can see your screen.\nType show and press Enter to see them (anything else cancels): ');
  if ((await readLine(io, false)).trim().toLowerCase() !== 'show') {
    io.out.write('Cancelled; nothing was shown.\n');
    return 1;
  }
  // The terminal's alternate screen: the words never reach its scrollback, and vanish when Enter is pressed.
  io.out.write(`\u001b[?1049h\u001b[H\u001b[2J\nYour 12 recovery words, in order:\n\n   ${words.split(' ').map((w, i) => `${i + 1}. ${w}`).join('\n   ')}\n\nWrite them on paper, in this order, and keep it somewhere safe. Press Enter when done (the words disappear).`);
  await readLine(io, true);
  io.out.write('\u001b[2J\u001b[?1049l');
  const settings = readAgentSettings(s.home.tryflopFile) ?? newAgentSettings();
  writeAgentSettings(s.home.dir, s.home.tryflopFile, { ...settings, backupShownAt: Date.now() });
  io.out.write('Done: the words are off the screen. Keep the paper safe; this computer keeps its own copy for the daily run.\n');
  return 0;
}

/** tryflop restore: put a wallet you already have on this computer, from its 12 words typed by you. @param {string[]} args @param {Io} io */
export async function runRestore(args, io) {
  const s = setupFor(args, io);
  if (typeof s === 'number') return s;
  const gate = wordsGate({ stdinTTY: Boolean((io.stdin ?? process.stdin).isTTY), stdoutTTY: Boolean(/** @type {any} */ (io.out).isTTY), env: io.env });
  if (gate) {
    io.err.write(`tryflop: ${gate}\n`);
    return 2;
  }
  try {
    io.err.write(`tryflop: this computer already has a Try Flop wallet (${walletAddress(s.home, s.network)}); it is never replaced (one wallet per person).\n`);
    return 1;
  } catch (error) {
    if (!(error instanceof WalletError && error.code === 'MISSING')) {
      io.err.write(`tryflop: ${brief(error)}\n`);
      return 1;
    }
  }
  io.out.write('Type your 12 recovery words, separated by spaces, then press Enter (nothing shows while you type):\n');
  const typed = await readLine(io, true);
  try {
    const { address } = await restoreWallet(s.home, s.network, typed);
    io.out.write(`Restored: this computer now has your wallet ${address}. Next: ask your AI agent to run "tryflop setup" again to switch the daily run on.\n`);
    return 0;
  } catch (error) {
    io.err.write(`tryflop: ${brief(error)}\n`);
    return 1;
  }
}

/**
 * Run one inner command.
 * @param {string[]} argv @param {Partial<Io>} [io] @returns {Promise<number>}
 */
export async function mainInner(argv, io = {}) {
  const fullIo = { out: process.stdout, err: process.stderr, env: process.env, stdin: process.stdin, ...io };
  const [command, ...rest] = argv;
  if (command === 'wallet-init') return runWalletInit(rest, fullIo);
  if (command === 'settings-set') return runSettingsSet(rest, fullIo);
  if (command === 'claim') return runClaim(rest, fullIo);
  if (command === 'daily-run') return runDailyRun(rest, fullIo);
  if (command === 'status') return runStatus(rest, fullIo);
  if (command === 'serve') return runServe(rest, fullIo);
  if (command === 'backup') return runBackup(rest, fullIo);
  if (command === 'restore') return runRestore(rest, fullIo);
  if (command === 'sandbox-check') {
    const { runSandboxSmoke } = await import('../e2e/sandbox-smoke.mjs');
    return runSandboxSmoke();
  }
  fullIo.err.write(`tryflop: unknown command "${String(command).slice(0, 30)}". Run: tryflop help\n`);
  return 2;
}
