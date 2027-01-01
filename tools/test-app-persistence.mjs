import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const source = await readFile(
  new URL('../web/app.js', import.meta.url),
  'utf8'
);

function extract(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  if (start < 0) throw new Error(`Missing: ${startMarker}`);

  const end = source.indexOf(endMarker, start);
  if (end < 0) throw new Error(`Missing end: ${endMarker}`);

  return source.slice(start, end).trim();
}

const validAddrSource = extract(
  'function validAddr(a)',
  'function openDB()'
);

const isLinkedSessionSource = extract(
  'function isLinkedSession(s = session)',
  'function createLocalSession()'
);


const validateSessionSource = extract(
  'function validateSession(s, herdSize = null)',
  'async function boot()'
);

const persistSource = extract(
  'function persist()',
  'async function apiGet(path)'
);

const onWorkerSource = extract(
  'function onWorker(e)',
  'function stopWorker()'
);

const saveOnPageExitSource = extract(
  'function saveOnPageExit()',
  "document.addEventListener('visibilitychange'"
);

const store = new Map();
const logs = [];
const elements = new Map();

for (const id of [
  'log', 'k-self', 'stop', 'start', 's-rate', 'k-dps'
]) {
  elements.set(id, {
    textContent: '',
    innerHTML: '',
    disabled: false,
    scrollTop: 0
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
  dbPut: async (key, value) => {
    store.set(key, structuredClone(value));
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
let snapshotTimer = null;
let snapshotPending = false;
let snapshotTimeout = null;
let stopping = false;

const SESSION_KEY = 'active-session';
let sessionStorageKey = SESSION_KEY;

${validAddrSource}
${isLinkedSessionSource}
${validateSessionSource}
${persistSource}
${onWorkerSource}
${saveOnPageExitSource}

module.exports = {
  onWorker,
  saveOnPageExit,
  persist,
  validateSession,

  setState(value) {
    session = value.session;
    pending = value.pending || [];
    totalJumps = value.totalJumps;
    inflightBatch = value.inflightBatch || null;
    lastWorkerJumps = value.lastWorkerJumps;
    dpCount = value.dpCount || 0;
    worker = value.worker;
  },

  getState() {
    return {
      session,
      pending,
      totalJumps,
      inflightBatch,
      lastWorkerJumps,
      dpCount
    };
  },

  waitForSaves() {
    return saveChain;
  }
};
`;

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

const validSession = {
  herdId: 7001,
  token: 'local-test-token',
  payout: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT',
  fingerprint: 'test-fingerprint',
  pending: [],
  inflightBatch: null,
  totalJumps: 100,
  dpCount: 0,
  savedAt: Date.now(),
  snapshot: makeSnapshot(100)
};

const fakeWorker = {
  terminated: false,
  terminate() {
    this.terminated = true;
  }
};

async function main() {
  console.log('========== APP PERSISTENCE INTEGRATION TEST ==========');

  api.setState({
    session: structuredClone(validSession),
    pending: [],
    totalJumps: 100,
    lastWorkerJumps: 100,
    dpCount: 0,
    worker: fakeWorker
  });

  console.log('1. Simulating Worker progress...');

  const dp = {
    x: '0'.repeat(64),
    tame: true,
    index: 0,
    dist: '10'
  };

  api.onWorker({
    data: {
      type: 'progress',
      jumps: 120,
      rate: 1000,
      dps: [dp]
    }
  });

  let state = api.getState();

  assert.equal(state.totalJumps, 120);
  assert.equal(state.dpCount, 1);
  assert.equal(state.pending.length, 1);

  console.log('PASS: Progress and DP entered application state');

  console.log('1A. Testing immediate DP persistence before snapshot...');

  await api.waitForSaves();

  let earlySaved = store.get('active-session');

  assert.ok(earlySaved, 'DP queue was not immediately persisted');
  assert.equal(earlySaved.pending.length, 1);
  assert.deepEqual(earlySaved.pending[0], dp);
  assert.equal(earlySaved.dpCount, 1);

  // Previous checkpoint must remain unchanged.
  assert.equal(earlySaved.totalJumps, 100);
  assert.equal(earlySaved.snapshot.jumped, '100');

  console.log('PASS: DP persisted before snapshot');
  console.log('PASS: Previous checkpoint remained consistent');

  console.log('2. Simulating Worker snapshot...');

  const snapshot = makeSnapshot(120);

  api.onWorker({
    data: {
      type: 'snapshot',
      snapshot
    }
  });

  await api.waitForSaves();

  let saved = store.get('active-session');

  assert.ok(saved, 'Session was not persisted');
  assert.equal(saved.totalJumps, 120);
  assert.equal(saved.dpCount, 1);
  assert.equal(saved.pending.length, 1);
  assert.equal(saved.snapshot.jumped, '120');

  console.log('PASS: Snapshot and counters persisted together');

  console.log('3. Simulating final Worker shutdown...');

  api.onWorker({
    data: {
      type: 'stopped',
      snapshot
    }
  });

  await api.waitForSaves();

  saved = store.get('active-session');

  assert.ok(fakeWorker.terminated);
  assert.equal(saved.totalJumps, 120);
  assert.equal(saved.dpCount, 1);
  assert.equal(saved.pending.length, 1);
  assert.equal(saved.snapshot.jumped, '120');

  console.log('PASS: Final state persisted before Worker termination');

  console.log('4. Validating persisted session...');

  assert.equal(
    api.validateSession(saved, 2),
    true
  );

  console.log('PASS: Persisted session passes actual validation');

  console.log('5. Checking saved DP independence...');

  const retrievedCopy = structuredClone(
    store.get('active-session')
  );

  retrievedCopy.pending[0].x = 'f'.repeat(64);

  const storedAgain = structuredClone(
    store.get('active-session')
  );

  assert.equal(
    storedAgain.pending[0].x,
    '0'.repeat(64)
  );

  console.log('PASS: Stored data is independent of retrieved copy');

  console.log('6. Testing page-exit persistence...');

  const newerDp = {
    x: '1'.repeat(64),
    tame: false,
    index: 1,
    dist: '20'
  };

  api.setState({
    session: structuredClone(validSession),
    pending: [dp, newerDp],
    totalJumps: 180,
    lastWorkerJumps: 180,
    dpCount: 2,
    worker: fakeWorker
  });

  await api.saveOnPageExit();
  await api.waitForSaves();

  const exitSaved = store.get('active-session');

  assert.ok(exitSaved, 'Page exit did not save session');
  assert.equal(exitSaved.pending.length, 2);
  assert.deepEqual(exitSaved.pending[0], dp);
  assert.deepEqual(exitSaved.pending[1], newerDp);
  assert.equal(exitSaved.dpCount, 2);

  // Preserve the last consistent checkpoint.
  assert.equal(exitSaved.totalJumps, 100);
  assert.equal(exitSaved.snapshot.jumped, '100');

  assert.equal(
    api.validateSession(exitSaved, 2),
    true
  );

  console.log('PASS: Page exit saved the latest DP queue');
  console.log('PASS: Page exit preserved the previous checkpoint');

  console.log('6A. Testing page exit with a newly created in-flight batch...');

  const activeBatch = {
    batchId: '12345678-1234-4234-8234-123456789abc',
    dps: [dp],
    jumps: 100,
    createdAt: Date.now()
  };

  api.setState({
    session: structuredClone(validSession),
    pending: [newerDp],
    inflightBatch: activeBatch,
    totalJumps: 0,
    lastWorkerJumps: 100,
    dpCount: 2,
    worker: fakeWorker
  });

  await api.saveOnPageExit();
  await api.waitForSaves();

  const batchExitSaved = store.get('active-session');
  assert.deepEqual(batchExitSaved.inflightBatch, activeBatch);
  assert.deepEqual(batchExitSaved.pending, [newerDp]);
  assert.equal(batchExitSaved.totalJumps, 100);
  assert.equal(api.validateSession(batchExitSaved, 2), true);

  console.log('PASS: Page exit preserved the current in-flight batch');
  console.log('PASS: Page exit preserved the newer pending queue');

  console.log('7. Testing multiple consecutive Worker progress messages...');

  const progressBatch = {
    batchId: '22345678-1234-4234-8234-123456789abc',
    dps: [dp],
    jumps: 100,
    createdAt: Date.now()
  };

  api.setState({
    session: structuredClone(validSession),
    pending: [],
    inflightBatch: progressBatch,
    totalJumps: 0,
    lastWorkerJumps: 100,
    dpCount: 0,
    worker: fakeWorker
  });

  const dpA = {
    x: '2'.repeat(64),
    tame: true,
    index: 0,
    dist: '30'
  };

  const dpB = {
    x: '3'.repeat(64),
    tame: false,
    index: 1,
    dist: '40'
  };

  const dpC = {
    x: '4'.repeat(64),
    tame: true,
    index: 2,
    dist: '50'
  };

  api.onWorker({
    data: {
      type: 'progress',
      jumps: 120,
      rate: 1000,
      dps: [dpA, dpB]
    }
  });

  api.onWorker({
    data: {
      type: 'progress',
      jumps: 140,
      rate: 1000,
      dps: [dpC]
    }
  });

  await api.waitForSaves();

  const multiSaved = store.get('active-session');
  const multiState = api.getState();

  assert.equal(multiState.pending.length, 3);
  assert.equal(multiState.dpCount, 3);
  assert.equal(multiSaved.pending.length, 3);
  assert.deepEqual(multiSaved.pending, [dpA, dpB, dpC]);
  assert.equal(multiSaved.dpCount, 3);
  assert.deepEqual(
    multiSaved.inflightBatch,
    progressBatch,
    'Worker progress must not erase the durable in-flight batch'
  );

  // The old checkpoint must remain intact until a new snapshot arrives.
  assert.equal(multiSaved.totalJumps, 100);
  assert.equal(multiSaved.snapshot.jumped, '100');

  console.log('PASS: All consecutive DP messages were collected');
  console.log('PASS: Serialized saves preserved all three DPs');
  console.log('PASS: Previous checkpoint remained intact');
  console.log('PASS: Worker progress preserved the exact in-flight retry batch');

  console.log('8. Testing final snapshot after multiple DP messages...');

  const finalSnapshot = makeSnapshot(140);

  api.onWorker({
    data: {
      type: 'snapshot',
      snapshot: finalSnapshot
    }
  });

  await api.waitForSaves();

  const finalSaved = store.get('active-session');

  assert.equal(finalSaved.pending.length, 3);
  assert.deepEqual(finalSaved.pending, [dpA, dpB, dpC]);
  assert.equal(finalSaved.dpCount, 3);
  assert.equal(finalSaved.totalJumps, 40);
  assert.equal(finalSaved.snapshot.jumped, '140');
  assert.deepEqual(finalSaved.inflightBatch, progressBatch);

  console.log('PASS: Final snapshot retained all queued DPs');

  console.log('9. Ensuring an acknowledged batch cannot be resurrected by a later progress save...');
  const staleSession = { ...structuredClone(validSession), inflightBatch: progressBatch };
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
  const acknowledgedSaved = store.get('active-session');
  assert.equal(acknowledgedSaved.inflightBatch, null);
  assert.deepEqual(acknowledgedSaved.pending, [dpA]);
  console.log('PASS: A stale session copy cannot resurrect an acknowledged batch');

  console.log('\nALL APP PERSISTENCE TESTS PASSED');
}

main().catch(error => {
  console.error('\\nAPP PERSISTENCE TEST FAILED:', error);
  process.exitCode = 1;
});