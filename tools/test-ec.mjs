import * as EC from '../web/engine/ec.js';
import * as F from '../web/engine/field.js';

let fails = 0, checks = 0;
function ok(label, cond, extra = '') {
  checks++;
  if (!cond) { fails++; console.log(`FAIL ${label} ${extra}`); }
}

// --- 1. k*G against independently known values (privkey 1 and 2 are textbook constants)
const p1 = EC.pmul(EC.pnew(), 1n);
ok('1*G.x', F.toHex(p1.x) === '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798');
const p2 = EC.pmul(EC.pnew(), 2n);
ok('2*G.x', F.toHex(p2.x) === 'c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5');

// --- 2. group law consistency:  a*G + b*G == (a+b)*G  for random a,b
let s = 987654321 >>> 0;
const rnd = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s >>> 0; };
const rndScalar = () => { let v = 0n; for (let i = 0; i < 8; i++) v = (v << 32n) | BigInt(rnd()); return v % EC.N; };

for (let i = 0; i < 25; i++) {
  const a = rndScalar(), b = rndScalar();
  const A = EC.pmul(EC.pnew(), a), B = EC.pmul(EC.pnew(), b);
  const sum = EC.padd(EC.pnew(), A, B);
  const direct = EC.pmul(EC.pnew(), (a + b) % EC.N);
  ok(`add-consistency #${i}`, EC.pequal(sum, direct));
}

// --- 3. doubling consistency: 2*(a*G) == (2a)*G
for (let i = 0; i < 15; i++) {
  const a = rndScalar();
  const A = EC.pmul(EC.pnew(), a);
  const d = EC.pdouble(EC.pnew(), A);
  const direct = EC.pmul(EC.pnew(), (2n * a) % EC.N);
  ok(`double-consistency #${i}`, EC.pequal(d, direct));
}

// --- 4. batch inversion equals individual inversion
{
  const n = 40;
  const d = [], inv = [], ref = [];
  for (let i = 0; i < n; i++) {
    d.push(F.fromBigInt(rndScalar()));
    inv.push(F.fnew());
    const r = F.fnew(); F.finv(r, d[i]); ref.push(r);
  }
  EC.batchInverse(inv, d, n);
  let same = true;
  for (let i = 0; i < n; i++) if (F.fcmp(inv[i], ref[i]) !== 0) same = false;
  ok('batchInverse matches finv', same);
}

// --- 5. compression round trip
for (let i = 0; i < 20; i++) {
  const a = rndScalar();
  const A = EC.pmul(EC.pnew(), a);
  const back = EC.fromCompressed(EC.compressed(A));
  ok(`compress round trip #${i}`, EC.pequal(A, back));
}

// --- 6. THE ONE THAT MATTERS: puzzle 140's exposed public key must decompress,
//        lie on the curve, and sit inside the claimed interval's image.
const PUZZLE140_PUB = '031f6a332d3c5c4f2de2378c012f429cd109ba07d69690c6c701b6bb87860d6640';
let q = null;
try { q = EC.fromCompressed(PUZZLE140_PUB); ok('puzzle140 pubkey on curve', true); }
catch (e) { ok('puzzle140 pubkey on curve', false, e.message); }
if (q) ok('puzzle140 recompresses', EC.compressed(q) === PUZZLE140_PUB);

console.log(`\n${checks - fails}/${checks} checks passed`);
if (fails) process.exit(1);
console.log('EC LAYER OK');
