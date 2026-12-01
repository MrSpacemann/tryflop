# Security policy

This app handles wallets and spends real (testnet) tokens, so security reports are very welcome.

## How to report a vulnerability

**Please do not open a public issue.** Report it privately instead:

1. Go to this repository's **Security** tab.
2. Click **Report a vulnerability**.
3. Describe the problem, the steps to reproduce it, and what an attacker could gain.

Only the maintainers can read the report. We aim to answer within 7 days and to agree a disclosure date with you once a fix is ready. This is a small, volunteer project: there is no bug bounty.

**Never send a real seed phrase, private key or backup file**, not even your own test wallet's. Describe how to produce the problem with a fresh wallet instead.

## What counts

Anything that breaks the safety model described in the [README](README.md#safety-model-in-plain-words), for example:

- a key, seed phrase, passphrase or backup leaving the browser, or being saved where it should not be;
- a payment above the session's limit, a payment the user did not ask for, or the same request paid twice;
- the relay or the stats API being usable to attack users, miners or the server (for example serving a script on the app's own address, or reading other users' data);
- a way to make the app show a wrong balance, limit or payment result that leads a user to lose FLOP.

## What does not count here

- Problems in Flop's own chain, faucet, SDK or miners: please report those to Flop Labs through the channels listed at [flop.finance/official](https://flop.finance/official/).
- Losing your own backup file and recovery words: by design nobody can recover that wallet.

## Supported versions

Only the latest version on the `main` branch is supported.
