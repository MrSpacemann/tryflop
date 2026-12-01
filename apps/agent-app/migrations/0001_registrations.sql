-- The public stats list on Cloudflare D1 (src/stats-d1.js). Public data only: wallet addresses and
-- their capped session keys' addresses, each checked on Flop's chain before it is added.

-- One row per (network, wallet, session key); a wallet may list up to 10 session keys per network
-- (src/stats-core.js MAX_PAIRS_PER_OWNER). storage_key: where the session sits in Flop's chain
-- storage (src/chain-http.js), kept so the stats never re-derive it.
CREATE TABLE registrations (
  network TEXT NOT NULL,
  owner TEXT NOT NULL,
  delegate TEXT NOT NULL,
  registered_at INTEGER NOT NULL,
  storage_key TEXT NOT NULL,
  PRIMARY KEY (network, owner, delegate)
);
CREATE INDEX registrations_by_time ON registrations (network, registered_at);

-- The last stats answer per network, so visitors do not each re-read the chain (src/api-core.js).
CREATE TABLE stats_cache (
  network TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  body TEXT NOT NULL
);
