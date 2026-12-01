// The sandbox the connector runs in: macOS's own sandbox (Seatbelt) hides every
// user's files except the connector's own paths, allows writing only into its two data folders, and
// forbids starting any other program. Node's --permission layer is NOT used: it switches off fsync,
// which the SDK's spend journal needs to record a payment safely before sending it (measured 24 Nov).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, symlinkSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { seatbeltProfile, ensureSandboxed, sandboxPaths, dependencyDir, DENIED_ROOTS } from '../src/sandbox.js';

const paths = {
  readDirs: ['/Users/u/app'],
  readFiles: ['/Users/u/agent/src/config.js', '/Users/u/.nvm/versions/node/v22/bin/node'],
  readWrite: ['/Users/u/.flop-mcp', '/Users/u/.flop/payers'],
};
const options = { deniedRoots: ['/Users', '/Volumes'], nodeBins: ['/Users/u/.nvm/versions/node/v22/bin/node'] };

/** The paths named by rules of one kind, e.g. 'allow file-read\\*'. */
const named = (profile, head) => [...profile.matchAll(new RegExp(`\\(${head}[^()]*?\\((?:subpath|literal) "([^"]+)"\\)\\)`, 'g'))].map((m) => m[1]).sort();

test('every user folder is hidden, and exactly the connector\'s own paths are readable again', () => {
  const profile = seatbeltProfile(paths, options);
  assert.match(profile, /^\(version 1\)/);
  assert.ok(profile.includes('(allow default)'));
  assert.ok(profile.includes('(deny file-read* file-write* (subpath "/Users"))'));
  assert.ok(profile.includes('(deny file-read* file-write* (subpath "/Volumes"))'));
  assert.deepEqual(named(profile, 'allow file-read\\*'), ['/Users/u/.flop-mcp', '/Users/u/.flop/payers', '/Users/u/.nvm/versions/node/v22/bin/node', '/Users/u/agent/src/config.js', '/Users/u/app']);
  assert.ok(profile.includes('(allow file-read* (literal "/Users/u/.nvm/versions/node/v22/bin/node"))'), 'only the node program, never its whole folder');
  assert.ok(profile.includes('(allow file-read* (literal "/Users/u/agent/src/config.js"))'), 'a file is allowed as a literal, not a tree');
  // Later rules win in Seatbelt: the re-allows come after the denies.
  assert.ok(profile.lastIndexOf('(deny file-read*') < profile.indexOf('(allow file-read* (subpath "/Users/u/app"))'));
});

test('writing is refused everywhere except the two data folders', () => {
  const profile = seatbeltProfile(paths, options);
  assert.ok(profile.includes('(deny file-write*)'));
  assert.deepEqual(named(profile, 'allow file-read\\* file-write\\*'), ['/Users/u/.flop-mcp', '/Users/u/.flop/payers']);
  assert.ok(profile.lastIndexOf('(deny file-write*)') < profile.indexOf('(allow file-read* file-write* (subpath "/Users/u/.flop-mcp"))'));
});

test('no other program may start; only node itself is exec\'d by sandbox-exec', () => {
  const profile = seatbeltProfile(paths, options);
  assert.ok(profile.includes('(deny process-fork)'));
  assert.ok(profile.includes('(deny process-exec*)'));
  assert.deepEqual(named(profile, 'allow process-exec'), ['/Users/u/.nvm/versions/node/v22/bin/node']);
});

test('the folders on the way to an allowed path can be looked up (metadata only, never a whole tree)', () => {
  const profile = seatbeltProfile(paths, options);
  for (const folder of ['/Users', '/Users/u', '/Users/u/.nvm', '/Users/u/.nvm/versions', '/Users/u/.nvm/versions/node', '/Users/u/.nvm/versions/node/v22', '/Users/u/.nvm/versions/node/v22/bin', '/Users/u/agent', '/Users/u/agent/src', '/Users/u/.flop']) {
    assert.ok(profile.includes(`(allow file-read-metadata (literal "${folder}"))`), folder);
  }
  assert.ok(!profile.includes('(allow file-read-metadata (subpath'));
});

test('other apps and macOS services are out of reach: AppleEvents, app launching, keychain, clipboard, and every local socket but DNS', () => {
  const profile = seatbeltProfile(paths, options);
  assert.ok(profile.includes('(deny appleevent-send)'));
  for (const service of ['com.apple.coreservices.launchservicesd', 'com.apple.coreservices.appleevents', 'com.apple.securityd', 'com.apple.SecurityServer', 'com.apple.pasteboard.1']) {
    assert.ok(profile.includes(`(global-name "${service}")`), service);
  }
  assert.ok(profile.includes('(deny network-outbound (remote unix-socket))'));
  assert.ok(profile.indexOf('(deny network-outbound (remote unix-socket))') < profile.indexOf('(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))'));
});

test('no native code can be loaded except node and macOS\'s own libraries, and nothing can listen for connections', () => {
  const profile = seatbeltProfile(paths, options);
  assert.ok(profile.includes('(deny file-map-executable)'));
  assert.deepEqual(named(profile, 'allow file-map-executable'), ['/System', '/Users/u/.nvm/versions/node/v22/bin/node', '/usr/lib']);
  assert.ok(profile.indexOf('(deny file-map-executable)') < profile.indexOf('(allow file-map-executable'));
  assert.ok(profile.includes('(deny network-bind)'));
  assert.ok(profile.includes('(deny network-inbound)'));
});

test('L4: nothing may connect to this computer\'s own network services (localhost)', () => {
  const profile = seatbeltProfile(paths, options);
  assert.ok(profile.includes('(deny network-outbound (remote ip "localhost:*"))'));
});

test('package-manager trees are never mappable as code (globally installed native add-ons live there)', () => {
  const profile = seatbeltProfile(paths, options);
  for (const dir of ['/opt/homebrew', '/usr/local', '/opt/local']) assert.ok(!profile.includes(`(subpath "${dir}")`), dir);
});

test('a Node from Homebrew or MacPorts is refused before the sandbox, with what to do instead', () => {
  for (const execPath of ['/opt/homebrew/Cellar/node/24.10.0/bin/node', '/usr/local/Cellar/node/22.1.0/bin/node', '/opt/local/bin/node']) {
    const { proc } = fakeProcess({ execPath });
    let execs = 0;
    assert.throws(() => ensureSandboxed(['serve'], { proc, platform: 'darwin', execve: () => { execs += 1; }, homeHidden: () => false }), /nodejs\.org or nvm/, execPath);
    assert.equal(execs, 0);
  }
});

test('paths are quoted; a path with a newline or NUL throws', () => {
  const profile = seatbeltProfile({ readDirs: ['/Users/u/a"b\\c'], readFiles: [], readWrite: [] }, options);
  assert.ok(profile.includes('(allow file-read* (subpath "/Users/u/a\\"b\\\\c"))'));
  assert.throws(() => seatbeltProfile({ readDirs: ['/Users/u/a\nb'], readFiles: [], readWrite: [] }, options), /newline|NUL/);
  assert.throws(() => seatbeltProfile({ readDirs: ['/Users/u/a\0b'], readFiles: [], readWrite: [] }, options), /newline|NUL/);
});

test('the default denied roots cover every user folder, external drives and the temp folders', () => {
  assert.deepEqual([...DENIED_ROOTS].sort(), ['/Users', '/Volumes', '/private/tmp', '/private/var/folders']);
});

/** A fake process whose data roots are fresh temp folders. */
function fakeProcess(extra = {}) {
  const base = mkdtempSync(join(tmpdir(), 'flop-mcp-sandbox-'));
  return {
    base,
    proc: {
      env: { FLOP_MCP_HOME: join(base, 'home'), FLOP_MCP_PAYERS: join(base, 'payers'), KEEP: 'me' },
      execPath: '/opt/node/bin/node',
      argv: ['/opt/node/bin/node', '/Users/u/app/bin/flop-mcp.mjs', 'serve', '--network', 'devnet'],
      ...extra,
    },
  };
}

test('inside the sandbox (marker set and the home folder really is hidden) it returns without exec', () => {
  const { proc } = fakeProcess({ execArgv: ['--no-addons'] });
  proc.env.FLOP_MCP_SANDBOX = 'seatbelt';
  let execs = 0;
  ensureSandboxed(['serve'], { proc, platform: 'darwin', execve: () => { execs += 1; }, homeHidden: () => true });
  assert.equal(execs, 0);
});

test('inside the sandbox but with native add-ons allowed is refused', () => {
  const { proc } = fakeProcess({ execArgv: [] });
  proc.env.FLOP_MCP_SANDBOX = 'seatbelt';
  assert.throws(() => ensureSandboxed(['serve'], { proc, platform: 'darwin', execve: () => {}, homeHidden: () => true }), /add-ons/);
});

test('a marker without the sandbox is refused (the home folder is readable)', () => {
  const { proc } = fakeProcess({ execArgv: ['--no-addons'] });
  proc.env.FLOP_MCP_SANDBOX = 'seatbelt';
  assert.throws(() => ensureSandboxed(['serve'], { proc, platform: 'darwin', execve: () => {}, homeHidden: () => false }), /not sandboxed/);
});

test('it re-executes itself: /usr/bin/sandbox-exec -p <profile> <node> --no-addons <script> <original arguments>', () => {
  const { proc } = fakeProcess();
  const calls = [];
  ensureSandboxed(['serve', '--network', 'devnet'], { proc, platform: 'darwin', execve: (file, args, env) => { calls.push({ file, args, env }); }, homeHidden: () => false });
  assert.equal(calls.length, 1);
  const [{ file, args, env }] = calls;
  assert.equal(file, '/usr/bin/sandbox-exec');
  assert.deepEqual(args.slice(0, 2), ['/usr/bin/sandbox-exec', '-p']);
  assert.match(args[2], /^\(version 1\)/);
  assert.deepEqual(args.slice(3), ['/opt/node/bin/node', '--no-addons', '/Users/u/app/bin/flop-mcp.mjs', 'serve', '--network', 'devnet']);
  assert.equal(env.FLOP_MCP_SANDBOX, 'seatbelt');
  assert.equal(env.FLOP_MCP_HOME, proc.env.FLOP_MCP_HOME);
  // The data roots exist now, private to the user, and the profile lets the sandbox write into them.
  assert.equal(statSync(proc.env.FLOP_MCP_HOME).mode & 0o777, 0o700);
  assert.equal(statSync(proc.env.FLOP_MCP_PAYERS).mode & 0o777, 0o700);
  assert.ok(args[2].includes(`(allow file-read* file-write* (subpath "${realpathSync(proc.env.FLOP_MCP_HOME)}"))`));
  assert.ok(args[2].includes(`(allow file-read* file-write* (subpath "${realpathSync(proc.env.FLOP_MCP_PAYERS)}"))`));
});

test('only an allow-list of environment variables reaches the sandbox (tokens in the shell stay outside)', () => {
  const { proc } = fakeProcess();
  Object.assign(proc.env, { HOME: '/Users/u', LANG: 'en_US.UTF-8', TZ: 'Etc/UTC', FLOP_MCP_LOG: 'debug', ANTHROPIC_API_KEY: 'sk-x', GITHUB_TOKEN: 'ghp-x', NODE_OPTIONS: '--require /x.js', PATH: '/usr/bin' });
  const calls = [];
  ensureSandboxed(['serve'], { proc, platform: 'darwin', execve: (file, args, env) => { calls.push(env); }, homeHidden: () => false });
  assert.deepEqual(Object.keys(calls[0]).sort(), ['FLOP_MCP_HOME', 'FLOP_MCP_LOG', 'FLOP_MCP_PAYERS', 'FLOP_MCP_SANDBOX', 'HOME', 'LANG', 'TZ']);
});

test('a symlinked data root is refused before any exec', () => {
  const { base, proc } = fakeProcess();
  mkdirSync(join(base, 'real'));
  symlinkSync(join(base, 'real'), proc.env.FLOP_MCP_HOME);
  let execs = 0;
  assert.throws(() => ensureSandboxed(['serve'], { proc, platform: 'darwin', execve: () => { execs += 1; }, homeHidden: () => false }), /symbolic link/);
  assert.equal(execs, 0);
});

test('Linux and Windows stop with a plain message for flop-mcp (v1 has macOS\'s sandbox only)', () => {
  for (const platform of ['linux', 'win32']) {
    const { proc } = fakeProcess();
    assert.throws(() => ensureSandboxed(['serve'], { proc, platform, execve: () => {}, homeHidden: () => false }), /macOS/);
  }
});

test('tryflop on Linux and Windows runs natively (no OS sandbox), without any exec; the caller says so (owner, 27 Nov)', () => {
  for (const platform of ['linux', 'win32']) {
    const { proc } = fakeProcess();
    let execs = 0;
    assert.equal(ensureSandboxed(['daily-run'], { proc, platform, execve: () => { execs += 1; }, homeHidden: () => false, allowUnsandboxed: true }), 'none');
    assert.equal(execs, 0);
  }
  // macOS is never allowed to skip its sandbox, whatever the caller asks.
  const { proc } = fakeProcess();
  const calls = [];
  ensureSandboxed(['daily-run'], { proc, platform: 'darwin', execve: (file) => { calls.push(file); }, homeHidden: () => false, allowUnsandboxed: true });
  assert.deepEqual(calls, ['/usr/bin/sandbox-exec']);
});

test('an npm install: the dependencies sit BESIDE the package (npx, global, project), so their folder is readable, never writable', () => {
  assert.equal(dependencyDir('/Users/u/.npm/_npx/ab12/node_modules/tryflop'), '/Users/u/.npm/_npx/ab12/node_modules');
  assert.equal(dependencyDir('/Users/u/.tryflop/app/0.1.0/node_modules/tryflop'), '/Users/u/.tryflop/app/0.1.0/node_modules');
  assert.equal(dependencyDir('/x/node_modules/@scope/pkg'), '/x/node_modules');
  assert.equal(dependencyDir('/Users/u/repo/apps/flop-mcp'), undefined, 'a checkout keeps its node_modules inside');
  const where = sandboxPaths({ appDir: '/Users/u/.npm/_npx/ab12/node_modules/tryflop', depDir: '/Users/u/.npm/_npx/ab12/node_modules', homeRoot: '/Users/u/.flop-mcp', payersRoot: '/Users/u/.flop/payers', nodeBins: ['/n'] });
  const profile = seatbeltProfile(where, { deniedRoots: ['/Users'], nodeBins: ['/n'] });
  assert.ok(profile.includes('(allow file-read* (subpath "/Users/u/.npm/_npx/ab12/node_modules"))'));
  assert.deepEqual(named(profile, 'allow file-read\\* file-write\\*'), ['/Users/u/.flop-mcp', '/Users/u/.flop/payers']);
});

test('tryflop\'s human folder (~/TryFlop: status.md, answers) is created private and writable when asked for, and only then', () => {
  const { base, proc } = fakeProcess();
  proc.env.FLOP_MCP_HUMAN_DIR = join(base, 'TryFlop');
  const without = [];
  ensureSandboxed(['serve'], { proc, platform: 'darwin', execve: (file, args) => { without.push(args[2]); }, homeHidden: () => false });
  assert.ok(!without[0].includes('TryFlop'));
  assert.ok(!existsSync(proc.env.FLOP_MCP_HUMAN_DIR));
  const withHuman = [];
  ensureSandboxed(['daily-run'], { proc, platform: 'darwin', execve: (file, args) => { withHuman.push(args[2]); }, homeHidden: () => false, human: true });
  assert.equal(statSync(proc.env.FLOP_MCP_HUMAN_DIR).mode & 0o777, 0o700);
  assert.ok(withHuman[0].includes(`(allow file-read* file-write* (subpath "${realpathSync(proc.env.FLOP_MCP_HUMAN_DIR)}"))`));
});

test('started with node --permission it stops and says why (that mode switches off fsync)', () => {
  const { proc } = fakeProcess({ permission: { has: () => true } });
  assert.throws(() => ensureSandboxed(['serve'], { proc, platform: 'darwin', execve: () => {}, homeHidden: () => false }), /fsync/);
});

test('the real macOS sandbox: user files hidden, own files readable, writes only into the data folder, no other programs', { skip: process.platform !== 'darwin' && 'macOS only' }, async () => {
  const real = (path) => realpathSync(path);
  const appDir = real(fileURLToPath(new URL('..', import.meta.url)));
  const base = real(mkdtempSync(join(tmpdir(), 'flop-mcp-seatbelt-')));
  mkdirSync(join(base, 'home'));
  mkdirSync(join(base, 'payers'));
  const node = real(process.execPath);
  const profile = seatbeltProfile(sandboxPaths({
    appDir, homeRoot: join(base, 'home'), payersRoot: join(base, 'payers'), nodeBins: [node],
  }), { deniedRoots: DENIED_ROOTS, nodeBins: [node] });
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = String(/** @type {any} */ (server.address()).port);
  let out;
  try {
    out = execFileSync('/usr/bin/sandbox-exec', ['-p', profile, node, '--no-addons', join(appDir, 'test/fixtures/seatbelt-probe.mjs'), join(base, 'home'), join(base, 'outside.txt'), port], { encoding: 'utf8' });
  } finally {
    server.close();
  }
  assert.deepEqual(JSON.parse(out), {
    homeFile: 'EPERM', appFile: 'allowed', writeInHome: 'allowed', writeOutside: 'EPERM', writeInApp: 'EPERM', startProgram: 'EPERM',
    nodeFolder: 'EPERM', nativeAddon: 'ERR_DLOPEN_DISABLED', otherSocket: 'EPERM', dns: 'resolved', listen: 'EPERM', localhost: 'EPERM',
  });
  // Even a node started WITHOUT --no-addons (code inside could re-exec node) cannot map a native add-on.
  // Needs a real compiled add-on: set FLOP_MCP_TEST_ADDON=/path/to/some.node to run this part.
  const addon = process.env.FLOP_MCP_TEST_ADDON;
  if (addon) {
    const copy = join(base, 'home', 'addon.node');
    writeFileSync(copy, readFileSync(addon));
    const loaded = execFileSync('/usr/bin/sandbox-exec', ['-p', profile, node, '-e', 'try { process.dlopen({ exports: {} }, process.argv[1]); console.log("LOADED"); } catch (e) { console.log(e.code); }', copy], { encoding: 'utf8' }).trim();
    assert.equal(loaded, 'ERR_DLOPEN_FAILED');
  }
});

test('the real CLI started with Homebrew\'s Node says to use Node from nodejs.org or nvm', { skip: !(process.platform === 'darwin' && existsSync('/opt/homebrew/bin/node')) && 'no Homebrew Node here' }, () => {
  const bin = realpathSync(fileURLToPath(new URL('../bin/flop-mcp.mjs', import.meta.url)));
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'flop-mcp-brew-')));
  const result = spawnSync('/opt/homebrew/bin/node', [bin, 'status'], { encoding: 'utf8', env: { ...process.env, FLOP_MCP_HOME: join(base, 'h'), FLOP_MCP_PAYERS: join(base, 'p'), FLOP_MCP_SANDBOX: '' } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /nodejs\.org or nvm/);
});

/** The static import specifiers of a module. @param {string} file */
const staticImports = (file) => [...readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8')
  .matchAll(/^\s*import\s(?:[^;'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gm)].map((m) => m[1]);

test('entry points load nothing but Node built-ins and the sandbox before the sandbox is in place', () => {
  for (const file of ['../bin/flop-mcp.mjs', '../bin/tryflop.mjs', '../e2e/sandbox-smoke.mjs', '../e2e/live-owner.mjs', '../src/sandbox.js', '../src/roots.js']) {
    for (const spec of staticImports(file)) {
      assert.ok(spec.startsWith('node:') || spec === '../src/sandbox.js' || spec === '../src/gate.js' || spec === './roots.js', `${file} imports ${spec} statically`);
    }
  }
});
