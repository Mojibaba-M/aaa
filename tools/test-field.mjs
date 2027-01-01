// Randomised differential test: limb arithmetic vs BigInt ground truth.
import * as F from '../web/engine/field.js';

const P = (1n << 256n) - (1n << 32n) - 977n;

let fails = 0, checks = 0;
function eq(label, got, want) {
  checks++;
  if (got !== want) {
    fails++;
    if (fails <= 8) {
      console.log(`FAIL ${label}\n  got  ${got.toString(16)}\n  want ${want.toString(16)}`);
    }
  }
}

// deterministic PRNG so failures are reproducible
let s = 0x12345678 >>> 0;
function rnd32() {
  s ^= s << 13; s >>>= 0;
  s ^= s >>> 17;
  s ^= s << 5;  s >>>= 0;
  return s >>> 0;
}
function rndField() {
  let v = 0n;
  for (let i = 0; i < 8; i++) v = (v << 32n) | BigInt(rnd32());
  return v % P;
}

// Edge cases that historically break folding logic.
const edges = [
  0n, 1n, 2n, P - 1n, P - 2n,
  (1n << 255n), (1n << 256n) - 1n - (P * 0n),
  0xFFFFFFFFn, 0x100000000n, (1n << 128n), (1n << 128n) - 1n,
  P - (1n << 32n), 0x1000003D1n, 0x1000003D0n,
  (1n << 224n) - 1n, ((1n << 256n) - 1n) % P,
];

const samples = [];
for (const e of edges) samples.push(e % P);
for (let i = 0; i < 400; i++) samples.push(rndField());

const r = F.fnew();

// --- add / sub
for (const a of samples) for (const b of samples.slice(0, 40)) {
  F.fadd(r, F.fromBigInt(a), F.fromBigInt(b));
  eq(`add(${a.toString(16)},${b.toString(16)})`, F.toBigInt(r), (a + b) % P);

  F.fsub(r, F.fromBigInt(a), F.fromBigInt(b));
  eq(`sub(${a.toString(16)},${b.toString(16)})`, F.toBigInt(r), ((a - b) % P + P) % P);
}

// --- mul  (this is the one that exercises reduce512 hardest)
for (const a of samples) for (const b of samples.slice(0, 40)) {
  F.fmul(r, F.fromBigInt(a), F.fromBigInt(b));
  eq(`mul(${a.toString(16)},${b.toString(16)})`, F.toBigInt(r), (a * b) % P);
}

// --- square
for (const a of samples) {
  F.fsqr(r, F.fromBigInt(a));
  eq(`sqr(${a.toString(16)})`, F.toBigInt(r), (a * a) % P);
}

// --- inverse: a * a^-1 == 1
for (const a of samples.slice(0, 60)) {
  if (a === 0n) continue;
  const ai = F.fnew();
  F.finv(ai, F.fromBigInt(a));
  const chk = F.fnew();
  F.fmul(chk, F.fromBigInt(a), ai);
  eq(`inv(${a.toString(16)})`, F.toBigInt(chk), 1n);
}

// --- hex round trip
for (const a of samples.slice(0, 50)) {
  eq(`hex(${a.toString(16)})`, F.toBigInt(F.fromHex(F.toHex(F.fromBigInt(a)))), a);
}

console.log(`\n${checks - fails}/${checks} checks passed`);
if (fails) { console.log(`${fails} FAILURES`); process.exit(1); }
console.log('FIELD ARITHMETIC OK');
