-- Puzzle140 baseline D1 schema. This captures the original project tables and the
-- claim/pending lease columns already present in the current Worker source.
-- The later DP batch idempotency additions are in 0002_dp_batch_idempotency.sql.

CREATE TABLE IF NOT EXISTS counters (
  name TEXT PRIMARY KEY NOT NULL,
  value INTEGER NOT NULL
);
INSERT OR IGNORE INTO counters (name, value) VALUES ('herd_next', 0);
INSERT OR IGNORE INTO counters (name, value) VALUES ('jumps_total', 0);

CREATE TABLE IF NOT EXISTS herds (
  id INTEGER PRIMARY KEY,
  token TEXT NOT NULL DEFAULT '',
  payout_addr TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  dp_count INTEGER NOT NULL DEFAULT 0,
  jumps INTEGER NOT NULL DEFAULT 0,
  bad_dps INTEGER NOT NULL DEFAULT 0,
  banned INTEGER NOT NULL DEFAULT 0,
  label TEXT
);
CREATE INDEX IF NOT EXISTS herds_last_seen ON herds(last_seen);

CREATE TABLE IF NOT EXISTS dps (
  xkey BLOB PRIMARY KEY NOT NULL,
  tame INTEGER NOT NULL,
  herd INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  dist TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS dps_herd ON dps(herd);

CREATE TABLE IF NOT EXISTS solution (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  found_at INTEGER NOT NULL,
  privkey_hex TEXT NOT NULL,
  tame_herd INTEGER NOT NULL,
  wild_herd INTEGER NOT NULL,
  claim_txid TEXT,
  claim_status TEXT,
  raw_hex TEXT,
  claim_token TEXT,
  claim_lease_until INTEGER,
  claim_attempts INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS pending_claims (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  created_at INTEGER NOT NULL,
  tame_herd INTEGER NOT NULL,
  wild_herd INTEGER NOT NULL,
  candidates TEXT NOT NULL,
  state TEXT NOT NULL,
  processing_token TEXT,
  processing_lease_until INTEGER,
  processing_attempts INTEGER NOT NULL DEFAULT 0
);
