import assert from 'node:assert/strict';
import {
  Kangaroo,
  buildJumpTable
} from '../web/engine/kangaroo.js';
import * as EC from '../web/engine/ec.js';

function isqrt(n) {
  let x = n;
  let y = (x + 1n) / 2n;

  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }

  return x;
}

function normalizeDPs(dps) {
  return dps.map(dp => ({
    ...dp,
    dist: dp.dist.toString()
  }));
}

async function main() {
  const bits = 22;
  const A = 1n << BigInt(bits - 1);
  const W = 1n << BigInt(bits - 1);

  const secret = A + 123456n;
  const Q = EC.pmul(EC.pnew(), secret);

  const mean = isqrt(W) / 2n || 1n;
  const spacing = mean;

  const jumps = await buildJumpTable(
    'crackit.io/snapshot-test/v1',
    mean
  );

  const cfg = {
    A,
    W,
    Q,
    dpBits: 6,
    herdSize: 8,
    herdId: 0,
    jumps,
    spacing
  };

  console.log('Creating original kangaroo...');
  const original = new Kangaroo(cfg);

  console.log('Running initial 5 rounds...');
  original.step(5);

  console.log('Creating snapshot...');
  const saved = original.snapshot();

  console.log('Restoring snapshot...');
  const restored = Kangaroo.fromSnapshot(cfg, saved);

  assert.deepStrictEqual(
    restored.snapshot(),
    saved,
    'Restored state differs from saved state'
  );

  console.log('PASS: Snapshot restored correctly');

  console.log('Continuing both kangaroos for 20 rounds...');

  const originalDPs = normalizeDPs(original.step(20));
  const restoredDPs = normalizeDPs(restored.step(20));

  assert.deepStrictEqual(
    restoredDPs,
    originalDPs,
    'Distinguished points differ after restoration'
  );

  assert.deepStrictEqual(
    restored.snapshot(),
    original.snapshot(),
    'Final kangaroo states differ'
  );

  console.log('PASS: Distinguished points match');
  console.log('PASS: Final states match');
  console.log('ALL SNAPSHOT TESTS PASSED');
}

main().catch(error => {
  console.error('SNAPSHOT TEST FAILED:', error);
  process.exitCode = 1;
});