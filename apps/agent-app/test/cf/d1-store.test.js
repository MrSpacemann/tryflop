// The D1 storage (src/stats-d1.js) against a real local D1 database (SQLite in Cloudflare's workerd,
// through wrangler's getPlatformProxy), with the migration applied the way wrangler applies it.
// Needs Node >= 22.12 (wrangler's own minimum): run with `npm run cf:test`, not `npm test`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 12)) {
  throw new Error(`test/cf needs Node >= 22.12 (wrangler's minimum); this is ${process.versions.node}. Run: nvm use 22 && npm run cf:test`);
}
const { getPlatformProxy, unstable_splitSqlQuery } = await import('wrangler');
const { d1Store, d1StatsCache } = await import('../../src/stats-d1.js');
const { createRegistry } = await import('../../src/stats-core.js');

const APP = new URL('../../', import.meta.url);
let proxy;
/** @type {any} */ let db;

before(async () => {
  proxy = await getPlatformProxy({ configPath: fileURLToPath(new URL('wrangler.toml', APP)), persist: false, remoteBindings: false });
  db = proxy.env.DB;
  for (const file of readdirSync(new URL('migrations/', APP)).sort()) {
    for (const sql of unstable_splitSqlQuery(readFileSync(new URL(`migrations/${file}`, APP), 'utf8'))) await db.prepare(sql).run();
  }
});
after(async () => { await proxy?.dispose(); });

let n = 0;
/** A row with unique addresses (D1 is shared by the tests in this file). */
const row = (over = {}) => { n += 1; return { owner: `owner${n}`, delegate: `key${n}`, registeredAt: n, network: 'devnet', key: `0xkey${n}`, ...over }; };

test('D1 registry: added once, then known; the row comes back with its time, network and storage key', async () => {
  const reg = createRegistry(d1Store(db));
  const r = row({ network: 'net-a' });
  assert.equal(await reg.add(r), 'added');
  assert.equal(await reg.add({ ...r, registeredAt: 999 }), 'known');
  assert.deepEqual(await reg.list('net-a'), [{ owner: r.owner, delegate: r.delegate, registeredAt: r.registeredAt, network: 'net-a', key: r.key }]);
});

test('D1 registry: at most 10 session keys per wallet and network; another network is counted apart', async () => {
  const reg = createRegistry(d1Store(db));
  const owner = row().owner;
  for (let i = 0; i < 10; i += 1) assert.equal(await reg.add(row({ owner, network: 'net-b' })), 'added');
  assert.equal(await reg.add(row({ owner, network: 'net-b' })), 'owner_full');
  assert.equal(await reg.add(row({ owner, network: 'net-c' })), 'added');
});

test('D1 registry: full at maxRows over every network', async () => {
  const total = Number(await db.prepare('SELECT COUNT(*) AS n FROM registrations').first('n'));
  const reg = createRegistry(d1Store(db), { maxRows: total + 1 });
  assert.equal(await reg.add(row({ network: 'net-d' })), 'added');
  assert.equal(await reg.isFull(), true);
  assert.equal(await reg.add(row({ network: 'net-e' })), 'full');
});

test('D1 registry: a network\'s rows come back in the order they joined', async () => {
  const store = d1Store(db);
  const late = row({ network: 'net-f', registeredAt: 2_000 });
  const early = row({ network: 'net-f', registeredAt: 1_000 });
  await store.insert(late);
  await store.insert(early);
  assert.deepEqual((await store.list('net-f')).map((p) => p.owner), [early.owner, late.owner]);
});

test('D1 store: a duplicate insert is "not added", but a broken row throws instead of being dropped quietly', async () => {
  const store = d1Store(db);
  const r = row();
  assert.equal(await store.insert(r), true);
  assert.equal(await store.insert(r), false);
  await assert.rejects(store.insert({ ...row(), key: null }));
});

test('D1 stats cache: empty, written, and never replaced by an older or same-time read', async () => {
  const cache = d1StatsCache(db);
  assert.equal(await cache.read('net-g'), null);
  await cache.write('net-g', { at: 10, body: { v: 'first' } });
  assert.deepEqual(await cache.read('net-g'), { at: 10, body: { v: 'first' } });
  await cache.write('net-g', { at: 9, body: { v: 'older' } });
  await cache.write('net-g', { at: 10, body: { v: 'same time' } });
  assert.deepEqual(await cache.read('net-g'), { at: 10, body: { v: 'first' } });
  await cache.write('net-g', { at: 11, body: { v: 'newer' } });
  assert.deepEqual(await cache.read('net-g'), { at: 11, body: { v: 'newer' } });
});

test('D1 stats cache: a read may start only when none started in the last gap, across isolates; attempts never show as stats', async () => {
  // Review of e6330ca (1): a failed read was forgotten at once, so each visit read the whole list again.
  const cache = d1StatsCache(db);
  assert.equal(await cache.claim('net-c', 100, 60), true);
  assert.equal(await cache.claim('net-c', 159, 60), false);
  assert.equal(await cache.claim('net-c2', 159, 60), true);
  assert.equal(await cache.claim('net-c', 160, 60), true);
  assert.equal(await cache.claim('net-c', 150, 60), false);
  const both = await Promise.all([d1StatsCache(db).claim('net-c', 300, 60), d1StatsCache(db).claim('net-c', 300, 60)]);
  assert.deepEqual(both.sort(), [false, true], 'two isolates at once: one read');
  assert.equal(await cache.read('net-c'), null);
  await cache.write('net-c', { at: 300, body: { v: 'answer' } });
  assert.equal(await cache.claim('net-c', 330, 60), false, 'a stats answer does not reset the attempt');
  assert.deepEqual(await cache.read('net-c'), { at: 300, body: { v: 'answer' } });
});

test('D1 registry: counting the list for its size cap reads one row, not the whole table (D1 bills rows read)', async () => {
  // Automated review of the audit branch (24 Nov): COUNT(*) read every row on each registration.
  const { TOTAL_ROWS } = await import('../../src/stats-d1.js');
  const store = d1Store(db);
  for (let i = 0; i < 300; i += 1) await store.insert(row({ network: 'net-count' }));
  const counted = await db.prepare(TOTAL_ROWS).all();
  const all = await db.prepare('SELECT COUNT(*) AS n FROM registrations').all();
  assert.equal(Number(counted.results[0].n), Number(all.results[0].n), 'max(rowid) is the row count: rows are never deleted');
  assert.equal(await store.total(), Number(all.results[0].n));
  assert.ok(counted.meta.rows_read <= 2, `max(rowid) read ${counted.meta.rows_read} rows`);
  assert.ok(all.meta.rows_read >= 300, `COUNT(*) read ${all.meta.rows_read} rows`);
});
