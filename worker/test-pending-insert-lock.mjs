
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(':memory:');

let checks = 0;
let failures = 0;

function check(name, condition) {
  checks++;

  if (condition) {
    console.log(`ok   ${name}`);
  } else {
    failures++;
    console.error(`FAIL ${name}`);
  }
}

db.exec(`
  CREATE TABLE pending_claims (
    id INTEGER PRIMARY KEY,
    state TEXT NOT NULL,
    processing_token TEXT,
    processing_lease_until INTEGER,
    processing_attempts INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE solution (
    id INTEGER PRIMARY KEY,
    found_at INTEGER NOT NULL,
    privkey_hex TEXT NOT NULL,
    tame_herd INTEGER NOT NULL,
    wild_herd INTEGER NOT NULL,
    claim_status TEXT
  );

  INSERT INTO pending_claims
    (id, state)
  VALUES (1, 'new');
`);

const LEASE = 30000;

function acquire(token, now) {
  return db.prepare(`
    UPDATE pending_claims
       SET state = 'processing',
           processing_token = ?,
           processing_lease_until = ?,
           processing_attempts = processing_attempts + 1
     WHERE id = 1
       AND (
         state = 'new'
         OR (
           state = 'processing'
           AND (
             processing_lease_until IS NULL
             OR processing_lease_until < ?
           )
         )
       )
    RETURNING *
  `).get(token, now + LEASE, now);
}

function guardedInsert(token, now, key) {
  return db.prepare(`
    INSERT OR IGNORE INTO solution
      (id, found_at, privkey_hex,
       tame_herd, wild_herd, claim_status)
    SELECT 1, ?, ?, 10, 20, 'building'
    WHERE EXISTS (
      SELECT 1
        FROM pending_claims
       WHERE id = 1
         AND processing_token = ?
         AND processing_lease_until > ?
    )
  `).run(now, key, token, now);
}

try {
  const a = acquire('worker-A', 1000);

  check('Worker A acquires lease',
    a?.processing_token === 'worker-A');

  const b = acquire('worker-B', 31001);

  check('Worker B acquires expired lease',
    b?.processing_token === 'worker-B');

  const staleInsert = guardedInsert(
    'worker-A', 31002, 'a'.repeat(64)
  );

  check('Stale Worker A cannot insert solution',
    staleInsert.changes === 0);

  const currentInsert = guardedInsert(
    'worker-B', 31003, 'b'.repeat(64)
  );

  check('Current Worker B can insert solution',
    currentInsert.changes === 1);

  const saved = db.prepare(
    'SELECT privkey_hex FROM solution WHERE id = 1'
  ).get();

  check('Inserted key belongs to Worker B',
    saved?.privkey_hex === 'b'.repeat(64));

  // Remove the test solution and verify lease expiry itself.
  db.prepare('DELETE FROM solution WHERE id = 1').run();

  const expiredInsert = guardedInsert(
    'worker-B', 61002, 'c'.repeat(64)
  );

  check('Expired Worker B cannot insert solution',
    expiredInsert.changes === 0);

  const finalRow = db.prepare(`
    SELECT state, processing_token, processing_lease_until
    FROM pending_claims
    WHERE id = 1
  `).get();

  console.log('\nFinal pending state:', finalRow);

} finally {
  db.close();
}

console.log(`\nRESULT: ${checks - failures}/${checks} passed`);

if (failures) process.exitCode = 1;
