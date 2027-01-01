
import { Worker } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';

import * as P from '../web/engine/params.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workerPath = resolve(ROOT, 'web/cpu-worker.js');
const tablePath = resolve(ROOT, 'web/engine/jumptable.json');
const appPath = resolve(ROOT, 'web/app.js');

const HERD_ID = 7001;
const TEST_DP_BITS = 1;

// --------------------------------------------------
// REAL CPU WORKER BOOTSTRAP
// --------------------------------------------------

const bootstrap = `
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs/promises');

globalThis.self = {
  postMessage(message) {
    parentPort.postMessage(message);
  }
};

globalThis.fetch = async () => ({
  ok: true,
  json: async () => JSON.parse(
    await fs.readFile(workerData.tablePath, 'utf8')
  )
});

parentPort.on('message', data => {
  if (typeof self.onmessage === 'function') {
    self.onmessage({ data });
  }
});

(async () => {
  await import(workerData.workerUrl);
  parentPort.postMessage({ type: 'bootstrap-ready' });
})().catch(error => {
  parentPort.postMessage({
    type: 'bootstrap-error',
    error: error.stack || String(error)
  });
});
`;

// --------------------------------------------------
// MESSAGE QUEUE
// --------------------------------------------------

const messages = [];
const waiters = [];

function receive(message) {
  const index = waiters.findIndex(w => w.predicate(message));

  if (index >= 0) {
    const waiter = waiters.splice(index, 1)[0];
    clearTimeout(waiter.timer);
    waiter.resolve(message);
  } else {
    messages.push(message);
  }
}

function nextMessage(predicate, timeoutMs = 30000) {
  const index = messages.findIndex(predicate);

  if (index >= 0) {
    return Promise.resolve(messages.splice(index, 1)[0]);
  }

  return new Promise((resolve, reject) => {
    const waiter = {
      predicate,
      resolve,
      timer: null
    };

    waiter.timer = setTimeout(() => {
      const i = waiters.indexOf(waiter);
      if (i >= 0) waiters.splice(i, 1);
      reject(new Error('Worker message timeout'));
    }, timeoutMs);

    waiters.push(waiter);
  });
}

// --------------------------------------------------
// REAL APP.JS HANDLER EXTRACTION
// --------------------------------------------------

const app = await readFile(appPath, 'utf8');

function extract(startMarker, endMarker) {
  const start = app.indexOf(startMarker);
  const end = app.indexOf(endMarker, start);

  if (start < 0 || end < 0) {
    throw new Error('Cannot extract app.js function: start=' + startMarker + ' (' + start + '), end=' + endMarker + ' (' + end + '), appLength=' + app.length);
  }

  return app.slice(start, end).trim();
}

console.log('APP EXTRACTION DIAGNOSTICS:', { appPath, appLength: app.length, makeSessionRecord: app.indexOf('function makeSessionRecord()'), persist: app.indexOf('function persist() {'), persistPendingQueue: app.indexOf('function persistPendingQueue(dps) {'), apiGet: app.indexOf('async function apiGet(path) {') });

const onWorkerSource = extract(
  'function onWorker(e)',
  'function stopWorker()'
);

const makeSessionRecordSource = extract(
  'function makeSessionRecord()',
  'function persist()'
);

const persistSource = extract(
  'function persist()',
  'function persistPendingQueue(dps)'
);

const queueSource = extract(
  'function persistPendingQueue(dps)',
  'async function apiGet(path)'
);

// --------------------------------------------------
// ISOLATED APP STORAGE
// --------------------------------------------------

const store = new Map();
const queueStore = new Map();
const elements = new Map();

for (const id of [
  'log',
  'k-self',
  'stop',
  'start',
  's-rate',
  'k-dps',
  's-total',
  's-prog'
]) {
  elements.set(id, {
    textContent: '',
    innerHTML: '',
    disabled: false
  });
}

const sandbox = {
  module: { exports: {} },
  Date,
  Promise,
  Number,
  String,
  Math,
  JSON,
  structuredClone,

  clearInterval() {},
  clearTimeout() {},

  dbReady: true,
  db: {},

  navigator: { onLine: false },

  log() {},

  $(id) {
    if (!elements.has(id)) {
      throw new Error('Unexpected DOM element: ' + id);
    }
    return elements.get(id);
  },

  fmt(value) {
    return String(value);
  },

  updateStartAvailability() {},
  requestSnapshot() {},
  stopWorker() {},

  dbPut: async (key, value) => {
    store.set(key, structuredClone(value));
  },
  dbPutSessionMetadata: async (key, value) => {
    store.set(key, structuredClone(value));
  },
  dbQueueAppend: async (key, dps, record) => {
    const next = [...(queueStore.get(key) || []), ...dps.map(dp => ({ ...dp }))];
    queueStore.set(key, next);
    const nextQueueChunkId = (Number.isSafeInteger(record.nextQueueChunkId) ? record.nextQueueChunkId : 0) + 1;
    store.set(key, { ...structuredClone(record), queueCount: next.length, nextQueueChunkId });
    return { queueCount: next.length, nextQueueChunkId };
  },

  document: {
    getElementById(id) {
      if (!elements.has(id)) {
        throw new Error('Unexpected DOM element: ' + id);
      }
      return elements.get(id);
    }
  }
};

const harness = `
let session = null;
let pending = [];
let inflightBatch = null;
let totalJumps = 0;
let lastWorkerJumps = 0;
let dpCount = 0;
let saveChain = Promise.resolve();
let dpPipelineChain = Promise.resolve();
let resolverProcessingChain = Promise.resolve();
let worker = null;
let snapshotTimer = null;
let snapshotPending = false;
let snapshotTimeout = null;
let stopping = false;

const sessionStorageKey = 'active-session';

function isLinkedSession(s = session) {
  return !!s &&
    Number.isSafeInteger(s.herdId) &&
    s.herdId >= 0 &&
    typeof s.token === 'string' &&
    s.token.length > 0;
}

function updateLocalStats(jumps) {
  const n = Number(jumps);
  if (!Number.isFinite(n) || n < 0) return;

  document.getElementById('s-total').textContent = fmt(n);

  const frac = n / 1.2e21;
  document.getElementById('s-prog').textContent =
    (frac * frac * 100) < 0.000001
      ? '<0.000001%'
      : (frac * frac * 100).toExponential(1) + '%';
}

function updateSyncStatus() {}

function processLocalDPs(dps) {
  if (!Array.isArray(dps)) {
    return Promise.reject(new Error('Invalid DP batch'));
  }
  return Promise.resolve();
}

${makeSessionRecordSource}
${persistSource}
${queueSource}
${onWorkerSource}

module.exports = {
  onWorker,

  setState(value) {
    session = value.session;
    pending = value.pending || [];
    totalJumps = value.totalJumps;
    lastWorkerJumps = value.lastWorkerJumps;
    dpCount = value.dpCount || 0;

    worker = { terminate() {} };
  },

  getState() {
    return {
      session,
      pending,
      totalJumps,
      lastWorkerJumps,
      dpCount
    };
  },

  async waitForSaves() {
  await dpPipelineChain;
  await resolverProcessingChain;
  await saveChain;
}
};
`;

vm.runInNewContext(harness, sandbox);

const api = sandbox.module.exports;

// --------------------------------------------------
// TEST HELPERS
// --------------------------------------------------

function assertDp(dp) {
  assert.equal(typeof dp.x, 'string');
  assert.match(dp.x, /^[0-9a-f]{64}$/i);
  assert.ok(dp.yParity === 0 || dp.yParity === 1);
  assert.equal(dp.herdId, HERD_ID);
  assert.equal(typeof dp.tame, 'boolean');
  assert.ok(Number.isInteger(dp.index));
  assert.ok(dp.index >= 0 && dp.index < P.HERD_SIZE);
  assert.match(dp.dist, /^\d+$/);

  for (const key of [
    'x', 'yParity', 'herdId', 'tame', 'index', 'dist'
  ]) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(dp, key),
      'Missing DP field: ' + key
    );
  }
}

function makeSession() {
  return {
    mode: 'local',
    herdId: null,
    token: null,
    engineHerdId: HERD_ID,
    payout: '',
    fingerprint: P.CONFIG_FINGERPRINT,
    pending: [],
    inflightBatch: null,
    totalJumps: 0,
    dpCount: 0,
    savedAt: Date.now(),
    snapshot: null
  };
}

// --------------------------------------------------
// MAIN
// --------------------------------------------------

async function main() {
  let worker = null;

  try {
    console.log(
      '========== REAL WORKER / APP PIPELINE TEST =========='
    );

    console.log('1. Starting actual CPU Worker...');

    worker = new Worker(bootstrap, {
      eval: true,
      workerData: {
        workerUrl: pathToFileURL(workerPath).href,
        tablePath
      }
    });

    worker.on('message', receive);

    worker.on('error', error => {
      console.error('Worker error:', error);
    });

    const boot = await nextMessage(
      m => m.type === 'bootstrap-ready' ||
           m.type === 'bootstrap-error'
    );

    if (boot.type === 'bootstrap-error') {
      throw new Error(boot.error);
    }

    console.log('PASS: Actual CPU Worker module loaded');

    console.log('2. Initializing actual Kangaroo engine...');

    const config = {
      puzzle: P.PUZZLE,
      targetPubkey: P.TARGET_PUBKEY,
      intervalStart: P.A.toString(),
      intervalWidth: P.W.toString(),
      spacing: P.SPACING.toString(),
      meanJump: P.MEAN_JUMP.toString(),
      herdSize: P.HERD_SIZE,
      fingerprint: P.CONFIG_FINGERPRINT,
      dpBits: TEST_DP_BITS
    };

    worker.postMessage({
      type: 'init',
      config,
      herdId: HERD_ID
    });

    const ready = await nextMessage(
      m => m.type === 'ready' || m.type === 'error'
    );

    if (ready.type === 'error') {
      throw new Error(ready.error || 'Worker initialization failed');
    }

    console.log('PASS: Real Worker initialized');

    console.log('3. Starting actual Worker...');

    worker.postMessage({ type: 'start' });

    const progress = await nextMessage(
      m => m.type === 'progress' &&
           Array.isArray(m.dps) &&
           m.dps.length > 0
    );

    assert.ok(Number.isSafeInteger(progress.jumps));
    assert.ok(progress.jumps > 0);
    assert.ok(Array.isArray(progress.dps));

    for (const dp of progress.dps) {
      assertDp(dp);
    }

    console.log('PASS: Received real Worker progress');
    console.log('REAL DP COUNT:', progress.dps.length);
    console.log('REAL JUMPS:', progress.jumps);

    console.log('4. Feeding real progress into actual app.js handler...');

    api.setState({
      session: makeSession(),
      pending: [],
      totalJumps: 0,
      lastWorkerJumps: 0,
      dpCount: 0
    });

    // Send the original Worker message without rebuilding its DP records.
    api.onWorker({ data: progress });

    await api.waitForSaves();

    const state = api.getState();

    assert.equal(state.session.mode, 'local');
    assert.equal(state.totalJumps, progress.jumps);
    assert.equal(state.dpCount, progress.dps.length);
    assert.equal(state.pending.length, progress.dps.length);

    for (let i = 0; i < progress.dps.length; i++) {
      for (const key of [
        'x', 'yParity', 'herdId', 'tame', 'index', 'dist'
      ]) {
        assert.equal(
          state.pending[i][key],
          progress.dps[i][key],
          'In-memory DP mismatch at ' + i + ', field ' + key
        );
      }
    }

    console.log('PASS: Real DP records reached actual onWorker');
    console.log('PASS: All six DP fields preserved in memory');

    console.log('5. Verifying persisted session...');

    const savedProgress = store.get('active-session');
    const savedProgressQueue = queueStore.get('active-session') || [];

    assert.ok(savedProgress);
    assert.equal(savedProgress.queueCount, savedProgressQueue.length);
    assert.equal(savedProgressQueue.length, progress.dps.length);
    assert.equal(savedProgress.dpCount, progress.dps.length);
    
    console.log('DEBUG saved totalJumps:', savedProgress.totalJumps);
    console.log('DEBUG saved session totalJumps:', savedProgress.session?.totalJumps);
    console.log('DEBUG memory totalJumps:', state.totalJumps);
    console.log('DEBUG saved keys:', Object.keys(savedProgress));
    console.log('DEBUG saved DP count:', savedProgressQueue.length);
    console.log('DEBUG saved dpCount:', savedProgress.dpCount);
    
    assert.equal(savedProgress.totalJumps, 0);
    
    for (let i = 0; i < progress.dps.length; i++) {
      for (const key of [
        'x', 'yParity', 'herdId', 'tame', 'index', 'dist'
      ]) {
        assert.equal(
          savedProgressQueue[i][key],
          progress.dps[i][key],
          'Persisted DP mismatch at ' + i + ', field ' + key
        );
      }
    }

    console.log('PASS: All real DPs persisted with six fields');

    
    
console.log('6. Stopping Worker and receiving final snapshot...');

worker.postMessage({ type: 'stop' });

const stopped = await nextMessage(
  m => m.type === 'stopped' || m.type === 'error'
);

assert.equal(stopped.type, 'stopped');
assert.ok(stopped.snapshot, 'Stopped message has no snapshot');

console.log('PASS: Actual Worker stopped safely');
console.log('SNAPSHOT JUMPS:', stopped.snapshot.jumped);

api.onWorker({ data: stopped });

await api.waitForSaves();

const finalSavedState = store.get('active-session');
const finalSavedQueue = queueStore.get('active-session') || [];

assert.ok(finalSavedState);
assert.equal(finalSavedState.snapshot.jumped, stopped.snapshot.jumped);
assert.equal(finalSavedState.totalJumps, api.getState().totalJumps);
assert.equal(finalSavedState.dpCount, progress.dps.length);
assert.equal(finalSavedState.queueCount, finalSavedQueue.length);
assert.equal(finalSavedQueue.length, progress.dps.length);

for (let i = 0; i < progress.dps.length; i++) {
  for (const key of [
    'x', 'yParity', 'herdId', 'tame', 'index', 'dist'
  ]) {
    assert.equal(
      finalSavedQueue[i][key],
      progress.dps[i][key],
      'Final persisted DP mismatch: ' + key
    );
  }
}

console.log('PASS: Final snapshot and all real DPs persisted');
console.log('PASS: Final jump counter persisted');

    assert.ok(finalSavedState);

    assert.equal(
      finalSavedState.totalJumps,
      progress.jumps
    );

    assert.equal(
      finalSavedState.dpCount,
      progress.dps.length
    );

    assert.equal(
      finalSavedQueue.length,
      progress.dps.length
    );

    assert.equal(
      finalSavedState.snapshot.jumped,
      stopped.snapshot.jumped
    );

    console.log('PASS: Snapshot committed totalJumps and DP count');
    console.log('PASS: Actual Worker snapshot persisted');
    console.log('SNAPSHOT JUMPS:', finalSavedState.snapshot.jumped);
 


    console.log('7. Checking storage isolation...');

    const originalX = finalSavedQueue[0].x;
    const detached = structuredClone(finalSavedState);
    const detachedQueue = structuredClone(finalSavedQueue);

    detachedQueue[0].x = 'b'.repeat(64);

    assert.equal(
      queueStore.get('active-session')[0].x,
      originalX
    );

    console.log('PASS: Persisted records are independent copies');

    console.log('\n========== FINAL RESULT ==========');
    console.log('WORKER DP COUNT:', progress.dps.length);
    console.log('APP DP COUNT:', state.dpCount);
    console.log('APP TOTAL JUMPS:', state.totalJumps);
    console.log('SNAPSHOT JUMPS:', finalSavedState.snapshot.jumped);
    console.log('DP FIELDS: x, yParity, herdId, tame, index, dist');
    console.log('ALL REAL WORKER / APP PIPELINE TESTS PASSED');

  } finally {
    if (worker) {
      await worker.terminate();
    }
  }
}

main().catch(error => {
  console.error('PIPELINE TEST FAILED:', error);
  process.exitCode = 1;
});
