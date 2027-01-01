
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';

import * as EC from '../web/engine/ec.js';

import {
  Kangaroo,
  buildJumpTable,
  collisionCandidates,
  verifyKey
} from '../web/engine/kangaroo.js';

// ============================================================
// PUZZLE 140 - CONTROLLED PAIRED PARAMETER SWEEP V5
// ============================================================

const SETTINGS = {
  bits: 30,
  herdSize: 8,
  herdCount: 4,
  dpBits: 8,
  maxRounds: 12000,
  trials: 20,

  // Fixed master seed makes the complete experiment reproducible.
  masterSeed: 'puzzle140-controlled-sweep-v5-20261221',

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

  outputFile: 'tools/sweep-standalone-results-v5.json'
};

// ------------------------------------------------------------
// HELPERS
// ------------------------------------------------------------

function isqrt(n) {
  if (n < 0n) throw new Error('Square root of negative number');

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

  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }

  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function average(values) {
  if (!values.length) return null;

  return values.reduce((sum, value) => sum + value, 0) /
    values.length;
}

function standardDeviation(values) {
  if (values.length < 2) return 0;

  const mean = average(values);

  const variance = values.reduce(
    (sum, value) => sum + (value - mean) ** 2,
    0
  ) / (values.length - 1);

  return Math.sqrt(variance);
}

function hashHex(value) {
  return createHash('sha256')
    .update(value)
    .digest('hex');
}

function deterministicSecret(A, W, trial) {
  const digest = hashHex(
    `${SETTINGS.masterSeed}:secret:${trial}`
  );

  const value = BigInt(`0x${digest}`);

  // W is a power of two in this experiment.
  return A + (value % W);
}

function factorValue(base, numerator, denominator) {
  return (base * BigInt(numerator)) / BigInt(denominator);
}

function configId(meanFactor, spacingFactor) {
  return (
    `m${meanFactor[0]}_${meanFactor[1]}` +
    `_s${spacingFactor[0]}_${spacingFactor[1]}`
  );
}

// ------------------------------------------------------------
// ONE TRIAL
// ------------------------------------------------------------

async function runTrial({
  trial,
  secret,
  Q,
  meanFactor,
  spacingFactor
}) {
  const {
    bits,
    herdSize,
    herdCount,
    dpBits,
    maxRounds
  } = SETTINGS;

  const A = 1n << BigInt(bits - 1);
  const W = 1n << BigInt(bits - 1);

  const sqrtW = isqrt(W);

  const meanJump = factorValue(
    sqrtW,
    meanFactor[0],
    meanFactor[1]
  );

  const spacing = factorValue(
    sqrtW,
    spacingFactor[0],
    spacingFactor[1]
  );

  const id = configId(meanFactor, spacingFactor);

  const seed =
    `${SETTINGS.masterSeed}:${id}:trial-${trial}`;

  const jumps = await buildJumpTable(seed, meanJump);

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

  // DP records are grouped by X coordinate.
  // Keep every record because multiple records can share X.
  const dpStore = new Map();

  let jumpsDone = 0;
  let generatedDPs = 0;
  let oppositeTypePairsExamined = 0;
  let candidatesGenerated = 0;
  let verifyAttempts = 0;
  let successfulVerifications = 0;

  let found = null;
  let roundsCompleted = 0;

  const started = performance.now();

  // ----------------------------------------------------------
  // KANGAROO WALK
  // ----------------------------------------------------------

  for (
    let round = 0;
    round < maxRounds && found === null;
    round++
  ) {
    roundsCompleted++;

    for (const kang of kangaroos) {
      const dps = kang.step(8);

      jumpsDone += 8 * herdSize;

      for (const dp of dps) {
        generatedDPs++;

        const key = dp.x;

        let bucket = dpStore.get(key);

        if (!bucket) {
          bucket = [];
          dpStore.set(key, bucket);
        }

        // Compare with every previously stored DP of
        // the opposite type at the same X coordinate.
        for (const previous of bucket) {
          if (previous.tame === dp.tame) {
            continue;
          }

          oppositeTypePairsExamined++;

          const tame = dp.tame ? dp : previous;
          const wild = dp.tame ? previous : dp;

          const candidates = collisionCandidates(
            tame,
            wild,
            cfg,
            startOf
          );

          candidatesGenerated += candidates.length;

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

        // Preserve the DP record even when its X already exists.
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
    configId: id,

    solved,
    secretVerified: solved,

    bits,
    herdSize,
    herdCount,
    dpBits,

    meanNumerator: meanFactor[0],
    meanDenominator: meanFactor[1],

    spacingNumerator: spacingFactor[0],
    spacingDenominator: spacingFactor[1],

    jumps: jumpsDone,
    roundsCompleted,

    generatedDPs,
    storedDPs: storedRecords,
    uniqueX: dpStore.size,

    oppositeTypePairsExamined,
    candidatesGenerated,
    verifyAttempts,
    successfulVerifications,

    elapsedSeconds: Number(elapsedSeconds.toFixed(4))
  };
}

// ------------------------------------------------------------
// MAIN EXPERIMENT
// ------------------------------------------------------------

async function main() {
  const bits = SETTINGS.bits;

  const A = 1n << BigInt(bits - 1);
  const W = 1n << BigInt(bits - 1);

  const configurations = [];

  for (const meanFactor of SETTINGS.meanFactors) {
    for (const spacingFactor of SETTINGS.spacingFactors) {
      configurations.push({
        meanFactor,
        spacingFactor,
        id: configId(meanFactor, spacingFactor),
        runs: []
      });
    }
  }

  const totalConfigs = configurations.length;
  const totalRuns = totalConfigs * SETTINGS.trials;

  console.log('');
  console.log('==============================================');
  console.log('PUZZLE 140 - CONTROLLED PAIRED SWEEP V5');
  console.log('==============================================');
  console.log(`Bits: ${bits}`);
  console.log(`Interval width: 2^${bits - 1}`);
  console.log(`Herd count: ${SETTINGS.herdCount}`);
  console.log(`Herd size: ${SETTINGS.herdSize}`);
  console.log(`DP bits: ${SETTINGS.dpBits}`);
  console.log(`Trials per configuration: ${SETTINGS.trials}`);
  console.log(`Configurations: ${totalConfigs}`);
  console.log(`Total runs: ${totalRuns}`);
  console.log('Same secret per trial across all configurations');
  console.log('Deterministic seeds: enabled');
  console.log('==============================================');

  let completedRuns = 0;

  // Trial-first order ensures configurations are interleaved.
  // Every configuration in a trial uses the exact same secret.
  for (let trial = 1; trial <= SETTINGS.trials; trial++) {
    const secret = deterministicSecret(A, W, trial);
    const Q = EC.pmul(EC.pnew(), secret);

    // Rotate configuration order for each trial.
    const offset = (trial - 1) % totalConfigs;

    const ordered = [
      ...configurations.slice(offset),
      ...configurations.slice(0, offset)
    ];

    console.log('');
    console.log(`========== TRIAL ${trial}/${SETTINGS.trials} ==========`);

    for (const configuration of ordered) {
      const result = await runTrial({
        trial,
        secret,
        Q,
        meanFactor: configuration.meanFactor,
        spacingFactor: configuration.spacingFactor
      });

      configuration.runs.push(result);
      completedRuns++;

      const status = result.solved ? 'SOLVED' : 'FAILED';

      console.log(
        `[${completedRuns}/${totalRuns}] ` +
        `${configuration.id} | ` +
        `${status} | ` +
        `${result.jumps.toLocaleString()} jumps | ` +
        `${result.generatedDPs} DPs | ` +
        `${result.oppositeTypePairsExamined} pairs | ` +
        `${result.verifyAttempts} verifies | ` +
        `${result.elapsedSeconds}s`
      );
    }
  }

  // ----------------------------------------------------------
  // SUMMARY
  // ----------------------------------------------------------

  const baselineId = configId([1, 1], [1, 8]);

  const baseline = configurations.find(
    item => item.id === baselineId
  );

  if (!baseline) {
    throw new Error(`Baseline configuration missing: ${baselineId}`);
  }

  const baselineByTrial = new Map(
    baseline.runs.map(run => [run.trial, run])
  );

  const summaries = configurations.map(configuration => {
    const runs = configuration.runs;
    const solvedRuns = runs.filter(run => run.solved);

    const jumpValues = solvedRuns.map(run => run.jumps);
    const dpValues = solvedRuns.map(run => run.generatedDPs);
    const elapsedValues = solvedRuns.map(
      run => run.elapsedSeconds
    );

    const pairedRatios = [];

    for (const run of solvedRuns) {
      const baselineRun = baselineByTrial.get(run.trial);

      if (
        baselineRun &&
        baselineRun.solved &&
        baselineRun.jumps > 0
      ) {
        pairedRatios.push(run.jumps / baselineRun.jumps);
      }
    }

    return {
      configId: configuration.id,

      meanNumerator: configuration.meanFactor[0],
      meanDenominator: configuration.meanFactor[1],

      spacingNumerator: configuration.spacingFactor[0],
      spacingDenominator: configuration.spacingFactor[1],

      trials: runs.length,
      solved: solvedRuns.length,
      failed: runs.length - solvedRuns.length,

      successRate: solvedRuns.length / runs.length,

      medianJumps: median(jumpValues),
      averageJumps: average(jumpValues),
      standardDeviationJumps: standardDeviation(jumpValues),

      medianDPs: median(dpValues),
      averageElapsedSeconds: average(elapsedValues),

      // Ratio below 1 means fewer jumps than baseline.
      medianPairedRatioToBaseline: median(pairedRatios),
      averagePairedRatioToBaseline: average(pairedRatios),

      runs
    };
  });

  summaries.sort((a, b) => {
    if (a.successRate !== b.successRate) {
      return b.successRate - a.successRate;
    }

    return a.medianJumps - b.medianJumps;
  });

  const output = {
    version: 5,
    createdAt: new Date().toISOString(),

    experiment: {
      method: 'paired-secrets-interleaved-configurations',
      masterSeed: SETTINGS.masterSeed,
      baselineConfigId: baselineId,
      sameSecretAcrossConfigurations: true,
      deterministicWalkSeeds: true
    },

    settings: SETTINGS,

    results: summaries
  };

  await writeFile(
    SETTINGS.outputFile,
    JSON.stringify(output, null, 2),
    'utf8'
  );

  console.log('');
  console.log('==============================================');
  console.log('V5 FINAL RANKING');
  console.log('==============================================');

  for (let i = 0; i < summaries.length; i++) {
    const item = summaries[i];

    console.log(
      `${i + 1}. ${item.configId} | ` +
      `${item.solved}/${item.trials} solved | ` +
      `median ${item.medianJumps?.toLocaleString()} jumps | ` +
      `SD ${Math.round(item.standardDeviationJumps).toLocaleString()} | ` +
      `paired ratio ${item.medianPairedRatioToBaseline?.toFixed(4)}`
    );
  }

  console.log('');
  console.log(`Baseline: ${baselineId}`);
  console.log(`Saved: ${SETTINGS.outputFile}`);
  console.log('DONE');
}

main().catch(error => {
  console.error('');
  console.error('V5 FAILED');
  console.error(error);
  process.exitCode = 1;
});
