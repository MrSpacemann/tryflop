// Live proof: Claude Code calls the connector's tool, a Flop miner is paid from a
// throwaway wallet through the connector's capped key, and the channel is judged from the chain.
//   node e2e/live-proof.mjs [--network devnet|testnet]            the paid run (needs a ready allowlisted miner)
//   node e2e/live-proof.mjs [--network devnet|testnet] --no-miner the proof up to the purchase, when no miner is ready
// On testnet the throwaway owner starts empty: the connector claims its own FLOP (`flop-mcp claim`) and sends the
// owner what it does not keep for fees, before the owner grants the limit (live-owner.mjs). Flop's testnet faucet gives
// one grant per internet address per 24 h, so check this computer has not claimed in the last day before a run.
// Outside the sandbox (it starts other programs), so it imports no Flop code: live-owner.mjs does the
// wallet side inside the sandbox; agent-app/e2e/verify-channel.mjs (plain @polkadot/api) is the judge.
// Everything it writes goes to e2e/out/ (never committed).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const BIN = join(APP, 'bin/flop-mcp.mjs');
const OUT = join(APP, 'e2e/out');
const AGENT = join(APP, '../agent-app');
const noMiner = process.argv.includes('--no-miner');
const networkArg = process.argv.indexOf('--network');
const network = networkArg > 0 ? process.argv[networkArg + 1] : 'devnet';
if (network !== 'devnet' && network !== 'testnet') {
  process.stderr.write('usage: node e2e/live-proof.mjs [--network devnet|testnet] [--no-miner]\n');
  process.exit(2);
}
mkdirSync(OUT, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const base = realpathSync(mkdtempSync(join(tmpdir(), 'flop-mcp-live-')));
const env = { ...process.env, FLOP_MCP_HOME: join(base, 'home'), FLOP_MCP_PAYERS: join(base, 'payers'), FLOP_MCP_SANDBOX: '' };
const log = (line) => process.stderr.write(`[live-proof] ${new Date().toISOString()} ${line}\n`);
/** @param {string} text */
const ownerLine = (text) => JSON.parse(text.split('\n').find((l) => l.startsWith('[live-owner] ')).slice(13));

// 1. Miners.
const check = spawnSync(process.execPath, [join(APP, 'e2e/live-owner.mjs'), '--network', network, '--check-miners'], { env, encoding: 'utf8', timeout: 120_000 });
const { miners } = ownerLine(check.stdout);
log(`miners: ${JSON.stringify(miners)}`);
if (!noMiner && !miners.some((m) => m.ready)) {
  log('no allowlisted miner is ready: run with --no-miner for the proof up to the purchase');
  process.exit(2);
}

// 2. The owner's side: throwaway wallet, faucet (devnet) or the connector's own claim (testnet), spending limit, fee money.
// Testnet's claim alone can wait 3 x 20 minutes for a queued grant.
const owner = spawnSync(process.execPath, [join(APP, 'e2e/live-owner.mjs'), '--network', network], { env, encoding: 'utf8', timeout: (network === 'testnet' ? 90 : 45) * 60_000 });
process.stderr.write(owner.stderr);
const setup = ownerLine(owner.stdout);
writeFileSync(join(OUT, `owner-${stamp}.json`), JSON.stringify(setup, null, 2));
if (!setup.ready) {
  log(`the owner side stopped: ${setup.why}`);
  process.exit(3);
}
log(`owner ${setup.owner}, connector key ${setup.key}`);

// 3. Claude Code, with only this connector, allowed to call its tools.
const mcpConfig = join(OUT, `mcp-${stamp}.json`);
writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { flop: { command: process.execPath, args: [BIN, 'serve', '--network', network], env: { FLOP_MCP_HOME: env.FLOP_MCP_HOME, FLOP_MCP_PAYERS: env.FLOP_MCP_PAYERS } } } }, null, 2));
const prompt = noMiner
  ? 'Use the ask_flop tool from the flop server to ask: "In one sentence, what does a blockchain validator do?" Then report exactly what the tool returned, word for word.'
  : 'Use the ask_flop tool from the flop server to ask: "In one sentence, what does a blockchain validator do?" Then call the flop_settle tool and wait for it to finish. Finally reply with the answer, the channel id and what flop_settle returned.';
const claudeStarted = Date.now();
log('running Claude Code with the connector, up to 40 minutes (a settle alone can take 10; nothing is printed until it exits)');
const claude = spawnSync('claude', ['-p', prompt, '--mcp-config', mcpConfig, '--strict-mcp-config', '--allowedTools', 'mcp__flop__ask_flop,mcp__flop__flop_settle,mcp__flop__flop_status', '--output-format', 'stream-json', '--verbose'], {
  // A settle alone takes minutes (the miner answers the close after its own on-chain settle), and a devnet
  // read timeout costs 60 s per retry: 25 minutes killed a settle that was still running on 24 Nov 09:54 UTC.
  env: process.env, encoding: 'utf8', timeout: 40 * 60_000, maxBuffer: 64 * 1024 * 1024,
});
const claudeEnded = Date.now();
if (/** @type {any} */ (claude.error)?.code === 'ETIMEDOUT') log('Claude Code hit the 40-minute cap and was killed: a settle still running was cut, and the channel is left to its window');
writeFileSync(join(OUT, `claude-${stamp}.jsonl`), claude.stdout ?? '');
const events = (claude.stdout ?? '').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
/** Every tool_use and tool_result in the stream. */
const toolUses = events.flatMap((e) => (e.message?.content ?? []).filter((c) => c.type === 'tool_use').map((c) => ({ id: c.id, name: c.name })));
const toolResults = events.flatMap((e) => (e.message?.content ?? []).filter((c) => c.type === 'tool_result').map((c) => ({
  id: c.tool_use_id, isError: Boolean(c.is_error), text: (Array.isArray(c.content) ? c.content.map((x) => x.text ?? '').join('\n') : String(c.content ?? '')),
})));
// Claude Code may ask several times (a devnet read timeout asks for a retry). The proof is the ask that
// ANSWERED, i.e. the one whose text carries a channel: taking the first ask made a run with an early failure
// record "not run" although a later one paid (review of 1e58f7a, 24 Nov).
const askIds = new Set(toolUses.filter((t) => t.name === 'mcp__flop__ask_flop').map((t) => t.id));
const askResults = toolResults.filter((r) => askIds.has(r.id));
const answeredAsk = askResults.find((r) => !r.isError && /Channel: (0x[0-9a-f]{64})/.test(r.text));
const askResult = answeredAsk ?? askResults[0];
// Only real failures: a later identical ask can legitimately be served from the stored answer (a repeat).
const askFailures = askResults.filter((r) => r !== answeredAsk && r.isError).map((r) => r.text.slice(0, 200));
log(`claude exited ${claude.status} after ${((claudeEnded - claudeStarted) / 1000).toFixed(0)} s; tools used: ${toolUses.map((t) => t.name).join(', ') || 'none'}`);
log(`ask_flop: ${askResults.length} call(s), ${askResults.filter((r) => r.isError).length} refused/failed; the answered one: ${answeredAsk?.text?.slice(0, 600) ?? '(none)'}`);
const channel = answeredAsk?.text?.match(/Channel: (0x[0-9a-f]{64})/)?.[1];
const settleUse = toolUses.find((t) => t.name === 'mcp__flop__flop_settle');
const settleResult = toolResults.find((r) => r.id === settleUse?.id);
if (settleResult) log(`flop_settle result: ${settleResult.text.slice(0, 300)}`);

// 4. The server's own log: when it stopped after Claude Code closed it (shutdown timing).
const serverLog = join(env.FLOP_MCP_HOME, network, 'server.log');
const serverLines = existsSync(serverLog) ? readFileSync(serverLog, 'utf8').trim().split('\n') : [];
log(`server log (last 6): ${serverLines.slice(-6).join(' | ')}`);

// 5. Judge from the chain.
let verdict = 'not run';
/** The saved verifier output, set only once it was actually written. @type {string|undefined} */
let verifyOutput;
if (channel) {
  if (!existsSync(join(AGENT, 'node_modules/@polkadot/api'))) {
    log('agent-app has no node_modules: run `cd apps/agent-app && npm ci --ignore-scripts` and then verify-channel by hand');
  } else {
    const verify = spawnSync(process.execPath, [join(AGENT, 'e2e/verify-channel.mjs'), network, channel, setup.owner], { cwd: AGENT, encoding: 'utf8', timeout: 300_000 });
    // Kept: the judge's own output is the evidence for every money claim about this channel, so it names
    // the channel and owner it judged, not only the verdict.
    writeFileSync(join(OUT, `verify-${stamp}.txt`), `# verify-channel.mjs ${network} ${channel} ${setup.owner}\n${verify.stdout ?? ''}${verify.stderr ?? ''}`);
    verifyOutput = join(OUT, `verify-${stamp}.txt`);
    process.stderr.write(verify.stdout);
    verdict = verify.status === 0 ? 'all checks passed' : `failed (exit ${verify.status})`;
  }
}
const summary = {
  network, noMiner, owner: setup.owner, key: setup.key, claims: setup.claims?.map((c) => ({ run: c.run, code: c.code, claim: c.claim, forward: c.forward })), claudeExit: claude.status, claudeSeconds: Math.round((claudeEnded - claudeStarted) / 1000),
  tools: toolUses.map((t) => t.name), asks: askResults.length, askFailures, askIsError: askResult?.isError, askText: askResult?.text?.slice(0, 1500), channel,
  claudeTimedOut: /** @type {any} */ (claude.error)?.code === 'ETIMEDOUT', settle: settleResult?.text?.slice(0, 500),
  verifyChannel: verdict, verifyOutput, serverLog: serverLines.slice(-12), out: OUT, stamp,
};
writeFileSync(join(OUT, `live-proof-${stamp}.json`), JSON.stringify(summary, null, 2));
process.stdout.write(`[live-proof] ${JSON.stringify(summary)}\n`);
// The no-miner proof passes only if EVERY ask says nothing was bought and none mentions a bought channel:
// reading only one result let a run that spent escrow exit 0 (review, 24 Nov).
const nothingBought = askResults.length > 0 && askResults.every((r) => /Nothing was bought/.test(r.text) && !/bought a channel/i.test(r.text));
process.exit(noMiner ? (nothingBought ? 0 : 1) : (verdict === 'all checks passed' ? 0 : 1));
