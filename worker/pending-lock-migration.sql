-- LEGACY ONLY: for databases predating the versioned migrations.
-- Do NOT apply to worker/schema.sql or after migrations/0001_initial_schema.sql;
-- those schemas already contain these columns and SQLite will reject duplicate ALTERs.
ALTER TABLE pending_claims ADD COLUMN processing_token TEXT;
ALTER TABLE pending_claims ADD COLUMN processing_lease_until INTEGER;
ALTER TABLE pending_claims ADD COLUMN processing_attempts INTEGER NOT NULL DEFAULT 0;
