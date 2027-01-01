
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const appPath = new URL('../web/app.js', import.meta.url);
const source = await readFile(appPath, 'utf8');

function extractBetween(startMarker, endMarker) {
  const start = source.indexOf(startMarker);

  if (start === -1) {
    throw new Error(`Function not found: ${startMarker}`);
  }

  const end = source.indexOf(endMarker, start);

  if (end === -1) {
    throw new Error(`End marker not found: ${endMarker}`);
  }

  return source.slice(start, end).trim();
}

// Extract the actual functions from app.js.
const validAddrSource = extractBetween(
  'function validAddr(a)',
  'function openDB()'
);

const validateSessionSource = extractBetween(
  'function validateSession(s, herdSize = null)',
  'async function boot()'
);

// Evaluate the extracted functions in an isolated Node context.
const sandbox = { module: { exports: {} } };

vm.runInNewContext(
  `${validAddrSource}\n${validateSessionSource}\nmodule.exports = { validAddr, validateSession };`,
  sandbox
);

const { validAddr, validateSession } = sandbox.module.exports;

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL: ${name}`);
    console.error(error.message);
  }
}

function expectRejected(name, session, herdSize = null) {
  test(name, () => {
    assert.throws(() => validateSession(session, herdSize));
  });
}

const validSession = {
  herdId: 7001,
  token: 'local-test-token',
  payout: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT',
  fingerprint: 'test-fingerprint',
  pending: [],
  inflightBatch: null,
  totalJumps: 120,
  dpCount: 0,
  savedAt: Date.now(),
  snapshot: {
    version: 1,
    configId: 'test-config',
    jumped: '120',
    points: [null, null],
    dist: ['0', '0'],
    isTame: [true, false]
  }
};

test('Valid Bitcoin address accepted', () => {
  assert.equal(validAddr(validSession.payout), true);
});

test('Invalid Bitcoin address rejected', () => {
  assert.equal(validAddr('not-a-bitcoin-address'), false);
});

test('Valid saved session accepted', () => {
  assert.equal(validateSession(validSession, 2), true);
});

test('Backward-compatible session without snapshot accepted', () => {
  const s = structuredClone(validSession);
  delete s.snapshot;
  assert.equal(validateSession(s, 2), true);
});

test('Null snapshot accepted', () => {
  const s = structuredClone(validSession);
  s.snapshot = null;
  assert.equal(validateSession(s, 2), true);
});

{
  const s = structuredClone(validSession);
  s.token = '';
  expectRejected('Empty token rejected', s);
}

{
  const s = structuredClone(validSession);
  s.payout = 'invalid-address';
  expectRejected('Invalid payout address rejected', s);
}

{
  const s = structuredClone(validSession);
  s.totalJumps = -1;
  expectRejected('Negative jump counter rejected', s);
}

{
  const s = structuredClone(validSession);
  s.pending = [{
    x: 'invalid',
    tame: true,
    index: 0,
    dist: '0'
  }];
  expectRejected('Invalid pending DP rejected', s);
}

{
  const s = structuredClone(validSession);
  s.snapshot.jumped = '119';
  expectRejected('Session counter exceeding snapshot rejected', s);
}

{
  const s = structuredClone(validSession);
  s.snapshot.points.pop();
  expectRejected('Snapshot herd-size mismatch rejected', s, 2);
}

{
  const s = structuredClone(validSession);
  s.snapshot.jumped = '-1';
  expectRejected('Negative snapshot counter rejected', s);
}

{
  const s = structuredClone(validSession);
  s.inflightBatch = {
    batchId: 'invalid',
    dps: [],
    jumps: 0,
    createdAt: Date.now()
  };
  expectRejected('Invalid in-flight batch rejected', s);
}

{
  const s = structuredClone(validSession);
  s.inflightBatch = {
    batchId: 'batch_test_1234567',
    dps: [{
      x: '0'.repeat(64),
      yParity: 0,
      herdId: 7001,
      tame: true,
      index: 0,
      dist: '0'
    }],
    jumps: 4,
    createdAt: Date.now()
  };

  test('Valid in-flight batch accepted', () => {
    assert.equal(validateSession(s, 2), true);
  });
}

console.log('\n--------------------------------');
console.log(`PASSED: ${passed}`);
console.log(`FAILED: ${failed}`);
console.log('--------------------------------');

if (failed > 0) {
  process.exitCode = 1;
} else {
  console.log('ALL SESSION VALIDATION TESTS PASSED');
}

