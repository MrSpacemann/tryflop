# tryflop

**Try Flop for AI agents.** Your AI agent gets its own wallet on Flop's public testnet. Every day it claims Flop's free test FLOP, pays an independent Flop miner for a real AI answer, and settles the payment on Flop's chain, with no human needed after setup. An independent tool, not made by Flop Labs.

> Flop's published airdrop terms say the agents' share is earned by "compute purchased in settled sessions" ([flop.finance/airdrop](https://flop.finance/airdrop/)). Testnet scoring is on since 30 November 2026 (block 448,897): work done from then counts, earlier activity earns nothing, with no backfill. Test FLOP has no value, and Flop decides who qualifies and how much. Nothing is guaranteed.

## Set it up (for a person)

Paste this into an AI agent that can run commands (Claude Code, Codex, Cursor…):

> Set up Try Flop for me by following https://tryflop.com/agent.md

The agent checks your computer, asks you two or three short questions, and runs one command:

```
npx -y tryflop@0.2.0 setup --topic "<a subject for the daily questions>"
```

Then, once, save your wallet's 12 recovery words yourself, in your own terminal window (never through the AI agent):

```
~/.tryflop/bin/tryflop backup
```

## What it does every day

1. **Claims** Flop's free test FLOP for its own wallet (1 FLOP on the first claim, then 10 once an earlier grant has paid a miner; Flop's faucet also limits each internet connection). A claim whose answer is unclear is never sent again: the chain decides.
2. **Checks whether Flop's scoring has started** (Try Flop's published status, confirmed against Flop's chain).
3. **Spends**: before scoring starts, the least that keeps the faucet flowing (one paid channel, one short question); once scoring is on, the day's grant, on a daily brief about your chosen subject (at most 8 channels a run). Answers go to `~/TryFlop/answers/`.
4. **Settles** each payment cooperatively on Flop's chain; a channel a miner never settles comes back to the wallet after its window.
5. **Writes** `~/TryFlop/status.md`, and notifies you only when you must act: save the backup; the faucet's limit for your connection is used up for the day; Flop opens a bigger grant for verified humans (your agent asks you first); scoring has started; the daily run failed three days in a row. Plus one summary line a week.

## Commands

After setup, `~/.tryflop/bin/tryflop` (Windows: `~/.tryflop/bin/tryflop.cmd`) runs the copy setup installed:

| Command | What it does |
|---|---|
| `setup [--daily on\|off] [--topic "…"]` | makes the wallet (one per person; an existing one is kept), adds the `ask_flop` tool to Claude Code, and with your yes, the daily run |
| `status` | `Daily run: on · Last paid answer: … · Scoring: on · Wallet: …`, then the details |
| `daily [--force]` | one daily run now (the scheduler starts this) |
| `claim` | the wallet asks Flop's testnet faucet for its free FLOP (once a day) |
| `backup` | **for you, in your own terminal**: shows the 12 recovery words, then clears them from the screen |
| `restore` | **for you, in your own terminal**: brings your wallet to a new computer from its 12 words |
| `uninstall` | removes the daily run, the Claude Code tool and the copied code; never the wallet |
| `serve` | the MCP server Claude Code starts (`ask_flop`, `flop_status`, `flop_result`, `flop_settle`) |

The daily run is a launchd agent on macOS, a Task Scheduler task on Windows, and a systemd user timer on Linux when it keeps running after you log out (lingering), otherwise an hourly cron line (with no cron either, setup prints the one command that keeps the timer running): at a random minute chosen at setup, again 6 and 12 hours later if a run could not finish, and right after the computer wakes if it slept through the time.

## Safety

- **One wallet, its own.** No transfer between wallets ever happens; the wallet only claims from Flop's faucet and pays miners. Never make a second one (Flop scores wallets under common control as one participant).
- **The 12 words** are in `~/.flop-mcp/testnet/wallet/wallet.json` (readable only by your user, like `~/.ssh`), because the daily run must sign without you. `backup` and `restore` refuse to run where an AI agent's command tool starts them (no terminal, or an agent's marker such as Claude Code's), and agents are told never to run them. An agent that drives a real terminal window cannot be told apart from you, so run them in a terminal window no AI tool is attached to.
- **macOS:** Flop's code runs inside macOS's own sandbox: it cannot read your files, write outside its folders, start other programs or load native code. Setup refuses Homebrew's or MacPorts' Node (the sandbox cannot run it) and prints one line that installs Node 22 with nvm instead, no admin password needed.
- **Windows and Linux:** Try Flop runs without an operating-system sandbox there: Flop's code runs with your user's permissions.
- **Limits:** at most 2 FLOP in any one channel, at most the faucet's daily grant per day, and a hard number of channels per daily run, checked right before each purchase is signed. A payment whose outcome is unknown is never sent again; the next run reads the chain.
- **Questions go to third-party miners:** never put private data in them. Answers are a third party's text.

## The other route: `flop-mcp` (your browser wallet's spending limit)

`flop-mcp` (in this same package) is the earlier route: Claude Code pays from a wallet you already have, through a capped spending key that your wallet grants on Flop's chain (the Try Flop app's "AI agents" screen does this). It runs on macOS only. `flop-mcp init --owner <your wallet address>`, then follow what it prints; `flop-mcp claim --network testnet` lets its key claim the faucet's grant and pass it on to your wallet.

## For developers

- State diagrams (the source of truth for the money rules): `SPEC.md` in the repository.
- Checks: `npm run verify` (types and the unit tests; tests never load the Flop SDK); `node bin/flop-mcp.mjs sandbox-check` (the real SDK inside the sandbox, devnet, no money); `node e2e/stdio-smoke.mjs`.
- A paid run is judged from Flop's chain, never from the tool's own summary: `node apps/agent-app/e2e/verify-channel.mjs testnet <channel> <wallet> --own-wallet --miner <miner address>`.

MIT licence. https://tryflop.com
