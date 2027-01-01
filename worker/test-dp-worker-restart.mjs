
import { readFile } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import {
  Miniflare,
  convertV4MiniflareOptions,
} from 'miniflare';

import * as secp from '@noble/secp256k1';
import * as P from '../web/engine/params.js';

const Point = secp.Point;

const HERD_ID = 7004;
const TOKEN = 'dp-restart-local-test-token';
const TEST_SECRET = P.A + P.W / 2n;
const TEST_PUBKEY = Point.BASE.multiply(TEST_SECRET).toHex(true);

const PERSIST_PATH = mkdtempSync(
  path.join(os.tmpdir(), 'puzzle140-dp-worker-restart-')
);

const scriptPath = fileURLToPath(
  new URL('./src/index.js', import.meta.url)
);

const initialMigrationPath =
  new URL('./migrations/0001_initial_schema.sql', import.meta.url);
const idempotencyMigrationPath =
  new URL('./migrations/0002_dp_batch_idempotency.sql', import.meta.url);

let checks = 0;
let failures = 0;
let configPatched = false;

function check(name, condition, detail = '') {
  checks++;

  if (condition) {
    console.log(`PASS: ${name}`);
  } else {
    failures++;
    console.error(`FAIL: ${name}${detail ? ': ' + detail : ''}`);
  }
}

async function applySqlFile(db, path) {
  const sql = await readFile(path, 'utf8');

  const statements = sql
    .replace(/^\s*--.*$/gm, '')
    .split(';')
    .map(s => s.trim())
    .filter(Boolean);

  for (const statement of statements) {
    await db.prepare(statement).run();
  }

  return statements.length;
}

async function createHerd(db) {
  await db.prepare(`
    INSERT INTO herds (
      id, token, payout_addr, created_at, last_seen
    )
    VALUES (?, ?, ?, ?, ?)
  `).bind(
    HERD_ID,
    TOKEN,
    'test-payout-address',
    Date.now(),
    Date.now()
  ).run();
}

function startOffset(herd, idx, tame) {
  const g =
    BigInt(herd) * BigInt(P.HERD_SIZE) + BigInt(idx);

  const base = g * P.SPACING;

  return tame ? P.W / 2n + base : base;
}

function makeDP(tame) {
  const index = 0;
  const dist = 1n;

  const total =
    startOffset(HERD_ID, index, tame) + dist;

  let point;

  if (tame) {
    point = Point.BASE.multiply(total);
  } else {
    const Q = Point.fromHex(TEST_PUBKEY);

    const Qp = Q.add(
      Point.BASE.multiply(P.A).negate()
    );

    point = Qp.add(Point.BASE.multiply(total));
  }

  return {
    x: point.toHex(true).slice(2).toLowerCase(),
    tame,
    index,
    dist: dist.toString(),
  };
}

async function submit(mf, dps) {
  const response = await mf.dispatchFetch(
    'https://puzzle140.test/api/dp',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        herdId: HERD_ID,
        token: TOKEN,
        batchId: 'restart-test-batch-0001',
        jumps: 777,
        dps,
      }),
    }
  );

  return {
    status: response.status,
    body: await response.json(),
  };
}

function createMiniflare(workerScript) {
  const options = convertV4MiniflareOptions({
    workers: [
      {
        name: 'puzzle140-restart-test',
        script: workerScript,
        modules: true,
        compatibilityDate: '2026-01-01',
        d1Databases: {
          DB: 'dp-worker-restart-test-db',
        },
      },
    ],

    resourcePersistencePath: PERSIST_PATH,
  });

  return new Miniflare(options);
}

async function readSolution(db) {
  return db.prepare(`
    SELECT
      privkey_hex,
      tame_herd,
      wild_herd,
      claim_status,
      raw_hex,
      claim_txid,
      claim_attempts
    FROM solution
    WHERE id = 1
  `).first();
}

async function readPending(db) {
  return db.prepare(`
    SELECT
      candidates,
      state,
      tame_herd,
      wild_herd,
      processing_attempts,
      processing_token,
      processing_lease_until
    FROM pending_claims
    WHERE id = 1
  `).first();
}

async function waitForSolution(db, timeoutMs = 15000) {
  const started = Date.now();

  while (Date.now() - started < timeoutMs) {
    const solution = await readSolution(db);
    const pending = await readPending(db);

    if (solution || (pending && pending.state === 'invalid')) {
      return { solution, pending };
    }

    await new Promise(resolve => setTimeout(resolve, 50));
  }

  return {
    solution: await readSolution(db),
    pending: await readPending(db),
  };
}

async function buildTestWorker() {
  const result = await build({
    entryPoints: [scriptPath],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    outfile: 'index.mjs',
    conditions: ['workerd', 'browser'],
    sourcemap: false,

    plugins: [
      {
        name: 'restart-test-config',

        setup(buildApi) {
          buildApi.onLoad(
            { filter: /params\.js$/ },
            async args => {
              const normalized =
                args.path.replace(/\\/g, '/');

              if (!normalized.endsWith('/web/engine/params.js')) {
                return null;
              }

              let contents = await readFile(args.path, 'utf8');

              const dpDeclaration =
                'export const DP_BITS = 26;';

              if (!contents.includes(dpDeclaration)) {
                throw new Error('DP_BITS declaration not found');
              }

              contents = contents.replace(
                dpDeclaration,
                'export const DP_BITS = 0;'
              );

              const pubkeyPattern =
                /export const TARGET_PUBKEY\s*=\s*'[^']+';/;

              if (!pubkeyPattern.test(contents)) {
                throw new Error('TARGET_PUBKEY declaration not found');
              }

              contents = contents.replace(
                pubkeyPattern,
                `export const TARGET_PUBKEY = '${TEST_PUBKEY}';`
              );

              configPatched = true;

              console.log(
                'TEST ONLY: DP_BITS=0 and test public key installed.'
              );

              return {
                contents,
                loader: 'js',
              };
            }
          );
        },
      },
    ],
  });

  if (!result.outputFiles?.length || !configPatched) {
    throw new Error('Test Worker bundle was not correctly generated');
  }

  return result.outputFiles[0].text;
}

async function main() {
  let mf1;
  let mf2;

  console.log('=== WORKER RESTART TEST ===');
  console.log('Production DP_BITS:', P.DP_BITS);
  console.log('Persistence path:', PERSIST_PATH);

  if (P.DP_BITS !== 26) {
    throw new Error('Unexpected production DP_BITS');
  }

  if (TEST_SECRET < P.A || TEST_SECRET >= P.A + P.W) {
    throw new Error('Test secret outside puzzle interval');
  }

  // This directory belongs exclusively to this test.
  rmSync(PERSIST_PATH, {
    recursive: true,
    force: true,
  });

  try {
    console.log('\n=== BUILDING TEST WORKER ===');

    const workerScript = await buildTestWorker();

    console.log('Bundle size:', workerScript.length);

    // -------------------------------------------------------
    // FIRST WORKER INSTANCE
    // -------------------------------------------------------

    console.log('\n=== FIRST WORKER INSTANCE ===');

    mf1 = createMiniflare(workerScript);

    const db1 = await mf1.getD1Database('DB');

    await applySqlFile(db1, initialMigrationPath);
    await applySqlFile(db1, idempotencyMigrationPath);

    await createHerd(db1);

    console.log('PASS: First database initialized');

    // -------------------------------------------------------
    // GENERATE AND SUBMIT COLLISION
    // -------------------------------------------------------

    console.log('\n=== GENERATING COLLISION ===');

    const tameDP = makeDP(true);
    const wildDP = makeDP(false);

    check(
      'Tame and Wild coordinates match',
      tameDP.x === wildDP.x
    );

    console.log('\n=== SUBMITTING COLLISION ===');

    const response = await submit(mf1, [tameDP, wildDP]);

    console.log('HTTP status:', response.status);
    console.log('Worker response:', response.body);

    check(
      'Worker accepted collision',
      response.status === 200,
      JSON.stringify(response.body)
    );

    check(
      'Exactly one DP inserted',
      response.body.accepted === 1
    );

    // -------------------------------------------------------
    // WAIT FOR RECOVERY
    // -------------------------------------------------------

    console.log('\n=== WAITING FOR COLLISION RECOVERY ===');

    const beforeRestart = await waitForSolution(db1);

    console.log('Pending:', beforeRestart.pending);
    console.log('Solution:', beforeRestart.solution);

    const expectedHex =
      TEST_SECRET.toString(16).padStart(64, '0');

    check(
      'Pending collision reached verified state',
      beforeRestart.pending?.state === 'verified'
    );

    check(
      'Solution created before restart',
      !!beforeRestart.solution
    );

    check(
      'Test key recovered before restart',
      beforeRestart.solution?.privkey_hex === expectedHex
    );

    check(
      'Claim not started before restart',
      beforeRestart.solution?.claim_status === 'KEY_FOUND' &&
      beforeRestart.solution?.raw_hex === null &&
      beforeRestart.solution?.claim_txid === null &&
      Number(beforeRestart.solution?.claim_attempts) === 0
    );

    // -------------------------------------------------------
    // DISPOSE FIRST WORKER
    // -------------------------------------------------------

    console.log('\n=== DISPOSING FIRST WORKER ===');

    await mf1.dispose();
    mf1 = null;

    console.log('PASS: First Worker disposed');

    // -------------------------------------------------------
    // CREATE SECOND WORKER WITH SAME PERSISTENCE
    // -------------------------------------------------------

    console.log('\n=== RESTARTING WORKER ===');

    mf2 = createMiniflare(workerScript);

    const db2 = await mf2.getD1Database('DB');

    console.log('PASS: Second Worker created');

    // IMPORTANT:
    // Do NOT run schema or migrations again.
    // The database must be recovered as it was.

    // -------------------------------------------------------
    // VERIFY PERSISTED DATA
    // -------------------------------------------------------

    console.log('\n=== VERIFYING DATA AFTER RESTART ===');

    const afterPending = await readPending(db2);
    const afterSolution = await readSolution(db2);

    console.log('Pending after restart:', afterPending);
    console.log('Solution after restart:', afterSolution);

    check(
      'Pending row survived restart',
      !!afterPending
    );

    check(
      'Pending state survived restart',
      afterPending?.state === 'verified'
    );

    check(
      'Pending candidate survived restart',
      String(afterPending?.candidates || '')
        .split(',')
        .includes(TEST_SECRET.toString())
    );

    check(
      'Pending processing attempts survived restart',
      Number(afterPending?.processing_attempts) >= 1
    );

    check(
      'Solution row survived restart',
      !!afterSolution
    );

    check(
      'Private key survived restart exactly',
      afterSolution?.privkey_hex === expectedHex
    );

    check(
      'Solution status survived restart',
      afterSolution?.claim_status === 'KEY_FOUND'
    );

    // -------------------------------------------------------
    // VERIFY KEY MATHEMATICALLY
    // -------------------------------------------------------

    console.log('\n=== VERIFYING RECOVERED KEY ===');

    const recoveredPoint = Point.BASE.multiply(
      BigInt('0x' + afterSolution.privkey_hex)
    );

    check(
      'Recovered key produces expected public key',
      recoveredPoint.toHex(true) === TEST_PUBKEY
    );

    // -------------------------------------------------------
    // VERIFY DP AND HERD COUNTERS
    // -------------------------------------------------------

    const herd = await db2.prepare(`
      SELECT dp_count, jumps, token
      FROM herds
      WHERE id = ?
    `).bind(HERD_ID).first();

    const dpCount = await db2.prepare(`
      SELECT COUNT(*) AS count
      FROM dps
      WHERE herd = ?
    `).bind(HERD_ID).first();

    check(
      'Herd record survived restart',
      !!herd && herd.token === TOKEN
    );

    check(
      'Herd DP counter survived restart',
      Number(herd?.dp_count) === 1
    );

    check(
      'Herd jump counter survived restart',
      Number(herd?.jumps) === 777
    );

    check(
      'Distinguished point survived restart',
      Number(dpCount?.count) === 1
    );

    // -------------------------------------------------------
    // VERIFY CLAIM WAS NEVER STARTED
    // -------------------------------------------------------

    console.log('\n=== VERIFYING CLAIM IS UNTOUCHED ===');

    check(
      'No raw transaction after restart',
      afterSolution?.raw_hex === null
    );

    check(
      'No transaction ID after restart',
      afterSolution?.claim_txid === null
    );

    check(
      'Claim attempts remain zero',
      Number(afterSolution?.claim_attempts) === 0
    );

    // -------------------------------------------------------
    // SUMMARY
    // -------------------------------------------------------

    console.log('\n=== WORKER RESTART TEST SUMMARY ===');
    console.log('Checks:', checks);
    console.log('Failures:', failures);

    if (failures > 0) {
      console.error('\nWORKER RESTART TEST FAILED');
      process.exitCode = 1;
    } else {
      console.log('\nALL WORKER RESTART TESTS PASSED');
    }
  } finally {
    if (mf1) await mf1.dispose();
    if (mf2) await mf2.dispose();
    rmSync(PERSIST_PATH, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error('\nWORKER RESTART TEST CRASHED');
  console.error(error);
  process.exitCode = 1;
});
