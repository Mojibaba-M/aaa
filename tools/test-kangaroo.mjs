// End-to-end test: several independent "clients" each run a herd, ship distinguished
// points to a shared store, and the store must recover the secret key from a collision.
// This is the whole product in miniature.

import * as EC from '../web/engine/ec.js';
import { Kangaroo, buildJumpTable, collisionCandidates, verifyKey } from '../web/engine/kangaroo.js';

function isqrt(n) { let x = n, y = (x + 1n) / 2n; while (y < x) { x = y; y = (x + n / x) / 2n; } return x; }

async function solve({ bits, herds, herdSize, dpBits, maxRounds, label }) {
  const A = 1n << BigInt(bits - 1);
  const W = 1n << BigInt(bits - 1);

  // pick a secret uniformly in [A, A+W)
  const secret = A + (BigInt('0x' + [...crypto.getRandomValues(new Uint8Array(16))]
    .map(b => b.toString(16).padStart(2, '0')).join('')) % W);
  const Q = EC.pmul(EC.pnew(), secret);

  const mean = isqrt(W) / 2n || 1n;
  const spacing = mean;
  const jumps = await buildJumpTable('crackit.io/test/v1', mean);

  const cfg = { A, W, Q, dpBits, herdSize, jumps, spacing };
  const startOf = (rec) => {
    const g = BigInt(rec.herdId) * BigInt(herdSize) + BigInt(rec.index);
    return rec.tame ? (W / 2n) + g * spacing : g * spacing;
  };

  const kangs = [];
  for (let h = 0; h < herds; h++) kangs.push(new Kangaroo({ ...cfg, herdId: h }));

  const store = new Map();          // x -> record
  let jumpsDone = 0;

  for (let round = 0; round < maxRounds; round++) {
    for (const k of kangs) {
      const dps = k.step(8);
      jumpsDone += 8 * herdSize;
      for (const dp of dps) {
        const prev = store.get(dp.x);
        if (prev && prev.tame !== dp.tame) {
          const tame = prev.tame ? prev : dp;
          const wild = prev.tame ? dp : prev;
          for (const cand of collisionCandidates(tame, wild, cfg, startOf)) {
            if (verifyKey(cand, Q)) {
              const good = cand === secret;
              console.log(`  ${label}: SOLVED after ${jumpsDone.toLocaleString()} jumps ` +
                          `(sqrt(W)=${Number(isqrt(W)).toExponential(2)})  key match: ${good}`);
              return { ok: good, jumps: jumpsDone };
            }
          }
        } else if (!prev) {
          store.set(dp.x, dp);
        }
      }
    }
  }
  console.log(`  ${label}: NOT SOLVED within ${jumpsDone.toLocaleString()} jumps (${store.size} DPs stored)`);
  return { ok: false, jumps: jumpsDone };
}

console.log('Kangaroo end-to-end (multi-client, shared DP store)\n');
let pass = 0, total = 0;
for (const t of [
  { bits: 22, herds: 4, herdSize: 8,  dpBits: 6, maxRounds: 4000, label: '22-bit interval, 4 clients' },
  { bits: 26, herds: 4, herdSize: 16, dpBits: 7, maxRounds: 8000, label: '26-bit interval, 4 clients' },
  { bits: 30, herds: 6, herdSize: 16, dpBits: 8, maxRounds: 20000, label: '30-bit interval, 6 clients' },
  
]) {
  total++;
  const r = await solve(t);
  if (r.ok) pass++;
}
console.log(`\n${pass}/${total} solved with the correct key`);
process.exit(pass === total ? 0 : 1);
