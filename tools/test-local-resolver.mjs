
import assert from 'node:assert/strict';

import * as EC from '../web/engine/ec.js';

import {
  LocalResolver
} from '../web/engine/local-resolver.js';

console.log('========== LOCAL RESOLVER TEST ==========');

// Controlled test key and target point.
const expectedKey = 321n;
const Q = EC.pmul(EC.pnew(), expectedKey);

const cfg = {
  A: 100n,
  W: 1000n,
  spacing: 1n,
  herdSize: 8
};

const resolver = new LocalResolver({ cfg, Q });

console.log('1. Testing Tame DP...');

const tameDP = {
  x: '01',
  yParity: 0,
  herdId: 0,
  tame: true,
  index: 0,
  dist: '0'
};

const tameResult = resolver.ingest(tameDP);

assert.equal(tameResult.status, 'stored');

console.log('PASS: Tame DP stored');

console.log('2. Testing Wild DP collision...');

const wildDP = {
  x: '01',
  yParity: 0,
  herdId: 0,
  tame: false,
  index: 0,
  dist: '279'
};

const wildResult = resolver.ingest(wildDP);

assert.equal(wildResult.status, 'solved');
assert.equal(wildResult.verified, true);
assert.equal(wildResult.solution, expectedKey);

console.log('PASS: Candidate found and cryptographically verified');

console.log('3. Testing duplicate protection...');

const duplicateResult = resolver.ingest(wildDP);

assert.equal(duplicateResult.status, 'already-solved');

console.log('PASS: Resolved state protected');

console.log('4. Testing state export and restore...');

const state = resolver.exportState();

assert.equal(state.records.length, 2);
assert.equal(state.solution, expectedKey.toString());

const restored = new LocalResolver({ cfg, Q });

const restoreResult = restored.restoreState(state);

assert.equal(restoreResult.solved, true);
assert.equal(restoreResult.solution, expectedKey);

console.log('PASS: Resolver state restored');

console.log('5. Testing invalid DP rejection...');

assert.throws(() => {
  restored.ingest({
    ...tameDP,
    herdId: -1
  });
});

console.log('PASS: Invalid herdId rejected');

console.log('6. Final statistics...');

console.log(restored.getStats());

console.log('ALL LOCAL RESOLVER TESTS PASSED');
