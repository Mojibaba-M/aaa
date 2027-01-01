-- Durable idempotency and recovery for DP batches.
ALTER TABLE dps ADD COLUMN batch_id TEXT NOT NULL DEFAULT '';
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
