// Smoke: the real connector over stdio against live devnet, read-only (no money moves).
//   node e2e/stdio-smoke.mjs
// It makes a fresh data folder and a connector key for an owner that granted nothing, starts `serve`
// through the official MCP client (which sandboxes itself), and checks: 4 tools; flop_status says no
// spending limit exists yet and names the key; ask_flop is refused with nothing bought; stdout carried only
// MCP messages; how long the server takes to stop after the client closes. Imports no Flop code.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady, randomAsU8a } from '@polkadot/util-crypto';

const BIN = realpathSync(fileURLToPath(new URL('../bin/flop-mcp.mjs', import.meta.url)));
let failed = 0;
/** @param {string} name @param {boolean} ok @param {unknown} [detail] */
const check = (name, ok, detail) => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail === undefined ? '' : `: ${String(detail).slice(0, 300)}`}`);
};

await cryptoWaitReady();
const base = realpathSync(mkdtempSync(join(tmpdir(), 'flop-mcp-smoke-')));
/** @type {Record<string, string>} */
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)), FLOP_MCP_HOME: join(base, 'home'), FLOP_MCP_PAYERS: join(base, 'payers'), FLOP_MCP_SANDBOX: '' };
const owner = new Keyring({ type: 'sr25519', ss58Format: 42 }).addFromSeed(randomAsU8a(32)).address;
const init = spawnSync(process.execPath, [BIN, 'init', '--owner', owner, '--network', 'devnet'], { env, encoding: 'utf8', timeout: 60_000 });
check('init', init.status === 0, init.stderr.trim());
const keyAddress = JSON.parse(readFileSync(join(base, 'home', 'devnet', 'key.json'), 'utf8')).address;

const transport = new StdioClientTransport({ command: process.execPath, args: [BIN, 'serve', '--network', 'devnet'], env, stderr: 'pipe' });
/** @type {string[]} */
const serverLog = [];
transport.stderr?.on('data', (chunk) => { serverLog.push(String(chunk)); });
/** @type {string[]} */
const protocolErrors = [];
transport.onerror = (error) => { protocolErrors.push(error.message); };
const client = new Client({ name: 'flop-mcp-smoke', version: '1.0.0' });
const t0 = Date.now();
await client.connect(transport);
check('the server answered the MCP handshake', true, `${Date.now() - t0} ms`);

const { tools } = await client.listTools();
check('four tools', tools.map((t) => t.name).sort().join(',') === 'ask_flop,flop_result,flop_settle,flop_status', tools.map((t) => t.name).join(','));

/** @param {any} result */
const text = (result) => result.content.map((c) => c.text).join('\n');
const status = text(await client.callTool({ name: 'flop_status', arguments: {} }));
check('flop_status: no spending limit yet', status.includes('Spending limit: none yet'), status.split('\n').find((l) => l.startsWith('Spending')));
check('flop_status names the session key', status.includes(keyAddress));
check('flop_status runs in the sandbox', status.includes('sandbox: seatbelt'), status.split('\n')[0]);

const asked = await client.callTool({ name: 'ask_flop', arguments: { prompt: 'In one sentence, what does a blockchain validator do?' } });
check('ask_flop is refused with nothing bought', asked.isError === true && text(asked).includes('Nothing was bought'), text(asked));

const t1 = Date.now();
await client.close();
const closeMs = Date.now() - t1;
await new Promise((r) => setTimeout(r, 300));
const log = serverLog.join('');
check('the server stopped when the client closed', /stopped/.test(log), `${closeMs} ms from close() to exit; log: ${log.trim().split('\n').slice(-3).join(' | ')}`);
check('stdout carried only MCP messages', protocolErrors.length === 0, protocolErrors.join('; '));

// tryflop's route: the agent's own wallet (no session key). A fresh wallet holds nothing, so ask_flop buys nothing.
const TRYFLOP = realpathSync(fileURLToPath(new URL('../bin/tryflop.mjs', import.meta.url)));
const made = spawnSync(process.execPath, [TRYFLOP, 'wallet-init', '--network', 'devnet'], { env, encoding: 'utf8', timeout: 60_000 });
const wallet = JSON.parse(made.stdout.trim().split('\n').pop() || '{}').address;
check('tryflop wallet-init made a wallet and printed only its address', made.status === 0 && /^5/.test(String(wallet)) && !/words/.test(made.stdout), made.stderr.trim());
const own = new StdioClientTransport({ command: process.execPath, args: [TRYFLOP, 'serve', '--network', 'devnet'], env, stderr: 'pipe' });
const ownErrors = [];
own.onerror = (error) => { ownErrors.push(error.message); };
const ownClient = new Client({ name: 'tryflop-smoke', version: '1.0.0' });
await ownClient.connect(own);
const ownTools = (await ownClient.listTools()).tools.map((t) => t.name).sort().join(',');
check('tryflop serve: the same four tools', ownTools === 'ask_flop,flop_result,flop_settle,flop_status', ownTools);
const ownStatus = text(await ownClient.callTool({ name: 'flop_status', arguments: {} }));
check('tryflop flop_status: its own wallet, no session', ownStatus.includes(`Wallet (this agent's own, the only one it pays from): ${wallet}`) && !ownStatus.includes('Spending limit'), ownStatus.split('\n')[1]);
const ownAsk = await ownClient.callTool({ name: 'ask_flop', arguments: { prompt: 'In one sentence, what does a blockchain validator do?' } });
check('tryflop ask_flop with an empty wallet: refused, nothing bought', ownAsk.isError === true && text(ownAsk).includes('Nothing was bought'), text(ownAsk));
await ownClient.close();
check('tryflop serve: stdout carried only MCP messages', ownErrors.length === 0, ownErrors.join('; '));
console.log(failed ? `${failed} check(s) failed` : 'stdio smoke passed');
process.exit(failed ? 1 : 0);
