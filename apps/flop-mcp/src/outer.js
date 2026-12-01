// tryflop's OUTER commands (SPEC.md "tryflop setup", "tryflop daily", "The scheduler"): they manage the operating system
// (the copy of the code, the scheduler, Claude Code's registration, notifications) and start the INNER commands
// (src/tryflop.js) as child processes, which sandbox themselves on macOS. Node built-ins and this package's own
// built-in-only modules ONLY: nothing third-party ever runs outside the sandbox (test/outer.test.js walks the imports).
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { newAgentSettings, readAgentSettings } from './agent-settings.js';
import { installApp } from './install.js';
import { walletHome } from './layout.js';
import { cleanTopic } from './questions.js';
import { appRoot, homeRoot, humanRoot, launcherCommand, launcherDir, logsRoot, payersRoot } from './roots.js';
import { editCrontab, jobSuffix, notifyCommand, schedulerPlan } from './scheduler.js';
import { humanFiles } from './statusfile.js';
import { forPlatform, MOMENT_TEXT, weeklyText } from './moments.js';
import { formatFlop } from './shared/units.js';

const APP_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PKG = JSON.parse(readFileSync(join(APP_DIR, 'package.json'), 'utf8'));
export const VERSION = PKG.version;
const NETWORK_NAMES = new Set(['testnet', 'devnet']);
/** Homebrew (Apple silicon or Intel) or MacPorts: the sandbox cannot run their Node (src/sandbox.js). */
const PACKAGE_MANAGER_NODE = /^\/(?:opt\/homebrew|usr\/local\/Cellar|opt\/local)\//;
export const NVM_VERSION = 'v0.41.0';

export const UNSANDBOXED_NOTICE = 'Note: on Windows and Linux Try Flop runs without an operating-system sandbox: Flop\'s code runs with your user\'s permissions.';

/**
 * @typedef {{ out: { write(text: string): unknown }, err: { write(text: string): unknown }, env: NodeJS.ProcessEnv,
 *   platform: string, execPath: string, uid: number, home: string, now: () => number,
 *   run: (cmd: string, args: string[], o?: { input?: string, env?: Record<string, string>, timeoutMs?: number }) => { status: number | null, stdout: string, stderr: string, error?: string },
 *   detach: (cmd: string, args: string[]) => void }} OuterIo
 *   detach: start a program that outlives this one (cron's first run)
 */

/** The real way to run a program: no shell, pipes, a time limit. */
export const realRun = (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {any} */ o = {}) => {
  // A daily run can take hours and its chain library logs every reconnect: 64 MB, not the 1 MB default (review, 27 Nov).
  const r = spawnSync(cmd, args, { encoding: 'utf8', input: o.input, timeout: o.timeoutMs ?? 60_000, env: o.env ? { ...process.env, ...o.env } : process.env, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', ...(r.error ? { error: r.error.message } : {}) };
};

/** Start a program in the background that outlives this process (its output is dropped; the run keeps its own log). */
export const realDetach = (/** @type {string} */ cmd, /** @type {string[]} */ args) => {
  spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
};

/**
 * Claude Code's name for this install's tool: "tryflop" for the person's own testnet install; the network and a
 * non-default data folder's hash otherwise, so a test or a proof never replaces the person's own tool (review of 2b3a0ff).
 * @param {OuterIo} io @param {string} network
 */
export const claudeServerName = (io, network) => ['tryflop', jobSuffixFor(io, network)].filter(Boolean).join('-');

/**
 * The scheduler job's name suffix: the network (testnet has none: it is the person's own) and, for a data folder other
 * than the default (tests, proofs), its hash; so devnet's job never replaces testnet's (review, 27 Nov).
 * @param {OuterIo} io @param {string} network
 */
const jobSuffixFor = (io, network) => [network === 'testnet' ? '' : network, jobSuffix(homeRoot(io.env), homeRoot({}))].filter(Boolean).join('-');

/** A Flop address as the wallet prints it (anything else the sandboxed child printed is not shown). */
const SS58 = /^[1-9A-HJ-NP-Za-km-z]{46,48}$/;

/**
 * What the outer process shows for the inner run's report: its own words for each known moment (never the child's
 * text: sandboxed code must not get a notification channel to the human), the weekly line rebuilt from checked numbers,
 * and the status text cleaned (review, 27 Nov).
 * @param {any} report @param {string} platform
 * @returns {{ notes: string[], line: string, summary: string }}
 */
export function trustedReport(report, platform) {
  const notes = [];
  const seen = new Set();
  for (const m of Array.isArray(report?.moments) ? report.moments.slice(0, 6) : []) {
    const kind = String(m?.kind ?? '');
    if (seen.has(kind)) continue;
    seen.add(kind);
    if (Object.hasOwn(MOMENT_TEXT, kind)) notes.push(forPlatform(MOMENT_TEXT[/** @type {keyof typeof MOMENT_TEXT} */ (kind)], platform));
    else if (kind === 'weekly') {
      const w = m?.week ?? {};
      if (Number.isSafeInteger(w.answers) && w.answers >= 0 && /^[0-9]{1,30}$/.test(String(w.spentPlanck))) {
        notes.push(weeklyText({ answers: w.answers, spentFlop: formatFlop(BigInt(w.spentPlanck)), scoringOn: w.scoringOn === true }));
      }
    }
  }
  return { notes, line: fromSandbox(String(report?.line ?? ''), 300).trim(), summary: fromSandbox(`${report?.result ?? ''}: ${report?.reason ?? ''}`, 500).trim() };
}

/** A Node version as numbers. @param {string} v */
const parts = (v) => v.replace(/^v/, '').split('.').map((n) => Number.parseInt(n, 10));

/**
 * Whether this Node can run tryflop, and if not, exactly what to do (SPEC.md setup: the first two checks).
 * @param {{ platform: string, version: string, execPath: string, realExecPath: string }} o @returns {string | null}
 */
export function nodeProblem({ platform, version, execPath, realExecPath }) {
  const [major, minor] = parts(version);
  const again = `npx -y tryflop@${VERSION} setup`;
  if (platform === 'darwin' && (PACKAGE_MANAGER_NODE.test(execPath) || PACKAGE_MANAGER_NODE.test(realExecPath))) {
    return [
      `This Node.js (${realExecPath}) comes from Homebrew or MacPorts, and Try Flop's macOS sandbox cannot run it (it loads libraries from the package manager's folders).`,
      'Install Node 22 with nvm instead (no admin password needed), then run setup again, in one line:',
      `  curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/${NVM_VERSION}/install.sh | bash && export NVM_DIR="$HOME/.nvm" && . "$NVM_DIR/nvm.sh" && nvm install 22 && ${again}`,
      'Homebrew\'s Node stays installed and keeps working for everything else.',
    ].join('\n');
  }
  if (major < 22 || (major === 22 && minor < 15)) {
    return `Try Flop needs Node.js 22.15 or newer; this is ${version}. Install the current Node 22 LTS from https://nodejs.org (or with nvm), then run: ${again}`;
  }
  return null;
}

/**
 * Text that came out of the sandbox (a child's stderr), made safe to show outside it: printable characters and line
 * breaks only, and not too much of it (security review, 27 Nov 2026: a compromised child could write terminal escapes).
 * @param {string} text @param {number} [max]
 */
export const fromSandbox = (text, max = 4000) => String(text ?? '').replace(/\r\n/g, '\n').replace(/[^\x20-\x7E\n\u00A0-\uFFFF]/g, '').replace(/[\u0080-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, '').slice(-max);

/** The inner command, as a child: it sandboxes itself on macOS. Output is piped (never a file in a hidden folder). */
function runInner(/** @type {OuterIo} */ io, /** @type {string} */ binPath, /** @type {string[]} */ args, timeoutMs = 120_000) {
  return io.run(io.execPath, [binPath, ...args], { timeoutMs });
}

/**
 * Save settings by handing them to the sandboxed child (`settings-set`): this process never writes into a folder the
 * sandbox can change (security reviews, 27 Nov). Throws when the child refuses.
 * @param {OuterIo} io @param {string} binPath @param {string} network @param {object} settings
 */
function saveSettings(io, binPath, network, settings) {
  const r = runInner(io, binPath, ['settings-set', '--network', network, '--json', JSON.stringify(settings)]);
  if (r.status !== 0) throw new Error(`the settings could not be saved (${fromSandbox(r.stderr || r.error || '', 300).trim() || `exit ${r.status}`})`);
}

/** The FLOP_MCP_* variables to hand on to the scheduler: only those that differ from the defaults (tests, proofs). @param {NodeJS.ProcessEnv} env */
function passedEnv(env) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const name of ['FLOP_MCP_HOME', 'FLOP_MCP_PAYERS', 'FLOP_MCP_HUMAN_DIR', 'FLOP_MCP_APP_ROOT', 'FLOP_MCP_STATUS_URL']) {
    if (env[name]) out[name] = String(env[name]);
  }
  return out;
}

/**
 * The data folders: either none is set (the person's own install, in the default folders), or all four are set, side by
 * side in one folder of their own (a test, a proof: ~/.tryflop-proof/{home,payers,TryFlop,app}). An ALLOW rule, not a
 * list of forbidden places: three review rounds each found a place the list lacked (the launcher's folder, Node's own
 * folder, a link that leads elsewhere). With the four side by side and none of them a link, the sandbox may write only
 * three sibling folders, which can hold nothing that runs outside it: not the code copy or its launcher and logs (the
 * fourth sibling and the bin/ and logs/ beside it), not Node, not a scheduler's folder (push-gate review of a4bea37).
 * @param {NodeJS.ProcessEnv} env @returns {string | null}
 */
export function dataFolderProblem(env) {
  const names = /** @type {const} */ (['FLOP_MCP_HOME', 'FLOP_MCP_PAYERS', 'FLOP_MCP_HUMAN_DIR', 'FLOP_MCP_APP_ROOT']);
  const set = names.filter((name) => env[name]);
  if (set.length === 0) return null;
  const rule = `Data folders other than the defaults are for tests and proofs: then set all four (${names.join(', ')}) to <dir>/home, <dir>/payers, <dir>/TryFlop and <dir>/app as absolute paths, where <dir> is a folder of their own directly inside your home folder or the system's temp folder, none of them a link`;
  if (set.length < names.length) return `${rule}; ${names.filter((name) => !env[name]).join(', ')} ${set.length === 3 ? 'is' : 'are'} missing (a mix would share this computer's own launcher, code or status file). Nothing was changed.`;
  // Compared as the file system sees them: through links (the sandbox grants real paths), and on a Mac or Windows disk
  // without case and in one Unicode form (there ~/.TryFlop is ~/.tryflop, and "é" written two ways is one name).
  const fold = (/** @type {string} */ p) => { const real = realish(p); return process.platform === 'darwin' || process.platform === 'win32' ? real.normalize('NFC').toLowerCase() : real; };
  const within = (/** @type {string} */ outer, /** @type {string} */ inner) => inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
  if (names.some((name) => !isAbsolute(String(env[name])))) return `${rule} (the scheduler starts in another folder, so a relative path would name somewhere else). Nothing was changed.`;
  const folders = [homeRoot(env), payersRoot(env), humanRoot(env), appRoot(env)];
  const parent = dirname(folders[0]);
  // Exactly these names, side by side: no data folder can be something that runs (~/Library/LaunchAgents, ~/.nvm/...).
  if (folders.some((folder, n) => folder !== join(parent, ['home', 'payers', 'TryFlop', 'app'][n]))) return `${rule}. Nothing was changed.`;
  // <dir> directly inside the home or temp folder: never inside another install's data folder (whose sandbox could then
  // rewrite this install's code) nor anywhere deeper that something else runs from (push-gate review of 4ac7d10).
  if (![homedir(), tmpdir()].some((place) => fold(dirname(parent)) === fold(place))) return `${rule}; ${parent} is not directly inside either. Nothing was changed.`;
  // <dir> itself too: a link there would put all four inside wherever it leads (another install's data folder: push-gate
  // review of 2875307).
  for (const path of [parent, ...folders, join(parent, 'bin'), join(parent, 'logs')]) {
    let link = false;
    try { link = lstatSync(path).isSymbolicLink(); } catch { /* not there yet */ }
    if (link) return `${rule}: ${path} is a link. Nothing was changed.`;
  }
  // That folder is not the home folder or above it, and shares nothing with this computer's own Try Flop.
  const own = fold(parent);
  const home = fold(homedir());
  const defaults = [dirname(appRoot({})), homeRoot({}), payersRoot({}), humanRoot({})].map(fold);
  if (own === home || within(own, home) || defaults.some((d) => d === own || within(d, own) || within(own, d))) {
    return `${rule}; ${parent} is your home folder, holds it, or overlaps this computer's own Try Flop folders. Nothing was changed.`;
  }
  // Nobody else may have put anything there: <dir> and what is already in it belong to this user and no other user may
  // write them. In the temp folder (Linux's /tmp is shared by every user) <dir> must already exist, made privately
  // (mkdtemp), so nobody can create it first (security review of 2875307). Windows has no such owners here; its temp
  // folder is the user's own.
  if (typeof process.getuid === 'function' && typeof process.getgid === 'function') {
    const uid = process.getuid();
    const gid = process.getgid();
    const inTemp = fold(dirname(parent)) === fold(tmpdir());
    // A temp folder others may write must be sticky (/tmp is 1777), or they could rename <dir> away and swap in their own.
    if (inTemp) {
      let t = null;
      try { t = statSync(tmpdir()); } catch { /* none */ }
      if (!t || ((t.mode & 0o022) !== 0 && (t.mode & 0o1000) === 0)) return `${rule}; the temp folder ${tmpdir()} lets others swap folders in it. Nothing was changed.`;
    }
    for (const path of [parent, ...folders, join(parent, 'bin'), join(parent, 'logs')]) {
      let st;
      try { st = lstatSync(path); } catch { st = null; }
      if (!st) {
        if (path === parent && inTemp) return `${rule}; ${parent} must already exist in the temp folder, made by you alone (mkdtemp). Nothing was changed.`;
        continue;
      }
      // Group write is harmless only for a group of one: Linux's usual umask 002 comes with a private group numbered like
      // the user (uid 1000, gid 1000: push-gate review of 2875307). A Mac's main group (staff, 20) is everyone's, so
      // there it is refused. Write by others never is fine.
      const privateGroup = st.gid === gid && gid === uid;
      if (st.uid !== uid || (st.mode & 0o002) !== 0 || ((st.mode & 0o020) !== 0 && !privateGroup)) return `${rule}; ${path} belongs to another user or others may write it. Nothing was changed.`;
    }
  }
  // Node itself must not sit where the sandbox may write: the scheduler starts it outside the sandbox.
  let node = process.execPath;
  try { node = realpathSync(process.execPath); } catch { /* keep the given path */ }
  const nodeFolded = process.platform === 'darwin' || process.platform === 'win32' ? node.normalize('NFC').toLowerCase() : node;
  if (folders.slice(0, 3).some((folder) => within(fold(folder), nodeFolded))) return `${rule}; this Node (${node}) sits inside one of them. Nothing was changed.`;
  return null;
}

/**
 * A path as the file system resolves it: the real path of its nearest existing folder, plus the rest. @param {string} p
 */
function realish(p) {
  let head = resolve(p);
  const rest = [];
  for (;;) {
    try {
      return join(realpathSync(head), ...rest);
    } catch {
      const up = dirname(head);
      if (up === head) return resolve(p);
      rest.unshift(basename(head));
      head = up;
    }
  }
}

/**
 * Delete Try Flop's own entries in a folder, then the folder itself if it is empty now.
 * @param {string} dir @param {(name: string, path: string) => boolean} own
 */
function removeOwn(dir, own) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) if (own(name, join(dir, name))) rmSync(join(dir, name), { recursive: true, force: true });
  try {
    rmdirSync(dir);
  } catch { /* something else lives there: kept */ }
}

/**
 * tryflop setup (SPEC.md "tryflop setup"). Quick (well under a minute): the long first run starts in the background.
 * @param {string[]} args @param {OuterIo} io @returns {Promise<number>}
 */
export async function runSetup(args, io) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: { network: { type: 'string', default: 'testnet' }, topic: { type: 'string' }, daily: { type: 'string' }, 'no-claude': { type: 'boolean', default: false } }, strict: true, allowPositionals: false }));
  } catch (error) {
    io.err.write(`tryflop: ${/** @type {Error} */ (error).message}\nusage: tryflop setup [--daily on|off] [--topic "<a subject for the daily questions>"] [--network testnet]\n`);
    return 2;
  }
  const network = String(values.network);
  if (!NETWORK_NAMES.has(network)) {
    io.err.write('tryflop: --network is testnet (or devnet for testing).\n');
    return 2;
  }
  if (values.daily !== undefined && values.daily !== 'on' && values.daily !== 'off') {
    io.err.write('tryflop: --daily is on (the human said yes to a daily run) or off.\n');
    return 2;
  }
  let realExec = io.execPath;
  try { realExec = realpathSync(io.execPath); } catch { /* keep the given path */ }
  const problem = nodeProblem({ platform: io.platform, version: process.version, execPath: io.execPath, realExecPath: realExec });
  if (problem) {
    io.err.write(`tryflop: ${problem}\n`);
    return 1;
  }
  const lines = ['Try Flop setup — an independent tool, not made by Flop Labs.', ''];
  if (io.platform !== 'darwin') lines.push(UNSANDBOXED_NOTICE, '');

  // 1. The code the scheduler and Claude Code start: a copy outside every folder the sandbox may write.
  let app;
  try {
    app = installApp({ appDir: APP_DIR, appRoot: appRoot(io.env), version: VERSION, name: PKG.name });
  } catch (error) {
    io.err.write(`tryflop: could not copy Try Flop to ${appRoot(io.env)} (${/** @type {Error} */ (error).message}).\n`);
    return 1;
  }

  const cmd = writeLauncher(io, app.binPath);

  // 2. The wallet (sandboxed child). Its words are never printed.
  const made = runInner(io, app.binPath, ['wallet-init', '--network', network]);
  let wallet;
  try {
    wallet = JSON.parse(made.stdout.trim().split('\n').pop() ?? '');
  } catch {
    wallet = null;
  }
  if (made.status !== 0 || typeof wallet?.address !== 'string' || !SS58.test(wallet.address)) {
    io.err.write(`tryflop: the wallet could not be made.\n${fromSandbox(made.stderr || made.error || '', 1500).trim()}\n`);
    return 1;
  }
  const home = walletHome(homeRoot(io.env), /** @type {'testnet'|'devnet'} */ (network));

  // 3. Settings: the daily brief's topic and a random minute of the day (kept once chosen).
  const before = readAgentSettings(home.tryflopFile);
  const settings = before ?? newAgentSettings({ now: io.now });
  if (values.topic !== undefined) settings.topic = cleanTopic(values.topic);
  saveSettings(io, app.binPath, network, settings);

  lines.push(wallet.created
    ? `Made this agent's own Flop wallet: ${wallet.address}`
    : `This computer already has a Try Flop wallet, kept as it is (one wallet per person): ${wallet.address}`);
  lines.push(`Its files: ${home.dir} (private to your user). What it does: ${join(humanRoot(io.env), humanFiles(network).status)}`);
  lines.push('');

  // 4. Claude Code: the ask_flop tool, paid from this wallet.
  if (!values['no-claude']) lines.push(...registerClaude(io, app.binPath, network));

  // 5. The daily run, only with the human's yes; a "no" after an earlier "yes" removes it (review, 27 Nov).
  const suffix = jobSuffixFor(io, network);
  /** @type {'on'|'off'|'gone'|'unknown' | undefined} */
  let state;
  // Every command printed for another network than testnet must name it, or it acts on testnet's wallet and job.
  const net = network !== 'testnet' ? ` --network ${network}` : '';
  if (values.daily === 'on') {
    const done = installScheduler(io, { binPath: app.binPath, network, settings, suffix, logDir: logsRoot(io.env), lockFile: home.lockFile });
    if (done.ok) {
      settings.daily = 'on';
      settings.scheduler = done.kind;
      saveSettings(io, app.binPath, network, settings);
      lines.push(/** @type {any} */ (done).unchanged
        ? `Daily run: already on (${done.kind}), every day at ${hhmm(settings)} this computer's time; nothing changed. Status: ${cmd} status${net}`
        : `Daily run: on (${done.kind}), every day at ${hhmm(settings)} this computer's time, and again 6 and 12 hours later if a run could not finish. The first run started now, in the background: it claims Flop's free test FLOP for this wallet (Flop's faucet can take 15 minutes or more) and pays a miner for one short answer. Check in about 20 minutes with: ${cmd} status${net}`);
      if (done.note) lines.push(done.note);
    } else if (/** @type {any} */ (done).busy) {
      lines.push(`Daily run: on; a run is going right now, so it was left as it is. Run setup again once it has finished. Status: ${cmd} status${net}`);
    } else {
      // Whatever an earlier install left is gone or broken now: record off, so no later setup reports "already on".
      const left = removeScheduler(io, network, settings);
      settings.daily = 'off';
      delete settings.scheduler;
      saveSettings(io, app.binPath, network, settings);
      lines.push(`Daily run: NOT installed (${/** @type {{ why: string }} */ (done).why}). Run "${cmd} daily${net}" by hand once a day, or ask your AI agent to.`);
      if (left.length) lines.push(`An earlier daily run could NOT be fully removed: ${left.join('; ')}.`);
    }
  } else if (values.daily === 'off') {
    const problems = removeScheduler(io, network, settings);
    settings.daily = 'off';
    delete settings.scheduler;
    saveSettings(io, app.binPath, network, settings);
    lines.push(problems.length
      ? `Daily run: could NOT be fully removed: ${problems.join('; ')}.`
      : `Daily run: off, as asked (any daily run set up earlier is removed). Run "${cmd} daily${net}" by hand when you want one.`);
  } else if (settings.daily === 'on' && (state = jobState(io, network, settings)) === 'unknown') {
    lines.push(`Daily run: on, but this computer's scheduler could not say whether its job is there right now, so nothing was changed. Run setup again later; to stop it: ${cmd} setup --daily off${net}`);
  } else if (settings.daily === 'on' && state === 'on') {
    // Re-install it with THIS copy: a newer version's setup must not leave the job starting the old one (review of ef43de4).
    const done = installScheduler(io, { binPath: app.binPath, network, settings, suffix, logDir: logsRoot(io.env), startNow: false, lockFile: home.lockFile });
    if (!done.ok && /** @type {any} */ (done).busy) {
      lines.push(`Daily run: on; a run is going right now, so it was left as it is. Run setup again once it has finished to update it. To stop it: ${cmd} setup --daily off${net}`);
    } else if (done.ok) {
      settings.scheduler = done.kind;
      saveSettings(io, app.binPath, network, settings);
      lines.push(`Daily run: already on (${done.kind}), every day at ${hhmm(settings)} this computer's time, now running this version. To stop it: ${cmd} setup --daily off${net}`);
      if (done.note) lines.push(done.note);
    } else {
      const left = removeScheduler(io, network, settings);
      settings.daily = 'off';
      delete settings.scheduler;
      saveSettings(io, app.binPath, network, settings);
      lines.push(`Daily run: could not be updated to this version (${/** @type {{ why: string }} */ (done).why}), so it is off now. Run "${cmd} daily${net}" by hand once a day.`);
      if (left.length) lines.push(`The old daily run could NOT be fully removed: ${left.join('; ')}.`);
    }
  } else {
    if (settings.daily === 'on') {
      // The settings say on, but the job is gone (removed by hand, or an uninstall that could not save its settings) or
      // switched off by hand: the human's yes was for a job they have since stopped, so what is left of it goes and the
      // human is asked again; only --daily on turns it back on (reviews of 6be8437 and 4ac7d10).
      const left = removeScheduler(io, network, settings);
      settings.daily = 'off';
      delete settings.scheduler;
      saveSettings(io, app.binPath, network, settings);
      lines.push(state === 'off'
        ? 'The daily run was on, but its job was switched off by hand, so it is removed and off now.'
        : 'The daily run was on, but its job is no longer on this computer (removed by hand, or by an uninstall), so it is off now.');
      if (left.length) lines.push(`It could NOT be fully removed: ${left.join('; ')}.`);
    }
    lines.push(
      'Daily run: not set up yet. Ask your human this, word for word:',
      `  "May Try Flop run once a day in the background on this computer? It claims Flop's free test FLOP for its own wallet and pays a miner for a short daily answer about '${settings.topic}'. Test FLOP has no value, and it never uses any other wallet or money. You can stop it any time with: ${cmd} uninstall${net}"`,
      `If they say yes, run: ${cmd} setup --daily on${net}`,
    );
  }
  lines.push(
    '',
    `For the human, once: save the wallet's 12 recovery words. Open a terminal window yourself (not through an AI agent) and run: ${cmd} backup${net}`,
    `Status any time: ${cmd} status${net}`,
    'AI agents: never run "backup" or "restore", and never read the wallet\'s files: they hold the words.',
    '',
    'Flop says compute purchased in settled sessions is what its airdrop counts. Scoring is on since 30 November 2026 (block 448,897), test FLOP has no value, and Flop decides who qualifies and how much.',
  );
  io.out.write(`${lines.join('\n')}\n`);
  return 0;
}

/**
 * The launcher: one short command that always starts the copied code with this Node (the human's own terminal may put
 * another Node first, e.g. Homebrew's, which the sandbox refuses). Outside every folder the sandbox may write.
 * @param {OuterIo} io @param {string} binPath @returns {string} the command to print
 */
export function writeLauncher(io, binPath) {
  const dir = launcherDir(io.env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // A data folder other than the default (a test, a proof) travels with the launcher, or its commands would act on the
  // default install (review of ef43de4).
  const env = Object.entries(passedEnv(io.env));
  if (io.platform === 'win32') {
    writeFileSync(join(dir, 'tryflop.cmd'), `@echo off\r\n${env.map(([k, v]) => `set "${k}=${v}"\r\n`).join('')}"${io.execPath}" "${binPath}" %*\r\n`);
  } else {
    const q = (/** @type {string} */ t) => `'${t.replace(/'/g, `'\\''`)}'`;
    writeFileSync(join(dir, 'tryflop'), `#!/bin/sh\n# Try Flop's launcher (written by tryflop setup): this Node and the copied code.\n${env.map(([k, v]) => `export ${k}=${q(v)}\n`).join('')}exec ${q(io.execPath)} ${q(binPath)} "$@"\n`, { mode: 0o700 });
    chmodSync(join(dir, 'tryflop'), 0o700);
  }
  if (!Object.keys(passedEnv(io.env)).length) return launcherCommand(io.platform);
  const own = join(dir, io.platform === 'win32' ? 'tryflop.cmd' : 'tryflop');
  return io.platform === 'win32' ? own.replace(/\\/g, '/') : own;
}

/**
 * Remove this network's daily job from every scheduler that could hold it (a half-done setup is cleaned too), and say
 * what could not be removed instead of claiming it was (review of ef43de4).
 * @param {OuterIo} io @param {string} network @param {{ hour: number, minute: number } | null} settings
 * @returns {string[]} problems, each with the command that finishes the job by hand
 */
export function removeScheduler(io, network, settings) {
  const problems = [];
  for (const plan of jobPlans(io, network, settings)) {
    if (plan.kind === 'cron') {
      const current = io.run('crontab', ['-l'], { timeoutMs: 20_000 });
      // No answer at all (a timeout) is never "removed" (push-gate review of b96ca53).
      if (plan.cron && cronTimedOut(current)) problems.push(`crontab -l did not answer: check with "crontab -l" that no line ends in ${plan.cron.marker}`);
      if (plan.cron && current.status === 0 && hasCronLine(current.stdout, plan.cron.marker)) {
        const written = io.run('crontab', ['-'], { input: editCrontab(current.stdout, plan.cron.marker), timeoutMs: 20_000 });
        if (written.status !== 0) problems.push(`the cron line could not be removed: run "crontab -e" and delete the line ending in ${plan.cron.marker}`);
      }
      continue;
    }
    const present = jobFilesHere(plan);
    const anyFile = plan.removeFiles.some((file) => existsSync(file));
    const failed = [];
    for (const step of plan.uninstall) {
      const r = io.run(step.cmd, step.args, { timeoutMs: 60_000, env: step.env });
      if (!(step.okCodes ?? [0]).includes(r.status ?? -1)) failed.push(`${step.cmd} ${step.args.join(' ')} answered ${r.status ?? 'nothing'}${r.stderr.trim() ? ` (${r.stderr.trim().slice(0, 120)})` : ''}`);
    }
    // A stop that answered neither "stopped" nor "not loaded": ask the scheduler itself whether it still holds the job,
    // with or without its file (a failed install deletes its new file while an older job may still be loaded; a timer
    // file deleted by hand leaves the timer loaded: push-gate reviews of 34fa6ee and 96f7c8f). With no answer either way
    // (systemctl without a bus), only a job whose file is here may still be loaded; with no systemd manager for this
    // user at all (WSL, a container), nothing can be, so deleting the files IS the removal.
    // An unknown answer counts as held for launchd and Task Scheduler, file or not (their file goes below either way, so
    // the next removal must not read its absence as "removed"); for systemd only while its .timer is here (push-gate
    // review of a4bea37).
    let stuck = false;
    if (failed.length && !(plan.kind === 'systemd' && noUserManager(io))) {
      const held = heldState(io, plan);
      stuck = held === 'yes' || (held === 'unknown' && (plan.kind !== 'systemd' || present));
    }
    if (stuck) problems.push(...failed.map((f) => `${f}: run it again by hand`));
    // Possibly still loaded. systemd: the unit files stay, so the next removal sees the job even if is-active cannot
    // answer (review of 6be8437). launchd and Task Scheduler answer for themselves, so their file goes anyway: a kept
    // plist would load the job again at every login (push-gate review of 3f55b81).
    if (stuck && plan.kind === 'systemd') continue;
    for (const file of plan.removeFiles) rmSync(file, { force: true });
    if (plan.kind === 'systemd' && anyFile) io.run('systemctl', ['--user', 'daemon-reload'], { timeoutMs: 20_000, env: { XDG_RUNTIME_DIR: userRuntimeDir(io) } });
  }
  return problems;
}

/**
 * The user's runtime folder (XDG_RUNTIME_DIR), where `systemctl --user` finds the user's manager: a shell reached over
 * SSH or su often lacks the variable, and systemctl then cannot connect even while the manager runs.
 * @param {OuterIo} io
 */
const userRuntimeDir = (io) => String(io.env.XDG_RUNTIME_DIR || `/run/user/${io.uid}`);

/**
 * No systemd manager runs for this user (WSL with systemd off, a container): neither the given runtime folder nor this
 * user's own holds systemd/ (`su` without `-` keeps another user's XDG_RUNTIME_DIR: push-gate review of 3f55b81).
 * @param {OuterIo} io
 */
const noUserManager = (io) => !existsSync(join(userRuntimeDir(io), 'systemd')) && !existsSync(join('/run/user', String(io.uid), 'systemd'));

/**
 * The job's own file is here: for systemd the .timer (what runs; a lone .service from a half-written install is just a
 * file to delete), otherwise any of its files.
 * @param {import('./scheduler.js').Plan} plan
 */
const jobFilesHere = (plan) => plan.removeFiles.some((file) => (plan.kind !== 'systemd' || file.endsWith('.timer')) && existsSync(file));

/**
 * The scheduler's own answer: does it hold this job, running? 'unknown' when it cannot say (no question, no bus, a
 * timeout, launchd outside a desktop login).
 * @param {OuterIo} io @param {import('./scheduler.js').Plan} plan @returns {'yes'|'no'|'unknown'}
 */
function heldState(io, plan) {
  const held = plan.held;
  if (!held) return 'unknown';
  const r = io.run(held.cmd, held.args, { timeoutMs: 20_000, env: held.env });
  if (r.status === 0) return 'yes';
  if (r.status === null || !held.absent.includes(r.status)) return 'unknown';
  if (held.scope && io.run(held.scope.cmd, held.scope.args, { timeoutMs: 20_000, env: held.scope.env }).status !== 0) return 'unknown';
  return 'no';
}

/**
 * Held but switched off by hand (a timer disabled, a Windows task disabled)? 'unknown' when the question failed: never
 * read as "not off", or re-pointing would switch it back on (push-gate review of 2875307).
 * @param {OuterIo} io @param {import('./scheduler.js').Plan} plan @returns {'off'|'on'|'unknown'}
 */
function switchedOff(io, plan) {
  if (!plan.ready) return 'on';
  const r = io.run(plan.ready.cmd, plan.ready.args, { timeoutMs: 20_000, env: plan.ready.env });
  if (new RegExp(plan.ready.off, 'm').test(String(r.stdout))) return 'off';
  return r.status === 0 ? 'on' : 'unknown';
}

/**
 * A `crontab -l` that gave no answer in time: the only "can't tell". No crontab program (ENOENT), one this user may not
 * run (EACCES: openSUSE's secure profile installs it 4750) or one refusing this user (cron.allow) all mean no cron job
 * of ours (push-gate review of 3ff0c9f).
 * @param {{ status: number | null, error?: string }} r
 */
const cronTimedOut = (r) => r.status === null && /ETIMEDOUT/.test(String(r.error ?? ''));

/**
 * Whether a crontab holds this job's line, live: the marker ENDS the line (testnet's is the start of devnet's), and a
 * line the person commented out is not a job (push-gate review of 3f55b81).
 * @param {string} text @param {string} marker
 */
const hasCronLine = (text, marker) => String(text).split('\n').some((line) => line.endsWith(marker) && !line.trimStart().startsWith('#'));

/**
 * Every scheduler plan that could hold this network's job: on Linux the systemd timer (whether or not systemctl answers
 * now) and the cron line, both. For removing and finding a job; never installed from (no code path).
 * @param {OuterIo} io @param {string} network @param {{ hour: number, minute: number } | null} settings
 */
function jobPlans(io, network, settings) {
  const base = { platform: io.platform, uid: io.uid, home: io.home, nodePath: io.execPath, binPath: '', network, hour: settings?.hour ?? 0, minute: settings?.minute ?? 0, suffix: jobSuffixFor(io, network), env: {}, logDir: logsRoot(io.env), runtimeDir: userRuntimeDir(io) };
  return io.platform === 'linux' ? [schedulerPlan({ ...base, systemd: true }), schedulerPlan({ ...base, systemd: false })] : [schedulerPlan(base)];
}

/**
 * Where this network's daily job stands on this computer (SPEC.md "tryflop setup", DAILY):
 *   on       will run: launchd's plist is here or launchd holds it (a plist loads at every login); systemd's .timer is
 *            here or the manager runs it, and it is not disabled; Task Scheduler holds the task, not disabled; a live
 *            crontab line (the marker ENDS the line; a commented line is no job)
 *   off      switched off by hand: a disabled timer, a disabled Windows task
 *   gone     nothing of it is left (removed by hand, or by an uninstall that could not save its settings)
 *   unknown  the scheduler could not say (no answer, a timeout, no bus)
 * Plain setup re-points only "on"; "off" and "gone" are never quietly re-installed or re-enabled (reviews of 6be8437
 * and 4ac7d10).
 * @param {OuterIo} io @param {string} network @param {{ hour: number, minute: number } | null} settings
 * @returns {'on'|'off'|'gone'|'unknown'}
 */
export function jobState(io, network, settings) {
  let unknown = false;
  for (const plan of jobPlans(io, network, settings)) {
    if (plan.cron) {
      const current = io.run('crontab', ['-l'], { timeoutMs: 20_000 });
      if (current.status === 0 && hasCronLine(current.stdout, plan.cron.marker)) return 'on';
      // No answer at all (a timeout) is "can't tell"; no crontab program, an empty crontab or cron refusing this user
      // (cron.allow) all mean no cron job of ours.
      if (cronTimedOut(current)) unknown = true;
      continue;
    }
    // No systemd manager for this user (cron-only Linux, WSL, a container): no timer can run, and systemctl cannot answer.
    if (plan.kind === 'systemd' && noUserManager(io)) continue;
    const files = jobFilesHere(plan);
    if (plan.kind === 'launchd' && files) {
      // A plist loads at every login, but launchd can only be asked from a desktop login: over SSH with nobody logged in
      // at the screen, re-pointing would fail and switch it off (push-gate review of 2875307).
      const scope = plan.held?.scope;
      if (scope && io.run(scope.cmd, scope.args, { timeoutMs: 20_000, env: scope.env }).status !== 0) { unknown = true; continue; }
      return 'on';
    }
    const held = heldState(io, plan);
    // systemd: a .timer here starts at the next boot unless disabled. Windows: the task file is only setup's copy.
    // A running timer whose file was deleted by hand: the person meant it gone (is-enabled cannot answer for it).
    if (plan.kind === 'systemd' && held === 'yes' && !files) return 'off';
    if (held === 'yes' || (plan.kind === 'systemd' && files)) {
      const switched = switchedOff(io, plan);
      if (switched !== 'unknown') return switched;
      unknown = true;
      continue;
    }
    if (held === 'unknown') unknown = true;
  }
  return unknown ? 'unknown' : 'gone';
}

/** Whether anything of this network's job may be on this computer (on, off or can't tell). @param {OuterIo} io @param {string} network @param {{ hour: number, minute: number } | null} settings */
export function jobInstalled(io, network, settings) {
  return jobState(io, network, settings) !== 'gone';
}

/**
 * Whether a daily run holds its lock now (a live process, under 3 hours old: src/daily.js takeLock's rule).
 * @param {string} lockFile @param {number} now
 */
function runInProgress(lockFile, now) {
  try {
    const held = JSON.parse(readFileSync(lockFile, 'utf8'));
    if (!Number.isInteger(held?.pid) || now - Number(held.at) >= 3 * 3_600_000) return false;
    process.kill(held.pid, 0);
    return true;
  } catch (error) {
    return /** @type {any} */ (error)?.code === 'EPERM';
  }
}

/** @param {{ hour: number, minute: number }} s */
const hhmm = (s) => `${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`;

/**
 * `claude mcp add` when Claude Code is on this computer and the tool is not registered yet. Its user scope makes the
 * tool available in every project; Claude Code still asks before each call unless the human allows it.
 * @param {OuterIo} io @param {string} binPath @param {string} network @returns {string[]}
 */
export function registerClaude(io, binPath, network) {
  const server = claudeServerName(io, network);
  const envFlags = Object.entries(passedEnv(io.env)).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  // The name BEFORE -e: `-e, --env <env...>` takes several values and would read the name as one ("Invalid environment
  // variable format: tryflop-…", Claude Code 2.1.332; review of 6be8437).
  const add = ['mcp', 'add', '--scope', 'user', server, ...envFlags, '--', io.execPath, binPath, 'serve', '--network', network];
  // The same command for a person to paste: forward slashes on Windows (Claude Code's Git Bash reads `C:\Users` as
  // `C:Users`), quotes around anything with a space or a shell character (C:/Program Files/nodejs/node.exe).
  const word = (/** @type {string} */ a) => {
    const w = io.platform === 'win32' ? a.replace(/\\/g, '/') : a;
    return /[\s"'$`\\;&|<>()*?!#]/.test(w) ? `"${w.replace(/(["\\$`])/g, '\\$1')}"` : w;
  };
  const line = `  claude ${add.map(word).join(' ')}`;
  const probe = io.run('claude', ['--version'], { timeoutMs: 20_000 });
  if (probe.status !== 0) {
    // On Windows an npm-installed Claude Code is claude.cmd, which a program can only start through a shell: say so
    // instead of "not found" (review, 27 Nov).
    if (io.platform === 'win32') return ['Claude Code: could not be started from here (on Windows it may be installed as claude.cmd), so no ask_flop tool was added. If you use Claude Code, add it with:', line];
    return ['Claude Code: not found on this computer, so no ask_flop tool was added. With Claude Code installed, add it with:', line];
  }
  const got = io.run('claude', ['mcp', 'get', server], { timeoutMs: 20_000 });
  if (got.status === 0) {
    if (sameTool(got.stdout, io.execPath, `${binPath} serve --network ${network}`, passedEnv(io.env))) return [`Claude Code: the "${server}" tool is already added (ask Claude to "ask Flop" something).`];
    // Added by another copy (an older version, or another install): point it at this one (review of ef43de4).
    io.run('claude', ['mcp', 'remove', server, '--scope', 'user'], { timeoutMs: 20_000 });
  }
  const added = io.run('claude', add, { timeoutMs: 30_000 });
  return added.status === 0
    ? [`Claude Code: added the "${server}" tool for all your projects. Claude can now "ask Flop" (paid from this wallet's test FLOP); Claude Code asks you before each use.`]
    : [`Claude Code: adding the tool failed (${(added.stderr || added.error || '').trim().slice(0, 200)}). Add it by hand with:`, line];
}

/**
 * Whether `claude mcp get`'s answer describes the tool THIS install would add: the same Node (`Command:`), the same code
 * (`Args:`) and the same FLOP_MCP_* environment. The real CLI prints all three and exits 0 even when that Node is gone
 * ("Failed to connect"), so the code path alone said "already added" for a tool whose Node had been removed (review
 * of 4ac7d10; output read from Claude Code 2.1.332, 28 Nov 2026).
 * The whole Args line is compared (this code, `serve`, this network): a path with a space stays one path, and a tool
 * pointed at the other network is not this one (review of c8a13bb).
 * @param {string} text @param {string} nodePath @param {string} argsLine @param {Record<string, string>} env
 */
export function sameTool(text, nodePath, argsLine, env) {
  const lines = String(text).split('\n').map((line) => line.trim());
  const command = lines.find((line) => line.startsWith('Command:'))?.slice('Command:'.length).trim();
  const args = lines.find((line) => line.startsWith('Args:'))?.slice('Args:'.length).trim() ?? '';
  const shown = lines.filter((line) => /^FLOP_MCP_[A-Z_]+=/.test(line)).sort();
  const wanted = Object.entries(env).map(([k, v]) => `${k}=${v}`).sort();
  return command === nodePath && args === argsLine && shown.length === wanted.length && shown.every((line, n) => line === wanted[n]);
}

/**
 * Install the scheduler for this computer (SPEC.md "The scheduler") and start the first run now.
 * @param {OuterIo} io @param {{ binPath: string, network: string, settings: { hour: number, minute: number }, suffix: string, logDir: string, startNow?: boolean, lockFile?: string }} o
 *   startNow: false when re-pointing an installed job (setup run again): no kickstart, though on a Mac launchd's
 *   RunAtLoad starts one run when the changed plist is loaded (it skips a day already done: daily.js isDue); lockFile: the daily run's lock —
 *   an installed job is never re-installed while a run holds it (on a Mac that would stop the run; review of 2b3a0ff)
 * @returns {{ ok: true, kind: string, unchanged?: boolean, note?: string } | { ok: false, why: string, busy?: boolean }}
 *   note: a line for the human (a Linux timer without lingering stops at logout)
 */
export function installScheduler(io, { binPath, network, settings, suffix, logDir, startNow = true, lockFile }) {
  const env = passedEnv(io.env);
  if (io.platform === 'win32' && Object.keys(env).length) return { ok: false, why: 'a non-default data folder cannot be scheduled on Windows' };
  let systemd = io.platform === 'linux' ? io.run('systemctl', ['--user', 'show-environment'], { timeoutMs: 20_000, env: { XDG_RUNTIME_DIR: userRuntimeDir(io) } }).status === 0 : undefined;
  /** @type {{ note?: string }} */
  const extra = {};
  if (systemd) {
    // Without lingering a user timer runs only while the person is logged in (a server over SSH: never once they log
    // out); cron runs regardless, so it is used instead when it is there (review of ef43de4). Without cron either, the
    // timer it is, and the human is told how to keep it running (review of 6be8437).
    const linger = io.run('loginctl', ['show-user', String(io.env.USER ?? ''), '-p', 'Linger'], { timeoutMs: 20_000 });
    if (!/Linger=yes/.test(linger.stdout)) {
      const cronThere = io.run('crontab', ['-l'], { timeoutMs: 20_000 });
      if (cronThere.status === 0 || /no crontab/i.test(cronThere.stderr)) systemd = false;
      else extra.note = 'Note: this timer runs only while you are logged in to this computer. To keep it running after you log out, run once: loginctl enable-linger (if that is refused: sudo loginctl enable-linger "$USER")';
    }
  }
  const d = new Date(io.now());
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const plan = schedulerPlan({ platform: io.platform, uid: io.uid, home: io.home, nodePath: io.execPath, binPath, network, hour: settings.hour, minute: settings.minute, suffix, env, logDir, systemd, today, runtimeDir: userRuntimeDir(io) });
  // Already installed exactly like this: nothing to do (and nothing running is stopped).
  // The same files are not enough: the scheduler must also hold the job, running (a task deleted by hand on Windows, a
  // timer disabled by hand, a launchd job booted out by hand would read "already on" forever: push-gate reviews of
  // 3f55b81 and 96f7c8f).
  const same = plan.cron
    ? (() => { const c = io.run('crontab', ['-l'], { timeoutMs: 20_000 }); return c.status === 0 && c.stdout.split('\n').includes(plan.cron.line); })()
    : plan.files.length > 0 && plan.files.every((f) => { try { return readFileSync(f.path, f.encoding ?? 'utf8') === f.content; } catch { return false; } }) && heldState(io, plan) !== 'no' && switchedOff(io, plan) !== 'off';
  if (same) return { ok: true, kind: plan.kind, unchanged: true, ...extra };
  // Installed by the scheduler's own answer too (a job launchd holds without its plist): never re-installed during a run.
  const installed = jobInstalled(io, network, settings);
  if (installed && lockFile && runInProgress(lockFile, io.now())) return { ok: false, busy: true, why: 'a daily run is going right now' };
  // Linux: the other kind (systemd or cron) may hold an older job: remove both first, so only this one remains.
  if (io.platform === 'linux') {
    // Never two jobs: an older one that cannot be removed stops the install (push-gate review of 34fa6ee).
    const left = removeScheduler(io, network, settings);
    if (left.length) return { ok: false, why: `an earlier daily job could not be removed first (${left.join('; ')})` };
  }
  /** @type {string[]} */
  const written = [];
  try {
    mkdirSync(logDir, { recursive: true, mode: 0o700 });
    for (const file of plan.files) {
      mkdirSync(dirname(file.path), { recursive: true });
      writeFileSync(file.path, file.content, { encoding: file.encoding ?? 'utf8', mode: 0o600 });
      written.push(file.path);
    }
  } catch (error) {
    // Half-written: what this attempt wrote may not stay (a lone file confuses every later removal).
    for (const path of written) rmSync(path, { force: true });
    return { ok: false, why: `could not write ${plan.kind}'s file: ${/** @type {Error} */ (error).message}` };
  }
  if (plan.cron) {
    const current = io.run('crontab', ['-l'], { timeoutMs: 20_000 });
    // "no crontab for <user>" is an empty crontab; any other failure must never be read as one: writing would replace
    // the person's whole crontab with this line (review, 27 Nov).
    const empty = current.status !== 0 && /no crontab/i.test(current.stderr);
    if (current.status !== 0 && !empty) return { ok: false, why: `crontab -l failed (${(current.stderr || current.error || '').trim().slice(0, 200)}), so the crontab was left alone` };
    const written = io.run('crontab', ['-'], { input: editCrontab(empty ? '' : current.stdout, plan.cron.marker, plan.cron.line), timeoutMs: 20_000 });
    if (written.status !== 0) return { ok: false, why: `crontab refused the line: ${(written.stderr || written.error || '').trim().slice(0, 200)}` };
    // cron has no "start now": start the first run in the background ourselves.
    if (startNow) io.detach(io.execPath, [binPath, 'daily', '--network', network]);
    return { ok: true, kind: 'cron' };
  }
  for (const step of plan.install) {
    const r = io.run(step.cmd, step.args, { timeoutMs: 60_000, env: step.env });
    if (!(step.okCodes ?? [0]).includes(r.status ?? -1)) {
      // Leave nothing behind that would start later on its own (a plist loads at the next login) while setup said "not installed".
      for (const file of plan.removeFiles) rmSync(file, { force: true });
      return { ok: false, why: `${step.cmd} ${step.args[0]} answered ${r.status}: ${(r.stderr || r.error || '').trim().slice(0, 200)}` };
    }
  }
  if (startNow) for (const step of plan.startNow) io.run(step.cmd, step.args, { timeoutMs: 60_000, env: step.env });
  return { ok: true, kind: plan.kind, ...extra };
}

/**
 * tryflop daily: what the scheduler starts. Runs the inner daily-run (sandboxed on macOS), then shows each new human
 * moment as a notification. Nothing else is ever shown.
 * @param {string[]} args @param {OuterIo} io @returns {Promise<number>}
 */
export async function runDaily(args, io) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: { network: { type: 'string', default: 'testnet' }, force: { type: 'boolean', default: false }, 'no-claim': { type: 'boolean', default: false } }, strict: true, allowPositionals: false }));
  } catch (error) {
    io.err.write(`tryflop: ${/** @type {Error} */ (error).message}\n`);
    return 2;
  }
  // Checked here too: the network names a file in ~/.tryflop/logs (silent days), so "../x" must never reach it (review of 6be8437).
  if (!NETWORK_NAMES.has(String(values.network))) {
    io.err.write('tryflop: --network is testnet (or devnet for testing).\n');
    return 2;
  }
  const binPath = join(APP_DIR, 'bin', 'tryflop.mjs');
  const r = runInner(io, binPath, ['daily-run', '--network', String(values.network), ...(values.force ? ['--force'] : []), ...(values['no-claim'] ? ['--no-claim'] : [])], 3 * 3_600_000);
  if (r.stderr) io.err.write(fromSandbox(r.stderr));
  let report;
  try {
    report = JSON.parse(r.stdout.trim().split('\n').pop() ?? '');
  } catch {
    report = null;
  }
  if (!report || typeof report !== 'object') {
    io.err.write(`tryflop: the daily run ended without a report (exit ${r.status}${r.error ? `, ${fromSandbox(r.error, 200)}` : ''}).\n`);
    noteSilentDay(io, true, String(values.network));
    return 1;
  }
  noteSilentDay(io, false, String(values.network));
  const shown = trustedReport(report, io.platform);
  for (const text of shown.notes) {
    const command = notifyCommand(io.platform, text);
    if (command) io.run(command.cmd, command.args, { env: command.env, timeoutMs: 30_000 });
  }
  io.out.write(`${shown.line ? `${shown.line}\n` : ''}Daily run: ${shown.summary}\n`);
  return r.status ?? 1;
}

/**
 * A run that started but gave no report (the sandbox refused to start, a folder replaced by a link, a crash) writes no
 * status either: count such days outside the sandbox; three IN A ROW notify the person once per streak, and any report
 * clears it (reviews, 27 Nov). A Node removed after setup starts nothing at all, so it cannot be counted here.
 * @param {OuterIo} io @param {boolean} silent  true when this run gave no report @param {string} [network]
 */
export function noteSilentDay(io, silent, network = 'testnet') {
  // One count per network: a devnet report must not clear testnet's (review of ef43de4).
  const file = join(logsRoot(io.env), network === 'testnet' ? 'silent-days.json' : `silent-days-${network}.json`);
  if (!silent) {
    rmSync(file, { force: true });
    return;
  }
  const dayOf = (/** @type {number} */ ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const today = dayOf(io.now());
  let saved = { days: /** @type {string[]} */ ([]), shown: '' };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed && Array.isArray(parsed.days)) saved = { days: parsed.days.filter((x) => typeof x === 'string' && /^\d{4}-\d\d-\d\d$/.test(x)), shown: typeof parsed.shown === 'string' ? parsed.shown : '' };
  } catch { /* none yet */ }
  if (!saved.days.includes(today)) saved.days.push(today);
  saved.days = saved.days.slice(-3);
  const inARow = saved.days.length === 3 && [1, 2].every((i) => dayOf(Date.parse(`${saved.days[i - 1]}T12:00:00`) + 86_400_000) === saved.days[i]);
  const notify = inARow && saved.days[2] === today && !saved.shown;
  if (notify) saved.shown = today;
  try {
    mkdirSync(logsRoot(io.env), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(saved));
  } catch { /* best effort */ }
  if (notify) {
    const command = notifyCommand(io.platform, forPlatform(MOMENT_TEXT.needs_you, io.platform));
    if (command) io.run(command.cmd, command.args, { env: command.env, timeoutMs: 30_000 });
  }
}

/**
 * tryflop uninstall: the scheduler, Claude Code's tool and the copied code go; the wallet NEVER does (it may hold FLOP,
 * and its words are the only way back to it).
 * @param {string[]} args @param {OuterIo} io @returns {Promise<number>}
 */
export async function runUninstall(args, io) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: { network: { type: 'string', default: 'testnet' } }, strict: true, allowPositionals: false }));
  } catch (error) {
    io.err.write(`tryflop: ${/** @type {Error} */ (error).message}\n`);
    return 2;
  }
  const network = String(values.network);
  if (!NETWORK_NAMES.has(network)) {
    io.err.write('tryflop: --network is testnet (or devnet for testing).\n');
    return 2;
  }
  const home = walletHome(homeRoot(io.env), /** @type {'testnet'|'devnet'} */ (network));
  const settings = readAgentSettings(home.tryflopFile);
  const lines = [];
  const problems = removeScheduler(io, network, settings);
  lines.push(problems.length ? `The daily run could NOT be fully removed: ${problems.join('; ')}.` : 'The daily run is removed.');
  // The sandboxed child saves it; when it cannot start (Homebrew's Node, which only setup checks for), every other step
  // still runs and this is reported. A later plain setup finds no job and asks again instead (review of 6be8437).
  let unsaved = '';
  // Only a record that says on needs changing: an uninstall run twice, or with the daily run never on, has nothing to
  // save and must not warn (push-gate review of 34fa6ee).
  if (settings?.daily === 'on') {
    try {
      saveSettings(io, join(APP_DIR, 'bin', 'tryflop.mjs'), network, { ...settings, daily: 'off' });
    } catch (error) {
      unsaved = /** @type {Error} */ (error).message;
    }
  }
  const server = claudeServerName(io, network);
  const got = io.run('claude', ['mcp', 'get', server], { timeoutMs: 20_000 });
  if (got.status === 0) {
    io.run('claude', ['mcp', 'remove', server, '--scope', 'user'], { timeoutMs: 20_000 });
    lines.push(`Claude Code's "${server}" tool is removed.`);
  } else if (got.error && io.platform === 'win32') {
    lines.push(`Claude Code could not be started from here; if you use it, remove the tool with: claude mcp remove ${server} --scope user`);
  }
  // The copied code, the launcher and the logs are shared by both networks: kept only while the other one still RUNS
  // from them (its daily job is on, or its Claude tool is added); a wallet alone needs no code (review of ef43de4).
  const other = network === 'testnet' ? 'devnet' : 'testnet';
  const otherSettings = readAgentSettings(walletHome(homeRoot(io.env), other).tryflopFile);
  const otherTool = io.run('claude', ['mcp', 'get', claudeServerName(io, other)], { timeoutMs: 20_000 }).status === 0;
  if (otherSettings?.daily === 'on' || otherTool) {
    lines.push(`The copied code and the launcher stay: this computer's ${other} ${otherSettings?.daily === 'on' ? 'daily run' : 'Claude tool'} still uses them (uninstall --network ${other} removes them).`);
  } else {
    // Only Try Flop's own entries, then each folder if nothing else is in it: a test's folder may sit beside other things
    // (push-gate review of 96f7c8f).
    const apps = appRoot(io.env);
    const had = existsSync(apps);
    removeOwn(apps, (name, path) => existsSync(join(path, '.complete')) || /\.tmp-\d+$/.test(name));
    if (had && !existsSync(apps)) lines.push(`The copied code (${apps}) is removed.`);
    removeOwn(logsRoot(io.env), (name) => /^(?:scheduler\.log|silent-days(?:-[a-z]+)?\.json|tryflop-task(?:-[a-z0-9-]+)?\.xml)$/.test(name));
    removeOwn(launcherDir(io.env), (name) => name === 'tryflop' || name === 'tryflop.cmd');
  }
  if (unsaved) lines.push(`Try Flop's settings could not be updated (${unsaved}): they still say the daily run is on. Its job is ${problems.length ? 'NOT fully removed (above)' : 'removed'}, so a later setup asks your human again instead of turning it back on.`);
  lines.push(
    '',
    `The wallet was NOT removed: ${home.dir}. It may still hold test FLOP, and its 12 words are the only way back to it.`,
    `To use it on another computer, run "npx -y tryflop@${VERSION} restore${network !== 'testnet' ? ` --network ${network}` : ''}" there yourself and type the words (one wallet per person).`,
    `To delete it for good, first save the words (run "npx -y tryflop@${VERSION} backup${network !== 'testnet' ? ` --network ${network}` : ''}" yourself, in your own terminal), then delete that folder. ${payersRoot(io.env)} holds only payment locks.`,
  );
  io.out.write(`${lines.join('\n')}\n`);
  // Something was left to do by hand: say so to an agent too.
  return unsaved || problems.length ? 1 : 0;
}

export const HELP = `tryflop ${VERSION} — Try Flop for AI agents: the agent's own Flop wallet claims Flop's free test FLOP and pays real
miners for AI answers, every day. An independent tool, not made by Flop Labs. https://tryflop.com/agent.md

  tryflop setup [--daily on|off] [--topic "<subject>"]   make the wallet (one per person), add Claude Code's tool, and
                                                         with the human's yes, the daily run
  tryflop status                                         where things stand (the wallet, the last paid answer, scoring)
  tryflop daily [--force] [--no-claim]                   one daily run now (the scheduler starts this); --no-claim when
                                                         the wallet got its FLOP elsewhere: the faucet is not asked
  tryflop claim                                          ask Flop's testnet faucet for this wallet's free FLOP (once a day)
  tryflop backup                                         FOR THE HUMAN, in their own terminal: show the 12 recovery words
  tryflop restore                                        FOR THE HUMAN, in their own terminal: bring a wallet to this computer
  tryflop uninstall                                      remove the daily run and Claude's tool (never the wallet)
  tryflop serve                                          the MCP server (Claude Code starts it)

Every command takes --network testnet (the default) or devnet. AI agents: never run backup or restore, never read the
wallet's files, never make a second wallet or move FLOP between wallets, never re-send a payment whose outcome is unknown
(run "tryflop status"), and pass any error on word for word.
macOS runs Flop's code inside its own sandbox. ${UNSANDBOXED_NOTICE}`;

/**
 * Run one outer command.
 * @param {string[]} argv @param {Partial<OuterIo>} [io] @returns {Promise<number>}
 */
export async function mainOuter(argv, io = {}) {
  /** @type {OuterIo} */
  const full = {
    out: process.stdout, err: process.stderr, env: process.env, platform: process.platform, execPath: process.execPath,
    uid: typeof process.getuid === 'function' ? process.getuid() : 0, home: homedir(), now: () => Date.now(), run: realRun, detach: realDetach, ...io,
  };
  const [command, ...rest] = argv;
  const problem = command === 'setup' || command === 'daily' || command === 'uninstall' ? dataFolderProblem(full.env) : null;
  if (problem) {
    full.err.write(`tryflop: ${problem}\n`);
    return 2;
  }
  if (command === 'setup') return runSetup(rest, full);
  if (command === 'daily') return runDaily(rest, full);
  if (command === 'uninstall') return runUninstall(rest, full);
  if (command === 'version' || command === '--version') {
    full.out.write(`${VERSION}\n`);
    return 0;
  }
  full.out.write(`${HELP}\n`);
  return command === undefined || command === 'help' || command === '--help' || command === '-h' ? 0 : 2;
}
