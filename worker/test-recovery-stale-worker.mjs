
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(':memory:');

db.exec(`
  CREATE TABLE solution (
    id INTEGER PRIMARY KEY,
    claim_status TEXT,
    raw_hex TEXT,
    claim_txid TEXT,
    claim_token TEXT,
    claim_lease_until INTEGER,
    claim_attempts INTEGER NOT NULL DEFAULT 0
  );
`);

const LEASE_MS = 30 * 60 * 1000;
const rawHex = '020000000001' + 'ab'.repeat(80);
const txid = '89'.repeat(32);

db.prepare(`
  INSERT INTO solution
    (id, claim_status, raw_hex, claim_txid)
  VALUES (1, 'NOT BROADCAST previous failure', ?, ?)
`).run(rawHex, txid);

function acquireClaim(token, now) {
  return db.prepare(`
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
  `).get(token, now + LEASE_MS, now) ?? null;
}

function saveBroadcast(token, status) {
  return db.prepare(`
    UPDATE solution
       SET claim_status = ?,
           claim_token = NULL,
           claim_lease_until = NULL
     WHERE id = 1
       AND claim_token = ?
  `).run(status, token);
}

function check(condition, message) {
  assert.ok(condition, message);
  console.log('PASS', message);
}

try {
  console.log('\n=== Stale worker recovery test ===\n');

  const timeA = 1_000_000;
  const timeB = timeA + LEASE_MS + 1;

  // Worker A acquires the first lease.
  const workerA = acquireClaim('worker-A', timeA);

  check(
    workerA !== null && workerA.claim_token === 'worker-A',
    'Worker A acquires the initial claim lease'
  );

  // Worker B cannot steal A's active lease.
  const blockedB = acquireClaim('worker-B', timeA + 1000);

  check(
    blockedB === null,
    'Worker B cannot steal an active lease'
  );

  // Time passes. A's lease expires.
  const workerB = acquireClaim('worker-B', timeB);

  check(
    workerB !== null && workerB.claim_token === 'worker-B',
    'Worker B acquires the expired claim lease'
  );

  // A returns late and attempts to save its old result.
  const staleSave = saveBroadcast(
    'worker-A',
    'BROADCAST stale-worker-result'
  );

  check(
    Number(staleSave.changes) === 0,
    'Stale Worker A cannot overwrite Worker B result'
  );

  let current = db.prepare(
    'SELECT * FROM solution WHERE id = 1'
  ).get();

  check(
    current.claim_token === 'worker-B',
    'Worker B retains ownership after stale write attempt'
  );

  check(
    current.claim_status === 'claiming',
    'Stale result does not change current claim status'
  );

  // Current owner B completes the claim.
  const currentSave = saveBroadcast(
    'worker-B',
    'BROADCAST current-worker-result'
  );

  check(
    Number(currentSave.changes) === 1,
    'Current Worker B can save its broadcast result'
  );

  current = db.prepare(
    'SELECT * FROM solution WHERE id = 1'
  ).get();

  check(
    current.claim_status === 'BROADCAST current-worker-result',
    'Final status belongs to Worker B'
  );

  check(
    current.claim_token === null &&
    current.claim_lease_until === null,
    'Completed claim releases its lease'
  );

  check(
    current.claim_attempts === 2,
    'Exactly two lease acquisitions are recorded'
  );

  check(
    current.raw_hex === rawHex &&
    current.claim_txid === txid,
    'Original transaction bytes and TXID remain unchanged'
  );

  console.log('\nALL STALE WORKER CHECKS PASSED');

} catch (error) {
  console.error('\nSTALE WORKER TEST FAILED');
  console.error(error);
  process.exitCode = 1;

} finally {
  db.close();
}
