// The daily run's scheduler (SPEC.md "The scheduler"), per operating system, and the notifications for the human
// moments. Each is a PLAN first (files to write, commands to run: pure, tested on any computer with stand-ins), then
// carried out by `apply` with an injected runner. Node built-ins only: this runs outside the sandbox.
//
// Three triggers a day (the chosen minute, +6 h, +12 h): the run itself skips a day already done (src/daily.js isDue),
// so the later two are retries for a day whose first run could not finish (no network, every miner down).
import { createHash } from 'node:crypto';
import { join } from 'node:path';

/** @typedef {{ path: string, content: string, encoding?: 'utf8'|'utf16le' }} PlanFile */
/**
 * @typedef {{ cmd: string, args: string[], okCodes?: number[], input?: string, env?: Record<string, string> }} PlanCommand
 *   okCodes: exits that are fine (default [0]); env: variables the command needs on top of this process's
 */
/**
 * @typedef {{ kind: 'launchd'|'schtasks'|'systemd'|'cron', name: string, files: PlanFile[], install: PlanCommand[],
 *   startNow: PlanCommand[], uninstall: PlanCommand[], removeFiles: string[], cron?: { line: string, marker: string },
 *   held?: PlanCommand & { absent: number[], scope?: PlanCommand }, ready?: PlanCommand & { off: string } }} Plan
 *   held: the scheduler's own question "do you hold this job, running?": exit 0 yes, an exit in `absent` no, anything
 *   else unknown (reviews of 6be8437 and 96f7c8f: the files on disk do not say what the scheduler has loaded); scope:
 *   asked when the answer is "no": failing, it means the scheduler could not look here at all, so "unknown" (launchd's
 *   gui domain does not exist over SSH with nobody logged in at the screen); ready: a job held but switched off (a timer
 *   disabled by hand, a disabled Windows task) prints a line matching `off` (push-gate review of a4bea37)
 */

/**
 * A suffix that keeps a test's or a proof's job apart from the human's own: empty for the default data root.
 * @param {string} dataRoot @param {string} defaultRoot
 */
export const jobSuffix = (dataRoot, defaultRoot) => (dataRoot === defaultRoot ? '' : createHash('sha256').update(dataRoot).digest('hex').slice(0, 8));

/** The three times a day the scheduler starts `tryflop daily`. @param {number} hour @param {number} minute */
export const triggerTimes = (hour, minute) => [0, 6, 12].map((add) => ({ hour: (hour + add) % 24, minute }));

/** @param {string} text */
const xml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A word for systemd's ExecStart (double-quoted; `\\`, `"` and `%` escaped). @param {string} text */
const systemdWord = (text) => `"${String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;

/** A word for sh (single-quoted). @param {string} text */
const shWord = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`;

/**
 * @param {{ platform: string, uid?: number, home: string, nodePath: string, binPath: string, network: string,
 *   hour: number, minute: number, suffix: string, env: Record<string, string>, logDir: string, systemd?: boolean, today?: string,
 *   runtimeDir?: string }} o
 *   env: FLOP_MCP_* variables to pass (only when not the defaults); logDir: where the job's own output (and the Windows
 *   task file) goes — a folder the sandbox can NOT write (roots.js logsRoot), since the scheduler writes there unsandboxed;
 *   systemd: Linux has systemd --user (else cron); today: YYYY-MM-DD, the Windows triggers' first day; runtimeDir: the
 *   user's runtime folder (XDG_RUNTIME_DIR, /run/user/<uid>), where `systemctl --user` finds the user's manager: a
 *   shell reached over SSH or su often lacks the variable, and systemctl then cannot connect at all
 * @returns {Plan}
 */
export function schedulerPlan(o) {
  // A newline breaks every one of these formats (a cron line, a unit file, a plist string is fine but cron is not), and
  // Windows expands %VAR% inside a task's command: refuse such paths instead of scheduling something else (review, 27 Nov).
  for (const value of [o.nodePath, o.binPath, o.logDir, ...Object.values(o.env)]) {
    if (/[\r\n\0]/.test(value)) throw new Error('a path for the scheduler holds a line break');
    if (o.platform === 'win32' && value.includes('%')) throw new Error('a path for the Windows scheduler holds a "%"');
  }
  const args = [o.binPath, 'daily', '--network', o.network];
  const times = triggerTimes(o.hour, o.minute);
  if (o.platform === 'darwin') {
    const label = `com.tryflop.daily${o.suffix ? `.${o.suffix}` : ''}`;
    const path = join(o.home, 'Library', 'LaunchAgents', `${label}.plist`);
    const envXml = Object.keys(o.env).length
      ? `  <key>EnvironmentVariables</key>\n  <dict>\n${Object.entries(o.env).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`).join('\n')}\n  </dict>\n`
      : '';
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${[o.nodePath, ...args].map((a) => `    <string>${xml(a)}</string>`).join('\n')}
  </array>
  <key>StartCalendarInterval</key>
  <array>
${times.map((t) => `    <dict><key>Hour</key><integer>${t.hour}</integer><key>Minute</key><integer>${t.minute}</integer></dict>`).join('\n')}
  </array>
${envXml}  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xml(join(o.logDir, 'scheduler.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(join(o.logDir, 'scheduler.log'))}</string>
</dict>
</plist>
`;
    const domain = `gui/${o.uid}`;
    return {
      kind: 'launchd', name: label, files: [{ path, content }],
      install: [{ cmd: '/bin/launchctl', args: ['bootout', `${domain}/${label}`], okCodes: [0, 3, 5, 36, 113] }, { cmd: '/bin/launchctl', args: ['bootstrap', domain, path] }],
      startNow: [{ cmd: '/bin/launchctl', args: ['kickstart', `${domain}/${label}`] }],
      // bootout: 0 stopped, 3 / 113 not loaded, 36 stopping now (measured 28 Nov 2026: a missing job answers 3); anything
      // else is checked with `print`, which answers 113 for a job launchd does not hold.
      uninstall: [{ cmd: '/bin/launchctl', args: ['bootout', `${domain}/${label}`], okCodes: [0, 3, 36, 113] }],
      held: { cmd: '/bin/launchctl', args: ['print', `${domain}/${label}`], absent: [113], scope: { cmd: '/bin/launchctl', args: ['print', domain] } },
      removeFiles: [path],
    };
  }
  if (o.platform === 'win32') {
    const name = `TryFlop\\Daily${o.suffix ? ` ${o.suffix}` : ''}`;
    // One file per job: testnet's and devnet's tasks never share (or delete) each other's (push-gate review of 34fa6ee).
    const path = join(o.logDir, `tryflop-task${o.suffix ? `-${o.suffix}` : ''}.xml`);
    const day = o.today ?? '2026-11-27';
    const triggers = times.map((t) => `    <CalendarTrigger>
      <StartBoundary>${day}T${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}:00</StartBoundary>
      <Enabled>true</Enabled>
      <ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>
    </CalendarTrigger>`).join('\n');
    const content = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Try Flop: the agent's daily run (claims Flop's free test FLOP, pays a miner for an answer).</Description></RegistrationInfo>
  <Triggers>
${triggers}
  </Triggers>
  <Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT3H</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec><Command>${xml(o.nodePath)}</Command><Arguments>${xml(args.map((a) => `"${a}"`).join(' '))}</Arguments></Exec>
  </Actions>
</Task>
`;
    return {
      kind: 'schtasks', name, files: [{ path, content: `\uFEFF${content}`, encoding: 'utf16le' }],
      install: [{ cmd: 'schtasks.exe', args: ['/Create', '/TN', name, '/XML', path, '/F'] }],
      startNow: [{ cmd: 'schtasks.exe', args: ['/Run', '/TN', name] }],
      // /Delete answers 1 both for "no such task" and "access denied": /Query says which (1: no such task). A /Query
      // refused too would read as gone; that needs a task this user may neither delete nor read, which this user's own
      // /Create never makes (not run on Windows yet).
      uninstall: [{ cmd: 'schtasks.exe', args: ['/Delete', '/TN', name, '/F'] }],
      held: { cmd: 'schtasks.exe', args: ['/Query', '/TN', name], absent: [1] },
      // A task disabled by hand still answers /Query; its XML says <Enabled>false</Enabled> under <Settings> (element
      // names are not translated; not run on Windows yet).
      ready: { cmd: 'schtasks.exe', args: ['/Query', '/TN', name, '/XML'], off: '<Settings>[\\s\\S]*<Enabled>false</Enabled>[\\s\\S]*</Settings>' },
      removeFiles: [path],
    };
  }
  const unit = `tryflop-daily${o.suffix ? `-${o.suffix}` : ''}`;
  const bus = o.runtimeDir ? { env: { XDG_RUNTIME_DIR: o.runtimeDir } } : {};
  if (o.systemd !== false) {
    const dir = join(o.home, '.config', 'systemd', 'user');
    const service = `[Unit]
Description=Try Flop daily run

[Service]
Type=oneshot
ExecStart=${[o.nodePath, ...args].map(systemdWord).join(' ')}
${Object.entries(o.env).map(([k, v]) => `Environment=${systemdWord(`${k}=${v}`)}`).join('\n')}
`;
    const timer = `[Unit]
Description=Try Flop daily run

[Timer]
${times.map((t) => `OnCalendar=*-*-* ${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}:00`).join('\n')}
Persistent=true

[Install]
WantedBy=timers.target
`;
    return {
      kind: 'systemd', name: unit,
      files: [{ path: join(dir, `${unit}.service`), content: service }, { path: join(dir, `${unit}.timer`), content: timer }],
      install: [{ cmd: 'systemctl', args: ['--user', 'daemon-reload'], ...bus }, { cmd: 'systemctl', args: ['--user', 'enable', '--now', `${unit}.timer`], ...bus }],
      startNow: [{ cmd: 'systemctl', args: ['--user', 'start', '--no-block', `${unit}.service`], ...bus }],
      // stop first: it works on the loaded timer even when its file was deleted by hand (disable then answers 1 on
      // systemd 252+, and `disable --now` never reaches its stop). 5: not loaded. is-active asks the user's manager
      // itself: 0 active, 3 inactive, 4 no such unit; 1 (no bus) is unknown (push-gate review of 96f7c8f).
      uninstall: [{ cmd: 'systemctl', args: ['--user', 'stop', `${unit}.timer`], okCodes: [0, 5], ...bus }, { cmd: 'systemctl', args: ['--user', 'disable', `${unit}.timer`], okCodes: [0, 5], ...bus }],
      held: { cmd: 'systemctl', args: ['--user', 'is-active', '--quiet', `${unit}.timer`], absent: [3, 4], ...bus },
      // `disable` without --now leaves the timer running until the next reboot or logout, then nothing starts it.
      ready: { cmd: 'systemctl', args: ['--user', 'is-enabled', `${unit}.timer`], off: '^disabled$', ...bus },
      removeFiles: [join(dir, `${unit}.service`), join(dir, `${unit}.timer`)],
    };
  }
  // No systemd --user: cron, every hour at the chosen minute (cron has no catch-up; the run's own due check makes the
  // first hourly start after a missed time do that day's run).
  const marker = `# ${unit}`;
  // cron turns an unescaped % into a line break, even inside quotes.
  const cronWord = (/** @type {string} */ t) => shWord(t).replace(/%/g, '\\%');
  const envPrefix = Object.entries(o.env).map(([k, v]) => `${k}=${cronWord(v)} `).join('');
  // cron passes no desktop session, so notify-send could not reach it: name the user's session bus (review of 6be8437).
  const busPrefix = Number.isInteger(o.uid) ? `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${o.uid}/bus ` : '';
  const line = `${o.minute} * * * * ${busPrefix}${envPrefix}${[o.nodePath, ...args].map(cronWord).join(' ')} >> ${cronWord(join(o.logDir, 'scheduler.log'))} 2>&1 ${marker}`;
  return { kind: 'cron', name: unit, files: [], install: [], startNow: [], uninstall: [], removeFiles: [], cron: { line, marker } };
}

/**
 * A crontab's text with this job's line removed, and (when `line` is given) added once.
 * @param {string} current @param {string} marker @param {string} [line]
 */
export function editCrontab(current, marker, line) {
  const kept = String(current ?? '').split('\n').filter((l) => l.trim() !== '' && !l.endsWith(marker));
  return `${[...kept, ...(line ? [line] : [])].join('\n')}\n`;
}

/**
 * The command that shows one notification, per operating system (best effort: the status file is the record).
 * @param {string} platform @param {string} text @returns {{ cmd: string, args: string[], env?: Record<string, string> } | null}
 */
export function notifyCommand(platform, text) {
  const clean = String(text).replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 300);
  if (platform === 'darwin') {
    const quoted = clean.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return { cmd: '/usr/bin/osascript', args: ['-e', `display notification "${quoted}" with title "Try Flop"`] };
  }
  if (platform === 'win32') {
    const script = "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Information; $n.Visible = $true; $n.ShowBalloonTip(15000, 'Try Flop', $env:TRYFLOP_NOTE, 'Info'); Start-Sleep -Seconds 15; $n.Dispose()";
    return { cmd: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], env: { TRYFLOP_NOTE: clean } };
  }
  if (platform === 'linux') return { cmd: 'notify-send', args: ['Try Flop', clean] };
  return null;
}
