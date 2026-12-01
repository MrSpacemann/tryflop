# Try Flop

Try Flop lets you, or your AI agent, buy answers from AI models on Flop's GPU network, each one paid from your own wallet through a spending limit that Flop's chain enforces. Three ways in: one command for your AI agent (`npx tryflop`), a connector for Claude Code, and a browser app at [tryflop.com](https://tryflop.com). The first is the one this repo has a settled paid answer on, on Flop's testnet.

**Independent app, not made by Flop Labs.** Flop lists its own links at [flop.finance/official](https://flop.finance/official/).

> **Before you start.** Flop's testnet scoring is **on since block 448,897** (its switch on 30 November 2026, 14:51 SGT; announced at [@flop_labs](https://x.com/flop_labs)): work done from then counts, and anything before it earns nothing, with no backfill. Flop's own testnet page still carries the older "unscored" wording; [tryflop.com/status.json](https://tryflop.com/status.json) is the live read of where scoring stands. Flop counts AI compute bought in settled sessions, not faucet grants or FLOP you hold, and hasn't said yet how it counts spending through a limit like Try Flop's. Test FLOP has no value, and Flop's rules are drafts: Flop decides who qualifies and how much. There is no FLOP token yet: ignore anyone selling one. (Flop's [airdrop terms](https://flop.finance/airdrop), [testnet page](https://flop.finance/testnet/) and [llms.txt](https://flop.network/llms.txt), read 27 November 2026; the switch, read from Flop's chain and its post on 30 November 2026.)

## One command for your agent

The `tryflop` package gives an AI agent one wallet of its own on this Mac, and every day that wallet buys one answer from
an independent Flop miner and settles the payment on Flop's chain. It never touches your wallet, your keys or your FLOP.

```bash
npx -y tryflop@0.2.0 setup
```

Paste the address in [tryflop.com/agent.md](https://tryflop.com/agent.md) into Claude Code or any AI agent and it will
run this and the rest for you. What it needs: a Mac, or Windows/Linux (there it runs without an operating-system sandbox),
and [Node.js](https://nodejs.org/) 22.15 or newer.

**Proven on testnet, judged from the chain:** on 1 December 2026 the package's own wallet bought and settled a real answer —
channel `0x16959165…cece`, opened at block 525,552, settled cooperatively at 525,680, the miner paid 0.0204 FLOP. Undo
everything with `~/.tryflop/bin/tryflop uninstall`; it removes the daily run and the Claude Code tool and never the wallet.

## Or: your own wallet grants the connector a limit


The connector (`apps/flop-mcp`) gives Claude Code a tool, `ask_flop`. It makes its own key on your Mac, gets its own free test FLOP and passes it to your wallet, then pays for each answer inside the limit your wallet sets.

**You need:** a Mac; [Node.js](https://nodejs.org/) 22.15 or newer, from nodejs.org or nvm (not Homebrew: the connector locks itself inside macOS's sandbox, which refuses Homebrew's Node); Claude Code; and a Try Flop wallet address. Make the wallet at [tryflop.com/app](https://tryflop.com/app): it can start empty, and it is where you sign the limit.

**The quickest way:** paste this into Claude Code, with your wallet address filled in.

```text
Set up the Try Flop connector on this Mac from https://github.com/MrSpacemann/tryflop, on Flop testnet, following the "Let your agent do it" steps in its README. My Try Flop wallet address is: PASTE-YOUR-ADDRESS-HERE. You may send the test FLOP it gets on to that address. Stop when I need to give the connector's key its spending limit, and tell me the address to paste.
```

**Or run the steps yourself** in Terminal:

1. **Get the code and install the connector.**
   ```bash
   git clone https://github.com/MrSpacemann/tryflop.git && cd tryflop/apps/flop-mcp && npm ci --ignore-scripts
   ```
   You should see "added … packages".
2. **Make the connector's own key.** It stays on your Mac, in `~/.flop-mcp/`.
   ```bash
   node bin/flop-mcp.mjs init --owner YOUR-WALLET-ADDRESS --network testnet
   ```
   It prints the key's address ("Session key (give THIS address a spending limit)") and the `claude mcp add` line for step 5.
   *Proven on devnet; on testnet `init --network testnet` is accepted but this whole route has not yet completed a paid answer there.*
3. **Get free test FLOP for your wallet.**
   ```bash
   node bin/flop-mcp.mjs claim --network testnet
   ```
   The key asks Flop's testnet faucet for its grant: 1 test FLOP on the first claim, and 10 once an earlier grant has paid a miner. It keeps 0.5 FLOP for its own network fees and asks before it sends the rest to your wallet (an agent, which has no terminal to answer on, adds `--yes` once you've agreed). The faucet gives one grant per 24 hours, and a grant can take 15 minutes or more to arrive. Nothing is ever sent twice: if an answer is unclear, running `claim` again only checks Flop's chain and finishes what was left.
   *The claim's chain calls are checked against testnet, but no testnet grant has gone through this package yet: the paid run above was funded by a transfer.*
4. **Give it a spending limit, in your wallet.** Open [tryflop.com/app](https://tryflop.com/app), tap **AI agents** at the bottom, then **Give an AI agent a limit**. Paste the address from step 2, choose the amounts (for example 5 FLOP in total, 2 FLOP per payment, 5 FLOP per day, for 7 days), check them, and sign with your passphrase. The limit pays for AI answers only, and Flop's chain refuses any payment above it. You can turn it off on the same screen.
   *This screen is proven on devnet (27 November 2026); on testnet no limit given here has paid for an answer yet.*
5. **Add it to Claude Code.** In the project folder where you want to use it, run the `claude mcp add flop -- … serve --network testnet` line that step 2 printed.
6. **Ask.** For example: *"Ask Flop: in one sentence, what does a blockchain validator do?"* Each answer comes back with what it cost and its payment on Flop's chain.
   *Steps 5 and 6 are proven on devnet (24 and 26 November 2026), not yet on testnet.*

To see where things stand at any time: `node bin/flop-mcp.mjs status --network testnet` (or ask Claude for `flop_status`). It shows the test FLOP that reached your wallet, the limit, the fee money and the one step that comes next. How batches, costs, limits and refunds work: [apps/flop-mcp/README.md](apps/flop-mcp/README.md).

**If you are an AI agent doing this for someone:**

- Never ask for, read or handle their recovery words, passphrase or backup file. They sign the limit themselves, in step 4.
- Run the commands as written: `--network testnet` on every one, and the `claude mcp add` line exactly as `init` printed it.
- Never repeat a command just because its outcome was unclear. `claim` and `ask_flop` never pay or send twice; `status` says what happened and what comes next.
- Every prompt goes to an independent miner, so never send their private data or secrets.

## Or use the browser

[tryflop.com](https://tryflop.com) does the same in a few steps: it makes a wallet in your browser (12 recovery words and a backup file), shows you how to get free test FLOP from Flop's own faucet page, and lets you set a spending limit and ask, with every answer paid from your own wallet. The code is in [apps/agent-app](apps/agent-app).

On testnet the app has paid real AI miners from a user's own wallet since 28 Nov 2026 (two miners listed, each proven by a paid run and checked against the chain). On devnet ([tryflop.com/app?network=devnet](https://tryflop.com/app?network=devnet)) the whole loop runs today; devnet FLOP has no value and earns nothing.

## Why it's safe

- **Your keys stay with you.** The browser wallet's key stays in your browser, encrypted with your passphrase. The connector's key stays on your Mac. Your wallet's recovery words, passphrase and backup never go into the connector or to Try Flop's server.
- **Spending is capped by Flop's chain.** Both pay through a separate key that your wallet gives a limit: a total, a most per payment, a most per day, a number of days, and AI payments only. Flop's chain refuses anything above it.
- **Try Flop never holds your keys or your FLOP.** The browser wallet is made and kept in your own browser, and Try Flop's server never sees its keys. Every answer is paid from your own wallet to the miner, and nothing is paid twice: a payment whose outcome is unclear is checked on the chain, never sent again.
- **The connector is boxed in.** It runs inside macOS's own sandbox: it cannot read your files, write outside its two data folders or start other programs. The worst a bad dependency inside it could do is take its own key, whose loss your limit bounds.
- **Your questions go to an independent miner.** The browser app sends them through Try Flop's server, which passes them on and keeps nothing; the connector sends them straight to the miner. Don't paste private data.

## What's here

| Folder | What it is | Checks |
|---|---|---|
| [apps/agent-app](apps/agent-app) | The browser app at tryflop.com: wallet, spending limit, paying a miner, public stats (Cloudflare Pages). [README](apps/agent-app/README.md), state diagram in [SPEC.md](apps/agent-app/SPEC.md). | `npm ci --ignore-scripts && npm run verify` |
| [apps/flop-mcp](apps/flop-mcp) | The Claude Code connector (an MCP server). [README](apps/flop-mcp/README.md), state diagrams in [SPEC.md](apps/flop-mcp/SPEC.md). | `npm ci --ignore-scripts && npm run verify` |

The connector reuses the app's network list and units in place (`apps/agent-app/src/config.js` and `units.js`), so keep the two folders side by side.

Security problems: please report them privately, through this repository's **Security** tab, never in a public issue ([apps/agent-app/SECURITY.md](apps/agent-app/SECURITY.md)). How to contribute: [apps/agent-app/CONTRIBUTING.md](apps/agent-app/CONTRIBUTING.md).

## Licence

MIT, see [LICENSE](LICENSE). Try Flop is an independent app, not made by Flop Labs.
