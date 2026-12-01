// The only times Try Flop speaks to the human on its own (SPEC.md "tryflop daily", NOTIFY): the human moments, each
// with its exact words, each notified once (or once a week for the backup reminder and the weekly line), and nothing
// daily. The daily run decides which moments are new (moments.json in the wallet folder); the outer process shows them.
// Node built-ins only.

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

/** The exact words of each moment (tests pin them). */
export const MOMENT_TEXT = Object.freeze({
  backup: 'Try Flop: save your wallet\'s 12 recovery words. Open a terminal window yourself and run: ~/.tryflop/bin/tryflop backup (your AI agent must not run it for you).',
  faucet_connection: 'Try Flop: Flop\'s free test FLOP limit for your internet connection is used up for today. Nothing to do: it tries again tomorrow.',
  verified_grant: 'Try Flop: Flop opened a bigger grant for verified humans. Nothing was done. Ask your AI agent about it before doing anything.',
  scoring_started: 'Try Flop: Flop says testnet scoring has started. Your daily run now spends each day\'s free FLOP on real questions. Nothing to do.',
  needs_you: 'Try Flop has not managed a daily run for 3 days. Ask your AI agent to run: ~/.tryflop/bin/tryflop status',
});

/** The same words on Windows (PowerShell expands ~, not %USERPROFILE%). @param {string} text @param {string} platform */
export const forPlatform = (text, platform) => (platform === 'win32' ? text.replaceAll('~/.tryflop/bin/tryflop', '~/.tryflop/bin/tryflop.cmd') : text);

/** @typedef {'backup'|'faucet_connection'|'verified_grant'|'scoring_started'|'needs_you'|'weekly'} MomentKind */
/** @typedef {{ kind: MomentKind, text: string }} Moment */
/** @typedef {Partial<Record<MomentKind, number>>} MomentsSeen  when each kind was last notified (ms) */

/**
 * The weekly line: one sentence about the last 7 days.
 * @param {{ answers: number, spentFlop: string, scoringOn: boolean }} week
 */
export const weeklyText = ({ answers, spentFlop, scoringOn }) => `Try Flop this week: ${answers} paid answer${answers === 1 ? '' : 's'}, ${spentFlop} test FLOP paid into channels, ${scoringOn ? 'scoring on' : 'scoring not started yet'}. Details: ~/TryFlop/status.md`;

/**
 * Which moments to notify now, given what happened and what was already notified.
 * @param {{ now: number, seen: MomentsSeen, backupShown: boolean, walletAgeMs: number, faucetConnectionRefused: boolean,
 *   verifiedGrantOpen: boolean, scoringOn: boolean, failedDays: number,
 *   week: { answers: number, spentFlop: string, scoringOn: boolean } | null }} facts
 *   walletAgeMs: how long the wallet has existed (the backup reminder waits a day, then repeats weekly until shown)
 * @returns {Moment[]}
 */
export function momentsToNotify({ now, seen, backupShown, walletAgeMs, faucetConnectionRefused, verifiedGrantOpen, scoringOn, failedDays, week }) {
  /** @type {Moment[]} */
  const out = [];
  const since = (/** @type {MomentKind} */ kind) => (seen[kind] === undefined ? Infinity : now - /** @type {number} */ (seen[kind]));
  if (!backupShown && walletAgeMs >= DAY_MS && since('backup') >= WEEK_MS) out.push({ kind: 'backup', text: MOMENT_TEXT.backup });
  if (faucetConnectionRefused && since('faucet_connection') >= DAY_MS - 3_600_000) out.push({ kind: 'faucet_connection', text: MOMENT_TEXT.faucet_connection });
  if (verifiedGrantOpen && seen.verified_grant === undefined) out.push({ kind: 'verified_grant', text: MOMENT_TEXT.verified_grant });
  if (scoringOn && seen.scoring_started === undefined) out.push({ kind: 'scoring_started', text: MOMENT_TEXT.scoring_started });
  if (failedDays >= 3 && since('needs_you') >= 3 * DAY_MS) out.push({ kind: 'needs_you', text: MOMENT_TEXT.needs_you });
  if (week && since('weekly') >= WEEK_MS) out.push({ kind: 'weekly', text: weeklyText(week) });
  return out;
}
