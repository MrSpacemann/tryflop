// The flop-mcp commands. bin/flop-mcp.mjs loads this only after ensureSandboxed(), so everything here
// (and everything it imports) runs inside the sandbox.
import { appendFileSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { NETWORKS } from './shared/config.js';
import { formatFlop } from './shared/units.js';
import { defaultLimits, HomeError, homeRoot, loadSettings, networkHome, parseSettings, saveSettings } from './home.js';
import { createKey, KeyError, loadKey } from './keyfile.js';
import { payersRoot } from './roots.js';

const BIN = realpathSync(fileURLToPath(new URL('../bin/flop-mcp.mjs', import.meta.url)));
const INIT_USAGE = 'usage: flop-mcp init --owner <your wallet address> [--network devnet|testnet] [--max-per-ask <FLOP>] [--max-per-day <FLOP>] [--max-total <FLOP>]';
const CLAIM_USAGE = 'usage: flop-mcp claim --network testnet [--yes]';

/**
 * @typedef {{ out: { write(text: string): unknown }, err: { write(text: string): unknown }, env: NodeJS.ProcessEnv, execPath: string,
 *   stdin?: NodeJS.ReadableStream & { isTTY?: boolean } }} Io  stdin: where claim asks before it sends (default: this process's)
 */

/** @param {Io} io @param {string} problem */
function usage(io, problem) {
  io.err.write(`flop-mcp: ${problem}\n${INIT_USAGE}\n`);
  return 2;
}

/** A path as one shell word: unchanged when plain, single-quoted otherwise. @param {string} text */
export function shellQuote(text) {
  return /^[A-Za-z0-9_/.@:+=,-]+$/.test(text) ? text : `'${text.replace(/'/g, "'\\''")}'`;
}

/**
 * A network the connector may run on: known and opened by Flop. serve, status and retire need no more:
 * their housekeeping and retire get escrow and fee money BACK, which must keep working when no miner is
 * listed (review, 26 Nov).
 * @param {string} name @param {typeof NETWORKS} [networks] stand-ins in tests
 * @returns {import('./shared/config.js').NetworkConfig | string} the config, or why not
 */
export function liveNetwork(name, networks = NETWORKS) {
  if (!Object.hasOwn(networks, name)) return `there is no Flop network called "${name}" (devnet or testnet).`;
  const network = networks[/** @type {'devnet'|'testnet'} */ (name)];
  if (network.status !== 'live') return `Flop has not published ${name} yet, so the connector cannot use it.`;
  return network;
}

/**
 * A network the connector may be SET UP on (init): opened, readable by this build, and with a miner to
 * pay. Opened is not enough: testnet opened on 24 Nov 2026 with no miner, so a set-up there would end in
 * errors at the first question.
 * @param {string} name @param {typeof NETWORKS} [networks] stand-ins in tests
 * @returns {import('./shared/config.js').NetworkConfig | string} the config, or why not
 */
export function payableNetwork(name, networks = NETWORKS) {
  const network = liveNetwork(name, networks);
  if (typeof network === 'string') return network;
  if (!network.readable) return `this build cannot read ${name} yet (its Flop SDK does not know that network's runtime), so the connector cannot be set up there.`;
  if (!network.miners.length) return `Flop lists no miner on ${name} yet, so there is nothing to pay and the connector cannot be set up there.`;
  return network;
}

/**
 * The steps after init, by where the session key's fee money comes from: on a network whose faucet takes the key's own
 * signed claim (testnet), the key claims it and passes the rest to the owner, whose wallet may still be empty; elsewhere
 * the owner's wallet sends it.
 * @param {import('./shared/config.js').NetworkConfig} network @param {string} execPath
 * @returns {string[]}
 */
export function initSteps(network, execPath) {
  const command = (/** @type {string[]} */ ...args) => [shellQuote(execPath), shellQuote(BIN), ...args].join(' ');
  const limit = 'give the session key above a spending limit on Flop, for compute only (ComputeChannel), for example 5 FLOP for 7 days.';
  const funding = network.quickGrant?.signed
    ? [
      `1. Get ${network.name} FLOP (your wallet needs none for this). Run:`,
      `   ${command('claim', '--network', network.name)}`,
      `   The connector asks Flop's ${network.name} faucet for ${network.quickGrant.flop} FLOP for its own key, keeps 0.5 FLOP for its network fees and offers to send the rest to your wallet.`,
      `2. In your wallet, ${limit}`,
    ]
    : [`1. In your wallet, ${limit}`, '2. From your wallet, send the session key 0.5 FLOP for network fees.'];
  return [
    'Next steps:',
    ...funding,
    '3. Add it to Claude Code. In the project folder where you want to use it, run:',
    `   claude mcp add flop -- ${command('serve', '--network', network.name)}`,
  ];
}

/**
 * flop-mcp init: make this network's session key and save the owner and the local limits.
 * @param {string[]} args @param {Io} io @param {typeof NETWORKS} [networks] stand-ins in tests
 * @returns {Promise<number>} exit code
 */
export async function runInit(args, io, networks = NETWORKS) {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        owner: { type: 'string' },
        network: { type: 'string', default: 'devnet' },
        'max-per-ask': { type: 'string' },
        'max-per-day': { type: 'string' },
        'max-total': { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    return usage(io, /** @type {Error} */ (error).message);
  }
  if (!values.owner) return usage(io, '--owner is required: the address of the wallet that will pay for the answers.');
  const network = payableNetwork(values.network, networks);
  if (typeof network === 'string') return usage(io, network);
  const defaults = defaultLimits(network.name);
  let settings;
  try {
    settings = parseSettings({
      owner: values.owner,
      maxFlopPerAsk: values['max-per-ask'] ?? defaults.maxFlopPerAsk,
      maxFlopPerDay: values['max-per-day'] ?? defaults.maxFlopPerDay,
      maxFlopTotal: values['max-total'] ?? defaults.maxFlopTotal,
      idleSettleSeconds: defaults.idleSettleSeconds,
    });
  } catch (error) {
    if (error instanceof HomeError && error.code === 'BAD_SETTINGS') return usage(io, error.message.replace(/^config\.json: /, ''));
    throw error;
  }

  const home = networkHome(homeRoot(io.env), network.name);
  let address;
  try {
    ({ address } = await createKey(home, { genesis: network.genesis }));
  } catch (error) {
    if (!(error instanceof KeyError && error.code === 'EXISTS')) throw error;
    if (existsSync(home.settingsFile)) {
      io.err.write(`flop-mcp: ${network.name} already has a session key; it was left unchanged. To change the owner or the limits, edit ${home.settingsFile}.\n`);
      return 1;
    }
    // An earlier init stopped after making the key: finish it with these settings.
    ({ address } = await loadKey(home, { genesis: network.genesis }));
  }
  saveSettings(home, settings);
  io.out.write([
    `Flop connector is set up for ${network.name}.`,
    'An independent tool, not made by Flop Labs.',
    '',
    `Session key (give THIS address a spending limit): ${address}`,
    `Owner (your wallet, which pays for the answers):  ${settings.owner}`,
    `Limits on this computer: ${formatFlop(settings.maxFlopPerAsk)} FLOP per answer, ${formatFlop(settings.maxFlopPerDay)} FLOP per day, ${formatFlop(settings.maxFlopTotal)} FLOP in total.`,
    `Files: ${home.dir} (the key never leaves this computer and is never printed).`,
    '',
    ...initSteps(network, io.execPath),
    '',
  ].join('\n'));
  return 0;
}

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

/** The real clock (timers do not keep the process alive on their own). */
export const realClock = {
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
 * Load what every running command needs: the network, its folder, the key and the settings.
 * @param {string[]} args @param {Io} io
 * @returns {Promise<{ network: any, home: import('./home.js').Home, key: { address: string, pair: any }, settings: import('./home.js').Settings } | number>}
 *   the parts, or an exit code after explaining the problem on stderr
 */
async function loadSetup(args, io) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: { network: { type: 'string', default: 'devnet' } }, strict: true, allowPositionals: false }));
  } catch (error) {
    io.err.write(`flop-mcp: ${/** @type {Error} */ (error).message}\n`);
    return 2;
  }
  const network = liveNetwork(values.network);
  if (typeof network === 'string') {
    io.err.write(`flop-mcp: ${network}\n`);
    return 2;
  }
  const home = networkHome(homeRoot(io.env), network.name);
  try {
    const key = await loadKey(home, { genesis: network.genesis });
    const settings = loadSettings(home);
    return { network, home, key, settings };
  } catch (error) {
    const missing = /** @type {any} */ (error).code === 'MISSING';
    io.err.write(missing
      ? `flop-mcp: ${network.name} is not set up yet. Run: flop-mcp init --owner <your wallet address> --network ${network.name}\n`
      : `flop-mcp: ${/** @type {Error} */ (error).message}\n`);
    return 1;
  }
}

/**
 * Log lines go to stderr and to <network folder>/server.log (0600): lifecycle and errors only, never a
 * prompt, an answer or a key.
 * @param {Io} io @param {import('./home.js').Home} home
 */
function logger(io, home) {
  return (/** @type {string} */ line) => {
    const text = `flop-mcp ${new Date().toISOString()} ${line}\n`;
    io.err.write(text);
    try {
      appendFileSync(join(home.dir, 'server.log'), text, { mode: 0o600 });
    } catch {
      // stderr still has it
    }
  };
}

/** @param {{ network: any, home: any, key: any, settings: any }} setup @param {Io} io */
async function makePayer({ network, home, key, settings }, io) {
  const [{ Payer }, adapter] = await Promise.all([import('./payer.js'), import('./flop-node.js')]);
  return new Payer({ adapter, home, settings, key, network, payersRoot: payersRoot(io.env), clock: realClock, log: logger(io, home) });
}

/**
 * flop-mcp serve: the MCP server Claude Code starts. stdout carries only MCP messages: every console
 * method writes to stderr from here on. Stops when stdin closes or on SIGTERM/SIGINT: it starts the
 * open batch's close (the cooperative claim reaches the miner first) and exits within the grace period.
 * @param {string[]} args @param {Io} io @returns {Promise<number>}
 */
export async function runServe(args, io) {
  for (const method of /** @type {const} */ (['log', 'info', 'debug', 'warn'])) {
    console[method] = (...parts) => { io.err.write(`${parts.map(String).join(' ')}\n`); };
  }
  const setup = await loadSetup(args, io);
  if (typeof setup === 'number') return setup;
  const payer = await makePayer(setup, io);
  const { serve } = await import('./server.js');
  // Answer Claude at once (it waits 30 s for a server to start; reaching devnet alone took 8-17 s on 24 Nov):
  // the chain connection and the first housekeeping run in the background, and tools connect on demand.
  const handle = serve(payer, { network: setup.network.name, version: VERSION });
  const log = logger(io, setup.home);
  log(`serving ${setup.network.name} (key ${setup.key.address}, sandbox ${io.env.FLOP_MCP_SANDBOX ?? 'none'})`);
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
      log('stopped');
      resolve(0);
      // Leftover sockets or reconnect timers must not keep a stopped server alive until the client kills it.
      if (process.stdout.writableLength) await new Promise((done) => { process.stdout.once('drain', done); setTimeout(done, 500).unref(); });
      process.exit(0);
    };
    process.stdin.once('end', () => { void stop('stdin closed'); });
    process.stdin.once('close', () => { void stop('stdin closed'); });
    process.once('SIGTERM', () => { void stop('SIGTERM'); });
    process.once('SIGINT', () => { void stop('SIGINT'); });
  });
}

/** flop-mcp status: what flop_status shows, in the terminal. @param {string[]} args @param {Io} io */
export async function runStatus(args, io) {
  const setup = await loadSetup(args, io);
  if (typeof setup === 'number') return setup;
  const payer = await makePayer(setup, io);
  const { formatStatus } = await import('./format.js');
  try {
    io.out.write(`${formatStatus(await payer.status())}\n`);
  } finally {
    await payer.api?.disconnect?.().catch(() => {});
  }
  return 0;
}

/**
 * flop-mcp retire: send the session key's leftover fee money back to the owner, once its spending limit
 * is revoked or expired and no channel is still open or waiting for a refund.
 * @param {string[]} args @param {Io} io
 */
export async function runRetire(args, io) {
  const setup = await loadSetup(args, io);
  if (typeof setup === 'number') return setup;
  const adapter = await import('./flop-node.js');
  const api = await adapter.connect(setup.network);
  try {
    const session = await adapter.readSession(api, setup.settings.owner, setup.key.address);
    if (session.found && session.active) {
      io.err.write('flop-mcp: this key\'s spending limit is still active. Revoke it in your wallet first, then run retire again.\n');
      return 1;
    }
    const journal = adapter.openJournal(setup.home, setup.network.genesis, setup.settings.owner, payersRoot(io.env));
    // Refunds first (they are signed by this key and need its fee money), then check nothing still waits.
    await adapter.recoverJournal(api, journal);
    await adapter.refundOrphans(api, setup.key.pair, journal);
    const report = await adapter.recoverJournal(api, journal);
    if (report.orphaned.length || report.unresolved.length) {
      io.err.write(`flop-mcp: ${report.orphaned.length} channel(s) still wait for their window to end (up to 30 minutes after they were bought) and ${report.unresolved.length} payment(s) are unconfirmed; their refunds need this key's fee money. Run retire again later.\n`);
      return 1;
    }
    // The sweep is signed by this key: hold the payer lock so no Claude session signs with it meanwhile.
    await journal.acquire();
    let swept;
    try {
      swept = await adapter.sweepFees(api, setup.key.pair, setup.settings.owner);
    } finally {
      await journal.release();
    }
    io.out.write(swept.outcome === 'ok'
      ? `The session key's leftover fee money went back to ${setup.settings.owner} (transaction ${swept.txHash}).\n`
      : `The fee money transfer ${swept.outcome === 'failed' ? 'failed' : 'has an unknown outcome; check your wallet before trying again'}: ${swept.message}\n`);
    return swept.outcome === 'ok' ? 0 : 1;
  } finally {
    await api.disconnect().catch(() => {});
  }
}

/**
 * Ask a yes/no question on the terminal; anything but y/yes is no, and with no terminal to answer on it is no.
 * @param {Io} io @param {string} question
 */
async function askYesNo(io, question) {
  const input = io.stdin ?? process.stdin;
  if (!input.isTTY) {
    io.out.write(`${question}\n(No terminal to answer on, so the answer is no.)\n`);
    return false;
  }
  const { createInterface } = await import('node:readline/promises');
  const prompt = createInterface({ input, output: /** @type {NodeJS.WritableStream} */ (/** @type {unknown} */ (io.out)) });
  try {
    return /^\s*y(es)?\s*$/i.test(await prompt.question(question));
  } finally {
    prompt.close();
  }
}

/**
 * flop-mcp claim: on a network whose faucet takes the receiving key's own signed claim (testnet), this connector's key
 * claims its FLOP, keeps 0.5 FLOP for its network fees and offers the rest to the owner (SPEC.md, the claim diagram;
 * the rules are src/claim.js, the chain and faucet calls src/flop-node.js).
 * @param {string[]} args @param {Io} io @returns {Promise<number>} exit code
 */
export async function runClaim(args, io) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: { network: { type: 'string', default: 'devnet' }, yes: { type: 'boolean', default: false } }, strict: true, allowPositionals: false }));
  } catch (error) {
    io.err.write(`flop-mcp: ${/** @type {Error} */ (error).message}\n${CLAIM_USAGE}\n`);
    return 2;
  }
  const network = liveNetwork(values.network);
  if (typeof network === 'string') {
    io.err.write(`flop-mcp: ${network}\n`);
    return 2;
  }
  if (!network.quickGrant?.signed || !network.faucet) {
    io.err.write(`flop-mcp: claim is for a network whose faucet takes a claim signed by the receiving key, which is testnet (--network testnet). On ${network.name}, your wallet gets FLOP from the faucet itself.\n`);
    return 2;
  }
  const setup = await loadSetup(['--network', network.name], io);
  if (typeof setup === 'number') return setup;
  const [{ runClaimFlow }, adapter] = await Promise.all([import('./claim.js'), import('./flop-node.js')]);
  let api;
  try {
    api = await adapter.connect(setup.network);
  } catch (error) {
    io.err.write(`flop-mcp: Flop's ${network.name} could not be reached (${/** @type {Error} */ (error).message}). Nothing was sent; try again later.\n`);
    return 1;
  }
  try {
    // The transfer to the owner is signed by this key: hold the payer lock so no Claude session signs with it meanwhile.
    const journal = adapter.openJournal(setup.home, setup.network.genesis, setup.settings.owner, payersRoot(io.env));
    return await runClaimFlow({
      network: setup.network, keyAddress: setup.key.address, owner: setup.settings.owner, recordFile: setup.home.claimFile, yes: values.yes,
      chain: {
        freeBalance: (address) => adapter.finalizedBalance(api, address),
        finalizedNumber: () => adapter.finalizedNumber(api),
        findExtrinsic: (txHash, fromBlock, toBlock) => adapter.findExtrinsic(api, txHash, fromBlock, toBlock),
        transferFee: (to, amountPlanck) => adapter.transferFee(api, setup.key.pair, to, amountPlanck),
        prepareTransfer: (to, amountPlanck) => adapter.prepareTransfer(api, setup.key.pair, to, amountPlanck),
        lock: async () => {
          await journal.acquire();
          return () => journal.release();
        },
      },
      faucet: { ready: () => adapter.faucetReady(setup.network), claim: (nonce) => adapter.claimAgentGrant(setup.key.pair, setup.network, nonce) },
      clock: realClock,
      confirm: (question) => askYesNo(io, question),
      say: (line) => { io.out.write(`${line}\n`); },
    });
  } finally {
    await api.disconnect().catch(() => {});
  }
}

/**
 * Run one command.
 * @param {string[]} argv  process.argv.slice(2)
 * @param {Partial<Io>} [io]
 * @returns {Promise<number>} exit code
 */
export async function main(argv, io = {}) {
  const fullIo = { out: process.stdout, err: process.stderr, env: process.env, execPath: process.execPath, ...io };
  const [command, ...rest] = argv;
  if (command === 'init') return runInit(rest, fullIo);
  if (command === 'serve') return runServe(rest, fullIo);
  if (command === 'status') return runStatus(rest, fullIo);
  if (command === 'retire') return runRetire(rest, fullIo);
  if (command === 'claim') return runClaim(rest, fullIo);
  if (command === 'sandbox-check') {
    const { runSandboxSmoke } = await import('../e2e/sandbox-smoke.mjs');
    return runSandboxSmoke();
  }
  fullIo.err.write('usage: flop-mcp init | claim | serve | status | retire | sandbox-check   (each takes --network devnet|testnet; claim is for testnet)\n');
  return 2;
}
