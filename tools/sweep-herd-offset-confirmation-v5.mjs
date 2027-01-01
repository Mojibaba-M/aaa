import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { readFile, writeFile } from 'node:fs/promises';
import * as EC from '../web/engine/ec.js';
import { Kangaroo, buildJumpTable, collisionCandidates, verifyKey } from '../web/engine/kangaroo.js';

// Read-only local experiment. It repeats the v3 36-bit translation case with an
// independent seed and adds one sparse-ID layout. It uses only local engine modules.
const SETTINGS = {
  version: 5,
  bits: 36,
  herdSize: 8,
  herdCount: 4,
  activeKangaroos: 32,
  dpBits: 8,
  maxRounds: 3600,
  trials: 9,
  masterSeed: 'puzzle140-herd-offset-confirmation-v5-independent-20261225',
  layouts: [
    { id: 'contiguous-0', herdIds: [0, 1, 2, 3], interpretation: 'contiguous baseline' },
    { id: 'translated-2', herdIds: [8, 9, 10, 11], interpretation: 'same contiguous cohort translated by 2 MEAN_JUMP' },
    { id: 'gap-4', herdIds: [0, 4, 8, 12], interpretation: 'sparse active IDs; widened start span' }
  ],
  note: 'Independent 36-bit replication of the v3 translation result. This is diagnostic only, not a 140-bit performance proof.'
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
  return values.length ? Math.exp(values.reduce((s, v) => s + Math.log(v), 0) / values.length) : null;
}
function choose(n, k) {
  let out = 1;
  for (let i = 1; i <= k; i++) out = out * (n - i + 1) / i;
  return out;
}
function signTestTwoSided(wins, losses) {
  const n = wins + losses;
  if (!n) return null;
  const tail = Math.min(wins, losses);
  let p = 0;
  for (let k = 0; k <= tail; k++) p += choose(n, k) / (2 ** n);
  return Math.min(1, 2 * p);
}
function parameters() {
  const W = 1n << BigInt(SETTINGS.bits - 1);
  const A = W;
  const sqrtW = isqrt(W);
  const spacing = sqrtW / 4n;
  const meanJump = BigInt(SETTINGS.activeKangaroos) * spacing;
  return { A, W, sqrtW, spacing, meanJump };
}
const secretFor = (A, W, trial) => A + (BigInt(`0x${hash(`${SETTINGS.masterSeed}:secret:${trial}`)}`) % W);

async function runLayout(trial, secret, Q, layout, p, maxRounds) {
  const jumpSeed = `${SETTINGS.masterSeed}:shared-jumps:trial-${trial}`;
  const jumps = await buildJumpTable(jumpSeed, p.meanJump);
  const cfg = { A: p.A, W: p.W, Q, dpBits: SETTINGS.dpBits, herdSize: SETTINGS.herdSize, jumps, spacing: p.spacing };
  const kangaroos = layout.herdIds.map(herdId => new Kangaroo({ ...cfg, herdId }));
  const startOf = (record) => {
    const g = BigInt(record.herdId) * BigInt(SETTINGS.herdSize) + BigInt(record.index);
    const base = g * p.spacing;
    return record.tame ? (p.W / 2n) + base : base;
  };
  const dpStore = new Map();
  let jumpsDone = 0, dps = 0, found = null, rounds = 0;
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
    trial, layout: layout.id, herdIds: [...layout.herdIds], solved: found === secret,
    jumps: jumpsDone, dps, rounds, maxRounds,
    seconds: (performance.now() - started) / 1000
  };
}

function summarize(results) {
  const baselineId = SETTINGS.layouts[0].id;
  const baseline = new Map(results.filter(r => r.layout === baselineId).map(r => [r.trial, r]));
  const groups = SETTINGS.layouts.map(layout => {
    const rows = results.filter(r => r.layout === layout.id);
    const solved = rows.filter(r => r.solved);
    return {
      layout: layout.id, herdIds: layout.herdIds,
      spanInMeanJumps: ((Math.max(...layout.herdIds) - Math.min(...layout.herdIds)) * SETTINGS.herdSize + SETTINGS.herdSize - 1) / SETTINGS.activeKangaroos,
      solved: solved.length, trials: rows.length, capped: rows.length - solved.length,
      medianSolvedJumps: median(solved.map(r => r.jumps)),
      meanSolvedJumps: solved.length ? solved.reduce((s, r) => s + r.jumps, 0) / solved.length : null
    };
  });
  const paired = SETTINGS.layouts.slice(1).map(layout => {
    const ratios = [];
    let wins = 0, losses = 0, baselineOnly = 0, targetOnly = 0, bothCapped = 0;
    const comparisons = [];
    for (let trial = 1; trial <= SETTINGS.trials; trial++) {
      const a = baseline.get(trial);
      const b = results.find(r => r.trial === trial && r.layout === layout.id);
      if (!a || !b) continue;
      if (a.solved && b.solved) {
        const ratio = b.jumps / a.jumps;
        ratios.push(ratio);
        if (ratio < 1) wins++; else if (ratio > 1) losses++;
        comparisons.push({ trial, outcome: ratio < 1 ? 'target-faster' : ratio > 1 ? 'target-slower' : 'tie', ratio });
      } else if (a.solved && !b.solved) {
        baselineOnly++;
        comparisons.push({ trial, outcome: 'target-capped-after-baseline-solved', targetLowerBoundRatio: b.jumps / a.jumps });
      } else if (!a.solved && b.solved) {
        targetOnly++;
        comparisons.push({ trial, outcome: 'target-solved-baseline-capped', baselineLowerBoundRatio: a.jumps / b.jumps });
      } else {
        bothCapped++;
        comparisons.push({ trial, outcome: 'both-capped' });
      }
    }
    return {
      layout: layout.id, pairedTrials: comparisons.length,
      bothSolved: ratios.length, targetWinsAmongBothSolved: wins, targetLossesAmongBothSolved: losses,
      baselineOnly, targetOnly, bothCapped,
      medianRatioWhenBothSolved: median(ratios), geometricMeanRatioWhenBothSolved: geometricMean(ratios),
      signTestTwoSidedAmongBothSolved: signTestTwoSided(wins, losses),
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
  const outputUrl = new URL(smoke ? './sweep-herd-offset-confirmation-v5-smoke-results.json' : './sweep-herd-offset-confirmation-v5-results.json', import.meta.url);
  let output;
  try {
    output = JSON.parse(await readFile(outputUrl, 'utf8'));
    if (output.version !== SETTINGS.version || output.settings?.masterSeed !== SETTINGS.masterSeed) throw new Error('incompatible result file');
  } catch {
    output = {
      version: SETTINGS.version, createdAt: new Date().toISOString(), settings: SETTINGS,
      scale: { A: p.A.toString(), W: p.W.toString(), sqrtW: p.sqrtW.toString(), spacing: p.spacing.toString(), meanJump: p.meanJump.toString(), meanJumpOverSpacing: Number(p.meanJump / p.spacing) },
      results: []
    };
  }
  console.log('PUZZLE140 HERD OFFSET CONFIRMATION V5');
  console.log(`bits=${SETTINGS.bits}, W=2^${SETTINGS.bits - 1}, activeKangaroos=${SETTINGS.activeKangaroos}, spacing=sqrt(W)/4`);
  console.log(`meanJump/spacing=${p.meanJump / p.spacing}, maxRounds=${maxRounds}, trials=${trialCount}`);
  console.log('Independent seed from v3/v4. Same secret and jump table within each paired trial.');
  console.log('Layouts: contiguous baseline, translation by 2 MEAN_JUMP, and sparse IDs.');
  console.log('Local engine only. Capped rows are right-censored. Results checkpoint after each layout.');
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
      output.summary = summarize(output.results.filter(r => r.maxRounds === maxRounds));
      await writeFile(outputUrl, JSON.stringify(output, null, 2));
      console.log(`${layout.id}: ${row.solved ? 'SOLVED' : 'CAPPED'} jumps=${row.jumps} DPs=${row.dps} rounds=${row.rounds} time=${row.seconds.toFixed(2)}s; checkpoint saved`);
    }
  }
  output.summary = summarize(output.results.filter(r => r.maxRounds === maxRounds));
  output.updatedAt = new Date().toISOString();
  await writeFile(outputUrl, JSON.stringify(output, null, 2));
  console.log('\nSUMMARY');
  console.log(JSON.stringify(output.summary, null, 2));
  console.log(`Saved: tools/${smoke ? 'sweep-herd-offset-confirmation-v5-smoke-results.json' : 'sweep-herd-offset-confirmation-v5-results.json'}`);
}

main().catch(error => { console.error('HERD OFFSET V5 FAILED:', error?.stack || error); process.exitCode = 1; });
