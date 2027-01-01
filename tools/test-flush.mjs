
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

const makeSessionRecordSource = extract(
  'function makeSessionRecord()',
  'function persist()'
);

const persistSource = extract(
  'function persist()',
  'async function apiGet(path)'
);

const flushSource = extract(
  'async function flush()',
  'setInterval('
);

const store = new Map();
const logs = [];
const requests = [];

let fetchHandler = async () => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify({
    accepted: 1,
    duplicate: false,
    solved: false
  })
});

let failNextSave = false;
let uuidCounter = 0;

const elements = new Map();
for (const id of ['sync', 'k-network', 'k-pending', 'k-batch']) {
  elements.set(id, { disabled: false, textContent: '', onclick: null, addEventListener() {} });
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
  crypto: {
    randomUUID() {
      uuidCounter++;
      return `00000000-0000-4000-8000-${String(uuidCounter).padStart(12, '0')}`;
    }
  },
  navigator: { onLine: true },
  $(id) {
    if (!elements.has(id)) elements.set(id, { disabled: false, textContent: '', onclick: null, addEventListener() {} });
    return elements.get(id);
  },
  location: { hostname: 'localhost' },
  API: 'https://local-test.invalid',
  fetch: async (url, options) => {
    requests.push({
      url,
      options: structuredClone(options)
    });
    return fetchHandler(url, options);
  },
  log(message) {
    logs.push(String(message));
  },
  updateSyncStatus() {},
  dbPut: async (key, value) => {
    if (failNextSave) {
      failNextSave = false;
      throw new Error('Simulated local storage failure');
    }
    store.set(key, structuredClone(value));
  },
  dbPutSessionMetadata: async (key, value) => {
    if (failNextSave) {
      failNextSave = false;
      throw new Error('Simulated local storage failure');
    }
    store.set(key, structuredClone(value));
  },
  dbQueueConsumeAndPutSession: async (key, _dps, record) => {
    store.set(key, structuredClone(record));
    return sandbox.module.exports.getState().pending.length;
  }
};

const harness = `
let session = null;
let pending = [];
let inflightBatch = null;
let totalJumps = 0;
let dpCount = 0;
let saveChain = Promise.resolve();
let flushing = false;
let dbReady = true;
let db = {};
let herdId = 7001;
let token = 'local-only-test-token';
let dpPipelineBlocked = false;
let resolverReady = true;
let resolverBlocked = false;
let resolverInstance = {};
let dpPipelineChain = Promise.resolve();
let resolverProcessingChain = Promise.resolve();
async function processLocalDPs() { return { saved: true }; }

const sessionStorageKey = 'active-session';
function isLinkedSession(s = session) { return !!s && Number.isSafeInteger(s.herdId) && s.herdId >= 0 && typeof s.token === 'string' && s.token.length > 0; }
function isLocalSession(s = session) { return !!s && s.mode === 'local'; }
function validAddr(value) { return typeof value === 'string' && value.length > 20; }
async function allocateHerd() { throw new Error('Unexpected Herd allocation in linked-session test'); }

${makeSessionRecordSource}
${persistSource}
${flushSource}

module.exports = {
  flush,
  persist,

  setState(value) {
    session = value.session;
    pending = value.pending || [];
    inflightBatch = value.inflightBatch || null;
    totalJumps = value.totalJumps || 0;
    dpCount = value.dpCount || 0;
    flushing = false;
  },

  getState() {
    return structuredClone({
      session,
      pending,
      inflightBatch,
      totalJumps,
      dpCount,
      flushing
    });
  },

  waitForSaves() {
    return saveChain;
  }
};
`;

vm.runInNewContext(harness, sandbox);

const api = sandbox.module.exports;

function makeDP(i) {
  return {
    x: i.toString(16).padStart(64, '0'),
    yParity: i % 2,
    herdId: 7001,
    tame: i % 2 === 0,
    index: i % 1024,
    dist: String(i + 1)
  };
}

function makeSession() {
  return {
    herdId: 7001,
    token: 'local-only-test-token',
    payout: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT',
    fingerprint: 'local-test-fingerprint',
    snapshot: null,
    pending: [],
    inflightBatch: null,
    totalJumps: 0,
    dpCount: 0,
    savedAt: Date.now()
  };
}

function reset() {
  store.clear();
  logs.length = 0;
  requests.length = 0;
  sandbox.location.hostname = 'localhost';
  failNextSave = false;
  fetchHandler = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      accepted: 1,
      duplicate: false,
      solved: false
    })
  });

  api.setState({
    session: makeSession(),
    pending: [],
    inflightBatch: null,
    totalJumps: 0,
    dpCount: 0
  });
}

let passed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (error) {
    console.error(`FAIL: ${name}`);
    console.error(error);
    process.exitCode = 1;
  }
}

console.log('\n========== FLUSH ISOLATED TEST ==========');

// 1. Successful submission.
await test('Successful batch is acknowledged and removed', async () => {
  reset();

  api.setState({
    session: makeSession(),
    pending: [makeDP(1)],
    totalJumps: 5000,
    dpCount: 1
  });

  await api.flush();

  const state = api.getState();

  assert.equal(requests.length, 1);
  assert.equal(state.inflightBatch, null);
  assert.equal(state.pending.length, 0);
  assert.equal(state.totalJumps, 0);

  const payload = JSON.parse(requests[0].options.body);
  assert.equal(payload.jumps, 5000);
  assert.equal(payload.dps.length, 1);

  const saved = store.get('active-session');
  assert.equal(saved.inflightBatch, null);
});

// 2. Network failure retains exact batch.
await test('Network failure retains exact batch for retry', async () => {
  reset();

  api.setState({
    session: makeSession(),
    pending: [makeDP(2)],
    totalJumps: 7000,
    dpCount: 1
  });

  fetchHandler = async () => {
    throw new Error('Simulated network interruption');
  };

  await api.flush();

  const first = api.getState();
  assert.ok(first.inflightBatch);
  assert.equal(first.pending.length, 0);

  const originalBatch = structuredClone(first.inflightBatch);
  const firstPayload = JSON.parse(requests[0].options.body);

  fetchHandler = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      accepted: 1,
      duplicate: true,
      solved: false
    })
  });

  await api.flush();

  const second = api.getState();

  assert.equal(requests.length, 2);
  assert.deepEqual(
    JSON.parse(requests[1].options.body),
    firstPayload
  );
  assert.equal(second.inflightBatch, null);
  assert.equal(second.pending.length, 0);

  assert.equal(originalBatch.batchId, firstPayload.batchId);
});

// 3. More than one batch.
await test('130 DPs are split into 128 and 2 without loss', async () => {
  reset();

  const allDPs = Array.from({ length: 130 }, (_, i) => makeDP(i + 10));

  api.setState({
    session: makeSession(),
    pending: allDPs,
    totalJumps: 90000,
    dpCount: 130
  });

  await api.flush();

  let state = api.getState();

  assert.equal(requests.length, 1);
  assert.equal(state.pending.length, 2);
  assert.equal(state.inflightBatch, null);

  const firstPayload = JSON.parse(requests[0].options.body);

  assert.equal(firstPayload.dps.length, 128);
  assert.equal(firstPayload.jumps, 90000);

  await api.flush();

  state = api.getState();

  assert.equal(requests.length, 2);
  assert.equal(state.pending.length, 0);
  assert.equal(state.inflightBatch, null);

  const secondPayload = JSON.parse(requests[1].options.body);

  assert.equal(secondPayload.dps.length, 2);
  assert.equal(secondPayload.jumps, 0);

  const allSent = [
    ...firstPayload.dps,
    ...secondPayload.dps
  ];

  assert.equal(allSent.length, 130);
  assert.equal(
    new Set(allSent.map(dp => dp.x)).size,
    130
  );
});

// 4. Local save fails before network submission.
await test('Failed pre-send persistence prevents network request', async () => {
  reset();

  api.setState({
    session: makeSession(),
    pending: [makeDP(500)],
    totalJumps: 12000,
    dpCount: 1
  });

  failNextSave = true;

  await api.flush();

  const state = api.getState();

  assert.equal(requests.length, 0);
  assert.ok(state.inflightBatch);
  assert.equal(state.inflightBatch.jumps, 12000);
  assert.equal(state.pending.length, 0);

  const saved = store.get('active-session');
  assert.ok(saved);
  assert.equal(saved.inflightBatch.batchId, state.inflightBatch.batchId);
});

// 5. Offline call never submits.
await test('Offline flush does not make a network request', async () => {
  reset();

  sandbox.navigator.onLine = false;

  api.setState({
    session: makeSession(),
    pending: [makeDP(600)],
    totalJumps: 15000,
    dpCount: 1
  });

  await api.flush();

  assert.equal(requests.length, 0);
  assert.equal(api.getState().pending.length, 1);
  assert.equal(store.has('active-session'), true);

  sandbox.navigator.onLine = true;
});

// 6. Production environment must never submit DP batches.
await test('Missing API endpoint blocks DP submission', async () => {
  reset();

  // Exercise the real fail-closed guard without contacting any server.
  sandbox.API = '';

  const originalDP = makeDP(700);

  api.setState({
    session: makeSession(),
    pending: [originalDP],
    totalJumps: 25000,
    dpCount: 1
  });

  const before = api.getState();

  await api.flush();

  const after = api.getState();

  assert.equal(requests.length, 0);
  assert.deepEqual(after.pending, before.pending);
  assert.equal(after.inflightBatch, null);
  assert.equal(after.totalJumps, 25000);
  assert.equal(after.dpCount, 1);

  assert.ok(
    logs.some(message => message.includes('DP submission blocked'))
  );
});


console.log(`\nRESULT: ${passed}/6 tests passed`);

if (passed !== 6) {
  process.exitCode = 1;
} else {
  console.log('ALL FLUSH TESTS PASSED');
}
