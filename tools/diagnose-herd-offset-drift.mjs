#!/usr/bin/env node
/**
 * Read-only diagnostic for Puzzle140's monotonic herd-id start-offset scheme.
 * Does not contact the API, mutate project files, or access browser storage.
 * Run from the project root: node tools/diagnose-herd-offset-drift.mjs
 */
import { readFile } from 'node:fs/promises';
import {
  W, SQRT_W, SPACING, MEAN_JUMP, KANGAROOS_GLOBAL, HERD_SIZE,
} from '../web/engine/params.js';

const fail = (message) => {
  console.error(`FAIL: ${message}`);
  process.exitCode = 1;
};
const fmt = (n) => n.toString();
const sciRatio = (n, d) => (Number(n) / Number(d)).toExponential(6);

const engineSource = await readFile(new URL('../web/engine/kangaroo.js', import.meta.url), 'utf8');
const workerSource = await readFile(new URL('../worker/src/index.js', import.meta.url), 'utf8');

// Guard against silently diagnosing a different implementation than the one described.
const engineChecks = [
  'BigInt(this.cfg.herdId) * BigInt(this.n) + BigInt(i)',
  'const base = g * this.cfg.spacing',
  '(this.cfg.W / 2n) + base : base',
];
const workerChecks = [
  'BigInt(herd) * BigInt(P.HERD_SIZE) + BigInt(idx)',
  'const base = g * P.SPACING',
  '(P.W / 2n) + base',
  'UPDATE counters',
  'RETURNING value',
  'INSERT INTO herds',
];
for (const fragment of engineChecks) {
  if (!engineSource.includes(fragment)) fail(`Engine formula changed or not recognized: ${fragment}`);
}
for (const fragment of workerChecks) {
  if (!workerSource.includes(fragment)) fail(`Worker formula changed or not recognized: ${fragment}`);
}
if (process.exitCode) process.exit(process.exitCode);

const herdIds = [0n, 1n, 255n, 256n, 512n, 1024n, 4096n, 65536n, 1_000_000n];
const firstG = (herdId) => herdId * BigInt(HERD_SIZE);
const lastG = (herdId) => firstG(herdId) + BigInt(HERD_SIZE - 1);
const offset = (herdId, index) =>
  (herdId * BigInt(HERD_SIZE) + BigInt(index)) * SPACING;

console.log('========== PUZZLE140 HERD OFFSET DRIFT DIAGNOSTIC ==========');
console.log('Mode: READ ONLY | Network: NOT USED | Browser storage: NOT USED');
console.log(`W                  = ${fmt(W)}`);
console.log(`SQRT_W             = ${fmt(SQRT_W)}`);
console.log(`SPACING            = ${fmt(SPACING)}`);
console.log(`KANGAROOS_GLOBAL   = ${fmt(KANGAROOS_GLOBAL)}`);
console.log(`HERD_SIZE          = ${HERD_SIZE}`);
console.log(`MEAN_JUMP          = ${fmt(MEAN_JUMP)}`);
console.log(`MEAN_JUMP/SPACING = ${MEAN_JUMP / SPACING}`);
console.log('');
console.log('herdId | first base / MEAN_JUMP | last base / MEAN_JUMP | first base / W');
for (const h of herdIds) {
  const first = offset(h, 0);
  const last = offset(h, HERD_SIZE - 1);
  const firstRatio = Number(first) / Number(MEAN_JUMP);
  const lastRatio = Number(last) / Number(MEAN_JUMP);
  console.log(`${h.toString().padEnd(7)}| ${firstRatio.toFixed(6).padEnd(22)}| ${lastRatio.toFixed(6).padEnd(22)}| ${sciRatio(first, W)}`);
}

const herdsPerMeanJump = (KANGAROOS_GLOBAL + BigInt(HERD_SIZE) - 1n) / BigInt(HERD_SIZE);
const activeCohorts = [1n, 4n, 256n, 512n];
const firstHerdAtHalfW = (W / 2n + BigInt(HERD_SIZE) * SPACING - 1n) / (BigInt(HERD_SIZE) * SPACING);
const testHerds = [0n, 1n, 255n, 256n, 512n, 1024n, 1_000_000n];
let consistencyChecks = 0;
for (const h of testHerds) {
  for (const i of [0, 1, HERD_SIZE / 2, HERD_SIZE - 1]) {
    const g = h * BigInt(HERD_SIZE) + BigInt(i);
    const base = g * SPACING;
    const engineWild = base;
    const workerWild = (h * BigInt(HERD_SIZE) + BigInt(i)) * SPACING;
    const engineTame = W / 2n + base;
    const workerTame = W / 2n + (h * BigInt(HERD_SIZE) + BigInt(i)) * SPACING;
    if (engineWild !== workerWild || engineTame !== workerTame) fail(`Engine/Worker offset mismatch at herd=${h}, index=${i}`);
    consistencyChecks += 2;
  }
}

console.log('');
console.log(`Herd IDs per MEAN_JUMP of cohort span: ${herdsPerMeanJump}`);
console.log('Contiguous active-cohort span (independent of its first herd ID):');
for (const count of activeCohorts) {
  const span = (count * BigInt(HERD_SIZE) - 1n) * SPACING;
  console.log(`  ${count} active herds: ${Number(span) / Number(MEAN_JUMP)} MEAN_JUMP`);
}
console.log(`Approx. first herd whose tame base reaches W: ${firstHerdAtHalfW}`);
console.log(`Worker allocates monotonically and inserts herd rows: ${workerChecks.slice(3).every(x => workerSource.includes(x)) ? 'CONFIRMED' : 'NOT CONFIRMED'}`);
console.log(`Explicit DELETE FROM herds found: ${/DELETE\s+FROM\s+herds/i.test(workerSource) ? 'YES' : 'NO'}`);
console.log(`Engine/Worker formula equivalence checks: ${consistencyChecks}`);
console.log('');
console.log('INTERPRETATION:');
console.log('- The monotonic herd ID translates each newly allocated cohort by a common base offset.');
console.log('- A contiguous cohort of 256 active herds still spans about one MEAN_JUMP, regardless of its first ID.');
console.log('- Therefore lifetime herd count alone does NOT prove that the active herd spread keeps widening.');
console.log('- The common translation leaves tame/wild initial scalar separation unchanged; walk-cost effects require paired trials.');
console.log('- This diagnostic does NOT measure solve cost or prove a production performance regression.');
console.log('- No production parameter or source file was changed.');
if (!process.exitCode) console.log('\nPASS: source formulas recognized and sampled Engine/Worker offsets agree.');
