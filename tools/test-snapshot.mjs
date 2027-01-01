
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

async function main() {
  const bits = 22;
  const A = 1n << BigInt(bits - 1);
  const W = A;
  const secret = A + 123456n;
  const Q = EC.pmul(EC.pnew(), secret);

  const herdSize = 8;
  const dpBits = 6;
  const herdId = 7;
  const spacing = isqrt(W) / 2n || 1n;

console.log('Testing invalid jump table inputs...');

for (const [seed, mean] of [
  ['', 1n],
  ['test', 0n],
  ['test', -1n],
  ['test', 1]
]) {
  let rejected = false;

  try {
    await buildJumpTable(seed, mean);
  } catch {
    rejected = true;
  }

  assert(rejected, 'Invalid jump table input was accepted');
}

console.log('PASS: Invalid jump table inputs rejected');

  const jumps = await buildJumpTable(
    'crackit.io/snapshot-test/v1',
    isqrt(W) / 2n || 1n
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

    function expectInvalidConfig(name, badCfg) {
    let rejected = false;

    try {
      new Kangaroo(badCfg);
    } catch {
      rejected = true;
    }

    if (!rejected) {
      throw new Error('FAIL: Invalid config accepted: ' + name);
    }

    console.log('PASS: Invalid config rejected: ' + name);
  }

  expectInvalidConfig('odd herd size', {
    ...cfg,
    herdSize: 3
  });

  expectInvalidConfig('zero DP bits', {
    ...cfg,
    dpBits: 0
  });

  expectInvalidConfig('negative herd ID', {
    ...cfg,
    herdId: -1
  });

  expectInvalidConfig('incomplete jump table', {
    ...cfg,
    jumps: {
      ...cfg.jumps,
      sizes: cfg.jumps.sizes.slice(1)
    }
  });

    expectInvalidConfig('zero jump size', {
    ...cfg,
    jumps: {
      ...cfg.jumps,
      sizes: cfg.jumps.sizes.map((v, i) => i === 0 ? 0n : v)
    }
  });

  expectInvalidConfig('invalid jump curve point', {
    ...cfg,
    jumps: {
      ...cfg.jumps,
      points: cfg.jumps.points.map((v, i) =>
        i === 0
          ? { x: new Uint32Array(8), y: new Uint32Array(8), inf: false }
          : v
      )
    }
  });

  console.log('Creating original Kangaroo...');
  const original = new Kangaroo(cfg);

  original.step(10);

  console.log('Creating snapshot...');
  const snapshot = original.snapshot();

  console.log('Restoring snapshot...');
  const restored = Kangaroo.fromSnapshot(cfg, snapshot);

  assert(
    JSON.stringify(restored.snapshot()) === JSON.stringify(snapshot),
    'Snapshot differs immediately after restore'
  );

  console.log('PASS: Exact snapshot restoration');

    console.log('Testing rejection of corrupted snapshot...');

  const corrupted = structuredClone(snapshot);

  // خراب کردن مختصات x اولین نقطه، بدون تغییر ساختار داده
  corrupted.points[0].x.fill(0);

  let rejected = false;

  try {
    Kangaroo.fromSnapshot(cfg, corrupted);
  } catch (error) {
    rejected = error.message === 'Invalid curve point 0';
  }

  assert(
    rejected,
    'Corrupted snapshot was not rejected'
  );

  console.log('PASS: Corrupted curve point rejected');

  console.log('Testing invalid jump counters...');

const badJumpValues = [
  (BigInt(Number.MAX_SAFE_INTEGER) + 1n).toString(),
  '81',
  '-8'
];

for (const value of badJumpValues) {
  const bad = structuredClone(snapshot);
  bad.jumped = value;

  let rejected = false;

  try {
    Kangaroo.fromSnapshot(cfg, bad);
  } catch {
    rejected = true;
  }

  assert(rejected, `Invalid jump counter accepted: ${value}`);
}

console.log('PASS: Unsafe, inconsistent and negative jump counters rejected');

console.log('Testing invalid distances...');

const badDistances = [123, '000123', '-1'];

for (const value of badDistances) {
  const bad = structuredClone(snapshot);
  bad.dist[0] = value;

  let rejected = false;

  try {
    Kangaroo.fromSnapshot(cfg, bad);
  } catch {
    rejected = true;
  }

  assert(rejected, `Invalid distance accepted: ${String(value)}`);
}

console.log('PASS: Numeric, non-canonical and negative distances rejected');

console.log('Testing impossible distance bounds...');

const rounds = BigInt(snapshot.jumped) / BigInt(herdSize);

const minJump = jumps.sizes.reduce(
  (min, value) => value < min ? value : min
);

const maxJump = jumps.sizes.reduce(
  (max, value) => value > max ? value : max
);

const impossibleDistances = [
  rounds * maxJump + 1n,
  rounds * minJump - 1n
];

for (const value of impossibleDistances) {
  const bad = structuredClone(snapshot);
  bad.dist[0] = value.toString();

  let rejected = false;

  try {
    Kangaroo.fromSnapshot(cfg, bad);
  } catch {
    rejected = true;
  }

  assert(rejected, 'Impossible snapshot distance was accepted');
}

console.log('PASS: Distances below minimum and above maximum rejected');

  console.log('Advancing both instances...');
  original.step(5);
  restored.step(5);

  assert(
    JSON.stringify(original.snapshot()) ===
    JSON.stringify(restored.snapshot()),
    'Restored Kangaroo diverged after continuation'
  );

  console.log('PASS: Deterministic continuation');
  console.log('Original jumps:', original.jumped.toString());
  console.log('Restored jumps:', restored.jumped.toString());
  console.log('\nALL SNAPSHOT TESTS PASSED');
}

main().catch((error) => {
  console.error('SNAPSHOT TEST FAILED:', error);
  process.exitCode = 1;
});
