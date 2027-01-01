import * as EC from '../web/engine/ec.js';
import * as P from '../web/engine/params.js';
import { Kangaroo, buildJumpTable } from '../web/engine/kangaroo.js';
import * as secp from '../worker/node_modules/@noble/secp256k1/index.js';

const Point = secp.Point;
const ORDER = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
const herdId = 7001;
// Lower only the diagnostic DP difficulty so this cross-layer test produces
// enough records quickly. Production params.js remains unchanged.
const TEST_DP_BITS = 12;
const Q = EC.fromCompressed(P.TARGET_PUBKEY);

function workerStartOffset(index, tame) {
  const g = BigInt(herdId) * BigInt(P.HERD_SIZE) + BigInt(index);
  const base = g * P.SPACING;
  return tame ? P.W / 2n + base : base;
}

function workerVerify(dp) {
  try {
    const total = workerStartOffset(dp.index, dp.tame) + BigInt(dp.dist);
    let point;

    if (dp.tame) {
      point = Point.BASE.multiply(total % ORDER);
    } else {
      const target = Point.fromHex(P.TARGET_PUBKEY);
      const qPrime = target.add(
        Point.BASE.multiply(P.A % ORDER).negate()
      );
      point = qPrime.add(Point.BASE.multiply(total % ORDER));
    }

    return point.toHex(true).slice(2).toLowerCase() === dp.x.toLowerCase();
  } catch {
    return false;
  }
}

function workerHasDpBits(xhex) {
  const full = TEST_DP_BITS >> 2;
  const rem = TEST_DP_BITS & 3;

  if (full && !/^0+$/.test(xhex.slice(xhex.length - full))) {
    return false;
  }

  if (rem) {
    const nyb = parseInt(xhex[xhex.length - full - 1], 16);
    if ((nyb & ((1 << rem) - 1)) !== 0) return false;
  }

  return true;
}

async function main() {
  console.log('Puzzle:', P.PUZZLE, 'test DP_BITS:', TEST_DP_BITS, '(production:', P.DP_BITS + ')');
  console.log('HERD_SIZE:', P.HERD_SIZE, 'herdId:', herdId);
  console.log('Building jump table...');

  const jumps = await buildJumpTable(P.JUMP_SEED, P.MEAN_JUMP);

  const kangaroo = new Kangaroo({
    A: P.A,
    W: P.W,
    Q,
    dpBits: TEST_DP_BITS,
    herdSize: P.HERD_SIZE,
    jumps,
    spacing: P.SPACING,
    herdId
  });

  let checked = 0;
  let engineDpBitsFailures = 0;
  let workerDpBitsFailures = 0;
  let verifyFailures = 0;
  let tameCount = 0;
  let wildCount = 0;

  const rounds = 128;

  for (let round = 0; round < rounds; round++) {
    const found = kangaroo.step(8);

    for (const raw of found) {
      const dp = {
        x: raw.x,
        tame: !!raw.tame,
        index: raw.index,
        dist: raw.dist.toString()
      };

      checked++;

      if (raw.tame) tameCount++;
      else wildCount++;

      if (!kangaroo.isDistinguished(EC.fromHex(dp.x))) {
        engineDpBitsFailures++;
      }

      if (!workerHasDpBits(dp.x)) {
        workerDpBitsFailures++;
      }

      if (!workerVerify(dp)) {
        verifyFailures++;
      }
    }
  }

  console.log('\n--- RESULT ---');
  console.log('DPs produced:', checked);
  console.log('Tame:', tameCount, 'Wild:', wildCount);
  console.log('Engine DP rule failures:', engineDpBitsFailures);
  console.log('Worker DP rule failures:', workerDpBitsFailures);
  console.log('Worker cryptographic verification failures:', verifyFailures);
  console.log('Internal jumps:', kangaroo.jumped.toString());

  if (checked === 0) {
    console.log('INCONCLUSIVE: no real DP produced.');
    process.exitCode = 2;
  } else if (engineDpBitsFailures || workerDpBitsFailures || verifyFailures) {
    console.error('FAILED: engine and Worker validation do not fully agree.');
    process.exitCode = 1;
  } else {
    console.log('PASSED: all real engine DPs passed local Worker-equivalent checks.');
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});