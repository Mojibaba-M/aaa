import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { readFile, writeFile } from 'node:fs/promises';
import * as EC from '../web/engine/ec.js';
import { Kangaroo, buildJumpTable, collisionCandidates, verifyKey } from '../web/engine/kangaroo.js';

// Continues only the right-censored v3 cohorts, using the exact same secrets,
// jump-table seeds and engine source. It never uses network, browser storage,
// IndexedDB, D1, or production endpoints.
const S = {
  bits: 36,
  herdSize: 8,
  herdCount: 4,
  activeKangaroos: 32,
  dpBits: 8,
  originalMaxRounds: 1800,
  extendedMaxRounds: 3600,
  trials: 9,
  masterSeed: 'puzzle140-herd-offset-translation-v3-independent-20261225',
  herdIdBases: [0, 4, 8],
  extensionBases: [0, 8],
  note: 'Re-runs only previously capped base0/base8 rows, with the same v3 secrets and jump tables, and twice the round ceiling.'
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
    A: p.A, W: p.W, Q,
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

  for (let round = 0; round < S.extendedMaxRounds && found === null; round++) {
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
    seconds: (performance.now() - started) / 1000,
    maxRounds: S.extendedMaxRounds
  };
}

async function main() {
  const p = parameters();
  const sourceUrl = new URL('./sweep-herd-offset-translation-v3-results.json', import.meta.url);
  const outputUrl = new URL('./sweep-herd-offset-translation-v3-extension-results.json', import.meta.url);
  const original = JSON.parse(await readFile(sourceUrl, 'utf8'));
  if (original.version !== 3 || original.settings?.masterSeed !== S.masterSeed || original.results?.length !== 27) {
    throw new Error('The original v3 results file is missing, incomplete, or uses different settings. No run started.');
  }

  let output;
  try {
    output = JSON.parse(await readFile(outputUrl, 'utf8'));
    if (output.version !== 1 || output.settings?.masterSeed !== S.masterSeed) throw new Error('incompatible extension file');
  } catch {
    output = {
      version: 1,
      createdAt: new Date().toISOString(),
      settings: S,
      sourceResults: 'sweep-herd-offset-translation-v3-results.json',
      results: []
    };
  }

  const pending = [];
  for (const base of S.extensionBases) {
    for (let trial = 1; trial <= S.trials; trial++) {
      const prior = original.results.find((r) => r.trial === trial && r.herdIdBase === base);
      if (!prior) throw new Error(`Missing original v3 row: trial=${trial}, base=${base}`);
      if (prior.solved) continue;
      const done = output.results.find((r) => r.trial === trial && r.herdIdBase === base);
      if (done) continue;
      pending.push({ trial, herdIdBase: base });
    }
  }

  console.log('HERD OFFSET V3 CAPPED-RUN EXTENSION');
  console.log(`Original maxRounds=${S.originalMaxRounds}; extended maxRounds=${S.extendedMaxRounds}`);
  console.log('Only originally FAILED rows for base0/base8 are rerun; already-solved rows are reused.');
  console.log('Same v3 master seed, trial secrets, jump-table seeds and local engine. No network/API/browser/DB.');
  console.log(`Pending rows: ${pending.length}; already completed extensions: ${output.results.length}`);
  if (!pending.length) console.log('All requested extension rows are already present.');

  for (const item of pending) {
    const secret = secretFor(p.A, p.W, item.trial);
    const Q = EC.pmul(EC.pnew(), secret);
    console.log(`\nEXTEND trial=${item.trial}, base=${item.herdIdBase}`);
    const result = await runOne(item.trial, secret, Q, item.herdIdBase, p);
    output.results.push(result);
    output.results.sort((a, b) => a.trial - b.trial || a.herdIdBase - b.herdIdBase);
    output.updatedAt = new Date().toISOString();
    await writeFile(outputUrl, JSON.stringify(output, null, 2));
    console.log(`${result.solved ? 'SOLVED' : 'STILL CAPPED'} jumps=${result.jumps} DPs=${result.dps} rounds=${result.rounds} time=${result.seconds.toFixed(2)}s`);
    console.log('Checkpoint saved.');
  }

  const extendedRows = new Map(output.results.map((r) => [`${r.trial}:${r.herdIdBase}`, r]));
  const baseline = new Map(original.results.filter((r) => r.herdIdBase === 0).map((r) => [r.trial, r]));
  const shifted = new Map(original.results.filter((r) => r.herdIdBase === 8).map((r) => [r.trial, r]));
  for (const [trial, result] of baseline) if (!result.solved && extendedRows.has(`${trial}:0`)) baseline.set(trial, extendedRows.get(`${trial}:0`));
  for (const [trial, result] of shifted) if (!result.solved && extendedRows.has(`${trial}:8`)) shifted.set(trial, extendedRows.get(`${trial}:8`));

  let bothSolved = 0, base0Only = 0, base8Only = 0, neither = 0, base8Wins = 0, base8Losses = 0;
  const ratios = [];
  for (let trial = 1; trial <= S.trials; trial++) {
    const a = baseline.get(trial);
    const b = shifted.get(trial);
    if (a.solved && b.solved) {
      bothSolved++;
      ratios.push(b.jumps / a.jumps);
      if (b.jumps < a.jumps) base8Wins++;
      else if (b.jumps > a.jumps) base8Losses++;
    } else if (a.solved) base0Only++;
    else if (b.solved) base8Only++;
    else neither++;
  }
  const sorted = [...ratios].sort((a, b) => a - b);
  const medianRatio = sorted.length ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2) : null;
  const gm = ratios.length ? Math.exp(ratios.reduce((s, x) => s + Math.log(x), 0) / ratios.length) : null;
  output.combinedComparison = {
    comparison: 'base8 vs base0; uses original successful rows plus extension results for originally capped rows',
    bothSolved,
    base0Only,
    base8Only,
    neither,
    base8Wins,
    base8Losses,
    pairedMedianRatio: medianRatio,
    pairedGeometricMeanRatio: gm
  };
  output.updatedAt = new Date().toISOString();
  await writeFile(outputUrl, JSON.stringify(output, null, 2));
  console.log('\nCOMBINED BASE8 vs BASE0');
  console.log(JSON.stringify(output.combinedComparison, null, 2));
  console.log('Saved: tools/sweep-herd-offset-translation-v3-extension-results.json');
}

main().catch((error) => {
  console.error(error?.stack || error);
  process.exitCode = 1;
});
