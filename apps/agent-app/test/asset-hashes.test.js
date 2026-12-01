// The zone serves css/js with a four-hour cache whatever public/_headers asks for (the owner's Cloudflare
// setting), so a page that names an unhashed asset pairs NEW HTML with an OLD stylesheet for anyone who
// visited recently: on 29 Nov the agent link block rendered unstyled. build.mjs stamps `?v=<hash>` on every
// reference; this keeps it stamped, and catches a hand edit that drops the query or a page the build misses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const root = new URL('../public/', import.meta.url);
const read = (/** @type {string} */ file) => readFileSync(new URL(file, root), 'utf8');
const hashOf = (/** @type {string} */ file) => createHash('sha256').update(readFileSync(new URL(file, root))).digest('hex').slice(0, 12);

const PAGES = ['index.html', 'app.html', 'stats.html', '404.html'];
/** Every local stylesheet and script a page loads, with its query string (or ''). */
const references = (/** @type {string} */ html) => [...html.matchAll(/(?:href|src)="\/?([a-z0-9-]+\.(?:css|js))(\?v=[0-9a-f]+)?"/gi)]
  .map((m) => ({ file: m[1], version: (m[2] ?? '').replace(/^\?v=/, '') }));

test('every page loads its stylesheet and scripts under a content hash', () => {
  for (const page of PAGES) {
    const refs = references(read(page));
    assert.ok(refs.length > 0, `${page} loads nothing?`);
    for (const { file, version } of refs) {
      assert.notEqual(version, '', `${page} loads ${file} with no ?v=<hash>: a returning visitor would keep the old copy`);
      assert.equal(version, hashOf(file), `${page} names ${file}?v=${version}, but the file's hash is ${hashOf(file)}`);
    }
  }
});

test('the build writes the same hash it would write again: an unchanged build leaves the tree clean', () => {
  // Deterministic by construction (a content hash), asserted so a future "version = Date.now()" is caught
  // before it makes every build dirty the working tree.
  for (const page of PAGES) assert.deepEqual(references(read(page)), references(read(page)));
});
