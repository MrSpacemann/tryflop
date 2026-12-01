# Contributing

Thanks for helping. Issues and pull requests are welcome.

## Before you start

- For anything bigger than a small fix, open an issue first so we can agree on the approach.
- Security problems go through [SECURITY.md](SECURITY.md), not public issues.

## Set up

```bash
npm ci --ignore-scripts
npm test && npm run typecheck && npm run build
```

All three must pass before a pull request is merged.

## Rules that keep users safe

- **The state diagram comes first.** [SPEC.md](SPEC.md) is the source of truth for `src/machine.js`. To change how the app behaves, change the diagram, then the code, then the tests (`test/machine*.test.js`).
- **Never commit keys.** No seed phrases, private keys, backup files or API keys, not even for a test wallet. Tests make their keys at run time from random bytes (see `test/wallet.test.js`).
- **Never re-send a payment whose outcome is unknown.** Check the chain (balance, channel state, the spend journal) instead. Every request must end in exactly one result.
- **Only `src/flop.js` and `src/direct.js` import the Flop SDK**, and the SDK runs only in the browser. Tests use stand-ins. Check new SDK calls against its type definitions (`npm run typecheck`), not its README.
- **No package install scripts.** Installs run with `--ignore-scripts` (also set in `.npmrc`). A new dependency needs a reason in the pull request.

## Pull requests

- Keep each one to a single change, with tests for the behaviour it changes.
- Write commit messages that say what changed for the user, in plain words.
- By contributing you agree that your work is released under the [MIT licence](LICENSE).
