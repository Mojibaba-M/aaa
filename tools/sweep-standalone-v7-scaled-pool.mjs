
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';

import * as EC from '../web/engine/ec.js';

import {
  Kangaroo,
  buildJumpTable,
  collisionCandidates,
  verifyKey
} from '../web/engine/kangaroo.js';

// ============================================================
// PUZZLE 140 - CONTROLLED PAIRED SWEEP V6
// ============================================================

const SETTINGS = {
  version: 7,

  // bits=32 means A=2^31 and W=2^31.
  bits: 32,

  herdSize: 8,
  herdCount: 4,

  dpBits: 8,

  maxRounds: 12000,
trials: 5,

masterSeed: 'puzzle140-scaled-pool-sweep-v7-20261225',

// Keep the baseline ID unchanged.
baselineConfigId: 'm8_1_s1_4',

// With 32 active kangaroos and spacing sqrt(W)/4, compare ratios
// meanJump/spacing = 16, 32, and 64. Ratio 32 matches the local pool size.
meanFactors: [
  [4, 1],
  [8, 1],
  [16, 1]
],

// Hold spacing at sqrt(W)/4, matching the production spacing formula.
spacingFactors: [
  [1, 4]
],
 outputFile: 'tools/sweep-standalone-results-v7-scaled-pool.json'};

// ============================================================
// GENERAL HELPERS
// ============================================================

function sha256Hex(value) {
  return createHash('sha256')
    .update(String(value), 'utf8')
    .digest('hex');
}

function hashToBigInt(value) {
  return BigInt('0x' + sha256Hex(value));
}

function isqrt(n) {
  if (n < 0n) {
    throw new Error('Square root of negative number');
  }

  if (n < 2n) {
    return n;
  }

  let x = n;
  let y = (x + 1n) / 2n;

  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }

  return x;
}

function median(values) {
  if (!values.length) {
    return null;
  }

  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);

  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }

  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function average(values) {
  if (!values.length) {
    return null;
  }

  return values.reduce((sum, value) => sum + value, 0)
    / values.length;
}

function standardDeviation(values) {
  if (values.length < 2) {
    return 0;
  }

  const avg = average(values);

  const variance = values.reduce(
    (sum, value) => sum + (value - avg) ** 2,
    0
  ) / (values.length - 1);

  return Math.sqrt(variance);
}

function formatNumber(value) {
  return Number(value).toLocaleString('en-US');
}

function makeConfigId(mn, md, sn, sd) {
  return `m${mn}_${md}_s${sn}_${sd}`;
}

// ============================================================
// DETERMINISTIC TEST SECRET
// ============================================================

function deterministicSecret(A, W, masterSeed, trial) {
  const seed = `${masterSeed}-secret-trial-${trial}`;

  const value = hashToBigInt(seed);

  return A + (value % W);
}

// ============================================================
// DETERMINISTIC CONFIGURATION ORDER
// ============================================================

function rotateConfigurations(configs, trial) {
  if (configs.length === 0) {
    return [];
  }

  const offset = (trial - 1) % configs.length;

  return [
    ...configs.slice(offset),
    ...configs.slice(0, offset)
  ];
}

// ============================================================
// START POSITION OF A KANGAROO
// ============================================================

function makeStartOf(herdSize, spacing, W) {
  return function startOf(record) {
    const herdIndex =
      BigInt(record.herdId) * BigInt(herdSize)
      + BigInt(record.index);

    if (record.tame) {
      return (W / 2n) + herdIndex * spacing;
    }

    return herdIndex * spacing;
  };
}

// ============================================================
// ONE COMPLETE TRIAL
// ============================================================

async function runTrial(options) {
  const {
    trial,
    configId,

    bits,
    herdSize,
    herdCount,
    dpBits,
    maxRounds,

    meanNumerator,
    meanDenominator,

    spacingNumerator,
    spacingDenominator,

    masterSeed,
    secret
  } = options;

  const started = performance.now();

  // Match the interval convention used by the existing tests.
  const A = 1n << BigInt(bits - 1);
  const W = 1n << BigInt(bits - 1);

  const sqrtW = isqrt(W);

  const meanJump =
    (sqrtW * BigInt(meanNumerator))
    / BigInt(meanDenominator);

  const spacing =
    (sqrtW * BigInt(spacingNumerator))
    / BigInt(spacingDenominator);

  if (meanJump <= 0n || spacing <= 0n) {
    throw new Error(`Invalid jump parameters: ${configId}`);
  }

  // The same trial secret is used across all configurations.
  const Q = EC.pmul(EC.pnew(), secret);

  // Each configuration/trial gets its own deterministic walk seed.
  const walkSeed =
    `${masterSeed}-${configId}-trial-${trial}`;

  // buildJumpTable is asynchronous.
  const jumps = await buildJumpTable(
    walkSeed,
    meanJump
  );

  const cfg = {
    A,
    W,
    Q,
    dpBits,
    herdSize,
    jumps,
    spacing
  };

  const startOf = makeStartOf(
    herdSize,
    spacing,
    W
  );

  // One Kangaroo instance per herd.
  const herds = [];

  for (let herdId = 0; herdId < herdCount; herdId++) {
    herds.push(
      new Kangaroo({
        ...cfg,
        herdId
      })
    );
  }

  // X coordinate -> all DP records with that X.
  // Never discard same-X records.
  const dpStore = new Map();

  let found = null;

  let jumpsDone = 0;
  let roundsCompleted = 0;

  let dpCount = 0;
  let collisionChecks = 0;
  let candidateCount = 0;
  let verifyAttempts = 0;
  let successfulVerifications = 0;

  // ----------------------------------------------------------
  // Main Kangaroo loop
  // ----------------------------------------------------------

  for (
    let round = 0;
    round < maxRounds && found === null;
    round++
  ) {
    roundsCompleted = round + 1;

    for (let herdIndex = 0; herdIndex < herds.length; herdIndex++) {
      const herd = herds[herdIndex];

      // One call advances every kangaroo in this herd by 8 steps.
      const dps = herd.step(8);

      jumpsDone += 8 * herdSize;

      for (const dp of dps) {
        dpCount++;

        const key = dp.x;

        let bucket = dpStore.get(key);

        if (!bucket) {
          bucket = [];
          dpStore.set(key, bucket);
        }

        // Check every previous opposite-type record
        // sharing this exact X coordinate.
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
    configId,

    solved,
    secretVerified: solved,

    bits,
    herdSize,
    herdCount,
    dpBits,

    meanNumerator,
    meanDenominator,

    spacingNumerator,
    spacingDenominator,

    jumps: jumpsDone,
    roundsCompleted,

    generatedDPs: dpCount,
    storedDPs: storedRecords,
    uniqueX: dpStore.size,

    oppositeTypePairsExamined: collisionChecks,
    candidatesGenerated: candidateCount,

    verifyAttempts,
    successfulVerifications,

    elapsedSeconds: Number(elapsedSeconds.toFixed(4))
  };
}

// ============================================================
// CONFIGURATION GENERATION
// ============================================================

function buildConfigurations() {
  const configs = [];

  for (const [mn, md] of SETTINGS.meanFactors) {
    for (const [sn, sd] of SETTINGS.spacingFactors) {
      configs.push({
        configId: makeConfigId(mn, md, sn, sd),

        meanNumerator: mn,
        meanDenominator: md,

        spacingNumerator: sn,
        spacingDenominator: sd,
        meanToSpacingRatio: (mn * sd) / (md * sn),
        activeKangaroos: SETTINGS.herdSize * SETTINGS.herdCount
      });
    }
  }

  return configs;
}

// ============================================================
// SAVE RESULTS
// ============================================================

async function saveResults(data) {
  const outputPath = SETTINGS.outputFile;

  await mkdir(dirname(outputPath), {
    recursive: true
  });

  await writeFile(
    outputPath,
    JSON.stringify(data, null, 2),
    'utf8'
  );
}

// ============================================================
// SUMMARY
// ============================================================

function buildSummary(config, runs, baselineRuns) {
  const solvedRuns = runs.filter(run => run.solved);

  const jumps = solvedRuns.map(run => run.jumps);
  const dps = solvedRuns.map(run => run.storedDPs);
  const elapsed = solvedRuns.map(run => run.elapsedSeconds);

  const baselineByTrial = new Map(
    baselineRuns.map(run => [run.trial, run])
  );

  const pairedRatios = [];

  for (const run of solvedRuns) {
    const baseline = baselineByTrial.get(run.trial);

    if (
      baseline &&
      baseline.solved &&
      baseline.jumps > 0
    ) {
      pairedRatios.push(
        run.jumps / baseline.jumps
      );
    }
  }

  return {
    configId: config.configId,
    meanToSpacingRatio: config.meanToSpacingRatio,
    activeKangaroos: config.activeKangaroos,

    meanNumerator: config.meanNumerator,
    meanDenominator: config.meanDenominator,

    spacingNumerator: config.spacingNumerator,
    spacingDenominator: config.spacingDenominator,

    trials: runs.length,
    solved: solvedRuns.length,
    failed: runs.length - solvedRuns.length,

    successRate:
      runs.length > 0
        ? solvedRuns.length / runs.length
        : 0,

    medianJumps: median(jumps),
    averageJumps: average(jumps),

    standardDeviationJumps:
      standardDeviation(jumps),

    medianDPs: median(dps),
    averageElapsedSeconds: average(elapsed),

    medianPairedRatioToBaseline:
      pairedRatios.length
        ? median(pairedRatios)
        : null,

    averagePairedRatioToBaseline:
      pairedRatios.length
        ? average(pairedRatios)
        : null,

    pairedComparisons: pairedRatios.length,

    runs
  };
}

// ============================================================
// MAIN EXPERIMENT
// ============================================================

async function main() {
  const configs = buildConfigurations();

  if (!configs.some(c => c.meanToSpacingRatio === SETTINGS.herdSize * SETTINGS.herdCount)) {
    throw new Error('Sweep must include meanJump/spacing equal to active kangaroo count');
  }

  const totalConfigs = configs.length;
  const totalRuns = totalConfigs * SETTINGS.trials;

  const A = 1n << BigInt(SETTINGS.bits - 1);
  const W = 1n << BigInt(SETTINGS.bits - 1);

  const resultsByConfig = new Map();

  for (const config of configs) {
    resultsByConfig.set(config.configId, []);
  }

  const allRuns = [];

  console.log('');
  console.log('================================================');
  console.log('PUZZLE 140 - SCALED-POOL CONTROLLED SWEEP V7');
  console.log('================================================');

  console.log(`Bits: ${SETTINGS.bits}`);
  console.log(`Interval width: 2^${SETTINGS.bits - 1}`);

  console.log(`Herd count: ${SETTINGS.herdCount}`);
  console.log(`Herd size: ${SETTINGS.herdSize}`);
  console.log(`Active kangaroos: ${SETTINGS.herdSize * SETTINGS.herdCount}`);
  console.log('Spacing: sqrt(W)/4 for every configuration');
  console.log('Mean/spacing ratios: 16, 32, 64');

  console.log(`DP bits: ${SETTINGS.dpBits}`);
  console.log(`Trials per configuration: ${SETTINGS.trials}`);

  console.log(`Configurations: ${totalConfigs}`);
  console.log(`Total runs: ${totalRuns}`);

  console.log('Same secret per trial across configurations');
  console.log('Deterministic walk seeds: enabled');

  console.log(`Baseline: ${SETTINGS.baselineConfigId}`);

  console.log('================================================');

  let completedRuns = 0;

  // ----------------------------------------------------------
  // Paired experiment:
  // one deterministic secret per trial,
  // reused across every configuration.
  // ----------------------------------------------------------

  for (let trial = 1; trial <= SETTINGS.trials; trial++) {
    console.log('');
    console.log(`========== TRIAL ${trial}/${SETTINGS.trials} ==========`);

    const secret = deterministicSecret(
      A,
      W,
      SETTINGS.masterSeed,
      trial
    );

    const trialConfigs = rotateConfigurations(
      configs,
      trial
    );

    for (const config of trialConfigs) {
      completedRuns++;

      const result = await runTrial({
        trial,

        ...config,

        bits: SETTINGS.bits,
        herdSize: SETTINGS.herdSize,
        herdCount: SETTINGS.herdCount,
        dpBits: SETTINGS.dpBits,
        maxRounds: SETTINGS.maxRounds,

        masterSeed: SETTINGS.masterSeed,
        secret
      });

      result.meanToSpacingRatio = config.meanToSpacingRatio;
      result.activeKangaroos = config.activeKangaroos;
      resultsByConfig.get(config.configId).push(result);
      allRuns.push(result);

      const status = result.solved
        ? 'SOLVED'
        : 'FAILED';

      console.log(
        `[${completedRuns}/${totalRuns}] ` +
        `${config.configId} | ${status} | ` +
        `${formatNumber(result.jumps)} jumps | ` +
        `${result.storedDPs} DPs | ` +
        `${result.oppositeTypePairsExamined} pairs | ` +
        `${result.verifyAttempts} verifies | ` +
        `${result.elapsedSeconds}s`
      );
    }

    // Save a checkpoint after every completed trial.
    const checkpoint = {
      version: SETTINGS.version,

      experiment: {
        method: 'paired-secrets-interleaved-configurations',
        masterSeed: SETTINGS.masterSeed,
        baselineConfigId: SETTINGS.baselineConfigId,
        sameSecretAcrossConfigurations: true,
        deterministicWalkSeeds: true
      },

      settings: SETTINGS,

      completedRuns,
      totalRuns,

      runs: allRuns
    };

    await saveResults(checkpoint);
  }

  // ----------------------------------------------------------
  // Final summaries
  // ----------------------------------------------------------

  const baselineRuns =
    resultsByConfig.get(SETTINGS.baselineConfigId);

  if (!baselineRuns) {
    throw new Error(
      `Baseline configuration not found: ${SETTINGS.baselineConfigId}`
    );
  }

  const summaries = [];

  for (const config of configs) {
    const runs = resultsByConfig.get(config.configId);

    summaries.push(
      buildSummary(config, runs, baselineRuns)
    );
  }

  // Rank by median jumps, with successful runs only.
  summaries.sort((a, b) => {
    if (a.medianJumps === null) return 1;
    if (b.medianJumps === null) return -1;

    return a.medianJumps - b.medianJumps;
  });

  console.log('');
  console.log('================================================');
  console.log('V7 FINAL RANKING');
  console.log('================================================');

  for (let i = 0; i < summaries.length; i++) {
    const summary = summaries[i];

    const ratio =
      summary.medianPairedRatioToBaseline === null
        ? 'N/A'
        : summary.medianPairedRatioToBaseline.toFixed(4);

    console.log(
      `${i + 1}. ${summary.configId} | ` +
      `${summary.solved}/${summary.trials} solved | ` +
      `median ${formatNumber(summary.medianJumps ?? 0)} jumps | ` +
      `SD ${formatNumber(Math.round(summary.standardDeviationJumps ?? 0))} | ` +
      `paired ratio ${ratio}`
    );
  }

  console.log('');
  console.log(`Baseline: ${SETTINGS.baselineConfigId}`);

  const finalOutput = {
    version: SETTINGS.version,

    createdAt: new Date().toISOString(),

    experiment: {
      method: 'paired-secrets-interleaved-configurations',

      masterSeed: SETTINGS.masterSeed,

      baselineConfigId: SETTINGS.baselineConfigId,

      sameSecretAcrossConfigurations: true,

      deterministicWalkSeeds: true
    },

    settings: SETTINGS,

    totalRuns,
    completedRuns,

    allRuns,

    results: summaries
  };

  await saveResults(finalOutput);

  console.log('');
  console.log('================================================');
  console.log('V6 EXPERIMENT COMPLETE');
  console.log('================================================');

  console.log(`Completed runs: ${completedRuns}/${totalRuns}`);

  console.log(`Saved: ${SETTINGS.outputFile}`);

  console.log('DONE');
}

main().catch(error => {
  console.error('');
  console.error('V6 EXPERIMENT FAILED');
  console.error(error);
  process.exitCode = 1;
});
