import assert from 'node:assert/strict';
import { RESOURCE_PROFILES, normalizeResourceProfile, nextBatchSize } from '../web/engine/resource-policy.js';

assert.deepEqual(Object.keys(RESOURCE_PROFILES).sort(), ['balanced', 'low', 'maximum']);
assert.equal(normalizeResourceProfile('low'), 'low');
assert.equal(normalizeResourceProfile('balanced'), 'balanced');
assert.equal(normalizeResourceProfile('maximum'), 'maximum');
assert.equal(normalizeResourceProfile('unknown'), 'balanced');

assert.equal(RESOURCE_PROFILES.low.targetSliceMs, 3);
assert.equal(RESOURCE_PROFILES.low.idleDelayMs, 120);
assert.equal(RESOURCE_PROFILES.balanced.targetSliceMs, 6);
assert.equal(RESOURCE_PROFILES.balanced.idleDelayMs, 35);
assert.equal(RESOURCE_PROFILES.maximum.targetSliceMs, 8);
assert.equal(RESOURCE_PROFILES.maximum.idleDelayMs, 0);

// Fast batches grow gradually; slow batches shrink gradually.
assert.equal(nextBatchSize(64, 1, 'low'), 128);
assert.equal(nextBatchSize(128, 1, 'balanced'), 256);
assert.equal(nextBatchSize(256, 1, 'maximum'), 512);
assert.equal(nextBatchSize(512, 30, 'low'), 256);
assert.equal(nextBatchSize(512, 30, 'balanced'), 256);
assert.equal(nextBatchSize(512, 30, 'maximum'), 256);

// Bounds and invalid measurements are safe.
assert.equal(nextBatchSize(4096, 0.001, 'maximum'), 4096);
assert.equal(nextBatchSize(1, 1000, 'low'), 32);
assert.equal(nextBatchSize(64, Number.NaN, 'balanced'), 128);
assert.equal(nextBatchSize(64, 0, 'balanced'), 128);

console.log('PASS: resource profile definitions');
console.log('PASS: adaptive batch grows/shrinks within bounded 2x steps');
console.log('PASS: min/max batch safety bounds');
console.log(JSON.stringify(RESOURCE_PROFILES, null, 2));
