import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const app = await readFile(
  new URL('../web/app.js', import.meta.url),
  'utf8'
);

function extract(startMarker, endMarker) {
  const start = app.indexOf(startMarker);
  const end = app.indexOf(endMarker, start);

  if (start < 0 || end < 0) {
    throw new Error(`Cannot extract: ${startMarker}`);
  }

  return app.slice(start, end).trim();
}

const onWorkerSource = extract(
  'function onWorker(e)',
  'function stopWorker()'
);

const persistSource = extract(
  'function makeSessionRecord()',
  'function persistPendingQueue(dps)'
);

const queueSource = extract(
  'function persistPendingQueue(dps)',
  'async function apiGet(path)'
);

const processLocalDPsSource = extract(
  'function processLocalDPs(dps)',
  'async function replaySavedDPsIntoResolver()'
);

const store = new Map();
const queueStore = new Map();
const logs = [];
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

  navigator: {
    onLine: false
  },

  log(message) {
    logs.push(String(message));
  },

  $(id) {
    if (!elements.has(id)) {
      throw new Error(`Unexpected DOM element: ${id}`);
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
    const previous = store.get(key) || {};
    const copy = structuredClone(value);
    delete copy.pending;
    copy.queueCount = previous.queueCount ?? copy.queueCount ?? 0;
    copy.nextQueueChunkId = previous.nextQueueChunkId ?? copy.nextQueueChunkId ?? 0;
    store.set(key, copy);
  },
  dbQueueAppend: async (key, dps, sessionRecord) => {
    const previous = store.get(key) || sessionRecord;
    const chunkId = previous.nextQueueChunkId || 0;
    const chunks = queueStore.get(key) || [];
    chunks.push({ chunkId, dps: structuredClone(dps) });
    queueStore.set(key, chunks);
    const queueCount = (previous.queueCount || 0) + dps.length;
    const nextQueueChunkId = chunkId + 1;
    const copy = structuredClone(sessionRecord);
    delete copy.pending;
    copy.queueCount = queueCount;
    copy.nextQueueChunkId = nextQueueChunkId;
    store.set(key, copy);
    return { queueCount, nextQueueChunkId };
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
let worker = null;
let dpPipelineChain = Promise.resolve();
let dpPipelineBlocked = false;

let resolverProcessingChain = Promise.resolve();
let resolverBlocked = false;
let resolverReady = true;
let resolverInstance = {
  ingest() {
    return { status: 'stored' };
  }
};

let resolverSolutionAnnounced = false;
let snapshotTimer = null;
let snapshotPending = false;
let snapshotTimeout = null;
let stopping = false;

const TEST_SESSION_KEY = 'active-session';
const sessionStorageKey = TEST_SESSION_KEY;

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

${persistSource}
${queueSource}
${processLocalDPsSource}
${onWorkerSource}


module.exports = {
  onWorker,

  setState(value) {
    session = value.session;
    pending = value.pending || [];
    totalJumps = value.totalJumps;
    lastWorkerJumps = value.lastWorkerJumps;
    dpCount = value.dpCount || 0;

    worker = {
      terminate() {}
    };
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

sandbox.document = {
  getElementById(id) {
    if (!elements.has(id)) {
      throw new Error('Unexpected DOM element: ' + id);
    }
    return elements.get(id);
  }
};

vm.runInNewContext(harness, sandbox);

const api = sandbox.module.exports;

function makeSnapshot(jumped) {
  return {
    version: 1,
    configId: 'integration-test',
    jumped: String(jumped),
    points: [null, null],
    dist: ['0', '0'],
    isTame: [true, false]
  };
}

async function main() {
  console.log(
    '========== REAL WORKER / APP HANDLER INTEGRATION =========='
  );

  const session = {
    mode: 'local',
    herdId: null,
    token: null,
    engineHerdId: 7001,
    payout: '',
    fingerprint: 'isolated-test-fingerprint',
    pending: [],
    queueCount: 0,
    nextQueueChunkId: 0,
    inflightBatch: null,
    totalJumps: 0,
    dpCount: 0,
    savedAt: Date.now(),
    snapshot: makeSnapshot(0)
  };

  api.setState({
    session,
    pending: [],
    totalJumps: 0,
    lastWorkerJumps: 0,
    dpCount: 0
  });

  console.log('1. Sending six-field Worker-style DP...');

  const dp = {
    x: 'a'.repeat(64),
    yParity: 1,
    herdId: 7001,
    tame: true,
    index: 0,
    dist: '12345'
  };

  api.onWorker({
    data: {
      type: 'progress',
      jumps: 32768,
      rate: 1000,
      dps: [dp]
    }
  });

  await api.waitForSaves();

  const state = api.getState();

  assert.equal(state.session.mode, 'local');
  assert.equal(state.session.herdId, null);
  assert.equal(state.totalJumps, 32768);
  assert.equal(state.dpCount, 1);
  assert.equal(state.pending.length, 1);

  for (const key of [
    'x',
    'yParity',
    'herdId',
    'tame',
    'index',
    'dist'
  ]) {
    assert.equal(
      state.pending[0][key],
      dp[key],
      'Pending DP field mismatch: ' + key
    );
  }

  console.log('PASS: Local-only onWorker preserved all six DP fields');

  const early = store.get('active-session');
  const persistedQueue = queueStore.get('active-session').flatMap(chunk => chunk.dps);

  assert.ok(early);
  assert.equal(Object.hasOwn(early, 'pending'), false);
  assert.equal(early.queueCount, 1);
  assert.equal(early.dpCount, 1);
  assert.equal(early.snapshot.jumped, '0');
  assert.equal(persistedQueue.length, 1);

  for (const key of [
    'x',
    'yParity',
    'herdId',
    'tame',
    'index',
    'dist'
  ]) {
    assert.equal(
      persistedQueue[0][key],
      dp[key],
      'Persisted DP field mismatch: ' + key
    );
  }

  console.log('PASS: All six DP fields persisted in append-only queue chunks');

  console.log('2. Sending Worker-style snapshot message...');

  const snapshot = makeSnapshot(32768);

  api.onWorker({
    data: {
      type: 'snapshot',
      snapshot
    }
  });

  await api.waitForSaves();

  const saved = store.get('active-session');

  assert.equal(saved.totalJumps, 32768);
  assert.equal(saved.dpCount, 1);
  assert.equal(saved.queueCount, 1);
  assert.equal(Object.hasOwn(saved, 'pending'), false);
  assert.equal(saved.snapshot.jumped, '32768');
  const savedQueue = queueStore.get('active-session').flatMap(chunk => chunk.dps);
  assert.equal(savedQueue.length, 1);

  for (const key of [
    'x',
    'yParity',
    'herdId',
    'tame',
    'index',
    'dist'
  ]) {
    assert.equal(
      savedQueue[0][key],
      dp[key],
      'Snapshot persistence DP field mismatch: ' + key
    );
  }

  console.log('PASS: Snapshot metadata and six-field DP chunk persisted');

  console.log('3. Checking independent stored copy...');

  const copy = structuredClone(savedQueue);
  copy[0].x = 'b'.repeat(64);

  assert.equal(
    queueStore.get('active-session')[0].dps[0].x,
    'a'.repeat(64)
  );

  console.log('PASS: Stored queue chunk is independent');

  console.log('4. Checking final results...');

  console.log('SESSION MODE:', saved.mode);
  console.log('DP COUNT:', saved.dpCount);
  console.log('TOTAL JUMPS:', saved.totalJumps);
  console.log('SNAPSHOT JUMPS:', saved.snapshot.jumped);
  console.log('DP FIELDS:', Object.keys(savedQueue[0]).join(', '));

  console.log('ALL APP HANDLER INTEGRATION TESTS PASSED');
}

main().catch(error => {
  console.error('TEST FAILED:', error);
  process.exitCode = 1;
});