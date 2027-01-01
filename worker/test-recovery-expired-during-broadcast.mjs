import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker from './src/index.js';

const db = new DatabaseSync(':memory:');
db.exec(`
  CREATE TABLE pending_claims (
    id INTEGER PRIMARY KEY, created_at INTEGER, tame_herd INTEGER,
    wild_herd INTEGER, candidates TEXT, state TEXT NOT NULL,
    processing_token TEXT, processing_lease_until INTEGER,
    processing_attempts INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE solution (
    id INTEGER PRIMARY KEY, found_at INTEGER, privkey_hex TEXT,
    tame_herd INTEGER, wild_herd INTEGER, claim_txid TEXT,
    claim_status TEXT, raw_hex TEXT, claim_token TEXT,
    claim_lease_until INTEGER, claim_attempts INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE herds (id INTEGER PRIMARY KEY, payout_addr TEXT);
`);
const rawHex = '020000000001' + 'bc'.repeat(80);
const txid = '90'.repeat(32);
const expiredAt = Date.now() - 10_000;
db.prepare(`INSERT INTO pending_claims
  (id, created_at, tame_herd, wild_herd, candidates, state)
  VALUES (1, ?, 10, 20, '', 'verified')`).run(Date.now());
db.prepare(`INSERT INTO solution
  (id, found_at, privkey_hex, tame_herd, wild_herd, claim_txid,
   claim_status, raw_hex, claim_token, claim_lease_until, claim_attempts)
  VALUES (1, ?, '01', 10, 20, ?, 'NOT BROADCAST previous failure', ?, 'expired-owner', ?, 1)`)
  .run(Date.now(), txid, rawHex, expiredAt);

const DB = {
  prepare(sql) {
    let params = [];
    return {
      bind(...values) { params = values; return this; },
      async first() { return db.prepare(sql).get(...params) ?? null; },
      async run() {
        const r = db.prepare(sql).run(...params);
        return { success: true, meta: { changes: Number(r.changes) } };
      },
    };
  },
};
let fetchCalls = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { fetchCalls++; throw new Error('Unexpected scheduled network request'); };
async function runScheduled() {
  const tasks = [];
  worker.scheduled({}, { DB }, { waitUntil(p) { tasks.push(p); } });
  await Promise.all(tasks);
}

try {
  await runScheduled();
  const solution = db.prepare('SELECT * FROM solution WHERE id=1').get();
  assert.equal(fetchCalls, 0, 'expired claim lease must not cause scheduled broadcast');
  assert.equal(solution.claim_token, 'expired-owner', 'scheduled recovery leaves claim lease untouched');
  assert.equal(solution.claim_lease_until, expiredAt, 'expired lease timestamp remains unchanged');
  assert.equal(solution.claim_attempts, 1, 'no new claim attempt is created');
  assert.equal(solution.claim_status, 'NOT BROADCAST previous failure');
  assert.equal(solution.raw_hex, rawHex);
  assert.equal(solution.claim_txid, txid);
  console.log('PASS: expired claim lease is not automatically reacquired by scheduled recovery');
  console.log('PASS: no transaction is submitted and persisted transaction remains unchanged');
  console.log('ALL EXPIRED-LEASE BOUNDARY TESTS PASSED');
} finally {
  globalThis.fetch = originalFetch;
  db.close();
}
