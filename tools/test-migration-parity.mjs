import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const root = new URL('../worker/', import.meta.url);
const read = (name) => readFileSync(new URL(name, root), 'utf8');

function schemaSnapshot(db) {
  const tables = db.prepare(`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
    ORDER BY name
  `).all().map(({ name }) => name);

  return Object.fromEntries(tables.map((table) => [
    table,
    db.prepare(`PRAGMA table_info("${table}")`).all().map((column) => ({
      name: column.name,
      type: column.type,
      notnull: column.notnull,
      pk: column.pk,
      dflt_value: column.dflt_value,
    })),
  ]));
}

const migrated = new DatabaseSync(':memory:');
const consolidated = new DatabaseSync(':memory:');

try {
  migrated.exec(read('migrations/0001_initial_schema.sql'));
  migrated.exec(read('migrations/0002_dp_batch_idempotency.sql'));
  consolidated.exec(read('schema.sql'));

  assert.deepEqual(
    schemaSnapshot(migrated),
    schemaSnapshot(consolidated),
    'Versioned migrations must produce exactly the consolidated reference schema',
  );

  const pendingColumns = migrated.prepare('PRAGMA table_info(pending_claims)').all();
  const solutionColumns = migrated.prepare('PRAGMA table_info(solution)').all();
  assert.equal(pendingColumns.filter((column) => column.name === 'processing_token').length, 1);
  assert.equal(solutionColumns.filter((column) => column.name === 'claim_token').length, 1);

  for (const legacy of ['pending-lock-migration.sql', 'claim-lock-migration.sql']) {
    assert.match(read(legacy), /LEGACY ONLY/i, `${legacy} must be clearly marked legacy-only`);
  }

  for (const file of ['test-d1-full-persistence.mjs', 'test-dp-collision.mjs', 'test-dp-worker-restart.mjs']) {
    const source = readFileSync(new URL(file, root), 'utf8');
    assert.doesNotMatch(source, /pending-lock-migration\.sql|claim-lock-migration\.sql/,
      `${file} must not reapply legacy ALTER scripts`);
  }

  console.log('PASS: versioned migrations exactly match worker/schema.sql');
  console.log('PASS: lease columns occur exactly once');
  console.log('PASS: legacy ALTER scripts are marked and unused by current tests');
  console.log('ALL MIGRATION PARITY TESTS PASSED');
} finally {
  migrated.close();
  consolidated.close();
}
