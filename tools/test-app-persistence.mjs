import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const source = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');

function extract(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  if (start < 0) throw new Error(`Missing: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  if (end < 0) throw new Error(`Missing end: ${endMarker}`);
  return source.slice(start, end).trim();
}

const validAddrSource = extract('function validAddr(a)', 'function openDB()');
const isLinkedSessionSource = extract('function isLinkedSession(s = session)', 'function createLocalSession()');
const validateSessionSource = extract('function validateSession(s, herdSize = null)', 'function processLocalDPs(dps)');
const makeSessionRecordSource = extract('function makeSessionRecord()', 'function persist()');
const persistSource = extract('function persist()', 'async function apiGet(path)');
const onWorkerSource = extract('function onWorker(e)', 'function stopWorker()');
const saveOnPageExitSource = extract('function saveOnPageExit()', "document.addEventListener('visibilitychange'");

const metadata = new Map();
const queues = new Map();
const logs = [];
const elements = new Map();
for (const id of ['log', 'k-self', 'stop', 'start', 's-rate', 'k-dps']) {
  elements.set(id, { textContent: '', innerHTML: '', disabled: false, scrollTop: 0 });
}

function clone(value) {
  return structuredClone(value);
}

const sandbox = {
  module: { exports: {} },
  Date, Promise, Number, String, Math, JSON, BigInt, structuredClone, console,
  clearInterval() {},
  clearTimeout() {},
  dbReady: true,
  db: {},
  log(message) { logs.push(String(message)); },
  $(id) {
    if (!elements.has(id)) throw new Error(`Unexpected DOM element: ${id}`);
    return elements.get(id);
  },
  fmt(value) { return String(value); },
  updateStartAvailability() {},
  updateLocalStats() {},
  updateSyncStatus() {},
  requestSnapshot() {},
  processLocalDPs() { return Promise.resolve(); },
  dbPutSessionMetadata: async (key, value) => {
    const previous = metadata.get(key) || {};
    const copy = clone(value);
    delete copy.pending;
    copy.queueCount = Number.isSafeInteger(previous.queueCount)
      ? previous.queueCount
      : (Number.isSafeInteger(copy.queueCount) ? copy.queueCount : 0);
    copy.nextQueueChunkId = Number.isSafeInteger(previous.nextQueueChunkId)
      ? previous.nextQueueChunkId
      : (Number.isSafeInteger(copy.nextQueueChunkId) ? copy.nextQueueChunkId : 0);
    metadata.set(key, copy);
  },
  dbQueueAppend: async (key, dps, sessionRecord) => {
    const previous = metadata.get(key) || sessionRecord || {};
    const queue = queues.get(key) || [];
    queue.push(...clone(dps));
    queues.set(key, queue);
    const queueCount = (Number.isSafeInteger(previous.queueCount) ? previous.queueCount : 0) + dps.length;
    const nextQueueChunkId = (Number.isSafeInteger(previous.nextQueueChunkId) ? previous.nextQueueChunkId : 0) + 1;
    const copy = clone(sessionRecord);
    delete copy.pending;
    copy.queueCount = queueCount;
    copy.nextQueueChunkId = nextQueueChunkId;
    metadata.set(key, copy);
    return { queueCount, nextQueueChunkId };
  }
};

const harness = [
  'let session = null;',
  'let pending = [];',
  'let inflightBatch = null;',
  'let totalJumps = 0;',
  'let lastWorkerJumps = 0;',
  'let dpCount = 0;',
  'let saveChain = Promise.resolve();',
  'let worker = null;',
  'let snapshotTimer = null;',
  'let snapshotPending = false;',
  'let snapshotTimeout = null;',
  'let stopping = false;',
  'let dpPipelineChain = Promise.resolve();',
  'let resolverProcessingChain = Promise.resolve();',
  'let dpPipelineBlocked = false;',\n  'const TEST_SESSION_KEY = \'offline-integration-test\';',\n  'function stopWorker() { if (worker) worker.terminate(); worker = null; stopping = false; }',
  "const SESSION_KEY = 'active-session';",
  'let sessionStorageKey = SESSION_KEY;\nconst TEST_SESSION_KEY = 'offline-integration-test';',
  validAddrSource,
  isLinkedSessionSource,
  validateSessionSource,
  makeSessionRecordSource,
  persistSource,
  onWorkerSource,
  saveOnPageExitSource,
  'module.exports = {',
  '  onWorker, saveOnPageExit, persist, persistPendingQueue, validateSession,',
  '  setState(value) {',
  '    session = value.session;',
  '    pending = value.pending || [];',
  '    if (session) session.pending = pending;',
  '    totalJumps = value.totalJumps;',
  '    inflightBatch = value.inflightBatch || null;',
  '    lastWorkerJumps = value.lastWorkerJumps;',
  '    dpCount = value.dpCount || 0;',
  '    worker = value.worker;',
  '  },',
  '  getState() { return { session, pending, totalJumps, inflightBatch, lastWorkerJumps, dpCount }; },',
  '  async waitForSaves() { await dpPipelineChain; await resolverProcessingChain; await saveChain; },',
  '  readQueue(key = SESSION_KEY) { return structuredClone(queues.get(key) || []); }',
  '};'
].join('\n');

sandbox.structuredClone = clone;
sandbox.queues = queues;
vm.runInNewContext(harness, sandbox);
const api = sandbox.module.exports;

function makeSnapshot(jumped) {
  return {
    version: 1,
    configId: 'test-config',
    jumped: String(jumped),
    points: [null, null],
    dist: ['0', '0'],
    isTame: [true, false]
  };
}

function makeDp(hex, tame, index, dist) {
  return {
    x: hex.repeat(64),
    yParity: tame ? 0 : 1,
    herdId: 7001,
    tame,
    index,
    dist: String(dist)
  };
}

function makeSession() {
  return {
    mode: 'local',
    herdId: null,
    token: null,
    engineHerdId: 7001,
    payout: '',
    fingerprint: 'test-fingerprint',
    snapshot: makeSnapshot(100),
    pending: [],
    queueCount: 0,
    nextQueueChunkId: 0,
    inflightBatch: null,
    totalJumps: 100,
    dpCount: 0,
    savedAt: Date.now()
  };
}

function resetPersistence() {
  metadata.clear();
  queues.clear();
}

const fakeWorker = {
  terminated: false,
  terminate() { this.terminated = true; },
  postMessage() {}
};

async function main() {
  console.log('========== APP PERSISTENCE / DURABLE QUEUE TEST ==========');
  const dp = makeDp('0', true, 0, 10);

  api.setState({
    session: makeSession(),
    pending: [],
    totalJumps: 100,
    lastWorkerJumps: 100,
    dpCount: 0,
    worker: fakeWorker
  });

  console.log('1. Simulating Worker progress and immediate DP persistence...');
  api.onWorker({ data: { type: 'progress', jumps: 120, rate: 1000, dps: [dp] } });
  let state = api.getState();
  assert.equal(state.totalJumps, 120);
  assert.equal(state.dpCount, 1);
  assert.equal(state.pending.length, 1);
  await api.waitForSaves();

  let saved = metadata.get('active-session');
  assert.ok(saved, 'DP queue metadata was not persisted');
  assert.equal(saved.queueCount, 1);
  assert.equal(saved.dpCount, 1);
  assert.equal(Object.hasOwn(saved, 'pending'), false, 'Session metadata must not embed the DP queue');
  assert.deepEqual(api.readQueue(), [dp]);
  assert.equal(saved.totalJumps, 100, 'Progress must not advance the saved checkpoint');
  assert.equal(saved.snapshot.jumped, '100');
  console.log('PASS: DP is durable in the append-only queue before a snapshot');
  console.log('PASS: Metadata remains separate from queue chunks and preserves the prior checkpoint');

  console.log('2. Simulating Worker snapshot...');
  api.onWorker({ data: { type: 'snapshot', snapshot: makeSnapshot(120) } });
  await api.waitForSaves();
  saved = metadata.get('active-session');
  assert.equal(saved.totalJumps, 120);
  assert.equal(saved.dpCount, 1);
  assert.equal(saved.queueCount, 1);
  assert.equal(saved.snapshot.jumped, '120');
  assert.deepEqual(api.readQueue(), [dp]);
  console.log('PASS: Snapshot and counters persisted without rewriting the durable DP queue');

  console.log('3. Simulating final Worker shutdown...');
  api.onWorker({ data: { type: 'stopped', snapshot: makeSnapshot(120) } });
  await api.waitForSaves();
  saved = metadata.get('active-session');
  assert.equal(fakeWorker.terminated, true);
  assert.equal(saved.totalJumps, 120);
  assert.equal(saved.queueCount, 1);
  assert.deepEqual(api.readQueue(), [dp]);
  console.log('PASS: Final metadata persisted before Worker shutdown completed');

  console.log('4. Validating persisted session metadata...');
  assert.equal(api.validateSession(saved, 2), true);
  console.log('PASS: Queue-backed session metadata passes application validation');

  console.log('5. Checking queue read independence...');
  const retrievedCopy = api.readQueue();
  retrievedCopy[0].x = 'f'.repeat(64);
  assert.equal(api.readQueue()[0].x, '0'.repeat(64));
  console.log('PASS: Retrieved queue data cannot mutate the stored copy');

  console.log('6. Testing page-exit persistence with previously durable DPs...');
  resetPersistence();
  const newerDp = makeDp('1', false, 1, 20);
  api.setState({
    session: makeSession(),
    pending: [dp, newerDp],
    totalJumps: 80,
    lastWorkerJumps: 80,
    dpCount: 2,
    worker: fakeWorker
  });
  await api.persistPendingQueue([dp, newerDp]);
  await api.waitForSaves();
  await api.saveOnPageExit();
  await api.waitForSaves();
  saved = metadata.get('active-session');
  assert.equal(saved.queueCount, 2);
  assert.deepEqual(api.readQueue(), [dp, newerDp]);
  assert.equal(saved.totalJumps, 100, 'Page exit must retain the last snapshot checkpoint');
  assert.equal(saved.snapshot.jumped, '100');
  assert.equal(api.validateSession(saved, 2), true);
  console.log('PASS: Page exit preserves durable DPs and the last consistent checkpoint');

  console.log('7. Testing page exit with an in-flight batch and newer queued DPs...');
  resetPersistence();
  const activeBatch = {
    batchId: '12345678-1234-4234-8234-123456789abc',
    dps: [dp],
    jumps: 100,
    createdAt: Date.now()
  };
  api.setState({
    session: makeSession(),
    pending: [newerDp],
    inflightBatch: activeBatch,
    totalJumps: 0,
    lastWorkerJumps: 100,
    dpCount: 2,
    worker: fakeWorker
  });
  await api.persistPendingQueue([dp, newerDp]);
  await api.waitForSaves();
  await api.saveOnPageExit();
  await api.waitForSaves();
  saved = metadata.get('active-session');
  assert.deepEqual(saved.inflightBatch, activeBatch);
  assert.equal(saved.queueCount, 2);
  assert.deepEqual(api.readQueue(), [dp, newerDp]);
  assert.equal(api.validateSession(saved, 2), true);
  console.log('PASS: Page exit preserves the exact in-flight batch and durable queue');

  console.log('8. Testing consecutive Worker progress messages while a batch is in flight...');
  resetPersistence();
  const progressBatch = {
    batchId: '22345678-1234-4234-8234-123456789abc',
    dps: [dp],
    jumps: 100,
    createdAt: Date.now()
  };
  api.setState({
    session: makeSession(),
    pending: [],
    inflightBatch: progressBatch,
    totalJumps: 0,
    lastWorkerJumps: 100,
    dpCount: 0,
    worker: fakeWorker
  });
  const dpA = makeDp('2', true, 0, 30);
  const dpB = makeDp('3', false, 1, 40);
  const dpC = makeDp('4', true, 2, 50);

  api.onWorker({ data: { type: 'progress', jumps: 120, rate: 1000, dps: [dpA, dpB] } });
  api.onWorker({ data: { type: 'progress', jumps: 140, rate: 1000, dps: [dpC] } });
  await api.waitForSaves();

  saved = metadata.get('active-session');
  state = api.getState();
  assert.equal(state.pending.length, 3);
  assert.equal(state.dpCount, 3);
  assert.equal(saved.queueCount, 3);
  assert.deepEqual(api.readQueue(), [dpA, dpB, dpC]);
  assert.deepEqual(saved.inflightBatch, progressBatch);
  assert.equal(saved.totalJumps, 100, 'Worker progress must not advance the checkpoint');
  assert.equal(saved.snapshot.jumped, '100');
  console.log('PASS: All DPs append in order across consecutive progress messages');
  console.log('PASS: Progress persistence retains the exact in-flight retry batch');

  console.log('9. Testing snapshot after multiple progress messages...');
  api.onWorker({ data: { type: 'snapshot', snapshot: makeSnapshot(140) } });
  await api.waitForSaves();
  saved = metadata.get('active-session');
  assert.equal(saved.queueCount, 3);
  assert.equal(saved.totalJumps, 40);
  assert.equal(saved.snapshot.jumped, '140');
  assert.deepEqual(saved.inflightBatch, progressBatch);
  assert.deepEqual(api.readQueue(), [dpA, dpB, dpC]);
  console.log('PASS: Snapshot advances checkpoint without losing queued DPs or in-flight batch');

  console.log('10. Ensuring an acknowledged batch cannot be resurrected by a stale session copy...');
  resetPersistence();
  const staleSession = { ...makeSession(), inflightBatch: progressBatch };
  api.setState({
    session: staleSession,
    pending: [],
    inflightBatch: null,
    totalJumps: 0,
    lastWorkerJumps: 140,
    dpCount: 0,
    worker: fakeWorker
  });
  api.onWorker({ data: { type: 'progress', jumps: 150, rate: 1000, dps: [dpA] } });
  await api.waitForSaves();
  saved = metadata.get('active-session');
  assert.equal(saved.inflightBatch, null);
  assert.equal(saved.queueCount, 1);
  assert.deepEqual(api.readQueue(), [dpA]);
  console.log('PASS: A stale session object cannot resurrect an acknowledged batch');

  console.log('\nALL APP PERSISTENCE / DURABLE QUEUE TESTS PASSED');
}

main().catch(error => {
  console.error('\nAPP PERSISTENCE TEST FAILED:', error);
  process.exitCode = 1;
});
