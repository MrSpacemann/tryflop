# Try Flop

Spend your testnet FLOP on real AI in one tap, paid from your own wallet, without giving anyone your keys. Live at **<https://tryflop.com>**.

> Flop's testnet is live, but scoring hasn't started: Flop will announce the block where it begins, and nothing before it counts. Flop counts AI compute bought in settled sessions, not FLOP you hold, and hasn't said yet how it counts spending through a limit like this app's. Test FLOP has no value, and Flop decides who qualifies and how much.

**An independent, open-source app. It is not made, run or endorsed by Flop Labs.** Official Flop links are listed at [flop.finance/official](https://flop.finance/official/).

**Status:** live at [tryflop.com](https://tryflop.com) on Flop's public **testnet**, its default network since 27 Nov 2026: it makes the wallet, reads its balance from the chain and shows how to get test FLOP from Flop's own faucet page. Since 28 Nov 2026 it also pays real AI miners there from the user's own wallet (two testnet miners listed, each proven by a paid run in a real browser and checked against the chain). On **devnet** (`/app?network=devnet`) the whole loop runs today, paying a real AI miner from the user's own wallet (tested in a real browser and checked against the chain); devnet FLOP has no value and earns nothing.

## What it does

1. **Makes a wallet in your browser.** You get 12 recovery words and an encrypted backup file (the standard polkadot.js format, so it also opens in Polkadot.js, Talisman and SubWallet). You type back 3 of the words before going on.
2. **Gets you free test FLOP** from Flop's faucet. On testnet the app walks you through Flop's own faucet page, where a browser wallet such as Talisman gets it and sends it on to your Try Flop wallet. On devnet the app asks for the small quick grant, or you verify on Flop's faucet page for the bigger one (this app never sees your documents).
3. **Sets a spending limit on Flop's chain.** You sign a capped "session": a second key that may only pay for AI, only up to the limit you choose, for 7 days. The chain itself refuses anything above the limit. You can revoke it at any time.
4. **One tap runs your AI tasks** (ask anything, explain a token, summarise a text). Your wallet pays an AI miner on Flop's chain, the miner answers, and the payment settles in your name. Answers stay in your browser.
5. **A public stats page** (`/stats`) lists the wallets that use the app, each one checkable on Flop's explorer. The numbers are read from Flop's chain.
6. **Gives an AI agent its own limit.** The **AI agents** screen (at the bottom of the app) gives a program such as the Try Flop connector for Claude Code its own capped limit from your wallet, and turns it off again.

## Safety model, in plain words

- **Your key stays in your browser.** Your main key is created and kept in your browser, encrypted with your passphrase. It is unlocked only for the moment you sign, then locked again. Your recovery words and passphrase are never saved anywhere.
- **Only a capped session key spends.** Every payment to a miner is signed by the session key, not your main key, and Flop's chain enforces its limit: it cannot spend more than you allowed, or on anything but AI. Your main key only signs the session itself, its revoke, and small transfers that give the session key a little FLOP for network fees.
- **Nothing is custodial.** The app never holds, creates or funds wallets for anyone. The server never receives a key, seed or passphrase. It serves the files, keeps the public stats list (public addresses and a signature), and relays the app's signed requests to the miner you pay, because miners don't accept requests straight from web pages. The relay passes them through and keeps nothing, but like any relay it can see your questions and answers in transit.
- **Nothing is paid twice.** Every payment is written to a journal in your browser before it is sent. A request whose outcome is unknown is never sent again; the app checks the chain instead.
- **Known limits.** While you sign, the Flop SDK library is trusted with your unlocked main key (its npm package has no build provenance, and the chain does not check a metadata hash). Sessions made on another device are not listed here for revoking yet: revoke them from the device that made them.
- **"Forget this device"** wipes everything the app saved in this browser. Your backup file or recovery words bring the wallet back. If you lose both, nobody can recover the wallet, including us.

How each screen behaves, including every error and recovery path, is written down as a state diagram in [SPEC.md](SPEC.md). The code (`src/machine.js`) must match it.

## How paying works (measured on devnet, 23 Nov 2026)

- A tap opens at most 6 payment channels with a miner (a long list, or a retry after a wait, can need more than one). On devnet a channel reserves 15 minutes of the miner's time however many questions it holds; the price is set by the miner's capacity (on 26 Nov 2026 about 0.89 FLOP on one devnet miner, about 0.001 FLOP on another and about 1.43 FLOP on the third, which runs a larger model), plus about 0.011 FLOP network fee per payment.
- When the miner settles, the whole reservation is spent, even if you asked few questions (Flop's rule for a cooperative settle). If a miner never settles, the app asks the chain to return the reservation to your wallet once the channel's time is up.
- A returned reservation still counts against your session's limit: the chain's spending counter never goes down.
- Whether spending through a session key counts for Flop's agent airdrop is Flop's call. Flop has not published final airdrop rules.

## Run it

You need [Node.js](https://nodejs.org/) 20 or newer.

```bash
npm ci --ignore-scripts      # install dependencies (package install scripts stay off)
npm run build                # bundle src/ into public/app.js
npm start                    # local server: http://127.0.0.1:8080
```

Checks:

```bash
npm test                     # unit tests (state machine, wallet, storage, journal, relay, stats)
npm run typecheck            # TypeScript check against the Flop SDK's own type definitions
npm run build                # the browser bundle
node e2e/gallery.mjs after --sweep   # every screen, drawn from example states with no network or server:
                                     # screenshots in e2e/out/gallery/after/, plus checks (no overflow at any
                                     # width from 320 to 1440 px, contrast, 44 px touch targets, labels, one
                                     # main button per screen); needs Google Chrome
```

Browser checks (they need Google Chrome installed and `npm start` running in another terminal):

```bash
node e2e/drive.mjs smoke     # first screen and stats page load with no errors; the miner relay answers
node e2e/drive.mjs states    # every error screen, with screenshots in e2e/out/ (uses a real devnet session; pays no miner)
node e2e/drive.mjs live      # the full loop on devnet with a NEW wallet and real devnet FLOP; use sparingly
```

On a local copy of Cloudflare (needs Node 22.12 or newer): `npm run cf:dev` serves the app at http://127.0.0.1:8788, and `npm run cf:test` tests the stats database.

### Where things are

- `src/machine.js`: the state machine (pure, no side effects); `src/effects.js`: what each state does.
- `src/wallet.js`: keys, backup and restore; `src/flop.js` and `src/direct.js`: the only files that import the Flop SDK (`@flop-labs/sdk`, pinned to one exact version in `package.json`).
- `src/direct.js`, `src/journal.js`: paying a miner and the spend journal.
- `server.mjs`: the local server; `functions/`: the same API on Cloudflare Pages; `migrations/`: the stats database.
- `test/`: unit tests; `e2e/`: browser runs and chain checks.

## Security

Please report security problems privately: see [SECURITY.md](SECURITY.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

MIT, see [LICENSE](LICENSE).
