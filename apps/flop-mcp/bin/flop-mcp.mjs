#!/usr/bin/env node
// flop-mcp: the Flop connector for Claude. Every command runs inside the sandbox (src/sandbox.js), so
// this file statically loads nothing but the sandbox: everything else is imported after
// ensureSandboxed() has re-executed the command inside it.
import { ensureSandboxed } from '../src/sandbox.js';

const argv = process.argv.slice(2);
try {
  ensureSandboxed(argv);
} catch (error) {
  process.stderr.write(`flop-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}

try {
  const { main } = await import('../src/cli.js');
  process.exitCode = await main(argv);
} catch (error) {
  // The message only: a stack could quote values the code was handling.
  process.stderr.write(`flop-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
