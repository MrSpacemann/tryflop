#!/usr/bin/env node
// tryflop: Try Flop for AI agents (SPEC.md "tryflop"). An independent tool, not made by Flop Labs.
// Two kinds of command. OUTER ones (setup, daily, uninstall, help) manage the operating system and load only Node's
// built-ins and this package's own built-in-only modules. INNER ones (everything that touches the wallet or Flop's
// chain) first re-execute themselves inside macOS's sandbox (natively on Windows and Linux) and only then load
// third-party code. This file statically loads nothing but the sandbox and the words gate.
import { ensureSandboxed } from '../src/sandbox.js';
import { wordsGate } from '../src/gate.js';

const argv = process.argv.slice(2);
const command = argv[0];
const OUTER = new Set(['setup', 'daily', 'uninstall', 'help', '--help', '-h', 'version', '--version']);

try {
  if (command === undefined || OUTER.has(command)) {
    const { mainOuter } = await import('../src/outer.js');
    process.exitCode = await mainOuter(argv);
  } else {
    // The recovery words pass only between a person and their own terminal: checked here, before the sandbox filters
    // the environment (an AI agent's tool marks it), and again inside.
    if (command === 'backup' || command === 'restore') {
      const refusal = wordsGate({ stdinTTY: Boolean(process.stdin.isTTY), stdoutTTY: Boolean(process.stdout.isTTY), env: process.env });
      if (refusal) {
        process.stderr.write(`tryflop: ${refusal}\n`);
        process.exit(2);
      }
    }
    ensureSandboxed(argv, { allowUnsandboxed: true, human: command === 'daily-run' });
    const { mainInner } = await import('../src/tryflop.js');
    process.exitCode = await mainInner(argv);
  }
} catch (error) {
  // The message only: a stack could quote values the code was handling.
  process.stderr.write(`tryflop: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
