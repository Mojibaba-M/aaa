import assert from 'node:assert/strict';
import { isValidAddress, buildClaimTx, submitPrivately } from '../worker/src/claim.js';

const validPayout = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT';
const validOperator = 'bc1qv9d6emjfwvrarartr4p5j9pqecfrj4r0jrm82t';
const validTxid = 'a'.repeat(64);

assert.equal(isValidAddress(validPayout), true, 'known P2PKH payout address');
assert.equal(isValidAddress(validOperator), true, 'configured operator address');
assert.equal(isValidAddress('1BoatSLRHtKNngkdXEeobR76b53LETtpy0'), false, 'bad checksum rejected');

const originalFetch = globalThis.fetch;
let fetchCalls = 0;
globalThis.fetch = async () => {
  fetchCalls++;
  throw new Error('network access is forbidden in this test');
};

try {
  await assert.rejects(
    buildClaimTx({ privkeyHex: 'abc', finderPayouts: [], operatorAddr: validOperator, finderShareSats: '600000000' }),
    /private key must be exactly 32 bytes/
  );
  await assert.rejects(
    buildClaimTx({ privkeyHex: '1'.repeat(64), finderPayouts: [{addr:validPayout},{addr:'bad'}], operatorAddr: validOperator, finderShareSats: '600000000' }),
    /both finder payout addresses must be valid/
  );
  await assert.rejects(
    buildClaimTx({ privkeyHex: '1'.repeat(64), finderPayouts: [{addr:validPayout},{addr:validPayout}], operatorAddr: 'bad', finderShareSats: '600000000' }),
    /operator payout address is invalid/
  );
  await assert.rejects(
    buildClaimTx({ privkeyHex: '1'.repeat(64), finderPayouts: [{addr:validPayout},{addr:validPayout}], operatorAddr: validOperator, finderShareSats: '546' }),
    /finder share must exceed the dust limit/
  );
  await assert.rejects(
    submitPrivately('xyz', {}, validTxid),
    /raw transaction must be non-empty even-length hexadecimal/
  );
  await assert.rejects(
    submitPrivately('00', {}, null),
    /a valid expected TXID is required/
  );
  assert.equal(fetchCalls, 0, 'invalid inputs must be rejected before any network request');
} finally {
  globalThis.fetch = originalFetch;
}

console.log('ALL CLAIM SAFETY TESTS PASSED (no network requests made)');
