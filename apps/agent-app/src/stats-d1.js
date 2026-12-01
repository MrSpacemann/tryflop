// Cloudflare D1 storage for the public stats (src/cf-app.js): the registered pairs and the last stats
// answer per network. Schema: migrations/0001_registrations.sql. Every write's error is thrown, never
// swallowed: a duplicate pair is the only conflict that is "not added" rather than an error.

/** The registration count for the size cap: max(rowid) reads one row; COUNT(*) reads them all. */
export const TOTAL_ROWS = 'SELECT max(rowid) AS n FROM registrations';

/**
 * @param {import('@cloudflare/workers-types').D1Database} db
 * @returns {import('./stats-core.js').RegistryStore}
 */
export function d1Store(db) {
  return {
    has: async (network, owner, delegate) => (await db.prepare('SELECT 1 AS found FROM registrations WHERE network = ?1 AND owner = ?2 AND delegate = ?3')
      .bind(network, owner, delegate).first()) !== null,
    countOwner: async (network, owner) => Number(await db.prepare('SELECT COUNT(*) AS n FROM registrations WHERE network = ?1 AND owner = ?2')
      .bind(network, owner).first('n')),
    // max(rowid), not COUNT(*): one row read instead of the whole table (D1 bills rows read). Rows are
    // never deleted, so it is the row count (and never less, for a cap).
    total: async () => Number((await db.prepare(TOTAL_ROWS).first('n')) ?? 0),
    insert: async (row) => (await db.prepare(`INSERT INTO registrations (network, owner, delegate, registered_at, storage_key) VALUES (?1, ?2, ?3, ?4, ?5)
      ON CONFLICT (network, owner, delegate) DO NOTHING`).bind(row.network, row.owner, row.delegate, row.registeredAt, row.key).run()).meta.changes === 1,
    list: async (network) => /** @type {import('./stats-core.js').Registration[]} */ ((await db.prepare(`SELECT owner, delegate, registered_at AS registeredAt, network, storage_key AS key
      FROM registrations WHERE network = ?1 ORDER BY registered_at, rowid`).bind(network).all()).results),
  };
}

/**
 * The last stats answer per network; an older (or same-time) read never replaces a newer one.
 * @param {import('@cloudflare/workers-types').D1Database} db
 * @returns {import('./api-core.js').StatsCache}
 */
export function d1StatsCache(db) {
  return {
    async read(network) {
      const r = await db.prepare('SELECT at, body FROM stats_cache WHERE network = ?1').bind(network).first();
      return r ? { at: Number(r.at), body: JSON.parse(String(r.body)) } : null;
    },
    async write(network, { at, body }) {
      await db.prepare(`INSERT INTO stats_cache (network, at, body) VALUES (?1, ?2, ?3)
        ON CONFLICT (network) DO UPDATE SET at = excluded.at, body = excluded.body WHERE excluded.at > stats_cache.at`)
        .bind(network, at, JSON.stringify(body)).run();
    },
    // When the last full read started, in its own row ('read:<network>', no schema change): one
    // statement, so two isolates at once cannot both start a read. One row read, at most one written.
    async claim(network, at, gapMs) {
      const result = await db.prepare(`INSERT INTO stats_cache (network, at, body) VALUES (?1, ?2, 'null')
        ON CONFLICT (network) DO UPDATE SET at = excluded.at WHERE stats_cache.at <= excluded.at - ?3`)
        .bind(`read:${network}`, at, gapMs).run();
      return result.meta.changes === 1;
    },
  };
}
