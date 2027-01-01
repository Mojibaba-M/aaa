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

const rawHex = '020000000001' + 'ab'.repeat(80);
const txid = '12'.repeat(32);
db.prepare(`INSERT INTO pending_claims
  (id, created_at, tame_herd, wild_herd, candidates, state)
  VALUES (1, ?, 1, 2, '', 'verified')`).run(Date.now());
db.prepare(`INSERT INTO solution
  (id, found_at, privkey_hex, tame_herd, wild_herd, claim_txid,
   claim_status, raw_hex, claim_attempts)
  VALUES (1, ?, '01', 1, 2, ?, 'NOT BROADCAST previous failure', ?, 0)`)
  .run(Date.now(), txid, rawHex);

const DB = {
  prepare(sql) {
    let params = [];
    return {
      bind(...values) { params = values; return this; },
      async first() { return db.prepare(sql).get(...params) ?? null; },
      async run() {
        const result = db.prepare(sql).run(...params);
        return { success: true, meta: { changes: Number(result.changes) } };
      },
    };
  },
};
const env = { DB };
let fetchCalls = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { fetchCalls++; throw new Error('Unexpected scheduled network request'); };

async function runScheduled() {
  const tasks = [];
  worker.scheduled({}, env, { waitUntil(p) { tasks.push(p); } });
  await Promise.all(tasks);
}

try {
  await runScheduled();
  const solution = db.prepare('SELECT * FROM solution WHERE id=1').get();
  assert.equal(fetchCalls, 0, 'scheduled recovery must never broadcast');
  assert.equal(solution.raw_hex, rawHex, 'persisted transaction bytes remain unchanged');
  assert.equal(solution.claim_txid, txid, 'persisted TXID remains unchanged');
  assert.equal(solution.claim_status, 'NOT BROADCAST previous failure', 'claim status remains unchanged');
  assert.equal(solution.claim_attempts, 0, 'scheduled recovery does not acquire a claim attempt');
  assert.equal(solution.claim_token, null, 'no claim lease is acquired');
  console.log('PASS: scheduled recovery never broadcasts a persisted solution');
  console.log('PASS: raw transaction, TXID and claim state remain unchanged');
  console.log('ALL SCHEDULED CLAIM-BOUNDARY TESTS PASSED');
} finally {
  globalThis.fetch = originalFetch;
  db.close();
}
