import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { writeFile } from 'node:fs/promises';
import * as EC from '../web/engine/ec.js';
import { Kangaroo, buildJumpTable, collisionCandidates, verifyKey } from '../web/engine/kangaroo.js';

// Independent confirmation run. This file only imports the local engine and
// never contacts a server, browser, IndexedDB, D1, or network endpoint.
const S = {
  bits: 36,
  herdSize: 8,
  herdCount: 4,
  activeKangaroos: 32,
  dpBits: 8,
  maxRounds: 1800,
  trials: 9,
  masterSeed: 'puzzle140-herd-offset-translation-v3-independent-20261225',
  herdIdBases: [0, 4, 8],
  note: 'Independent seed and larger interval; balanced three-position execution order.'
};

const hash = (s) => createHash('sha256').update(s).digest('hex');
function isqrt(n) {
  if (n < 0n) throw new RangeError('Square root of negative BigInt');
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
  const sorted = [...values].sort((a, b) => a - b);
  const m = sorted.length >> 1;
  return sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
}
function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}
function geometricMean(values) {
  if (!values.length) return null;
  return Math.exp(values.reduce((sum, value) => sum + Math.log(value), 0) / values.length);
}
function parameters() {
  const W = 1n << BigInt(S.bits - 1);
  const A = W;
  const sqrtW = isqrt(W);
  const spacing = sqrtW / 4n;
  const meanJump = BigInt(S.activeKangaroos) * spacing;
  return { A, W, sqrtW, spacing, meanJump };
}
function secretFor(A, W, trial) {
  return A + (BigInt(`0x${hash(`${S.masterSeed}:secret:${trial}`)}`) % W);
}

async function runOne(trial, secret, Q, herdIdBase, p) {
  const seed = `${S.masterSeed}:same-jump-table:trial-${trial}`;
  const jumps = await buildJumpTable(seed, p.meanJump);
  const cfg = {
    A: p.A,
    W: p.W,
    Q,
    dpBits: S.dpBits,
    herdSize: S.herdSize,
    jumps,
    spacing: p.spacing
  };

  const kangaroos = [];
  for (let h = 0; h < S.herdCount; h++) {
    kangaroos.push(new Kangaroo({ ...cfg, herdId: herdIdBase + h }));
  }

  const startOf = (record) => {
    const g = BigInt(record.herdId) * BigInt(S.herdSize) + BigInt(record.index);
    const base = g * p.spacing;
    return record.tame ? (p.W / 2n) + base : base;
  };

  const store = new Map();
  let jumpsDone = 0;
  let dps = 0;
  let found = null;
  let rounds = 0;
  const started = performance.now();

  for (let round = 0; round < S.maxRounds && found === null; round++) {
    rounds++;
    for (const kang of kangaroos) {
      const records = kang.step(8);
      jumpsDone += 8 * S.herdSize;
      for (const dp of records) {
        dps++;
        let bucket = store.get(dp.x);
        if (!bucket) {
          bucket = [];
          store.set(dp.x, bucket);
        }
        for (const previous of bucket) {
          if (previous.tame === dp.tame) continue;
          const tame = dp.tame ? dp : previous;
          const wild = dp.tame ? previous : dp;
          for (const candidate of collisionCandidates(tame, wild, cfg, startOf)) {
            if (verifyKey(candidate, Q)) {
              found = candidate;
              break;
            }
          }
          if (found !== null) break;
        }
        bucket.push(dp);
        if (found !== null) break;
      }
      if (found !== null) break;
    }
  }

  return {
    trial,
    herdIdBase,
    solved: found === secret,
    jumps: jumpsDone,
    dps,
    rounds,
    seconds: (performance.now() - started) / 1000
  };
}

function summarize(results, p) {
  const groups = S.herdIdBases.map((base) => {
    const rows = results.filter((row) => row.herdIdBase === base);
    const values = rows.map((row) => row.jumps);
    return {
      herdIdBase: base,
      translatedByMeanJumps: (base * S.herdSize) / S.activeKangaroos,
      solved: rows.filter((row) => row.solved).length,
      trials: rows.length,
      medianJumps: median(values),
      meanJumps: mean(values)
    };
  });

  const paired = S.herdIdBases.slice(1).map((base) => {
    const ratios = [];
    let wins = 0;
    let losses = 0;
    for (let trial = 1; trial <= S.trials; trial++) {
      const reference = results.find((row) => row.trial === trial && row.herdIdBase === 0);
      const shifted = results.find((row) => row.trial === trial && row.herdIdBase === base);
      if (reference?.solved && shifted?.solved && reference.jumps > 0) {
        const ratio = shifted.jumps / reference.jumps;
        ratios.push(ratio);
        if (shifted.jumps < reference.jumps) wins++;
        else if (shifted.jumps > reference.jumps) losses++;
      }
    }
    return {
      herdIdBase: base,
      pairedTrials: ratios.length,
      winsAgainstBase0: wins,
      lossesAgainstBase0: losses,
      medianPairedRatio: ratios.length ? median(ratios) : null,
      meanPairedRatio: ratios.length ? mean(ratios) : null,
      geometricMeanPairedRatio: geometricMean(ratios)
    };
  });

  const positions = Object.fromEntries([1, 2, 3].map((position) => [
    String(position), results.filter((row) => row.orderPosition === position).length
  ]));

  return {
    groups,
    paired,
    executionPositionBalance: positions,
    scale: {
      A: p.A.toString(),
      W: p.W.toString(),
      sqrtW: p.sqrtW.toString(),
      spacing: p.spacing.toString(),
      meanJump: p.meanJump.toString(),
      meanJumpOverSpacing: Number(p.meanJump / p.spacing)
    }
  };
}

async function main() {
  const p = parameters();
  if (p.spacing <= 0n || p.meanJump / p.spacing !== BigInt(S.activeKangaroos)) {
    throw new Error('Invalid experiment scaling');
  }

  console.log('HERD OFFSET TRANSLATION A/B EXPERIMENT v3');
  console.log(`bits=${S.bits}, W=2^${S.bits - 1}, activeKangaroos=${S.activeKangaroos}`);
  console.log(`spacing=sqrt(W)/4, meanJump/spacing=${p.meanJump / p.spacing}`);
  console.log(`cohorts=${S.herdIdBases.join(', ')}, trials=${S.trials}, maxRounds=${S.maxRounds}`);
  for (const base of S.herdIdBases) {
    console.log(`base=${base} translates the cohort by ${(base * S.herdSize) / S.activeKangaroos} MEAN_JUMP`);
  }
  console.log('Independent master seed from v2; same secret and jump table within each trial.');
  console.log('Balanced execution order; local engine only; no network/API/browser/DB.');

  const results = [];
  for (let trial = 1; trial <= S.trials; trial++) {
    const secret = secretFor(p.A, p.W, trial);
    const Q = EC.pmul(EC.pnew(), secret);
    const rotation = (trial - 1) % S.herdIdBases.length;
    const order = [
      ...S.herdIdBases.slice(rotation),
      ...S.herdIdBases.slice(0, rotation)
    ];
    console.log(`\nTRIAL ${trial}/${S.trials} order=${order.join(' -> ')}`);

    for (let position = 0; position < order.length; position++) {
      const base = order[position];
      const result = await runOne(trial, secret, Q, base, p);
      result.orderPosition = position + 1;
      results.push(result);
      console.log(
        `base=${base} ${result.solved ? 'SOLVED' : 'FAILED'} ` +
        `jumps=${result.jumps} DPs=${result.dps} rounds=${result.rounds} ` +
        `time=${result.seconds.toFixed(2)}s`
      );
    }
  }

  const summary = summarize(results, p);
  console.log('\nSUMMARY');
  for (const group of summary.groups) {
    console.log(
      `base=${group.herdIdBase} shift=${group.translatedByMeanJumps} MEAN_JUMP ` +
      `solved=${group.solved}/${group.trials} ` +
      `medianJumps=${Math.round(group.medianJumps)} ` +
      `meanJumps=${Math.round(group.meanJumps)}`
    );
  }
  for (const pair of summary.paired) {
    console.log(
      `paired base${pair.herdIdBase}/base0: wins=${pair.winsAgainstBase0}, ` +
      `losses=${pair.lossesAgainstBase0}, ` +
      `medianRatio=${pair.medianPairedRatio?.toFixed(4) ?? 'n/a'}, ` +
      `geometricMeanRatio=${pair.geometricMeanPairedRatio?.toFixed(4) ?? 'n/a'}`
    );
  }
  console.log(`Execution-position balance: ${JSON.stringify(summary.executionPositionBalance)}`);
  console.log('Interpretation: independent 36-bit scaled diagnostic only; not a 140-bit performance proof.');

  const output = {
    version: 3,
    createdAt: new Date().toISOString(),
    settings: S,
    summary,
    results
  };
  const outputPath = new URL('./sweep-herd-offset-translation-v3-results.json', import.meta.url);
  await writeFile(outputPath, JSON.stringify(output, null, 2));
  console.log('Saved: tools/sweep-herd-offset-translation-v3-results.json');
}

main().catch((error) => {
  console.error('HERD OFFSET V3 FAILED:', error?.stack || error);
  process.exitCode = 1;
});
