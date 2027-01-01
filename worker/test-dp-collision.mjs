
import { readFile } from 'node:fs/promises';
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
const TOKEN = 'dp-collision-local-test-token';
const TEST_SECRET = P.A + P.W / 2n;
const TEST_PUBKEY = Point.BASE
  .multiply(TEST_SECRET)
  .toHex(true);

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
    console.log(`PASS ${name}`);
  } else {
    failures++;
    console.error(
      `FAIL ${name}${detail ? `: ${detail}` : ''}`
    );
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

    point = Qp.add(
      Point.BASE.multiply(total)
    );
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
        batchId: 'collision-test-batch-0001',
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

async function waitForSolution(db, timeoutMs = 10000) {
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

async function main() {
  console.log('=== COLLISION TEST CONFIGURATION ===');

  console.log('Production DP_BITS:', P.DP_BITS);
  console.log('Test public key:', TEST_PUBKEY);
  console.log(
    'Test secret:',
    TEST_SECRET.toString(16).padStart(64, '0')
  );

  if (P.DP_BITS !== 26) {
    throw new Error('Unexpected production DP_BITS');
  }

  if (TEST_SECRET < P.A || TEST_SECRET >= P.A + P.W) {
    throw new Error('Test secret is outside puzzle interval');
  }

  console.log('\n=== BUILDING TEST WORKER ===');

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
        name: 'collision-test-config',

        setup(buildApi) {
          buildApi.onLoad(
            { filter: /params\.js$/ },
            async (args) => {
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

  const workerScript = result.outputFiles[0].text;

  console.log('Bundle size:', workerScript.length);

  const mfOptions = convertV4MiniflareOptions({
    workers: [
      {
        name: 'puzzle140-collision-test',
        script: workerScript,
        modules: true,
        compatibilityDate: '2026-01-01',
        d1Databases: {
          DB: 'dp-collision-test-db',
        },
      },
    ],
  });

  const mf = new Miniflare(mfOptions);

  try {
    console.log('\n=== INITIALIZING TEST DATABASE ===');

    const db = await mf.getD1Database('DB');

    const initialMigrationCount =
      await applySqlFile(db, initialMigrationPath);
    const idempotencyMigrationCount =
      await applySqlFile(db, idempotencyMigrationPath);

    console.log('Initial migration statements:', initialMigrationCount);
    console.log('DP idempotency migration statements:', idempotencyMigrationCount);

    await createHerd(db);

    console.log('Test database initialized.');

    // ---------------------------------------------------------
    // BUILD THE MATHEMATICAL COLLISION
    // ---------------------------------------------------------

    console.log('\n=== GENERATING TAME AND WILD DPs ===');

    const tameDP = makeDP(true);
    const wildDP = makeDP(false);

    console.log('Tame DP:', tameDP);
    console.log('Wild DP:', wildDP);

    check(
      'Tame and Wild have identical full X coordinates',
      tameDP.x === wildDP.x,
      `Tame=${tameDP.x}, Wild=${wildDP.x}`
    );

    check(
      'Both points use the same herd and index',
      tameDP.index === wildDP.index
    );

    check(
      'Test secret is inside puzzle interval',
      TEST_SECRET >= P.A &&
        TEST_SECRET < P.A + P.W
    );

    // ---------------------------------------------------------
    // SUBMIT BOTH POINTS THROUGH THE REAL WORKER ROUTE
    // ---------------------------------------------------------

    console.log('\n=== SUBMITTING COLLISION ===');

    const response = await submit(mf, [
      tameDP,
      wildDP,
    ]);

    console.log('HTTP status:', response.status);
    console.log('Worker response:', response.body);

    check(
      'Collision batch accepted by Worker',
      response.status === 200,
      JSON.stringify(response.body)
    );

    check(
      'First DP inserted exactly once',
      response.body.accepted === 1,
      `accepted=${response.body.accepted}`
    );

    // ---------------------------------------------------------
    // WAIT FOR waitUntil / PENDING RECOVERY
    // ---------------------------------------------------------

    console.log('\n=== WAITING FOR COLLISION RECOVERY ===');

    const resultState = await waitForSolution(db);

    const pending = resultState.pending;
    const solution = resultState.solution;

    console.log('Pending row:', pending);
    console.log('Solution row:', solution);

    check(
      'Pending collision was persisted',
      !!pending
    );

    check(
      'Pending collision reached verified state',
      !!pending && pending.state === 'verified',
      `state=${pending?.state}`
    );

    check(
      'Pending row identifies the expected herds',
      !!pending &&
        Number(pending.tame_herd) === HERD_ID &&
        Number(pending.wild_herd) === HERD_ID
    );

    check(
      'Candidate list contains the expected private key',
      !!pending &&
        String(pending.candidates)
          .split(',')
          .includes(TEST_SECRET.toString())
    );

    // ---------------------------------------------------------
    // VERIFY THE RECOVERED PRIVATE KEY
    // ---------------------------------------------------------

    console.log('\n=== VERIFYING RECOVERED KEY ===');

    const expectedHex =
      TEST_SECRET.toString(16).padStart(64, '0');

    check(
      'Solution row was created',
      !!solution
    );

    check(
      'Recovered private key exactly matches test secret',
      !!solution &&
        solution.privkey_hex === expectedHex,
      `expected=${expectedHex}, actual=${solution?.privkey_hex}`
    );

    check(
      'Solution status is KEY_FOUND',
      !!solution &&
        solution.claim_status === 'KEY_FOUND',
      `status=${solution?.claim_status}`
    );

    // ---------------------------------------------------------
    // VERIFY CLAIM WAS NOT STARTED
    // ---------------------------------------------------------

    console.log('\n=== VERIFYING CLAIM IS UNTOUCHED ===');

    check(
      'No raw transaction was created',
      !!solution && solution.raw_hex === null
    );

    check(
      'No transaction ID was created',
      !!solution && solution.claim_txid === null
    );

    check(
      'Claim processing attempts remain zero',
      !!solution &&
        Number(solution.claim_attempts) === 0,
      `claim_attempts=${solution?.claim_attempts}`
    );

    // ---------------------------------------------------------
    // VERIFY DATABASE COUNTERS
    // ---------------------------------------------------------

    const herdStats = await db.prepare(`
      SELECT dp_count, jumps
      FROM herds
      WHERE id = ?
    `).bind(HERD_ID).first();

    const dpCount = await db.prepare(`
      SELECT COUNT(*) AS count
      FROM dps
      WHERE herd = ?
    `).bind(HERD_ID).first();

    check(
      'Herd DP counter is one',
      Number(herdStats.dp_count) === 1,
      `dp_count=${herdStats.dp_count}`
    );

    check(
      'Herd jump counter is 777',
      Number(herdStats.jumps) === 777,
      `jumps=${herdStats.jumps}`
    );

    check(
      'Only one DP row exists for the collision',
      Number(dpCount.count) === 1,
      `count=${dpCount.count}`
    );

    // ---------------------------------------------------------
    // SUMMARY
    // ---------------------------------------------------------

    console.log('\n=== COLLISION TEST SUMMARY ===');
    console.log('Checks:', checks);
    console.log('Failures:', failures);

    if (failures > 0) {
      console.error('\nCOLLISION TEST FAILED');
      process.exitCode = 1;
    } else {
      console.log('\nALL COLLISION TESTS PASSED');
    }
  } finally {
    await mf.dispose();
  }
}

main().catch(error => {
  console.error('\nCOLLISION TEST CRASHED');
  console.error(error);
  process.exitCode = 1;
});
