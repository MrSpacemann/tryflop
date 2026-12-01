// `flop-mcp status` and `flop-mcp serve` before anything is set up: plain advice, nothing on stdout
// (stdout belongs to the MCP protocol when serving).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = realpathSync(fileURLToPath(new URL('../bin/flop-mcp.mjs', import.meta.url)));
/** @param {string[]} args */
function run(args) {
  const base = mkdtempSync(join(tmpdir(), 'flop-mcp-cli-'));
  const result = spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8', timeout: 60_000, input: '',
    env: { ...process.env, FLOP_MCP_HOME: join(base, 'home'), FLOP_MCP_PAYERS: join(base, 'payers'), FLOP_MCP_SANDBOX: '' },
  });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

test('status before init says to run init and exits 1', { skip: process.platform !== 'darwin' && 'macOS only' }, () => {
  const { code, out, err } = run(['status', '--network', 'devnet']);
  assert.equal(code, 1);
  assert.match(err, /flop-mcp init --owner/);
  assert.equal(out, '');
});

test('serve before init exits 1 with the same advice on stderr and writes nothing to stdout', { skip: process.platform !== 'darwin' && 'macOS only' }, () => {
  const { code, out, err } = run(['serve', '--network', 'devnet']);
  assert.equal(code, 1);
  assert.match(err, /flop-mcp init --owner/);
  assert.equal(out, '', 'stdout carries only MCP messages');
});

test('an unknown command prints the usage and exits 2', { skip: process.platform !== 'darwin' && 'macOS only' }, () => {
  const { code, err } = run(['fly']);
  assert.equal(code, 2);
  assert.match(err, /usage: flop-mcp/);
});
