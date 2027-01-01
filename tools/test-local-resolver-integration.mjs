
import assert from 'node:assert/strict';

import * as EC from '../web/engine/ec.js';

import {
  Kangaroo,
  buildJumpTable
} from '../web/engine/kangaroo.js';

import {
  LocalResolver
} from '../web/engine/local-resolver.js';

console.log('========== REAL ENGINE + LOCAL RESOLVER INTEGRATION ==========');

// ------------------------------------------------------------
// 1. Controlled cryptographic test configuration
// ------------------------------------------------------------

const expectedKey = 3040n;

const A = 1000n;
const W = 4096n;
const spacing = 8n;

const herdSize = 2;
const herdId = 0;
const dpBits = 1;

const Q = EC.pmul(EC.pnew(), expectedKey);

assert.equal(
  EC.pequal(EC.pmul(EC.pnew(), expectedKey), Q),
  true
);

// Tame index 0 starts at W/2.
// Wild index 1 starts at (expectedKey - A) + spacing.
// Both must start at exactly the same point.

const tameStart = W / 2n;

const wildStart =
  (expectedKey - A) + spacing;

assert.equal(tameStart, wildStart);

console.log('PASS: Controlled Tame/Wild starting points match');

// ------------------------------------------------------------
// 2. Build the actual engine jump table
// ------------------------------------------------------------

console.log('1. Building real jump table...');

const jumps = await buildJumpTable(
  'local-resolver-integration-test-v1',
  8n
);

assert.equal(jumps.sizes.length, 32);
assert.equal(jumps.points.length, 32);

console.log('PASS: Real jump table generated');

// ------------------------------------------------------------
// 3. Initialize the actual Kangaroo engine
// ------------------------------------------------------------

console.log('2. Initializing actual Kangaroo engine...');

const cfg = {
  A,
  W,
  Q,
  herdSize,
  herdId,
  dpBits,
  spacing,
  jumps
};

const kangaroo = new Kangaroo(cfg);

const resolver = new LocalResolver({
  cfg,
  Q
});

console.log('PASS: Engine and Resolver initialized');

// ------------------------------------------------------------
// 4. Generate real DPs and transfer all six fields
// ------------------------------------------------------------

console.log('3. Running actual Kangaroo steps...');

let rounds = 0;
let totalDPs = 0;
let tameDPs = 0;
let wildDPs = 0;
let solvedResult = null;

const MAX_ROUNDS = 10000;

while (rounds < MAX_ROUNDS && solvedResult === null) {
  const generated = kangaroo.step(1);

  rounds++;

  for (const dp of generated) {
    totalDPs++;

    assert.equal(typeof dp.x, 'string');
    assert.match(dp.x, /^[0-9a-f]{64}$/i);

    assert.ok(
      dp.yParity === 0 || dp.yParity === 1
    );

    assert.equal(dp.herdId, herdId);
    assert.ok(Number.isSafeInteger(dp.index));
    assert.equal(typeof dp.tame, 'boolean');
    assert.equal(typeof dp.dist, 'bigint');

    if (dp.tame) tameDPs++;
    else wildDPs++;

    // Match the actual CPU Worker -> app.js transfer format.
    const wireDP = {
      x: dp.x,
      yParity: dp.yParity,
      herdId: dp.herdId,
      tame: !!dp.tame,
      index: dp.index,
      dist: dp.dist.toString()
    };

    const result = resolver.ingest(wireDP);

    if (result.status === 'solved') {
      solvedResult = result;
      break;
    }
  }
}

console.log('ROUNDS:', rounds);
console.log('TOTAL DPs:', totalDPs);
console.log('TAME DPs:', tameDPs);
console.log('WILD DPs:', wildDPs);

assert.ok(totalDPs >= 2, 'Expected real engine DPs');
assert.ok(tameDPs >= 1, 'Expected a Tame DP');
assert.ok(wildDPs >= 1, 'Expected a Wild DP');

console.log('PASS: Real engine produced six-field DPs');

// ------------------------------------------------------------
// 5. Verify the collision cryptographically
// ------------------------------------------------------------

console.log('4. Verifying real engine collision...');

assert.ok(solvedResult, 'Resolver did not find a solution');

assert.equal(solvedResult.status, 'solved');
assert.equal(solvedResult.verified, true);
assert.equal(solvedResult.solution, expectedKey);

assert.equal(
  EC.pequal(
    EC.pmul(EC.pnew(), solvedResult.solution),
    Q
  ),
  true
);

console.log('PASS: Real Tame/Wild collision resolved');
console.log('PASS: Recovered key matches expected key');

// ------------------------------------------------------------
// 6. Export and restore the complete Resolver state
// ------------------------------------------------------------

console.log('5. Testing Resolver state persistence...');

const exported = resolver.exportState();

assert.ok(exported.records.length >= 2);
assert.equal(exported.solution, expectedKey.toString());

const restored = new LocalResolver({
  cfg,
  Q
});

const restoredResult = restored.restoreState(exported);

assert.equal(restoredResult.solved, true);
assert.equal(restoredResult.solution, expectedKey);

assert.equal(
  restored.getStats().recordCount,
  exported.records.length
);

assert.equal(
  restored.getStats().solved,
  true
);

console.log('PASS: Resolver state restored');
console.log('RESTORED RECORDS:', restoredResult.recordCount);

// ------------------------------------------------------------
// 7. Final report
// ------------------------------------------------------------

console.log('6. Final statistics...');

console.log({
  rounds,
  totalDPs,
  tameDPs,
  wildDPs,
  engineJumps: kangaroo.jumped,
  resolver: restored.getStats(),
  expectedKey: expectedKey.toString(),
  recoveredKey: restoredResult.solution.toString(),
  cryptographicallyVerified: true
});

console.log(
  'ALL REAL ENGINE + LOCAL RESOLVER INTEGRATION TESTS PASSED'
);
