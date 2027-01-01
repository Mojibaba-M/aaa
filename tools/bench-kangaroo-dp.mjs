import * as EC from '../web/engine/ec.js';
import { Kangaroo, buildJumpTable } from '../web/engine/kangaroo.js';

function isqrt(n) {
  let x = n, y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

const A = 1n << 139n;
const W = 1n << 139n;
const herdSize = 1024;
const dpBits = 12;
const spacing = isqrt(W) / 4n;
const meanJump = 262144n * spacing;

console.log('Building jump table...');
const jumps = await buildJumpTable('puzzle140.com/jumptable/v1', meanJump);

// کلید ساختگی فقط برای تست محاسبات نقطه‌ای موتور
const testSecret = A + W / 2n;
const Q = EC.pmul(EC.pnew(), testSecret);

const kangaroo = new Kangaroo({
  A, W, Q, dpBits, herdSize, jumps, spacing, herdId: 0
});

const rounds = 50;
const stepsPerRound = 8;
const totalJumps = herdSize * rounds * stepsPerRound;

console.log(`Starting benchmark: ${totalJumps.toLocaleString()} jumps`);
const memBefore = process.memoryUsage().heapUsed;
const start = performance.now();

let dpCount = 0;
for (let i = 0; i < rounds; i++) {
  dpCount += kangaroo.step(stepsPerRound).length;
}

const elapsed = (performance.now() - start) / 1000;
const memAfter = process.memoryUsage().heapUsed;
const speed = totalJumps / elapsed;

console.log('\n--- PUZZLE 140 ENGINE BENCHMARK ---');
console.log(`Elapsed: ${elapsed.toFixed(2)} seconds`);
console.log(`Jumps: ${totalJumps.toLocaleString()}`);
console.log(`Speed: ${speed.toFixed(2)} jumps/sec`);
console.log(`Distinguished points: ${dpCount}`);
console.log(`Heap before: ${(memBefore / 1048576).toFixed(2)} MB`);
console.log(`Heap after: ${(memAfter / 1048576).toFixed(2)} MB`);
console.log(`Kangaroo internal jumps: ${kangaroo.jumped.toString()}`);

