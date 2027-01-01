
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import {
  Miniflare,
  convertV4MiniflareOptions,
} from 'miniflare';

import * as secp from '@noble/secp256k1';
import * as P from '../web/engine/params.js';

const Point = secp.Point;

const HERD_IDS = [7001, 7002, 7003, 7004, 7005, 7006];
const TOKEN = 'dp-validation-local-test-token';
const FORGED_X = '00'.repeat(32);

const scriptPath = fileURLToPath(
  new URL('./src/index.js', import.meta.url)
);

const schemaPath = new URL('./schema.sql', import.meta.url);

const ORDER =
  0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;

let checks = 0;
let failures = 0;
let testConfigPatched = false;

function check(name, condition, detail = '') {
  checks++;

  if (condition) {
    console.log(`PASS ${name}`);
  } else {
    failures++;
    console.error(`FAIL ${name}${detail ? `: ${detail}` : ''}`);
  }
}

function forgedDP(overrides = {}) {
  return {
    x: FORGED_X,
    tame: true,
    index: 0,
    dist: '1',
    ...overrides,
  };
}


let batchSequence = 0;

async function submit(
  mf,
  herdId,
  dps,
  jumps = 100,
  batchId = `test-batch-${String(++batchSequence).padStart(8, '0')}`
) {
  const response = await mf.dispatchFetch(
    'https://puzzle140.test/api/dp',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        herdId,
        token: TOKEN,
        batchId,
        jumps,
        dps,
      }),
    }
  );

  return {
    status: response.status,
    body: await response.json(),
    batchId,
  };
}


async function countDPs(db, herdId) {
  const row = await db.prepare(
    'SELECT COUNT(*) AS count FROM dps WHERE herd = ?'
  ).bind(herdId).first();

  return Number(row.count);
}

async function getBadDPs(db, herdId) {
  const row = await db.prepare(
    'SELECT bad_dps FROM herds WHERE id = ?'
  ).bind(herdId).first();

  return Number(row.bad_dps);
}

async function getHerdStats(db, herdId) {
  return db.prepare(
    'SELECT dp_count, jumps FROM herds WHERE id = ?'
  ).bind(herdId).first();
}

async function createHerd(db, herdId) {
  await db.prepare(`
    INSERT INTO herds (
      id, token, payout_addr, created_at, last_seen
    )
    VALUES (?, ?, ?, ?, ?)
  `).bind(
    herdId,
    TOKEN,
    'test-payout-address',
    Date.now(),
    Date.now()
  ).run();
}

// Same start-offset formula used by Worker.startOffset().
function startOffset(herdId, index, tame) {
  const g =
    BigInt(herdId) * BigInt(P.HERD_SIZE) + BigInt(index);

  const base = g * P.SPACING;

  return tame ? (P.W / 2n) + base : base;
}

// Generate a mathematically valid DP using the same equations
// as Worker.verifyDP(). DP_BITS is zero only in the test bundle.
function makeValidDP(herdId, tame, index = 0, dist = 1n) {
  const total =
    startOffset(herdId, index, tame) + dist;

  let point;

  if (tame) {
    point = Point.BASE.multiply(total % ORDER);
  } else {
    const Q = Point.fromHex(P.TARGET_PUBKEY);

    const Qp = Q.add(
      Point.BASE.multiply(P.A % ORDER).negate()
    );

    point = Qp.add(
      Point.BASE.multiply(total % ORDER)
    );
  }

  return {
    x: point.toHex(true).slice(2).toLowerCase(),
    tame,
    index,
    dist: dist.toString(),
  };
}

async function main() {
  console.log('=== BUILDING TEST WORKER BUNDLE ===');

  console.log('Production DP_BITS:', P.DP_BITS);

  if (P.DP_BITS !== 26) {
    throw new Error(
      `Unexpected production DP_BITS=${P.DP_BITS}; expected 26`
    );
  }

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
        name: 'test-only-dp-bits-override',

        setup(buildApi) {
          buildApi.onLoad(
            { filter: /params\.js$/ },
            async (args) => {
              const normalizedPath =
                args.path.replace(/\\/g, '/');

              if (!normalizedPath.endsWith('/web/engine/params.js')) {
                return null;
              }

              let contents = await readFile(args.path, 'utf8');

              const original = 'export const DP_BITS = 26;';
              const replacement = 'export const DP_BITS = 0;';

              if (!contents.includes(original)) {
                throw new Error(
                  'Could not find exact production DP_BITS declaration'
                );
              }

              contents = contents.replace(original, replacement);

              testConfigPatched = true;

              console.log(
                'TEST ONLY: Worker bundle DP_BITS overridden to 0.'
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

  if (!result.outputFiles?.length) {
    throw new Error('esbuild did not produce a Worker bundle');
  }

  if (!testConfigPatched) {
    throw new Error(
      'Test config override did not run. Refusing to run with production DP_BITS.'
    );
  }

  const workerScript = result.outputFiles[0].text;

  console.log('Worker bundle created in memory.');
  console.log('Bundle size:', workerScript.length, 'characters');

  const mfOptions = convertV4MiniflareOptions({
    workers: [
      {
        name: 'puzzle140-test',
        script: workerScript,
        modules: true,
        compatibilityDate: '2026-01-01',
        d1Databases: {
          DB: 'dp-validation-test-db',
        },
      },
    ],
  });

  const mf = new Miniflare(mfOptions);

  try {
    console.log('\n=== INITIALIZING D1 ===');

    const db = await mf.getD1Database('DB');

    const schema = await readFile(schemaPath, 'utf8');

    const statements = schema
      .replace(/^\s*--.*$/gm, '')
      .split(';')
      .map(s => s.trim())
      .filter(Boolean);

    for (const statement of statements) {
      await db.prepare(statement).run();
    }

    console.log(
      'Schema initialized:',
      statements.length,
      'SQL statements'
    );

    for (const id of HERD_IDS) {
      await createHerd(db, id);
    }

    console.log('D1 initialized.');

    // ---------------------------------------------------------
    // NEGATIVE TESTS
    // ---------------------------------------------------------

    console.log('\n=== NEGATIVE DP VALIDATION TESTS ===');

    const mixed = await submit(mf, 7001, [
      {
        x: 'invalid',
        tame: true,
        index: 0,
        dist: '1',
      },
      forgedDP(),
    ]);

    check(
      'Mixed batch is rejected',
      mixed.status === 400,
      `HTTP ${mixed.status}: ${JSON.stringify(mixed.body)}`
    );

    const mixedStored = await countDPs(db, 7001);

    check(
      'Rejected mixed batch stores no DP',
      mixedStored === 0,
      `Stored ${mixedStored}`
    );

    const invalidTame = await submit(mf, 7002, [
      forgedDP({ tame: 'false', index: 1 }),
    ]);

    check(
      'String tame value is rejected',
      invalidTame.status === 400,
      `HTTP ${invalidTame.status}: ${JSON.stringify(invalidTame.body)}`
    );

    const tameStored = await countDPs(db, 7002);

    check(
      'Non-boolean tame stores no DP',
      tameStored === 0,
      `Stored ${tameStored}`
    );

    const forged = await submit(mf, 7003, [
      forgedDP(),
    ]);

    check(
      'Standalone forged DP is rejected',
      forged.status === 400,
      `HTTP ${forged.status}: ${JSON.stringify(forged.body)}`
    );

    const forgedStored = await countDPs(db, 7003);

    check(
      'Forged DP stores no row',
      forgedStored === 0,
      `Stored ${forgedStored}`
    );

    for (const id of [7001, 7002, 7003]) {
      const bad = await getBadDPs(db, id);

      check(
        `Invalid submission increments bad_dps for herd ${id}`,
        bad === 1,
        `bad_dps=${bad}`
      );
    }

    // ---------------------------------------------------------
    // POSITIVE TAME TEST
    // ---------------------------------------------------------

    console.log('\n=== VALID TAME DP TEST ===');

    const tameDP = makeValidDP(7004, true, 0, 1n);

    console.log('Generated Tame DP:', {
      x: tameDP.x,
      tame: tameDP.tame,
      index: tameDP.index,
      dist: tameDP.dist,
    });

    const tameResult = await submit(
      mf,
      7004,
      [tameDP],
      321
    );

    check(
      'Valid Tame DP is accepted',
      tameResult.status === 200 &&
        tameResult.body.accepted === 1,
      `HTTP ${tameResult.status}: ${JSON.stringify(tameResult.body)}`
    );

    const tameCount = await countDPs(db, 7004);

    check(
      'Valid Tame DP is stored',
      tameCount === 1,
      `Stored ${tameCount}`
    );

    const tameKeyWidth = await db.prepare(
      'SELECT length(xkey) AS n FROM dps WHERE herd = ?'
    ).bind(7004).first();
    check(
      'Tame DP identity stores the complete 32-byte X coordinate',
      Number(tameKeyWidth?.n) === 32,
      `Stored ${tameKeyWidth?.n} bytes`
    );

    const tameStats = await getHerdStats(db, 7004);

    // Idempotency: retrying the exact same batch must not
    // insert DPs or increment herd statistics twice.

    const tameBatchId = tameResult.batchId;

    const tameRetry = await submit(
      mf,
      7004,
      [tameDP],
      321,
      tameBatchId
    );

    check(
      'Duplicate batch retry is acknowledged',
      tameRetry.status === 200 &&
        tameRetry.body.duplicate === true &&
        tameRetry.body.accepted === 1,
      `HTTP ${tameRetry.status}: ${JSON.stringify(tameRetry.body)}`
    );

    const tameStatsAfterRetry = await getHerdStats(db, 7004);

    check(
      'Duplicate batch does not increment statistics twice',
      Number(tameStatsAfterRetry.dp_count) === 1 &&
        Number(tameStatsAfterRetry.jumps) === 321,
      `dp_count=${tameStatsAfterRetry.dp_count}, jumps=${tameStatsAfterRetry.jumps}`
    );

    // Reusing the same batch ID with different content must fail.

    const changedBatch = await submit(
      mf,
      7004,
      [tameDP],
      999,
      tameBatchId
    );

    check(
      'Reused batch ID with different content is rejected',
      changedBatch.status === 409,
      `HTTP ${changedBatch.status}: ${JSON.stringify(changedBatch.body)}`
    );

    const tameStatsAfterConflict = await getHerdStats(db, 7004);

    check(
      'Conflicting batch does not change herd statistics',
      Number(tameStatsAfterConflict.dp_count) === 1 &&
        Number(tameStatsAfterConflict.jumps) === 321
    );


    check(
      'Tame dp_count and jumps are updated',
      Number(tameStats.dp_count) === 1 &&
        Number(tameStats.jumps) === 321,
      `dp_count=${tameStats.dp_count}, jumps=${tameStats.jumps}`
    );

    check(
      'Valid Tame DP does not increment bad_dps',
      await getBadDPs(db, 7004) === 0
    );

    // ---------------------------------------------------------
    // POSITIVE WILD TEST
    // ---------------------------------------------------------

    console.log('\n=== VALID WILD DP TEST ===');

    const wildDP = makeValidDP(7005, false, 0, 1n);

    console.log('Generated Wild DP:', {
      x: wildDP.x,
      tame: wildDP.tame,
      index: wildDP.index,
      dist: wildDP.dist,
    });

    const wildResult = await submit(
      mf,
      7005,
      [wildDP],
      654
    );

    check(
      'Valid Wild DP is accepted',
      wildResult.status === 200 &&
        wildResult.body.accepted === 1,
      `HTTP ${wildResult.status}: ${JSON.stringify(wildResult.body)}`
    );

    const wildCount = await countDPs(db, 7005);

    check(
      'Valid Wild DP is stored',
      wildCount === 1,
      `Stored ${wildCount}`
    );

    const wildKeyWidth = await db.prepare(
      'SELECT length(xkey) AS n FROM dps WHERE herd = ?'
    ).bind(7005).first();
    check(
      'Wild DP identity stores the complete 32-byte X coordinate',
      Number(wildKeyWidth?.n) === 32,
      `Stored ${wildKeyWidth?.n} bytes`
    );

    const wildStats = await getHerdStats(db, 7005);

    check(
      'Wild dp_count and jumps are updated',
      Number(wildStats.dp_count) === 1 &&
        Number(wildStats.jumps) === 654,
      `dp_count=${wildStats.dp_count}, jumps=${wildStats.jumps}`
    );

    check(
      'Valid Wild DP does not increment bad_dps',
      await getBadDPs(db, 7005) === 0
    );

    // ---------------------------------------------------------
    // SUMMARY
    // ---------------------------------------------------------

  
    // ---------------------------------------------------------
    // INTERRUPTED BATCH RECOVERY TEST
    // ---------------------------------------------------------

    console.log('\n=== INTERRUPTED BATCH RECOVERY TEST ===');

    const recoveryHerdId = 7006;
    const recoveryBatchId = 'recovery-batch-7006-0001';
    const recoveryJumps = 777;

    const recoveryDP = makeValidDP(
      recoveryHerdId,
      true,
      0,
      1n
    );

    const canonical = {
      herdId: recoveryHerdId,
      jumps: recoveryJumps,
      dps: [{
        x: recoveryDP.x.toLowerCase(),
        tame: recoveryDP.tame,
        index: recoveryDP.index,
        dist: String(recoveryDP.dist),
      }],
    };

    const recoveryHash = createHash('sha256')
      .update(JSON.stringify(canonical))
      .digest('hex');

    const recoveryNow = Date.now();

    // Simulate a batch that was started but interrupted.
    await db.prepare(`
      INSERT INTO dp_batches (
        herd_id,
        batch_id,
        content_hash,
        jumps,
        status,
        accepted,
        lease_token,
        lease_until,
        created_at
      )
      VALUES (?, ?, ?, ?, 'processing', 0, ?, ?, ?)
    `).bind(
      recoveryHerdId,
      recoveryBatchId,
      recoveryHash,
      recoveryJumps,
      'expired-test-lease',
      recoveryNow - 1000,
      recoveryNow - 5000
    ).run();

    // Simulate the DP being inserted before the interruption.
    const recoveryXkey = Buffer.from(
      recoveryDP.x,
      'hex'
    );

    await db.prepare(`
      INSERT INTO dps (
        xkey,
        tame,
        herd,
        idx,
        dist,
        ts,
        batch_id
      )
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(
      recoveryXkey,
      1,
      recoveryHerdId,
      recoveryDP.index,
      recoveryDP.dist,
      recoveryNow - 5000,
      recoveryBatchId
    ).run();

    const recoveryBefore = await getHerdStats(
      db,
      recoveryHerdId
    );

    check(
      'Interrupted batch has a partial DP but no herd statistics',
      Number(recoveryBefore.dp_count) === 0 &&
        Number(recoveryBefore.jumps) === 0
    );

    // Retry the exact same batch after its lease expired.
    const recovered = await submit(
      mf,
      recoveryHerdId,
      [recoveryDP],
      recoveryJumps,
      recoveryBatchId
    );

    check(
      'Expired batch lease is successfully recovered',
      recovered.status === 200 &&
        recovered.body.accepted === 1 &&
        recovered.body.duplicate === false,
      `HTTP ${recovered.status}: ${JSON.stringify(recovered.body)}`
    );

    const recoveryAfter = await getHerdStats(
      db,
      recoveryHerdId
    );

    check(
      'Recovered batch updates herd statistics exactly once',
      Number(recoveryAfter.dp_count) === 1 &&
        Number(recoveryAfter.jumps) === recoveryJumps,
      `dp_count=${recoveryAfter.dp_count}, jumps=${recoveryAfter.jumps}`
    );

    const recoveryBatch = await db.prepare(`
      SELECT status, accepted, lease_token, lease_until
        FROM dp_batches
       WHERE herd_id = ? AND batch_id = ?
    `).bind(
      recoveryHerdId,
      recoveryBatchId
    ).first();

    check(
      'Recovered batch is marked completed',
      recoveryBatch &&
        recoveryBatch.status === 'completed' &&
        Number(recoveryBatch.accepted) === 1 &&
        recoveryBatch.lease_token === null &&
        recoveryBatch.lease_until === null
    );

    const recoveryDPCount = await countDPs(
      db,
      recoveryHerdId
    );

    check(
      'Recovery does not create a duplicate DP row',
      recoveryDPCount === 1,
      `Stored ${recoveryDPCount}`
    );

    // A further retry must not increment statistics again.
    const recoveryRetry = await submit(
      mf,
      recoveryHerdId,
      [recoveryDP],
      recoveryJumps,
      recoveryBatchId
    );

    const recoveryFinalStats = await getHerdStats(
      db,
      recoveryHerdId
    );

    check(
      'Retry after recovery does not double-count',
      recoveryRetry.status === 200 &&
        recoveryRetry.body.duplicate === true &&
        Number(recoveryFinalStats.dp_count) === 1 &&
        Number(recoveryFinalStats.jumps) === recoveryJumps
    );


    if (failures > 0) {
      console.error('\nDP VALIDATION TESTS FAILED');
      process.exitCode = 1;
    } else {
      console.log('\nALL DP VALIDATION TESTS PASSED');
    }
  } finally {
    await mf.dispose();
  }
}

main().catch((error) => {
  console.error('\nDP TEST CRASHED');
  console.error(error);
  process.exitCode = 1;
});
