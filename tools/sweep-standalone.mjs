
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';

import * as EC from '../web/engine/ec.js';

import {
  Kangaroo,
  buildJumpTable,
  collisionCandidates,
  verifyKey
} from '../web/engine/kangaroo.js';

// --------------------------------------------------
// MATHEMATICAL HELPERS
// --------------------------------------------------

function isqrt(n) {
  if (n < 2n) return n;

  let x = n;
  let y = (x + 1n) >> 1n;

  while (y < x) {
    x = y;
    y = (x + n / x) >> 1n;
  }

  return x;
}

function median(values) {
  if (!values.length) return null;

  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);

  return sorted.length % 2
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function average(values) {
  if (!values.length) return null;

  return values.reduce((a, b) => a + b, 0) /
    values.length;
}

function randomSecret(A, W) {
  const bytes = randomBytes(32);
  const value = BigInt('0x' + bytes.toString('hex'));

  return A + (value % W);
}

function scaled(value, numerator, denominator) {
  return value * BigInt(numerator) / BigInt(denominator);
}

// --------------------------------------------------
// SINGLE TRIAL
// --------------------------------------------------

async function runTrial(options) {
  const {
    bits,
    herdSize,
    herdCount,
    dpBits,
    meanNumerator,
    meanDenominator,
    spacingNumerator,
    spacingDenominator,
    maxRounds,
    trial
  } = options;

  // Match the interval convention used by test-kangaroo.mjs.
  const A = 1n << BigInt(bits - 1);
  const W = 1n << BigInt(bits - 1);

  const sqrtW = isqrt(W);

  const meanJump = scaled(
    sqrtW,
    meanNumerator,
    meanDenominator
  );

  const spacing = scaled(
    sqrtW,
    spacingNumerator,
    spacingDenominator
  );

  if (meanJump < 1n || spacing < 1n) {
    throw new Error('Invalid meanJump or spacing.');
  }

  const seed =
    `standalone-sweep-v4-${bits}` +
    `-m${meanNumerator}_${meanDenominator}` +
    `-s${spacingNumerator}_${spacingDenominator}` +
    `-t${trial}`;

  const secret = randomSecret(A, W);
  const Q = EC.pmul(EC.pnew(), secret);

  // buildJumpTable is asynchronous.
  const jumps = await buildJumpTable(seed, meanJump);

  // These are the exact fields expected by Kangaroo.
  const cfg = {
    A,
    W,
    Q,
    dpBits,
    herdSize,
    jumps,
    spacing
  };

  const kangaroos = [];

  for (let herdId = 0; herdId < herdCount; herdId++) {
    kangaroos.push(
      new Kangaroo({
        ...cfg,
        herdId
      })
    );
  }

  function startOf(record) {
    const g =
      BigInt(record.herdId) * BigInt(herdSize) +
      BigInt(record.index);

    const base = g * spacing;

    return record.tame
      ? W / 2n + base
      : base;
  }

  // ------------------------------------------------
  // STATISTICS
  // ------------------------------------------------

  const dpStore = new Map();

  let jumpsDone = 0;
  let dpCount = 0;
  let collisionChecks = 0;
  let candidateCount = 0;
  let verifyAttempts = 0;
  let successfulVerifications = 0;

  let found = null;

  const started = performance.now();

  // ------------------------------------------------
  // KANGAROO WALK
  // ------------------------------------------------

  for (
    let round = 0;
    round < maxRounds && found === null;
    round++
  ) {
    for (const kang of kangaroos) {
      const dps = kang.step(8);

      jumpsDone += 8 * herdSize;

      for (const dp of dps) {
        dpCount++;

        const key = dp.x;

        let bucket = dpStore.get(key);

        if (!bucket) {
          bucket = [];
          dpStore.set(key, bucket);
        }

        // Compare with every previous opposite-type DP.
        for (const previous of bucket) {
          if (previous.tame === dp.tame) {
            continue;
          }

          collisionChecks++;

          const tame = dp.tame ? dp : previous;
          const wild = dp.tame ? previous : dp;

          const candidates = collisionCandidates(
            tame,
            wild,
            cfg,
            startOf
          );

          candidateCount += candidates.length;

          for (const candidate of candidates) {
            verifyAttempts++;

            if (verifyKey(candidate, Q)) {
              successfulVerifications++;
              found = candidate;
              break;
            }
          }

          if (found !== null) {
            break;
          }
        }

        // Preserve all records with the same X coordinate.
        bucket.push(dp);
        dpStore.set(key, bucket);

        if (found !== null) {
          break;
        }
      }

      if (found !== null) {
        break;
      }
    }
  }

  const elapsedSeconds =
    (performance.now() - started) / 1000;

  let storedRecords = 0;

  for (const bucket of dpStore.values()) {
    storedRecords += bucket.length;
  }

  const solved =
    found !== null &&
    found === secret;

  return {
    trial,
    bits,

    solved,
    secretVerified: solved,

    herdSize,
    herdCount,
    dpBits,

    meanNumerator,
    meanDenominator,

    spacingNumerator,
    spacingDenominator,

    jumps: jumpsDone,
    dpCount: storedRecords,
    uniqueX: dpStore.size,

    collisionChecks,
    candidateCount,
    verifyAttempts,
    successfulVerifications,

    elapsedSeconds: Number(elapsedSeconds.toFixed(4))
  };
}

// --------------------------------------------------
// SETTINGS
// --------------------------------------------------

const SETTINGS = {
  bits: 30,

  herdSize: 8,
  herdCount: 4,

  dpBits: 8,

  maxRounds: 12000,
  trials: 20,

  meanFactors: [
    [3, 4],
    [1, 1],
    [5, 4]
  ],

  spacingFactors: [
    [1, 16],
    [1, 8],
    [3, 16]
  ],

  outputFile: 'tools/sweep-standalone-results-v4.json'
};

// --------------------------------------------------
// VALIDATION
// --------------------------------------------------

function validateSettings(s) {
  if (!Number.isInteger(s.bits) || s.bits < 8) {
    throw new Error('Invalid bits.');
  }

  if (!Number.isInteger(s.herdSize) ||
      s.herdSize < 2 ||
      s.herdSize % 2 !== 0) {
    throw new Error('herdSize must be a positive even number.');
  }

  if (!Number.isInteger(s.herdCount) || s.herdCount < 1) {
    throw new Error('Invalid herdCount.');
  }

  if (!Number.isInteger(s.dpBits) ||
      s.dpBits < 1 ||
      s.dpBits >= 32) {
    throw new Error('dpBits must be between 1 and 31.');
  }

  if (!Number.isInteger(s.maxRounds) || s.maxRounds < 1) {
    throw new Error('Invalid maxRounds.');
  }

  if (!Number.isInteger(s.trials) || s.trials < 1) {
    throw new Error('Invalid trials.');
  }
}

// --------------------------------------------------
// SWEEP
// --------------------------------------------------

async function main() {
  validateSettings(SETTINGS);

  const results = [];

  const totalConfigs =
    SETTINGS.meanFactors.length *
    SETTINGS.spacingFactors.length;

  let configNumber = 0;

  console.log('');
  console.log('============================================');
  console.log(' BITCOIN KANGAROO STANDALONE SWEEP V4');
  console.log('============================================');

  console.log(`Bits: ${SETTINGS.bits}`);
  console.log(`Herd count: ${SETTINGS.herdCount}`);
  console.log(`Herd size: ${SETTINGS.herdSize}`);
  console.log(`DP bits: ${SETTINGS.dpBits}`);
  console.log(`Trials/config: ${SETTINGS.trials}`);
  console.log(`Max rounds: ${SETTINGS.maxRounds}`);
  console.log(`Configurations: ${totalConfigs}`);

  for (const [mn, md] of SETTINGS.meanFactors) {
    for (const [sn, sd] of SETTINGS.spacingFactors) {
      configNumber++;

      console.log('');
      console.log('--------------------------------------------');

      console.log(
        `CONFIG ${configNumber}/${totalConfigs} | ` +
        `mean=${mn}/${md} | spacing=${sn}/${sd}`
      );

      console.log('--------------------------------------------');

      const runs = [];

      for (
        let trial = 1;
        trial <= SETTINGS.trials;
        trial++
      ) {
        const result = await runTrial({
          ...SETTINGS,

          meanNumerator: mn,
          meanDenominator: md,

          spacingNumerator: sn,
          spacingDenominator: sd,

          trial
        });

        runs.push(result);

        console.log(
          `Trial ${trial}/${SETTINGS.trials}: ` +
          `${result.solved ? 'SOLVED' : 'NOT SOLVED'} | ` +
          `${result.jumps.toLocaleString()} jumps | ` +
          `${result.dpCount} DPs | ` +
          `${result.collisionChecks} collisions | ` +
          `${result.candidateCount} candidates | ` +
          `${result.verifyAttempts} verifies | ` +
          `${result.elapsedSeconds}s`
        );
      }

      const solvedRuns = runs.filter(r => r.solved);

      const summary = {
        bits: SETTINGS.bits,

        herdSize: SETTINGS.herdSize,
        herdCount: SETTINGS.herdCount,
        dpBits: SETTINGS.dpBits,

        meanNumerator: mn,
        meanDenominator: md,

        spacingNumerator: sn,
        spacingDenominator: sd,

        trials: SETTINGS.trials,
        solved: solvedRuns.length,
        failed: runs.length - solvedRuns.length,

        successRate: solvedRuns.length / runs.length,

        medianJumps: median(
          solvedRuns.map(r => r.jumps)
        ),

        averageJumps: average(
          solvedRuns.map(r => r.jumps)
        ),

        medianDPs: median(
          solvedRuns.map(r => r.dpCount)
        ),

        medianCollisionChecks: median(
          solvedRuns.map(r => r.collisionChecks)
        ),

        medianCandidates: median(
          solvedRuns.map(r => r.candidateCount)
        ),

        medianVerifyAttempts: median(
          solvedRuns.map(r => r.verifyAttempts)
        ),

        medianElapsedSeconds: median(
          solvedRuns.map(r => r.elapsedSeconds)
        ),

        runs
      };

      results.push(summary);

      console.log('');
      console.log(`Success: ${summary.solved}/${summary.trials}`);
      console.log(`Median jumps: ${summary.medianJumps}`);
      console.log(`Average jumps: ${summary.averageJumps}`);
      console.log(`Median DPs: ${summary.medianDPs}`);
      console.log(
        `Median collisions: ${summary.medianCollisionChecks}`
      );
      console.log(
        `Median candidates: ${summary.medianCandidates}`
      );
      console.log(
        `Median verifies: ${summary.medianVerifyAttempts}`
      );
    }
  }

  // ------------------------------------------------
  // RANKING
  // ------------------------------------------------

  const ranked = results
    .filter(r => r.solved === r.trials)
    .sort((a, b) => a.medianJumps - b.medianJumps);

  console.log('');
  console.log('============================================');
  console.log(' FINAL RANKING');
  console.log('============================================');

  if (!ranked.length) {
    console.log('No configuration solved every trial.');
  }

  ranked.forEach((r, i) => {
    console.log(
      `${i + 1}. ` +
      `mean=${r.meanNumerator}/${r.meanDenominator}, ` +
      `spacing=${r.spacingNumerator}/${r.spacingDenominator} | ` +
      `median=${r.medianJumps} | ` +
      `success=${r.solved}/${r.trials}`
    );
  });

  // ------------------------------------------------
  // SAVE RESULTS
  // ------------------------------------------------

  const output = {
    version: 4,
    createdAt: new Date().toISOString(),
    settings: SETTINGS,
    results,

    ranking: ranked.map((r, i) => ({
      rank: i + 1,

      meanNumerator: r.meanNumerator,
      meanDenominator: r.meanDenominator,

      spacingNumerator: r.spacingNumerator,
      spacingDenominator: r.spacingDenominator,

      medianJumps: r.medianJumps,
      averageJumps: r.averageJumps,

      successRate: r.successRate
    }))
  };

  await writeFile(
    SETTINGS.outputFile,
    JSON.stringify(output, null, 2),
    'utf8'
  );

  console.log('');
  console.log('============================================');
  console.log(' SWEEP COMPLETED');
  console.log('============================================');

  console.log(`Saved: ${SETTINGS.outputFile}`);
}

main().catch(error => {
  console.error('');
  console.error('SWEEP FAILED');
  console.error(error);
  process.exitCode = 1;
});
