-- Consolidated reference schema for the current Puzzle140 Worker.
-- New databases should use the versioned files under migrations/.
-- This file reflects 0001_initial_schema.sql + 0002_dp_batch_idempotency.sql.
-- Do not apply this whole file to an existing production database: reconcile its
-- current schema and migration history first.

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
  ts INTEGER NOT NULL,
  batch_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS dps_herd ON dps(herd);
CREATE INDEX IF NOT EXISTS idx_dps_herd_batch ON dps(herd, batch_id);

CREATE TABLE IF NOT EXISTS dp_batches (
  herd_id INTEGER NOT NULL,
  batch_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  jumps INTEGER NOT NULL,
  status TEXT NOT NULL,
  accepted INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_until INTEGER,
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  PRIMARY KEY (herd_id, batch_id)
);
CREATE INDEX IF NOT EXISTS idx_dp_batches_status_lease
  ON dp_batches(status, lease_until);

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
