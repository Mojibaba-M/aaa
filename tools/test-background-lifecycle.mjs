import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const app = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
const worker = await readFile(new URL('../web/cpu-worker.js', import.meta.url), 'utf8');
const sw = await readFile(new URL('../web/sw.js', import.meta.url), 'utf8');
const policy = await readFile(new URL('../web/engine/resource-policy.js', import.meta.url), 'utf8');

const visibilityStart = app.indexOf("document.addEventListener('visibilitychange'");
assert.ok(visibilityStart >= 0, 'visibilitychange handler exists');
const visibilityEnd = app.indexOf("window.addEventListener('pagehide'", visibilityStart);
assert.ok(visibilityEnd > visibilityStart, 'visibilitychange handler is bounded');
const visibilityHandler = app.slice(visibilityStart, visibilityEnd);
assert.match(visibilityHandler, /applyResourceProfile\(true\)/);
assert.match(visibilityHandler, /requestSnapshot\(\)/);
assert.doesNotMatch(visibilityHandler, /stopWorker\(\)/, 'hiding the page must not stop the search worker');
assert.match(visibilityHandler, /Search continues in reduced-resource background mode/);

assert.match(app, /document\.visibilityState === 'hidden'\s*\?\s*'low'/);
assert.match(app, /localStorage\.setItem\(RESOURCE_PROFILE_KEY/);
assert.match(app, /worker\.postMessage\(\{ type: 'resource-profile', profile: profileName \}\)/);

assert.match(worker, /case 'resource-profile'/);
assert.match(worker, /function setResourceProfile\(/);
assert.match(worker, /kang\.step\(batchJumps\)/);
assert.match(worker, /nextBatchSize\(batchJumps, batchElapsedMs, currentResourceProfile\)/);
assert.match(worker, /setTimeout\(loop, RESOURCE_PROFILES\[currentResourceProfile\]\.idleDelayMs\)/);
assert.doesNotMatch(worker, /ROUND_SIZE|kang\.step\(4\)/, 'fixed four-jump pacing must be removed');

assert.match(policy, /targetSliceMs/);
assert.match(policy, /initialBatchJumps/);
assert.match(policy, /maxBatchJumps/);
assert.match(sw, /puzzle140-shell-v6/);
assert.match(sw, /\.\/engine\/resource-policy\.js/);

console.log('PASS: background visibility never stops the Worker');
console.log('PASS: hidden page applies Low profile and requests checkpoint');
console.log('PASS: visible page restores saved profile through Worker messaging');
console.log('PASS: Worker uses adaptive jump batches and bounded idle pacing');
console.log('PASS: Service Worker v6 caches resource-policy.js and updated cpu-worker.js');
