// What npm would publish must carry no private reference: the package's files go to anyone who installs it, unfiltered
// (the public-repo export has its own filter; npm has none). Uses the release scan's own term list (JavaScript regular
// expressions: grep cannot read its lookarounds).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = fileURLToPath(new URL('..', import.meta.url));
// The release scan's own lists: the agent app's and the public snapshot's extra words. Both are private, so the public
// repo has neither and this test does not run there.
const lists = [join(app, '../agent-app/release/private-terms.txt'), join(app, '../../release/snapshot-terms.txt')].filter((f) => existsSync(f));
const terms = lists.flatMap((f) => readFileSync(f, 'utf8').split('\n'))
  .filter((l) => l.trim() && !l.startsWith('#')).map((l) => { const [name, pattern] = l.split('\t'); return { name, re: new RegExp(pattern, 'i') }; });

/** Every file the package's `files` list ships. */
function shipped() {
  const pkg = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));
  const out = [];
  const walk = (p) => (statSync(p).isDirectory() ? readdirSync(p).forEach((n) => walk(join(p, n))) : out.push(p));
  for (const entry of pkg.files) walk(join(app, entry));
  return out;
}

test('the package ships its code and nothing private: no internal doc names, card ids or tool names', { skip: !lists.length && 'the term lists are private (not in the public repo)' }, () => {
  assert.ok(terms.length >= 10, 'the term list loaded');
  const hits = [];
  for (const file of shipped()) {
    if (file.endsWith('npm-shrinkwrap.json')) continue; // package names and hashes only
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      for (const { name, re } of terms) if (re.test(line)) hits.push(`${file.slice(app.length)}:${i + 1} ${name}`);
    });
  }
  assert.deepEqual(hits, []);
});
