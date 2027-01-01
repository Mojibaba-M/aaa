
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker from './src/index.js';

const rawHex = '020000000001' + 'cd'.repeat(80);
const txid = '34'.repeat(32);

function createDatabase() {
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

  return db;
}

function makeEnv(db, options = {}) {
  let failPendingOnce = options.failPendingOnce === true;

  const DB = {
    prepare(sql) {
      let params = [];

      return {
        bind(...values) {
          params = values;
          return this;
        },

        async first() {
          if (
            failPendingOnce &&
            sql.includes('UPDATE pending_claims')
          ) {
            failPendingOnce = false;
            throw new Error('simulated pending database failure');
          }

          return db.prepare(sql).get(...params) ?? null;
        },

        async run() {
          if (
            failPendingOnce &&
            sql.includes('UPDATE pending_claims')
          ) {
            failPendingOnce = false;
            throw new Error('simulated pending database failure');
          }

          const result = db.prepare(sql).run(...params);

          return {
            success: true,
            meta: { changes: Number(result.changes) },
          };
        },
      };
    },
  };

  return {
    DB,
    OPERATOR_ADDRESS: 'unused-in-this-test',
    FINDER_SHARE_SATS: '600000000',
    SLIPSTREAM_URL: '',
    REBAR_URL: '',
    ALLOW_PUBLIC_FALLBACK: 'true',
  };
}

async function runScheduled(env) {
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

const originalFetch = globalThis.fetch;
const originalConsoleError = console.error;

let fetchCalls = 0;

globalThis.fetch = async (url, options = {}) => {
  fetchCalls++;

  assert.equal(
    String(url),
    'https://mempool.space/api/tx',
    'Only the expected mocked broadcast endpoint is allowed'
  );

  assert.equal(options.method, 'POST');
  assert.equal(options.body, rawHex);

  return new Response(txid, { status: 200 });
};

console.error = (...args) => {
  // Expected in the simulated database-failure scenario.
  if (!String(args[0]).includes('Pending collision recovery failed:')) {
    originalConsoleError(...args);
  }
};

try {
  console.log('\n=== Pending recovery integration test ===\n');

  // Scenario 1: Invalid collision candidates must not create a solution.
  {
    const db = createDatabase();

    db.prepare(`
      INSERT INTO pending_claims
        (id, created_at, tame_herd, wild_herd, candidates, state)
      VALUES (1, ?, 10, 20, 'not-a-key,0,1', 'new')
    `).run(Date.now());

    const env = makeEnv(db);

    await runScheduled(env);

    const pending = db.prepare(
      'SELECT * FROM pending_claims WHERE id = 1'
    ).get();

    const solution = db.prepare(
      'SELECT * FROM solution WHERE id = 1'
    ).get();

    check(
      pending.state === 'invalid',
      'Invalid collision candidates are marked invalid'
    );

    check(
      pending.processing_token === null &&
      pending.processing_lease_until === null,
      'Invalid collision releases its processing lease'
    );

    check(
      pending.processing_attempts === 1,
      'Invalid collision increments processing_attempts once'
    );

    check(
      solution === undefined,
      'Invalid collision does not create a solution'
    );

    db.close();
  }

  // Scenario 2: Pending DB failure must not block an existing solution.
  {
    const db = createDatabase();

    db.prepare(`
      INSERT INTO pending_claims
        (id, created_at, tame_herd, wild_herd, candidates, state)
      VALUES (1, ?, 10, 20, '', 'new')
    `).run(Date.now());

    db.prepare(`
      INSERT INTO solution
        (id, found_at, privkey_hex, tame_herd, wild_herd,
         claim_txid, claim_status, raw_hex)
      VALUES (1, ?, '01', 10, 20, ?, 'NOT BROADCAST previous failure', ?)
    `).run(Date.now(), txid, rawHex);

    const env = makeEnv(db, { failPendingOnce: true });

    fetchCalls = 0;

    await runScheduled(env);

    const solution = db.prepare(
      'SELECT * FROM solution WHERE id = 1'
    ).get();

    check(
      solution.claim_status === 'NOT BROADCAST previous failure',
      'Scheduled recovery does not automatically claim or broadcast an existing solution'
    );

    check(
      solution.raw_hex === rawHex,
      'Pending failure does not alter the persisted transaction'
    );

    check(
      solution.claim_txid === txid,
      'Pending failure does not alter the persisted TXID'
    );

    check(
      solution.claim_token === null &&
      solution.claim_lease_until === null,
      'No claim lease is acquired during scheduled pending recovery'
    );

    check(
      solution.claim_attempts === 0,
      'Scheduled recovery does not increment claim attempts'
    );

    check(
      fetchCalls === 0,
      'Pending recovery failure causes no transaction broadcast'
    );

    const pending = db.prepare(
      'SELECT * FROM pending_claims WHERE id = 1'
    ).get();

    check(
    pending.state === 'new',
    'Pending collision remains available for a later recovery attempt'
     );

    db.close();
  }

  console.log('\nALL PENDING RECOVERY CHECKS PASSED');

} catch (error) {
  console.error('\nPENDING RECOVERY TEST FAILED');
  console.error(error);
  process.exitCode = 1;

} finally {
  globalThis.fetch = originalFetch;
  console.error = originalConsoleError;
}
