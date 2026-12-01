// The sandbox the connector runs in. The Flop SDK has npm signatures but no
// build-provenance attestation, so it never runs with the user's full rights: every entry point calls
// ensureSandboxed() first, which re-executes the same command inside macOS's own sandbox (Seatbelt,
// /usr/bin/sandbox-exec), enforced by the operating system:
//   - every user's files, external drives and the temp folders are unreadable, except the connector's
//     code (with its copies of the agent-app files, src/shared/), the folder npm installed its dependencies
//     into, the node program itself and its data folders;
//   - nothing may be written anywhere except its two data folders (and, for tryflop, the human's ~/TryFlop);
//   - no other program may start; native add-ons are off (node --no-addons, and the OS refuses to map any
//     code but node's and macOS's own, so a Node from Homebrew or MacPorts is refused up front); nothing may
//     listen for connections; the macOS services a
//     native program could use to act outside the sandbox (AppleEvents, app launching, keychain,
//     clipboard), every local socket except DNS's, and this computer's own network services are refused;
//   - only an allow-list of environment variables gets in (tokens in the user's shell stay outside).
// The network stays open (the connector must reach Flop). Node's own --permission layer is not used:
// it switches off fsync, which the SDK's FileSpendJournal needs to record a payment safely before it is
// sent (measured 24 Nov 2026, Node 22.23.5). Node built-ins only here: this runs before the sandbox exists.
// Windows and Linux have no such sandbox here: `tryflop` runs there natively (its setup says so once);
// `flop-mcp` keeps refusing them.
import { lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homeRoot, humanRoot, payersRoot } from './roots.js';

const SEATBELT = '/usr/bin/sandbox-exec';
const MARKER = 'seatbelt';
const APP_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));

/**
 * The folder npm put this package's dependencies in, when the package itself was installed by npm (npx, a global
 * install, a project's node_modules): they are its SIBLINGS there, not inside it, so the sandbox must let Node read
 * that folder or nothing third-party loads. Undefined for a checkout (its own node_modules is inside appDir).
 * @param {string} appDir @returns {string | undefined}
 */
export function dependencyDir(appDir) {
  const parent = dirname(appDir);
  if (basename(parent) === 'node_modules') return parent;
  if (basename(parent).startsWith('@') && basename(dirname(parent)) === 'node_modules') return dirname(parent);
  return undefined;
}

/** Where people keep their own files on a Mac (real paths: /tmp and /var are links into /private). */
export const DENIED_ROOTS = Object.freeze(['/Users', '/Volumes', '/private/tmp', '/private/var/folders']);

/**
 * @typedef {{ readDirs: string[], readFiles: string[], readWrite: string[] }} SandboxPaths
 */

/** Local services a native program could use to act outside the sandbox. */
const DENIED_SERVICES = Object.freeze([
  'com.apple.coreservices.launchservicesd', 'com.apple.coreservices.appleevents', 'com.apple.securityd', 'com.apple.SecurityServer', 'com.apple.pasteboard.1',
]);
/**
 * Where executable code may be mapped from besides node itself: macOS's own libraries only. Package-manager
 * trees stay closed: they hold globally installed native add-ons that would give code in here native powers.
 */
const MAPPABLE_CODE = Object.freeze(['/usr/lib', '/System']);
/** Node builds that load their libraries from a package manager (Homebrew on Apple silicon or Intel, MacPorts). */
const PACKAGE_MANAGER_NODE = /^\/(?:opt\/homebrew|usr\/local\/Cellar|opt\/local)\//;
/** The one local socket the sandbox may use: macOS's DNS resolver. */
const DNS_SOCKET = '/private/var/run/mDNSResponder';
/** Environment variables passed into the sandbox; anything else (tokens, NODE_OPTIONS) stays outside. */
const ENV_ALLOWED = new Set(['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'TZ', 'TMPDIR']);

/**
 * @param {{ appDir: string, depDir?: string, homeRoot: string, payersRoot: string, humanRoot?: string, nodeBins: string[] }} where
 *   depDir: where npm installed the dependencies (dependencyDir), read only; humanRoot: the human's ~/TryFlop (tryflop),
 *   writable; nodeBins: the node program (only the file: Node's built-in modules are compiled in)
 * @returns {SandboxPaths}
 */
export function sandboxPaths({ appDir, depDir, homeRoot: home, payersRoot: payers, humanRoot: human, nodeBins }) {
  return { readDirs: [appDir, ...(depDir ? [depDir] : [])], readFiles: [...nodeBins], readWrite: [home, payers, ...(human ? [human] : [])] };
}

/** A Seatbelt string literal. @param {string} path */
function quote(path) {
  if (/[\n\r\0]/.test(path)) throw new Error(`a sandbox path holds a newline or NUL: ${JSON.stringify(path)}`);
  return `"${path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** The folders from `path`'s parent up to and including whichever denied root holds it. */
function foldersOnTheWay(path, deniedRoots) {
  const root = deniedRoots.find((r) => path.startsWith(r + sep));
  if (!root) return [];
  const out = [];
  for (let dir = dirname(path); dir === root || dir.startsWith(root + sep); dir = dirname(dir)) {
    out.push(dir);
    if (dir === root) break;
  }
  return out;
}

/**
 * The Seatbelt profile. Later rules win, so the denials come first and the connector's own paths are
 * re-allowed after them. The folders on the way to an allowed path get metadata access only (Node looks
 * each one up when it resolves a path); their contents stay hidden.
 * @param {SandboxPaths} paths  real paths (Seatbelt sees what the kernel sees)
 * @param {{ deniedRoots: readonly string[], nodeBins: string[] }} options  nodeBins: the node binary, the
 *   one program sandbox-exec itself starts
 */
export function seatbeltProfile(paths, { deniedRoots, nodeBins }) {
  const lines = [
    '(version 1)',
    '(allow default)',
    ...deniedRoots.map((root) => `(deny file-read* file-write* (subpath ${quote(root)}))`),
    '(deny file-write*)',
    '(deny process-fork)',
    '(deny process-exec*)',
    ...nodeBins.map((bin) => `(allow process-exec (literal ${quote(bin)}))`),
    // Native code: only node and macOS's own libraries may be mapped as executable, so no add-on loads
    // even in a node restarted without --no-addons (the restarted process stays in this sandbox).
    '(deny file-map-executable)',
    ...nodeBins.map((bin) => `(allow file-map-executable (literal ${quote(bin)}))`),
    ...MAPPABLE_CODE.map((dir) => `(allow file-map-executable (subpath ${quote(dir)}))`),
    // The connector never listens: no server, no debugger port.
    '(deny network-bind)',
    '(deny network-inbound)',
    '(deny appleevent-send)',
    `(deny mach-lookup ${DENIED_SERVICES.map((name) => `(global-name ${quote(name)})`).join(' ')})`,
    '(deny network-outbound (remote unix-socket))',
    `(allow network-outbound (remote unix-socket (path-literal ${quote(DNS_SOCKET)})))`,
    // Nor this computer's own network services (dev servers, local admin APIs): the connector needs none.
    '(deny network-outbound (remote ip "localhost:*"))',
  ];
  const folders = new Set();
  for (const path of [...paths.readDirs, ...paths.readFiles, ...paths.readWrite]) {
    for (const folder of foldersOnTheWay(path, deniedRoots)) folders.add(folder);
  }
  for (const folder of [...folders].sort()) lines.push(`(allow file-read-metadata (literal ${quote(folder)}))`);
  for (const dir of paths.readDirs) lines.push(`(allow file-read* (subpath ${quote(dir)}))`);
  for (const file of paths.readFiles) lines.push(`(allow file-read* (literal ${quote(file)}))`);
  for (const dir of paths.readWrite) lines.push(`(allow file-read* file-write* (subpath ${quote(dir)}))`);
  return lines.join('\n');
}

/** @param {string} path */
function realOrSame(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** @param {string} dir */
function refuseSymlink(dir) {
  let stat;
  try {
    stat = lstatSync(dir);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`${dir} is a symbolic link; flop-mcp keeps its data only in a real folder (the sandbox would follow the link elsewhere).`);
  }
}

/** True when this process cannot list the user's home folder: what the sandbox guarantees. */
function homeIsHidden() {
  try {
    readdirSync(homedir());
    return false;
  } catch (error) {
    return /** @type {any} */ (error).code === 'EPERM';
  }
}

/**
 * Re-execute this command inside the sandbox, unless it already runs there. Never returns when it execs.
 * @param {string[]} argv  the command's own arguments (process.argv.slice(2))
 * @param {{ proc?: any, platform?: string, homeHidden?: () => boolean,
 *   execve?: (file: string, args: string[], env: Record<string, string|undefined>) => void,
 *   allowUnsandboxed?: boolean, human?: boolean }} [deps]
 *   allowUnsandboxed: on Windows and Linux run without a sandbox instead of stopping (tryflop; the owner's decision of
 *   27 Nov 2026) — the caller says so to the human; human: the human's ~/TryFlop is created (0700) and writable
 * @returns {'sandboxed' | 'none'} 'sandboxed' inside macOS's sandbox; 'none' on Windows/Linux with allowUnsandboxed
 */
export function ensureSandboxed(argv, {
  proc = process, platform = process.platform, homeHidden = homeIsHidden, execve = (file, args, env) => process.execve(file, args, env),
  allowUnsandboxed = false, human = false,
} = {}) {
  if (platform !== 'darwin') {
    if (allowUnsandboxed) return 'none';
    throw new Error('flop-mcp v1 runs on macOS only: it locks itself inside macOS\'s own sandbox (sandbox-exec). Other systems need a different sandbox, not built yet.');
  }
  if (proc.permission) {
    throw new Error('flop-mcp was started with node --permission, which switches off fsync: its payment journal could not record a payment safely. Start it with plain "node"; it sandboxes itself.');
  }
  if (proc.env.FLOP_MCP_SANDBOX === MARKER) {
    if (!homeHidden()) {
      throw new Error('FLOP_MCP_SANDBOX is set but this process is not sandboxed (it can read the home folder). Start flop-mcp with plain "node" and without FLOP_MCP_SANDBOX.');
    }
    if (!(proc.execArgv ?? []).includes('--no-addons')) {
      throw new Error('flop-mcp runs with native add-ons switched off (node --no-addons); this sandboxed process has them on. Start flop-mcp with plain "node".');
    }
    return 'sandboxed';
  }
  const home = homeRoot(proc.env);
  const payers = payersRoot(proc.env);
  const humanDir = human ? humanRoot(proc.env) : undefined;
  for (const dir of [home, payers, ...(humanDir ? [humanDir] : [])]) {
    refuseSymlink(dir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const nodeBins = [...new Set([proc.execPath, realOrSame(proc.execPath)])];
  if (nodeBins.some((bin) => PACKAGE_MANAGER_NODE.test(bin))) {
    throw new Error(`this Node (${realOrSame(proc.execPath)}) loads its libraries from a package manager, which the sandbox does not allow. Run flop-mcp with Node 22.15 or newer from nodejs.org or nvm.`);
  }
  const depDir = dependencyDir(APP_DIR);
  const real = sandboxPaths({
    appDir: realOrSame(APP_DIR), depDir: depDir ? realOrSame(depDir) : undefined, homeRoot: realOrSame(home), payersRoot: realOrSame(payers),
    humanRoot: humanDir ? realOrSame(humanDir) : undefined, nodeBins,
  });
  const profile = seatbeltProfile(real, { deniedRoots: DENIED_ROOTS, nodeBins });
  /** @type {Record<string, string>} */
  const env = { FLOP_MCP_SANDBOX: MARKER };
  for (const [name, value] of Object.entries(proc.env)) {
    if (value !== undefined && (ENV_ALLOWED.has(name) || (name.startsWith('FLOP_MCP_') && name !== 'FLOP_MCP_SANDBOX'))) env[name] = value;
  }
  execve(SEATBELT, [SEATBELT, '-p', profile, proc.execPath, '--no-addons', proc.argv[1], ...argv], env);
  return 'sandboxed'; // only reached with a stand-in execve (tests): the real one replaces this process
}
