import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
const start = source.indexOf('async function flush()');
const end = source.indexOf("$('sync').onclick", start);
assert.ok(start >= 0 && end > start, 'flush function boundaries found');
const flushSource = source.slice(start, end).trim();

const logs = [];
const saved = [];
const requests = [];
const dpA = { x: '1'.repeat(64), yParity: 0, herdId: 7, tame: true, index: 0, dist: '10' };
const dpB = { x: '2'.repeat(64), yParity: 1, herdId: 7, tame: false, index: 1, dist: '20' };
let responseQueue = [];
let fetchCount = 0;

const sandbox = {
  Promise, Number, String, JSON, Date, Math, Response,
  crypto: { randomUUID: () => '12345678-1234-4234-8234-123456789abc' },
  navigator: { onLine: true },
  API: 'https://api.example.invalid',
  saved,
  dbReady: true,
  db: {},
  herdId: 7,
  token: 'test-token',
  session: { herdId: 7, token: 'test-token', totalJumps: 100 },
  pending: [structuredClone(dpA), structuredClone(dpB)],
  inflightBatch: null,
  totalJumps: 100,
  flushing: false,
  logs,
  log: (message) => logs.push(String(message)),
  updateSyncStatus() {},
  async persist() {
    saved.push(structuredClone(sandbox.getState()));
  },
  async fetch(url, options) {
    fetchCount++;
    requests.push({ url, options: structuredClone(options) });
    const response = responseQueue.shift();
    if (!response) throw new Error('Unexpected fetch call');
    return new Response(JSON.stringify(response.body), {
      status: response.status,
      headers: { 'content-type': 'application/json' }
    });
  }
};

vm.createContext(sandbox);
vm.runInContext(`function isLinkedSession() { return Number.isSafeInteger(herdId) && herdId >= 0 && typeof token === 'string' && token.length > 0; }
function isLocalSession() { return session?.mode === 'local'; }
function validAddr(value) { return typeof value === 'string' && value.length > 20; }
let dpPipelineBlocked = false;
let resolverReady = true;
let resolverBlocked = false;
let resolverInstance = {};
let dpPipelineChain = Promise.resolve();
let resolverProcessingChain = Promise.resolve();
let saveChain = Promise.resolve();
const sessionStorageKey = 'active-session';
async function processLocalDPs() { return { saved: true }; }
function makeSessionRecord() { return { ...session, inflightBatch: inflightBatch ? { ...inflightBatch, dps: inflightBatch.dps.map(dp => ({ ...dp })) } : null }; }
async function dbQueueConsumeAndPutSession(_key, _dps, record) { saved.push({ ...record }); return pending.length; }
async function allocateHerd() { throw new Error('Unexpected Herd allocation in linked-session test'); }
${flushSource}
this.runFlush = flush;
this.getState = () => ({ pending, inflightBatch, totalJumps, session, flushing });
this.setState = (v) => { pending = v.pending; inflightBatch = v.inflightBatch; totalJumps = v.totalJumps; session = v.session; };`, sandbox);

console.log('========== MANUAL DP SYNC TEST ==========');

// Offline: save locally and never issue a request.
sandbox.navigator.onLine = false;
await sandbox.runFlush();
assert.equal(fetchCount, 0);
assert.equal(saved.length, 1);
assert.equal(sandbox.getState().pending.length, 2);
console.log('PASS: Offline sync attempt preserved queue and made no request');

// First online attempt receives 202: exact batch must remain durable for retry.
sandbox.navigator.onLine = true;
responseQueue.push({ status: 202, body: { retry: true, error: 'processing' } });
await sandbox.runFlush();
assert.equal(fetchCount, 1);
assert.ok(sandbox.getState().inflightBatch);
assert.equal(sandbox.getState().inflightBatch.dps.length, 2);
assert.equal(sandbox.getState().pending.length, 0);
const firstBatch = structuredClone(sandbox.getState().inflightBatch);
const firstRequestBody = JSON.parse(requests[0].options.body);
assert.equal(firstRequestBody.batchId, firstBatch.batchId);
assert.deepEqual(firstRequestBody.dps, [dpA, dpB]);
assert.ok(saved.some((x) => x.inflightBatch?.batchId === firstBatch.batchId));
console.log('PASS: Batch persisted before request and retained after 202 retry');

// Retry must use the exact same batch ID and exact same payload.
responseQueue.push({ status: 200, body: { batchId: firstBatch.batchId, accepted: 2, duplicate: false } });
await sandbox.runFlush();
assert.equal(fetchCount, 2);
const secondRequestBody = JSON.parse(requests[1].options.body);
assert.equal(secondRequestBody.batchId, firstRequestBody.batchId);
assert.deepEqual(secondRequestBody.dps, firstRequestBody.dps);
assert.equal(sandbox.getState().inflightBatch, null);
assert.equal(sandbox.getState().totalJumps, 0);
assert.equal(sandbox.getState().session.totalJumps, 0);
assert.equal(saved.at(-1).inflightBatch, null);
console.log('PASS: Confirmed batch cleared only after acknowledgment persisted');
console.log('PASS: Retry reused identical batch ID and DP payload');

// A mismatched batch ID must not clear a saved batch.
sandbox.setState({
  pending: [structuredClone(dpA)],
  inflightBatch: null,
  totalJumps: 30,
  session: { herdId: 7, token: 'test-token', totalJumps: 30 }
});
responseQueue.push({ status: 200, body: { batchId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', accepted: 1 } });
await sandbox.runFlush();
assert.ok(sandbox.getState().inflightBatch);
console.log('PASS: Mismatched server batch ID retained in-flight batch');

// An impossible acknowledgment must not clear the batch.
sandbox.setState({
  pending: [structuredClone(dpA)],
  inflightBatch: null,
  totalJumps: 25,
  session: { herdId: 7, token: 'test-token', totalJumps: 25 }
});
responseQueue.push({ status: 200, body: { accepted: 2 } });
await sandbox.runFlush();
assert.ok(sandbox.getState().inflightBatch);
assert.equal(sandbox.getState().inflightBatch.dps.length, 1);
assert.equal(sandbox.getState().pending.length, 0);
console.log('PASS: Invalid acknowledgment retained in-flight batch');

// Simulated transport failure must retain the exact same in-flight batch.
const retained = structuredClone(sandbox.getState().inflightBatch);
sandbox.fetch = async () => { throw new Error('simulated network loss'); };
await sandbox.runFlush();
assert.equal(JSON.stringify(sandbox.getState().inflightBatch), JSON.stringify(retained));
assert.ok(logs.some((x) => x.includes('In-flight batch retained locally')));
console.log('PASS: Network failure retained exact batch for later retry');

console.log('ALL MANUAL DP SYNC TESTS PASSED');
