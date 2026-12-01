// tryflop's settings (<wallet folder>/settings.json, 0600): the daily brief's topic, the daily run's time, whether the
// scheduler is installed, and when the human last looked at the backup. Written by setup (outside the sandbox) and read
// by every command. Node built-ins only.
import { readFileSync } from 'node:fs';
import { ensurePrivateDir, writePrivateFile } from './files.js';
import { cleanTopic, DEFAULT_TOPIC } from './questions.js';

/**
 * @typedef {{ version: 1, topic: string, hour: number, minute: number, daily: 'on'|'off', scheduler?: string,
 *   backupShownAt?: number, createdAt: string }} AgentSettings
 *   daily: 'on' once setup installed the scheduler (the human said yes); scheduler: which one (launchd, schtasks,
 *   systemd, cron)
 */

/** @param {unknown} n @param {number} max */
const intIn = (n, max) => Number.isInteger(n) && /** @type {number} */ (n) >= 0 && /** @type {number} */ (n) <= max;

/**
 * The settings, or null when there are none yet. A damaged file reads as null too: setup writes a fresh one, and a
 * daily run without settings uses the defaults (nothing about money lives here).
 * @param {string} file @returns {AgentSettings | null}
 */
export function readAgentSettings(file) {
  let json;
  try {
    json = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  return settingsFrom(json);
}

/** Settings from parsed JSON, every field checked; null when they are not settings. @param {any} json @returns {AgentSettings | null} */
export function settingsFrom(json) {
  if (!json || typeof json !== 'object' || json.version !== 1 || !intIn(json.hour, 23) || !intIn(json.minute, 59)) return null;
  return {
    version: 1, topic: cleanTopic(json.topic), hour: json.hour, minute: json.minute, daily: json.daily === 'on' ? 'on' : 'off',
    ...(typeof json.scheduler === 'string' ? { scheduler: json.scheduler.slice(0, 20) } : {}),
    ...(Number.isSafeInteger(json.backupShownAt) ? { backupShownAt: json.backupShownAt } : {}),
    createdAt: typeof json.createdAt === 'string' ? json.createdAt.slice(0, 40) : new Date(0).toISOString(),
  };
}

/**
 * Written only by the SANDBOXED process (setup's outer side hands them over: `settings-set`). The data folder is
 * writable from inside the sandbox, so an unsandboxed write there could be sent elsewhere by a folder swapped for a
 * link between any check and the write (security reviews, 27 Nov); inside the sandbox a link can only lead inside it.
 * @param {string} dir @param {string} file @param {AgentSettings} settings
 */
export function writeAgentSettings(dir, file, settings) {
  ensurePrivateDir(dir);
  writePrivateFile(file, `${JSON.stringify(settings, null, 2)}\n`);
}

/**
 * New settings: the topic given (or the default) and a random minute of the day for the daily run, so that every
 * Try Flop on the network does not ask Flop's faucet and miners at the same moment.
 * @param {{ topic?: string, random?: () => number, now?: () => number }} [o] @returns {AgentSettings}
 */
export function newAgentSettings({ topic = DEFAULT_TOPIC, random = Math.random, now = Date.now } = {}) {
  const minuteOfDay = Math.floor(random() * 24 * 60) % (24 * 60);
  return { version: 1, topic: cleanTopic(topic), hour: Math.floor(minuteOfDay / 60), minute: minuteOfDay % 60, daily: 'off', createdAt: new Date(now()).toISOString() };
}

/**
 * Whether Flop's testnet faucet page says its verified-human grant is open. Read 27 Nov 2026: "Verified human
 * Unavailable on Testnet". True only when the page names the verified-human grant and no longer says it is
 * unavailable; a page that does not mention it at all (moved, down, another layout) is NOT taken as open.
 * @param {string} html @returns {boolean}
 */
export function verifiedGrantOpen(html) {
  const text = String(html ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  const at = text.search(/verified human/i);
  if (at < 0) return false;
  return !/unavailable|not available|coming soon|disabled/i.test(text.slice(at, at + 60));
}
