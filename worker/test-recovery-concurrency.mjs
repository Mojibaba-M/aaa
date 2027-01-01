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
const rawHex = '020000000001' + 'fa'.repeat(80);
const txid = '78'.repeat(32);
db.prepare(`INSERT INTO pending_claims
  (id, created_at, tame_herd, wild_herd, candidates, state)
  VALUES (1, ?, 10, 20, '', 'verified')`).run(Date.now());
db.prepare(`INSERT INTO solution
  (id, found_at, privkey_hex, tame_herd, wild_herd, claim_txid,
   claim_status, raw_hex, claim_token, claim_lease_until, claim_attempts)
  VALUES (1, ?, '01', 10, 20, ?, 'NOT BROADCAST previous failure', ?, 'active-lease', ?, 1)`)
  .run(Date.now(), txid, rawHex, Date.now() + 60_000);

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
  await Promise.all([runScheduled(), runScheduled()]);
  const solution = db.prepare('SELECT * FROM solution WHERE id=1').get();
  assert.equal(fetchCalls, 0, 'concurrent scheduled runs never broadcast');
  assert.equal(solution.claim_attempts, 1, 'scheduled runs do not acquire a second claim attempt');
  assert.equal(solution.claim_token, 'active-lease', 'existing claim lease is untouched');
  assert.equal(solution.claim_status, 'NOT BROADCAST previous failure');
  assert.equal(solution.raw_hex, rawHex);
  assert.equal(solution.claim_txid, txid);
  console.log('PASS: concurrent scheduled recovery does not invoke claim/broadcast');
  console.log('PASS: existing claim lease and immutable transaction remain unchanged');
  console.log('ALL CONCURRENT SCHEDULED-BOUNDARY TESTS PASSED');
} finally {
  globalThis.fetch = originalFetch;
  db.close();
}
