// Where the connector keeps its data. Node built-ins only: src/sandbox.js and the tryflop outer commands load this
// before any sandbox exists, so nothing third-party may run here.
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** The connector's data root: FLOP_MCP_HOME, or ~/.flop-mcp. @param {NodeJS.ProcessEnv} [env] */
export const homeRoot = (env = process.env) => resolve(env.FLOP_MCP_HOME || join(homedir(), '.flop-mcp'));

/**
 * The SDK's payer-lock root: FLOP_MCP_PAYERS, or ~/.flop/payers (the SDK's defaultPayersRoot()). One lock
 * per (genesis, payer) on this computer, shared with any other Flop tool paying from the same wallet.
 * @param {NodeJS.ProcessEnv} [env]
 */
export const payersRoot = (env = process.env) => resolve(env.FLOP_MCP_PAYERS || join(homedir(), '.flop', 'payers'));

/**
 * The human's own Try Flop folder (status.md, the saved answers): FLOP_MCP_HUMAN_DIR, or ~/TryFlop. The daily run
 * writes here, so the sandbox lets it.
 * @param {NodeJS.ProcessEnv} [env]
 */
export const humanRoot = (env = process.env) => resolve(env.FLOP_MCP_HUMAN_DIR || join(homedir(), 'TryFlop'));

/**
 * Where `tryflop setup` keeps the copy of the code the scheduler and Claude Code start: FLOP_MCP_APP_ROOT, or
 * ~/.tryflop/app. Never inside a folder the sandbox may write: sandboxed code that could rewrite the code started
 * next time (outside the sandbox: the scheduler's outer process) would escape it.
 * @param {NodeJS.ProcessEnv} [env]
 */
export const appRoot = (env = process.env) => resolve(env.FLOP_MCP_APP_ROOT || join(homedir(), '.tryflop', 'app'));

/**
 * Where the scheduler's own output and the Windows task file go: ~/.tryflop/logs (beside the code copy). Never a folder
 * the sandbox may write: the scheduler runs OUTSIDE it and appends to this file, so sandboxed code that could swap the
 * file for a link would make it write anywhere (security review, 27 Nov 2026).
 * @param {NodeJS.ProcessEnv} [env]
 */
export const logsRoot = (env = process.env) => join(appRoot(env), '..', 'logs');

/** The launcher setup writes (~/.tryflop/bin/tryflop, or tryflop.cmd on Windows): this Node and the copied code. @param {NodeJS.ProcessEnv} [env] */
export const launcherDir = (env = process.env) => join(appRoot(env), '..', 'bin');

/**
 * The command a human or an agent types for tryflop after setup, as printed (the launcher; `~` for the home folder).
 * @param {string} platform
 */
// Forward slashes on Windows too: Claude Code runs commands there in Git Bash, which reads `~\.tryflop\bin` as
// `~.tryflopbin`; PowerShell and cmd accept `/` as well (review of 4ac7d10).
export const launcherCommand = (platform) => (platform === 'win32' ? '~/.tryflop/bin/tryflop.cmd' : '~/.tryflop/bin/tryflop');
