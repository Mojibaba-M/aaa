import { writeFileSync } from 'node:fs';
import * as EC from '../web/engine/ec.js';
import { buildJumpTable } from '../web/engine/kangaroo.js';
import * as P from '../web/engine/params.js';

console.log('params:');
console.log('  interval  [2^139, 2^140)   W = 2^139');
console.log('  SPACING   = 2^' + (P.SPACING.toString(2).length - 1));
console.log('  MEAN_JUMP = 2^' + (P.MEAN_JUMP.toString(2).length - 1));
console.log('  DP_BITS   =', P.DP_BITS, ' HERD_SIZE =', P.HERD_SIZE);

const t0 = Date.now();
const jt = await buildJumpTable(P.JUMP_SEED, P.MEAN_JUMP);
console.log(`built 32 jump points in ${((Date.now()-t0)/1000).toFixed(1)}s`);

// verify: every jump point must be on the curve and equal s*G
let ok = true;
for (let i = 0; i < jt.sizes.length; i++) {
  const check = EC.pmul(EC.pnew(), jt.sizes[i]);
  if (!EC.pequal(check, jt.points[i])) { ok = false; console.log('MISMATCH at', i); }
  try { EC.fromCompressed(EC.compressed(jt.points[i])); } catch { ok = false; console.log('OFF CURVE at', i); }
}
console.log('all 32 jump points verified as s*G and on curve:', ok);
if (!ok) process.exit(1);

const out = {
  fingerprint: P.CONFIG_FINGERPRINT,
  seed: P.JUMP_SEED,
  meanJump: P.MEAN_JUMP.toString(),
  sizes: jt.sizes.map(s => s.toString()),
  points: jt.points.map(p => EC.compressed(p)),
};
writeFileSync('../web/engine/jumptable.json', JSON.stringify(out, null, 2));
console.log('wrote web/engine/jumptable.json');
console.log('sample size[0] =', jt.sizes[0].toString(), ' (2^' + (jt.sizes[0].toString(2).length-1) + ')');
