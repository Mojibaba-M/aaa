import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { readFile, writeFile } from 'node:fs/promises';
import * as EC from '../web/engine/ec.js';
import { Kangaroo, buildJumpTable, collisionCandidates, verifyKey } from '../web/engine/kangaroo.js';

// Read-only local experiment. It compares contiguous active herd IDs against
// translated-contiguous and gapped active-ID layouts using the real local engine.
// No network, Worker API, browser storage, IndexedDB or D1 access is performed.
const SETTINGS = {
  version: 4,
  bits: 32,
  herdSize: 8,
  herdCount: 4,
  activeKangaroos: 32,
  dpBits: 8,
  maxRounds: 3600,
  trials: 9,
  masterSeed: 'puzzle140-active-herd-gap-v4-20261225',
  layouts: [
    { id: 'contiguous-0', herdIds: [0, 1, 2, 3], interpretation: 'contiguous baseline; span about 1 MEAN_JUMP' },
    { id: 'translated-2', herdIds: [8, 9, 10, 11], interpretation: 'same contiguous spacing, translated by 2 MEAN_JUMP' },
    { id: 'gap-2', herdIds: [0, 2, 4, 6], interpretation: 'non-contiguous active IDs; span about 1.72 MEAN_JUMP' },
    { id: 'gap-4', herdIds: [0, 4, 8, 12], interpretation: 'non-contiguous active IDs; span about 3.22 MEAN_JUMP' }
  ],
  note: 'Same trial secret and jump table across layouts. Balanced order. Capped rows are right-censored, not treated as exact solve costs.'
};

const hash = (s) => createHash('sha256').update(s).digest('hex');
function isqrt(n) {
  if (n < 0n) throw new RangeError('Square root of negative BigInt');
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) >> 1n;
  while (y < x) { x = y; y = (x + n / x) >> 1n; }
  return x;
}
function median(values) {
  if (!values.length) return null;
  const a = [...values].sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
function geometricMean(values) {
  if (!values.length) return null;
  return Math.exp(values.reduce((sum, v) => sum + Math.log(v), 0) / values.length);
}
const secretFor = (A, W, trial) => A + (BigInt(`0x${hash(`${SETTINGS.masterSeed}:secret:${trial}`)}`) % W);

function parameters() {
  const W = 1n << BigInt(SETTINGS.bits - 1);
  const A = W;
  const sqrtW = isqrt(W);
  const spacing = sqrtW / 4n;
  const meanJump = BigInt(SETTINGS.activeKangaroos) * spacing;
  return { A, W, sqrtW, spacing, meanJump };
}

async function runLayout(trial, secret, Q, layout, p, maxRounds) {
  const jumpSeed = `${SETTINGS.masterSeed}:shared-jumps:trial-${trial}`;
  const jumps = await buildJumpTable(jumpSeed, p.meanJump);
  const cfg = {
    A: p.A, W: p.W, Q,
    dpBits: SETTINGS.dpBits,
    herdSize: SETTINGS.herdSize,
    jumps,
    spacing: p.spacing
  };
  const kangaroos = layout.herdIds.map((herdId) => new Kangaroo({ ...cfg, herdId }));
  const startOf = (record) => {
    const g = BigInt(record.herdId) * BigInt(SETTINGS.herdSize) + BigInt(record.index);
    const base = g * p.spacing;
    return record.tame ? (p.W / 2n) + base : base;
  };

  const dpStore = new Map();
  let jumpsDone = 0;
  let dps = 0;
  let found = null;
  let rounds = 0;
  const started = performance.now();

  for (let round = 0; round < maxRounds && found === null; round++) {
    rounds++;
    for (const kang of kangaroos) {
      const records = kang.step(8);
      jumpsDone += 8 * SETTINGS.herdSize;
      for (const dp of records) {
        dps++;
        let bucket = dpStore.get(dp.x);
        if (!bucket) { bucket = []; dpStore.set(dp.x, bucket); }
        for (const previous of bucket) {
          if (previous.tame === dp.tame) continue;
          const tame = dp.tame ? dp : previous;
          const wild = dp.tame ? previous : dp;
          for (const candidate of collisionCandidates(tame, wild, cfg, startOf)) {
            if (verifyKey(candidate, Q)) { found = candidate; break; }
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
    layout: layout.id,
    herdIds: [...layout.herdIds],
    solved: found === secret,
    jumps: jumpsDone,
    dps,
    rounds,
    maxRounds,
    seconds: (performance.now() - started) / 1000
  };
}

function summarize(results, activeLayouts) {
  const baselineId = activeLayouts[0].id;
  const baseline = new Map(results.filter(r => r.layout === baselineId).map(r => [r.trial, r]));
  const groups = activeLayouts.map(layout => {
    const rows = results.filter(r => r.layout === layout.id);
    const solved = rows.filter(r => r.solved);
    return {
      layout: layout.id,
      herdIds: layout.herdIds,
      spanInMeanJumps: ((Math.max(...layout.herdIds) - Math.min(...layout.herdIds)) * SETTINGS.herdSize + SETTINGS.herdSize - 1) / SETTINGS.activeKangaroos,
      solved: solved.length,
      trials: rows.length,
      capped: rows.length - solved.length,
      medianSolvedJumps: median(solved.map(r => r.jumps)),
      meanSolvedJumps: solved.length ? solved.reduce((s, r) => s + r.jumps, 0) / solved.length : null
    };
  });

  const paired = activeLayouts.slice(1).map(layout => {
    const ratios = [];
    let targetWins = 0, targetLosses = 0, baselineOnly = 0, targetOnly = 0, bothCapped = 0;
    let targetNoSlower = 0, targetSlower = 0;
    const comparisons = [];
    for (let trial = 1; trial <= SETTINGS.trials; trial++) {
      const a = baseline.get(trial);
      const b = results.find(r => r.trial === trial && r.layout === layout.id);
      if (!a || !b) continue;
      if (a.solved && b.solved) {
        const ratio = b.jumps / a.jumps;
        ratios.push(ratio);
        if (ratio < 1) targetWins++;
        else if (ratio > 1) targetLosses++;
        if (ratio <= 1) targetNoSlower++; else targetSlower++;
        comparisons.push({ trial, outcome: ratio < 1 ? 'target-faster' : ratio > 1 ? 'target-slower' : 'tie', ratio });
      } else if (a.solved && !b.solved) {
        baselineOnly++;
        targetSlower++;
        targetLosses++;
        comparisons.push({ trial, outcome: 'target-capped-after-baseline-solved', targetLowerBoundRatio: b.jumps / a.jumps });
      } else if (!a.solved && b.solved) {
        targetOnly++;
        targetNoSlower++;
        targetWins++;
        comparisons.push({ trial, outcome: 'target-solved-baseline-capped', baselineLowerBoundRatio: a.jumps / b.jumps });
      } else {
        bothCapped++;
        comparisons.push({ trial, outcome: 'both-capped' });
      }
    }
    return {
      layout: layout.id,
      pairedTrials: comparisons.length,
      bothSolved: ratios.length,
      targetWinsAmongBothSolved: targetWins - targetOnly,
      targetLossesAmongBothSolved: targetLosses - baselineOnly,
      baselineOnly,
      targetOnly,
      bothCapped,
      targetSlowerIncludingCensored: targetSlower,
      targetNoSlowerIncludingCensored: targetNoSlower,
      medianRatioWhenBothSolved: median(ratios),
      geometricMeanRatioWhenBothSolved: geometricMean(ratios),
      comparisons
    };
  });

  return { groups, paired };
}

async function main() {
  const smoke = process.argv.includes('--smoke');
  const p = parameters();
  const layouts = smoke ? SETTINGS.layouts.slice(0, 1) : SETTINGS.layouts;
  const trialCount = smoke ? 1 : SETTINGS.trials;
  const maxRounds = smoke ? 3 : SETTINGS.maxRounds;
  const outputUrl = new URL(smoke ? './sweep-herd-active-gap-v4-smoke-results.json' : './sweep-herd-active-gap-v4-results.json', import.meta.url);

  let output;
  try {
    output = JSON.parse(await readFile(outputUrl, 'utf8'));
    if (output.version !== SETTINGS.version || output.settings?.masterSeed !== SETTINGS.masterSeed) throw new Error('incompatible result file');
  } catch {
    output = {
      version: SETTINGS.version,
      createdAt: new Date().toISOString(),
      settings: SETTINGS,
      scale: {
        A: p.A.toString(), W: p.W.toString(), sqrtW: p.sqrtW.toString(),
        spacing: p.spacing.toString(), meanJump: p.meanJump.toString(),
        meanJumpOverSpacing: Number(p.meanJump / p.spacing)
      },
      results: []
    };
  }

  console.log('PUZZLE140 ACTIVE HERD-ID GAP EXPERIMENT V4');
  console.log(`bits=${SETTINGS.bits}, activeKangaroos=${SETTINGS.activeKangaroos}, spacing=sqrt(W)/4`);
  console.log(`meanJump/spacing=${p.meanJump / p.spacing}, maxRounds=${maxRounds}, trials=${trialCount}`);
  console.log('Layouts:');
  for (const l of layouts) {
    const span = ((Math.max(...l.herdIds) - Math.min(...l.herdIds)) * SETTINGS.herdSize + SETTINGS.herdSize - 1) / SETTINGS.activeKangaroos;
    console.log(`  ${l.id}: herdIds=[${l.herdIds.join(',')}], span=${span.toFixed(3)} MEAN_JUMP; ${l.interpretation}`);
  }
  console.log('Same secret and same jump table within each trial. Balanced layout order. Local engine only.');
  console.log('Capped rows are right-censored; summary keeps them separate from exact solve costs.');
  if (smoke) console.log('SMOKE MODE: one layout, one trial, three rounds only.');

  for (let trial = 1; trial <= trialCount; trial++) {
    const secret = secretFor(p.A, p.W, trial);
    const Q = EC.pmul(EC.pnew(), secret);
    const rotation = (trial - 1) % layouts.length;
    const order = [...layouts.slice(rotation), ...layouts.slice(0, rotation)];
    console.log(`\nTRIAL ${trial}/${trialCount} order=${order.map(x => x.id).join(' -> ')}`);
    for (const layout of order) {
      const exists = output.results.some(r => r.trial === trial && r.layout === layout.id && r.maxRounds === maxRounds);
      if (exists) { console.log(`${layout.id}: already checkpointed, skipping`); continue; }
      const row = await runLayout(trial, secret, Q, layout, p, maxRounds);
      output.results = output.results.filter(r => !(r.trial === trial && r.layout === layout.id && r.maxRounds === maxRounds));
      output.results.push(row);
      output.results.sort((a, b) => a.trial - b.trial || a.layout.localeCompare(b.layout));
      output.updatedAt = new Date().toISOString();
      output.summary = summarize(output.results.filter(r => r.maxRounds === maxRounds), layouts);
      await writeFile(outputUrl, JSON.stringify(output, null, 2));
      console.log(`${layout.id}: ${row.solved ? 'SOLVED' : 'CAPPED'} jumps=${row.jumps} DPs=${row.dps} rounds=${row.rounds} time=${row.seconds.toFixed(2)}s; checkpoint saved`);
    }
  }

  output.summary = summarize(output.results.filter(r => r.maxRounds === maxRounds), layouts);
  output.updatedAt = new Date().toISOString();
  await writeFile(outputUrl, JSON.stringify(output, null, 2));
  console.log('\nSUMMARY');
  console.log(JSON.stringify(output.summary, null, 2));
  console.log(`Saved: tools/${smoke ? 'sweep-herd-active-gap-v4-smoke-results.json' : 'sweep-herd-active-gap-v4-results.json'}`);
}

main().catch(error => {
  console.error('HERD GAP V4 FAILED:', error?.stack || error);
  process.exitCode = 1;
});
