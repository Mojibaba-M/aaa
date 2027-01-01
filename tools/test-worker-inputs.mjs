import assert from 'node:assert/strict';
import Worker from '../worker/src/index.js';

const env = {
  DB: {
    prepare() {
      throw new Error('Database must not be touched for invalid input');
    }
  }
};

async function call(path, method, body) {
  const request = new Request(`https://worker.test${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return Worker.fetch(request, env, { waitUntil() {} });
}

console.log('========== WORKER INPUT VALIDATION TEST ==========');

let response = await call('/api/dp', 'GET');
assert.equal(response.status, 405);
console.log('PASS: DP endpoint rejects unsupported HTTP methods');

response = await call('/api/dp', 'POST', {
  herdId: -1,
  token: 'x',
  batchId: '12345678-1234-4234-8234-123456789abc',
  jumps: 1,
  dps: [{ x: '0'.repeat(64), tame: true, index: 0, dist: '1' }]
});
assert.equal(response.status, 400);
assert.match((await response.json()).error, /herd ID/);
console.log('PASS: Negative herd ID rejected before database access');

for (const jumps of [-1, 1.5, 1e12 + 1, 'not-a-number']) {
  response = await call('/api/dp', 'POST', {
    herdId: 1,
    token: 'x',
    batchId: '12345678-1234-4234-8234-123456789abc',
    jumps,
    dps: [{ x: '0'.repeat(64), tame: true, index: 0, dist: '1' }]
  });
  assert.equal(response.status, 400, `jumps=${String(jumps)} must be rejected`);
  assert.match((await response.clone().json()).error, /jump count/);
}
console.log('PASS: Negative, fractional, excessive and nonnumeric jump counts rejected');

response = await call('/api/dp', 'POST', {
  herdId: 1,
  token: 'x',
  batchId: 'bad',
  jumps: 1,
  dps: [{ x: '0'.repeat(64), tame: true, index: 0, dist: '1' }]
});
assert.equal(response.status, 400);
assert.match((await response.json()).error, /batch ID/);
console.log('PASS: Invalid idempotency key rejected');

response = await call('/api/dp', 'POST', {
  herdId: 1,
  token: 'x',
  batchId: '12345678-1234-4234-8234-123456789abc',
  jumps: 1,
  dps: []
});
assert.equal(response.status, 400);
assert.match((await response.json()).error, /batch size/);
console.log('PASS: Empty DP batch rejected');

response = await call('/api/config', 'GET');
assert.equal(response.status, 200);
const config = await response.json();
assert.equal(config.puzzle, 140);
assert.ok(config.fingerprint);
console.log('PASS: Public config route responds without database access');

response = await call('/api/herd', 'POST', { payout: 'not-a-bitcoin-address' });
assert.equal(response.status, 400);
console.log('PASS: Invalid payout address rejected before herd allocation');

console.log('ALL WORKER INPUT VALIDATION TESTS PASSED');
