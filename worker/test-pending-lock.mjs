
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
    id INTEGER PRIMARY KEY CHECK(id=1),
    created_at INTEGER NOT NULL,
    tame_herd INTEGER NOT NULL,
    wild_herd INTEGER NOT NULL,
    candidates TEXT NOT NULL,
    state TEXT NOT NULL,
    processing_token TEXT,
    processing_lease_until INTEGER,
    processing_attempts INTEGER NOT NULL DEFAULT 0
  );

  INSERT INTO pending_claims (
    id, created_at, tame_herd, wild_herd,
    candidates, state
  ) VALUES (
    1, 1000, 10, 20, '12345,67890', 'new'
  );
`);

const LEASE = 30000;

const acquireSQL = `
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
`;

function acquire(token, now) {
  return db.prepare(acquireSQL).get(
    token,
    now + LEASE,
    now
  );
}

function finish(token, state) {
  return db.prepare(`
    UPDATE pending_claims
       SET state = ?,
           processing_token = NULL,
           processing_lease_until = NULL
     WHERE id = 1
       AND processing_token = ?
  `).run(state, token);
}

try {
  const a = acquire('worker-A', 1000);

  check('Worker A acquires pending collision',
    a?.processing_token === 'worker-A');

  const b1 = acquire('worker-B', 1000);

  check('Worker B cannot steal active lease',
    b1 === undefined);

  const b2 = acquire('worker-B', 31001);

  check('Worker B acquires expired pending lease',
    b2?.processing_token === 'worker-B');

  const staleInvalid = finish('worker-A', 'invalid');

  check('Stale worker cannot mark invalid',
    staleInvalid.changes === 0);

  const staleVerified = finish('worker-A', 'verified');

  check('Stale worker cannot mark verified',
    staleVerified.changes === 0);

  const staleRelease = finish('worker-A', 'new');

  check('Stale worker cannot release new lease',
    staleRelease.changes === 0);

  const validFinish = finish('worker-B', 'verified');

  check('Current owner can mark verified',
    validFinish.changes === 1);

  const c = acquire('worker-C', 100000);

  check('Verified collision cannot be reprocessed',
    c === undefined);

  const row = db.prepare(`
    SELECT state, processing_token, processing_attempts
    FROM pending_claims WHERE id = 1
  `).get();

  console.log('\nFinal database state:', row);

} finally {
  db.close();
}

console.log(`\nRESULT: ${checks - failures}/${checks} passed`);

if (failures) process.exitCode = 1;
