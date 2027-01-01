
import { Transaction, p2pkh, Address, OutScript } from '@scure/btc-signer';
import { hexToBytes, bytesToHex } from '@noble/hashes/utils';
import * as secp from '@noble/secp256k1';
import { buildClaimTx } from './src/claim.js';

let fails = 0;
let checks = 0;

const ok = (label, condition, detail = '') => {
  checks++;
  if (!condition) {
    fails++;
    console.log('FAIL', label, detail);
  } else {
    console.log('ok  ', label);
  }
};

// Deterministic test keys only. These are NOT puzzle 140's private key.
const priv = hexToBytes('00'.repeat(31) + '2a');
const pub = secp.getPublicKey(priv, true);
const sourceAddr = Address().encode(OutScript.decode(p2pkh(pub).script));

const finderPriv = hexToBytes('00'.repeat(31) + '2b');
const finderPub = secp.getPublicKey(finderPriv, true);
const finderAddr2 = Address().encode(
  OutScript.decode(p2pkh(finderPub).script)
);

const puzzlePub = hexToBytes(
  '031f6a332d3c5c4f2de2378c012f429cd109ba07d69690c6c701b6bb87860d6640'
);
const puzzleAddr = Address().encode(
  OutScript.decode(p2pkh(puzzlePub).script)
);

const operatorAddr = 'bc1qv9d6emjfwvrarartr4p5j9pqecfrj4r0jrm82t';

ok(
  'puzzle 140 public key derives the expected address',
  puzzleAddr === '1QKBaU6WAeycb3DbKbLBkX7vJiaS8r42Xo',
  puzzleAddr
);

// Create a synthetic funding transaction paying the test key.
const inputValue = 1400001600n;

const fund = new Transaction({ allowLegacyWitnessUtxo: true });
fund.addOutputAddress(sourceAddr, inputValue);
fund.addInput({
  txid: '00'.repeat(32),
  index: 0xffffffff,
  sequence: 0xffffffff,
  finalScriptSig: hexToBytes('510101'),
});

const fundHex = bytesToHex(fund.toBytes(true, true));
const fundTxid = fund.id;

let mockedRequests = 0;
const originalFetch = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  mockedRequests++;

  const url = String(input);

  if (url.endsWith(`/address/${sourceAddr}/utxo`)) {
    return new Response(JSON.stringify([
      {
        txid: fundTxid,
        vout: 0,
        value: Number(inputValue),
        status: { confirmed: true },
      },
    ]), { status: 200 });
  }

  if (url.endsWith(`/tx/${fundTxid}/hex`)) {
    return new Response(fundHex, { status: 200 });
  }

  if (url.endsWith('/v1/fees/recommended')) {
    return new Response(JSON.stringify({
      fastestFee: 1,
      halfHourFee: 1,
      hourFee: 1,
    }), { status: 200 });
  }

  throw new Error(`Unexpected network request in test: ${url}`);
};

try {
  const result = await buildClaimTx({
    privkeyHex: bytesToHex(priv),
    finderPayouts: [
      { addr: puzzleAddr, herd: 1 },
      { addr: finderAddr2, herd: 2 },
    ],
    operatorAddr,
    finderShareSats: 600000000n,
  });

  ok('real buildClaimTx function executed', !!result.hex);
  ok('mocked fetch was used', mockedRequests === 3, String(mockedRequests));

  ok('two finder payouts plus operator output',
    result.plan.length === 3,
    String(result.plan.length)
  );

  ok('first finder receives 6 BTC',
    result.plan[0]?.addr === puzzleAddr &&
    result.plan[0]?.amount === '600000000'
  );

  ok('second finder receives 6 BTC',
    result.plan[1]?.addr === finderAddr2 &&
    result.plan[1]?.amount === '600000000'
  );

  ok('operator receives the remainder',
    result.plan[2]?.addr === operatorAddr &&
    BigInt(result.plan[2]?.amount) > 0n
  );

  ok('input value matches synthetic funding transaction',
    result.totalIn === inputValue
  );

  ok('fee is positive and bounded',
    result.fee > 0n && result.fee <= inputValue / 200n,
    String(result.fee)
  );

  ok('both finder payouts remain explicit and unparked',
    result.plan.filter((o) => o.addr === puzzleAddr || o.addr === finderAddr2).length === 2 &&
    result.plan[0]?.amount === '600000000' &&
    result.plan[1]?.amount === '600000000'
  );

  // Parse the actual serialized transaction returned by buildClaimTx.
  const tx = Transaction.fromRaw(hexToBytes(result.hex));

  ok('serialized transaction parses successfully',
    tx.inputsLength === 1 && tx.outputsLength === 3
  );

  ok('actual transaction input is signed',
    !!tx.getInput(0).finalScriptSig
  );

  ok('actual transaction has RBF enabled',
    tx.getInput(0).sequence === 0xfffffffd,
    String(tx.getInput(0).sequence)
  );

  let outputSum = 0n;
  let outputsMatch = true;

  for (let i = 0; i < tx.outputsLength; i++) {
    const output = tx.getOutput(i);
    const address = Address().encode(OutScript.decode(output.script));
    outputSum += output.amount;

    if (
      address !== result.plan[i].addr ||
      output.amount !== BigInt(result.plan[i].amount)
    ) {
      outputsMatch = false;
    }
  }

  ok('actual output scripts and amounts match the payout plan',
    outputsMatch
  );

  ok('input value equals outputs plus fee',
    outputSum + result.fee === result.totalIn,
    `${outputSum} + ${result.fee}`
  );

  ok('returned txid matches parsed transaction',
    result.txid === tx.id
  );

  ok('serialized transaction is non-trivial',
    result.hex.length > 300,
    `${result.hex.length / 2} bytes`
  );

} catch (err) {
  fails++;
  checks++;
  console.log('FAIL buildClaimTx execution:', err.stack || err);
} finally {
  globalThis.fetch = originalFetch;
}

console.log(`\n${checks - fails}/${checks} checks passed`);

if (fails) process.exitCode = 1;
