// The printed `claude mcp add` line must survive paths with spaces or quotes (pasted into a shell).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shellQuote } from '../src/cli.js';

test('L6: shellQuote leaves plain paths alone and single-quotes anything else', () => {
  assert.equal(shellQuote('/Users/u/.nvm/versions/node/v22.23.5/bin/node'), '/Users/u/.nvm/versions/node/v22.23.5/bin/node');
  assert.equal(shellQuote('/Users/u/My Projects/flop/bin/flop-mcp.mjs'), "'/Users/u/My Projects/flop/bin/flop-mcp.mjs'");
  assert.equal(shellQuote("/tmp/it's"), "'/tmp/it'\\''s'");
});
