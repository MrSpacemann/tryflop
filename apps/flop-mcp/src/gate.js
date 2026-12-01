// The gate in front of the 12 recovery words (SPEC.md "tryflop backup / restore"): they only ever pass between a person
// and their own terminal, never through an AI agent's command tool (its output lands in the agent's context and its
// transcript). bin/tryflop.mjs checks this BEFORE the sandbox (inside it, the environment is filtered and the agent
// markers are gone) and the command checks it again inside. Node built-ins only.

/** Environment markers AI agents' command tools set (best effort; the terminal check is the main gate). */
export const AGENT_MARKERS = Object.freeze(['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'CURSOR_AGENT', 'GEMINI_CLI', 'OPENCODE']);

export const WORDS_REFUSAL = 'This command handles your wallet\'s 12 recovery words, so it only runs in your own terminal window, typed by you (Terminal on a Mac, PowerShell on Windows, a terminal on Linux), never through an AI agent, whose tools would see the words. Nothing was shown or read.';

/**
 * Why the words may not be shown or typed here, or null when a person is at a terminal.
 * @param {{ stdinTTY: boolean, stdoutTTY: boolean, env: NodeJS.ProcessEnv }} o
 * @returns {string | null}
 */
export function wordsGate({ stdinTTY, stdoutTTY, env }) {
  const marker = AGENT_MARKERS.find((name) => env[name] !== undefined && env[name] !== '');
  return !stdinTTY || !stdoutTTY || marker ? WORDS_REFUSAL : null;
}
