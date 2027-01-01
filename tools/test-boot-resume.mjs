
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

const bootSource = extract(
  'async function boot()',
  'async function refreshStats()'
);

const startWorkerSource = extract(
  'async function startWorker(workerConfig = cfg)',
  "$('start').onclick"
);

const onWorkerSource = extract(
  'function onWorker(e)',
  'function stopWorker()'
);


const validAddrSource = extract(
  'function validAddr(a)',
  'function openDB()'
);

const validateSessionSource = extract(
  'function validateSession(s, herdSize = null)',
  'async function boot()'
);

const elements = new Map();

for (const id of [
  'k-herd', 'k-dps', 'addr', 'k-fp', 'k-size',
  's-engine', 'start', 'stop', 'log'
]) {
  elements.set(id, {
    textContent: '',
    innerHTML: '',
    value: '',
    disabled: false,
    scrollTop: 0
  });
}

const logs = [];
const saved = new Map();
let workerMessages = [];

class FakeWorker {
  constructor(path, options) {
    this.path = path;
    this.options = options;
    workerMessages = [];
  }

  postMessage(message) {
    workerMessages.push(structuredClone(message));
  }

  terminate() {}
}

const testSnapshot = {
  version: 1,
  configId: 'offline-test-config',
  jumped: '120',
  points: [null, null],
  dist: ['0', '0'],
  isTame: [true, false]
};

const testDP = {
  x: '0'.repeat(64),
  yParity: 0,
  herdId: 7001,
  tame: true,
  index: 0,
  dist: '10'
};

const testSession = {
  herdId: 7001,
  token: 'local-test-token',
  payout: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT',
  fingerprint: 'test-fingerprint',
  queueCount: 1,
  nextQueueChunkId: 1,
  inflightBatch: null,
  totalJumps: 120,
  dpCount: 1,
  savedAt: Date.now(),
  snapshot: testSnapshot
};

const testConfig = {
  puzzle: 140,
  fingerprint: 'test-fingerprint',
  herdSize: 2,
  dpBits: 6,
  targetPubkey: '0'.repeat(66),
  intervalStart: '1',
  intervalWidth: '2',
  spacing: '1',
  meanJump: '1'
};

const sandbox = {
  module: { exports: {} },
  Date,
  Promise,
  Number,
  String,
  Math,
  JSON,
  BigInt,
  structuredClone,
  Worker: FakeWorker,

  location: {
    hostname: '127.0.0.1'
  },

  navigator: {
    onLine: false
  },

  setInterval() {
    return 1;
  },

  clearInterval() {},
  clearTimeout() {},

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

  refreshStats() {},

  updateStartAvailability() {},
  updateNetworkUI() {},

  openDB: async () => ({}),

  dbGet: async key => {
    return saved.has(key)
      ? structuredClone(saved.get(key))
      : null;
  },

  dbPut: async (key, value) => {
    saved.set(key, structuredClone(value));
  },

  dbQueueReadAll: async () => [structuredClone(testDP)],

  apiGet: async () => {
    throw new Error('Simulated offline API');
  },

  validateConfig: async config => {
    if (!config || config.fingerprint !== 'test-fingerprint') {
      throw new Error('Invalid test configuration');
    }
  }
};

const harness = `
let cfg = null;
let worker = null;
let herdId = null;
let token = null;
let totalJumps = 0;
let lastWorkerJumps = 0;
let dpCount = 0;
let pending = [];
let inflightBatch = null;
let flushing = false;
let db = null;
let session = null;
let snapshotTimer = null;
let snapshotPending = false;
let snapshotTimeout = null;
let saveChain = Promise.resolve();
let stopping = false;
let dbReady = false;
let configCompatible = false;
let sessionInvalid = false;
let dpPipelineBlocked = false;
let resolverReady = false;
let resolverBlocked = true;
let resolverInstance = null;

const API = '';
const SESSION_KEY = 'active-session';
const validateConfig = async config => {
  if (!config || config.fingerprint !== 'test-fingerprint') {
    throw new Error('Invalid test configuration');
  }
};
const CONFIG_KEY = 'verified-config';
const STORE = 'state';
async function initializeLocalResolver() { resolverReady = true; resolverBlocked = false; resolverInstance = {}; }
async function replaySavedDPsIntoResolver() {}

${validAddrSource}
function isLinkedSession(s = session) { return !!s && Number.isSafeInteger(s.herdId) && s.herdId >= 0 && typeof s.token === 'string' && s.token.length > 0; }
function isLocalSession(s = session) { return !!s && s.mode === 'local'; }
${validateSessionSource}
${onWorkerSource}

${bootSource}
${startWorkerSource}

module.exports = {
  boot,
  startWorker,
  getState() {
    return {
      cfg,
      worker,
      herdId,
      token,
      totalJumps,
      lastWorkerJumps,
      dpCount,
      pending,
      session,
      dbReady,
      configCompatible,
      sessionInvalid
    };
  }
};
`;

vm.runInNewContext(harness, sandbox);

const api = sandbox.module.exports;

async function main() {
  console.log('========== BOOT / RESUME INTEGRATION TEST ==========');

  saved.set('active-session', structuredClone(testSession));
  saved.set('verified-config', structuredClone(testConfig));

  console.log('1. Running actual boot() with offline API...');

  await api.boot();

  let state = api.getState();
  console.log('BOOT DIAGNOSTICS:', { logs, session: state.session, configCompatible: state.configCompatible, sessionInvalid: state.sessionInvalid });

  assert.equal(state.dbReady, true);
  assert.equal(state.sessionInvalid, false);
  assert.equal(state.configCompatible, true);
  assert.equal(state.herdId, 7001);
  assert.equal(state.token, 'local-test-token');
  assert.equal(state.totalJumps, 120);
  assert.equal(state.dpCount, 1);
  assert.equal(state.pending.length, 1);

  assert.deepEqual(
    state.session.snapshot,
    testSnapshot
  );

  console.log('PASS: Offline boot restored the saved session');

  console.log('2. Running actual startWorker()...');

  await api.startWorker();

  state = api.getState();

  assert.ok(state.worker);
  assert.equal(workerMessages.length, 1);

  const init = workerMessages[0];

  assert.equal(init.type, 'init');
  assert.equal(init.herdId, 7001);

  assert.deepEqual(
    init.snapshot,
    testSnapshot
  );

  assert.equal(
    init.config.fingerprint,
    'test-fingerprint'
  );

  console.log('PASS: Actual startWorker sent the exact saved snapshot');

  console.log('3. Checking restored state integrity...');

  assert.equal(state.totalJumps, 120);
  assert.equal(state.dpCount, 1);
  assert.equal(state.pending.length, 1);
  assert.equal(state.session.snapshot.jumped, '120');

  console.log('PASS: Resume did not reset counters or pending DPs');

  console.log('\nALL BOOT / RESUME TESTS PASSED');
}

main().catch(error => {
  console.error('\nBOOT / RESUME TEST FAILED:', error);
  process.exitCode = 1;
});
