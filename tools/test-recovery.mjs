
import * as EC from '../web/engine/ec.js';
import {
  Kangaroo,
  buildJumpTable
} from '../web/engine/kangaroo.js';

function isqrt(n) {
  let x = n;
  let y = (x + 1n) / 2n;

  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }

  return x;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function sameSnapshot(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function main() {
  console.log('========== RECOVERY TEST ==========');

  const bits = 22;
  const A = 1n << BigInt(bits - 1);
  const W = A;
  const secret = A + 123456n;

  const Q = EC.pmul(EC.pnew(), secret);

  const herdSize = 8;
  const dpBits = 6;
  const herdId = 7001;
  const spacing = isqrt(W) / 2n || 1n;

  const jumps = await buildJumpTable(
    'puzzle140-recovery-test/v1',
    spacing
  );

  const cfg = {
    A,
    W,
    Q,
    herdSize,
    dpBits,
    herdId,
    spacing,
    jumps
  };

  console.log('Creating uninterrupted reference...');

  const reference = new Kangaroo(cfg);
  reference.step(40);

  const expected = reference.snapshot();

  console.log('Reference jumps:', expected.jumped);

  console.log('Creating interrupted execution...');

  let interrupted = new Kangaroo(cfg);

  interrupted.step(13);

  console.log('Checkpoint 1...');
  let saved = structuredClone(interrupted.snapshot());

  interrupted = Kangaroo.fromSnapshot(cfg, saved);

  console.log('Restored after checkpoint 1.');

  interrupted.step(7);

  console.log('Checkpoint 2...');
  saved = structuredClone(interrupted.snapshot());

  interrupted = Kangaroo.fromSnapshot(cfg, saved);

  console.log('Restored after checkpoint 2.');

  interrupted.step(20);

  const actual = interrupted.snapshot();

  console.log('Final interrupted jumps:', actual.jumped);

  assert(
    actual.jumped === expected.jumped,
    'Jump counters differ'
  );

  assert(
    sameSnapshot(actual, expected),
    'Restored execution differs from uninterrupted execution'
  );

  console.log('PASS: Exact final state matches uninterrupted execution');

  console.log('Checking snapshot independence...');

  const independent = structuredClone(actual);

  assert(
    sameSnapshot(independent, actual),
    'Structured clone changed snapshot data'
  );

  console.log('PASS: Structured clone preserved snapshot');

  console.log('\nALL RECOVERY TESTS PASSED');
}

main().catch(error => {
  console.error('\nRECOVERY TEST FAILED:', error);
  process.exitCode = 1;
});
