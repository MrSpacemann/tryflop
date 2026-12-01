// What the human reads (SPEC.md "tryflop daily", RECORD): ~/TryFlop/status.md, rewritten after every daily run, the
// answers of each day in ~/TryFlop/answers/<day>.md, and the one status line `tryflop status` starts with. Plain
// English, no amounts promised, honest about scoring. Node built-ins only.
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { writePrivateFile } from './files.js';
import { formatFlop } from './shared/units.js';

/** "2026-11-27 18:45 UTC". @param {number} ms */
export const utcTime = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** @param {string} address */
const short = (address) => (address.length > 14 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address);

const SCORING_WORDS = /** @type {Record<string, string>} */ ({
  'not-started': 'not started', announced: 'announced, not started yet', on: 'on', unknown: 'not known (treated as not started)',
});

/**
 * The one line `tryflop status` and status.md start with.
 * @param {{ daily: 'on'|'off', lastPaidAnswer?: { at: number, settled: string }, scoringState?: string, address: string,
 *   balancePlanck?: bigint }} s
 */
export function statusLine({ daily, lastPaidAnswer, scoringState, address, balancePlanck }) {
  const last = lastPaidAnswer ? `${utcTime(lastPaidAnswer.at)} (${lastPaidAnswer.settled === 'settled' ? 'settled' : lastPaidAnswer.settled === 'unknown' ? 'settling' : lastPaidAnswer.settled})` : 'none yet';
  const wallet = `${short(address)}${balancePlanck !== undefined ? ` (${formatFlop(balancePlanck)} test FLOP)` : ''}`;
  return `Daily run: ${daily} · Last paid answer: ${last} · Scoring: ${SCORING_WORDS[scoringState ?? 'unknown'] ?? 'not known'} · Wallet: ${wallet}`;
}

/**
 * status.md, written atomically.
 * @param {string} file @param {{ now: number, line: string, address: string, network: string, result: string, why: string,
 *   claim: string, nextRun: string, humanDir: string }} s
 */
export function writeStatusFile(file, s) {
  writePrivateFile(file, [
    '# Try Flop',
    '',
    s.line,
    '',
    `- Updated: ${utcTime(s.now)}`,
    `- Last run: ${s.result}`,
    `- Scoring: ${s.why}`,
    `- Flop's free test FLOP: ${s.claim}`,
    `- Next run: ${s.nextRun}`,
    `- Wallet on Flop ${s.network}: ${s.address} (this agent's own; test FLOP has no value)`,
    `- Answers: ${join(s.humanDir, humanFiles(s.network).answers)}`,
    '',
    'Try Flop is an independent tool, not made by Flop Labs. Flop says compute purchased in settled sessions is what its airdrop counts; scoring has been on since 30 November 2026 (block 448,897), and Flop decides who qualifies and how much.',
    '',
    'Commands: `tryflop status` (where things stand), `tryflop backup` (your 12 recovery words: run it yourself, never through an AI agent), `tryflop uninstall` (stop the daily run).',
    '',
  ].join('\n'));
}

/** The human's files for a network: testnet's are the plain names, devnet's carry its name (review of ef43de4). @param {string} network */
export const humanFiles = (network) => (network === 'testnet' ? { status: 'status.md', answers: 'answers' } : { status: `status-${network}.md`, answers: `answers-${network}` });

/**
 * Append one answered question to the day's answers file (~/TryFlop/answers/<day>.md). The answer is a third party's
 * text: it is quoted, never run.
 * @param {string} humanDir @param {string} day @param {{ at: number, question: string, answer: string, miner: string, channel: string }} a
 * @param {string} [network]
 */
export function appendAnswer(humanDir, day, a, network = 'testnet') {
  const dir = join(humanDir, humanFiles(network).answers);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const quoted = String(a.answer).split('\n').map((line) => `> ${line}`).join('\n');
  appendFileSync(join(dir, `${day}.md`), `## ${a.question}\n\n${quoted}\n\n_${utcTime(a.at)} · miner ${a.miner} · channel ${a.channel} · an answer from a third-party Flop miner_\n\n`, { mode: 0o600 });
}
