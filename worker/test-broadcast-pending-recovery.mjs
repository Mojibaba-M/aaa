
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker from './src/index.js';

const db = new DatabaseSync(':memory:');

db.exec(`
  CREATE TABLE pending_claims (
    id INTEGER PRIMARY KEY,
    created_at INTEGER,
    tame_herd INTEGER,
    wild_herd INTEGER,
    candidates TEXT,
    state TEXT NOT NULL,
    processing_token TEXT,
    processing_lease_until INTEGER,
    processing_attempts INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE solution (
    id INTEGER PRIMARY KEY,
    found_at INTEGER,
    privkey_hex TEXT,
    tame_herd INTEGER,
    wild_herd INTEGER,
    claim_txid TEXT,
    claim_status TEXT,
    raw_hex TEXT,
    claim_token TEXT,
    claim_lease_until INTEGER,
    claim_attempts INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE herds (
    id INTEGER PRIMARY KEY,
    payout_addr TEXT
  );
`);

const rawHex = '020000000001' + 'ef'.repeat(80);
const txid = '56'.repeat(32);

db.prepare(`
  INSERT INTO pending_claims
    (id, created_at, tame_herd, wild_herd,
     candidates, state, processing_attempts)
  VALUES (1, ?, 10, 20, '', 'verified', 2)
`).run(Date.now());

db.prepare(`
  INSERT INTO solution
    (id, found_at, privkey_hex, tame_herd, wild_herd,
     claim_txid, claim_status, raw_hex, claim_attempts)
  VALUES (1, ?, '01', 10, 20, ?, 'BROADCAST previous success', ?, 2)
`).run(Date.now(), txid, rawHex);

const DB = {
  prepare(sql) {
    let params = [];

    return {
      bind(...values) {
        params = values;
        return this;
      },

      async first() {
        return db.prepare(sql).get(...params) ?? null;
      },

      async run() {
        const result = db.prepare(sql).run(...params);

        return {
          success: true,
          meta: {
            changes: Number(result.changes),
          },
        };
      },
    };
  },
};

const env = {
  DB,
  OPERATOR_ADDRESS: 'unused-in-this-test',
  FINDER_SHARE_SATS: '600000000',
  SLIPSTREAM_URL: '',
  REBAR_URL: '',
  ALLOW_PUBLIC_FALLBACK: 'true',
};

let fetchCalls = 0;

const originalFetch = globalThis.fetch;

globalThis.fetch = async () => {
  fetchCalls++;
  throw new Error('Unexpected network request in recovery test');
};

async function runScheduled() {
  const promises = [];

  worker.scheduled({}, env, {
    waitUntil(promise) {
      promises.push(promise);
    },
  });

  await Promise.all(promises);
}

function check(condition, message) {
  assert.ok(condition, message);
  console.log('PASS', message);
}

try {
  console.log('\n=== Broadcast / Pending recovery test ===\n');

  await runScheduled();

  const pending = db.prepare(
    'SELECT * FROM pending_claims WHERE id = 1'
  ).get();

  const solution = db.prepare(
    'SELECT * FROM solution WHERE id = 1'
  ).get();

  check(
    pending.state === 'done',
    'Previously broadcast solution completes verified pending claim'
  );

  check(
    pending.processing_token === null &&
    pending.processing_lease_until === null,
    'Pending processing lease remains cleared'
  );

  check(
    solution.claim_status.startsWith('BROADCAST'),
    'Original broadcast status remains unchanged'
  );

  check(
    solution.raw_hex === rawHex &&
    solution.claim_txid === txid,
    'Original transaction bytes and TXID remain unchanged'
  );

  check(
    solution.claim_attempts === 2,
    'No additional claim attempt is created'
  );

  check(
    fetchCalls === 0,
    'Previously accepted transaction is never rebroadcast'
  );

  console.log('\nALL BROADCAST / PENDING RECOVERY CHECKS PASSED');

} catch (error) {
  console.error('\nBROADCAST / PENDING RECOVERY TEST FAILED');
  console.error(error);
  process.exitCode = 1;

} finally {
  globalThis.fetch = originalFetch;
  db.close();
}
