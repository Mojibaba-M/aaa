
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

// Minimal local schema matching the production claim columns.
db.exec(`
  CREATE TABLE solution (
    id INTEGER PRIMARY KEY CHECK(id=1),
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

  CREATE TABLE pending_claims (
    id INTEGER PRIMARY KEY CHECK(id=1),
    state TEXT NOT NULL,
    processing_token TEXT,
    processing_lease_until INTEGER
  );

  INSERT INTO solution (
    id, found_at, privkey_hex, tame_herd, wild_herd,
    claim_txid, claim_status, raw_hex
  ) VALUES (
    1, 1000, 'test-key', 10, 20,
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    NULL, 'deadbeef'
  );

  INSERT INTO pending_claims (id, state)
  VALUES (1, 'pending');
`);

const acquireSQL = `
  UPDATE solution
     SET claim_token = ?,
         claim_lease_until = ?,
         claim_attempts = claim_attempts + 1,
         claim_status = 'claiming'
   WHERE id = 1
     AND (
       claim_token IS NULL
       OR claim_lease_until IS NULL
       OR claim_lease_until < ?
     )
     AND (
       claim_status IS NULL
       OR claim_status NOT LIKE 'BROADCAST%'
     )
  RETURNING *
`;

function acquire(token, now, leaseMs = 30000) {
  return db.prepare(acquireSQL).get(
    token,
    now + leaseMs,
    now
  );
}

function renew(token, now) {
  return db.prepare(`
    UPDATE solution
       SET claim_lease_until = ?
     WHERE id = 1
       AND claim_token = ?
       AND claim_lease_until > ?
       AND raw_hex = ?
       AND claim_txid = ?
    RETURNING id
  `).get(
    now + 30000,
    token,
    now,
    'deadbeef',
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  );
}

function saveStatus(token, status) {
  return db.prepare(`
    UPDATE solution
       SET claim_status = ?,
           claim_token = NULL,
           claim_lease_until = NULL
     WHERE id = 1
       AND claim_token = ?
  `).run(status, token);
}

try {
  // 1. First worker acquires the lease.
  const a = acquire('worker-A', 1000);
  check('Worker A acquires claim', a?.claim_token === 'worker-A');

  // 2. Second worker cannot acquire an active lease.
  const b1 = acquire('worker-B', 1000);
  check('Worker B cannot steal active lease', b1 === undefined);

  // 3. Correct owner can renew.
  const renewedA = renew('worker-A', 2000);
  check('Current owner can renew lease', renewedA?.id === 1);

  // 4. Expired lease can be acquired by another worker.
  const b2 = acquire('worker-B', 32001);
  check('Worker B acquires expired lease', b2?.claim_token === 'worker-B');

  // 5. Old owner cannot renew the new owner's lease.
  const staleRenew = renew('worker-A', 32002);
  check('Stale worker cannot renew lease', staleRenew === undefined);

  // 6. Old owner cannot overwrite claim status.
  const staleStatus = saveStatus('worker-A', 'BROADCAST stale');
  check('Stale worker cannot save status', staleStatus.changes === 0);

  // 7. Current owner can save status.
  const validStatus = saveStatus('worker-B', 'BROADCAST test-txid');
  check('Current owner can save status', validStatus.changes === 1);

  // 8. Broadcast state prevents a new claim.
  const afterBroadcast = acquire('worker-C', 100000);
  check('Broadcast claim cannot be acquired again', afterBroadcast === undefined);

  const row = db.prepare(`
    SELECT claim_status, claim_token, claim_attempts
    FROM solution WHERE id = 1
  `).get();

  console.log('\nFinal database state:', row);

} finally {
  db.close();
}

console.log(`\nRESULT: ${checks - failures}/${checks} passed`);

if (failures > 0) {
  process.exitCode = 1;
}
