// Pollard's Kangaroo over a known interval, in the distributed / distinguished-point form.
//
// WHY KANGAROO AND NOT BRUTE FORCE
// Puzzle 140's public key has been on chain since 2017, which means we are solving a
// discrete log over a known interval rather than searching an address space. That drops
// the work from O(W) to O(sqrt(W)): from 2^139 down to about 2^70.
//
// HOW WORK IS SPLIT WITHOUT DUPLICATION
// Every kangaroo in the world gets a globally unique integer g, handed out by the server
// as (herd_id * HERD_SIZE + i) from a monotonic counter. Its start offset is g * SPACING.
// Distinct g gives a distinct start point, so no two clients can ever walk the same path.
// This is a hard guarantee from a counter, not a probabilistic one from a random seed.
//
// DISTANCE BOOKKEEPING
// `dist` accumulates jump sizes only; it never includes the start offset, which the server
// re-derives from (herd_id, index).
//
// SIZE: by design each kangaroo sweeps roughly the whole interval, so dist approaches
// W = 2^139. An earlier comment here claimed 2^120 and the GPU stored dist in 128 bits -
// that overflows after 2^128/2^85 = 2^43 jumps by a single kangaroo, long before any
// solve, and a wrapped distance yields a plausible-looking DP that decodes to the wrong
// key. The GPU field is now 192 bits (6 x u32), which leaves 2^53 of headroom.

import * as EC from './ec.js';
import { fnew, fset, fcmp, toBigInt, fromBigInt, toHex, P as FIELD_P_LIMBS } from './field.js';
const FIELD_P = toBigInt(FIELD_P_LIMBS);

function isValidSnapshotPoint(p) {
  if (p.inf) return true;

  const x = toBigInt(Uint32Array.from(p.x));
  const y = toBigInt(Uint32Array.from(p.y));

  if (x >= FIELD_P || y >= FIELD_P) return false;

  const left = (y * y) % FIELD_P;
  const right = ((x * x % FIELD_P) * x + 7n) % FIELD_P;

  return left === right;
}

export const JUMP_COUNT = 32;

/** Deterministic jump table. Identical for every client, or paths would never merge. */
export async function buildJumpTable(seedString, meanJump) {
  if (typeof seedString !== 'string' || seedString.length === 0) {
    throw new Error('Invalid jump table seed');
  }

  if (typeof meanJump !== 'bigint' || meanJump <= 0n) {
    throw new Error('Invalid mean jump');
  }

  const enc = new TextEncoder();
  const sizes = [];
  for (let j = 0; j < JUMP_COUNT; j++) {
    const digest = await sha256(enc.encode(`${seedString}|jump|${j}`));
    let v = 0n;
    for (const b of digest) v = (v << 8n) | BigInt(b);
    // uniform in [1, 2*mean] -> mean is `meanJump`
    sizes.push((v % (2n * meanJump)) + 1n);
  }
  const points = [];
  for (const s of sizes) points.push(EC.pmul(EC.pnew(), s));
  return { sizes, points };
}

async function sha256(bytes) {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  }
  const { createHash } = await import('node:crypto');
  return new Uint8Array(createHash('sha256').update(bytes).digest());
}

/**
 * @param {object} cfg
 *   A         BigInt  interval start (inclusive)
 *   W         BigInt  interval width
 *   Q         point   target public key
 *   dpBits    number  a point is distinguished when its low `dpBits` bits of x are zero
 *   herdSize  number  kangaroos held by this client (must be even)
 *   herdId    number  unique id issued by the server
 *   jumps     object  from buildJumpTable
 *   spacing   BigInt  gap between consecutive kangaroo start offsets
 */
export class Kangaroo {
  constructor(cfg) {
    this.cfg = cfg;
    const { A, W, Q, herdSize, herdId, spacing } = cfg;

    if (
      typeof A !== 'bigint' ||
      A < 0n ||
      typeof W !== 'bigint' ||
      W <= 0n ||
      typeof spacing !== 'bigint' ||
      spacing <= 0n
    ) {
      throw new Error('Invalid kangaroo interval or spacing');
    }

    if (
      !Number.isSafeInteger(herdSize) ||
      herdSize < 2 ||
      herdSize % 2 !== 0
    ) {
      throw new Error('Invalid kangaroo herd size');
    }

    if (
      !Number.isSafeInteger(herdId) ||
      herdId < 0
    ) {
      throw new Error('Invalid kangaroo herd ID');
    }

    if (
      !Number.isInteger(cfg.dpBits) ||
      cfg.dpBits < 1 ||
      cfg.dpBits > 256
    ) {
      throw new Error('Invalid distinguished point bits');
    }

    if (
      !Q ||
      !(Q.x instanceof Uint32Array) ||
      !(Q.y instanceof Uint32Array) ||
      Q.x.length !== 8 ||
      Q.y.length !== 8 ||
            Q.inf !== false ||
      !isValidSnapshotPoint(Q)
    ) {
      throw new Error('Invalid target public key point');
    }



    if (
      !cfg.jumps ||
      !Array.isArray(cfg.jumps.sizes) ||
      !Array.isArray(cfg.jumps.points) ||
      cfg.jumps.sizes.length !== JUMP_COUNT ||
      cfg.jumps.points.length !== JUMP_COUNT
    ) {
      throw new Error('Invalid kangaroo jump table');
    }

    for (let i = 0; i < JUMP_COUNT; i++) {
      const size = cfg.jumps.sizes[i];
      const point = cfg.jumps.points[i];

      if (typeof size !== 'bigint' || size <= 0n) {
        throw new Error('Invalid jump size at index ' + i);
      }

      if (
        !point ||
        !(point.x instanceof Uint32Array) ||
        !(point.y instanceof Uint32Array) ||
        point.x.length !== 8 ||
        point.y.length !== 8 ||
        point.inf !== false ||
        !isValidSnapshotPoint(point)
      ) {
        throw new Error('Invalid jump point at index ' + i);
      }
    }

    this.n = herdSize;
    this.points = [];
    this.dist = new Array(this.n).fill(0n);
    this.isTame = new Array(this.n);

    // Reuse per-kangaroo field buffers across step() calls. The walk is synchronous,
    // so one worker-local set is safe and avoids allocating 2 * herdSize arrays per call.
    this._dxs = Array.from({ length: this.n }, () => fnew());
    this._invs = Array.from({ length: this.n }, () => fnew());
    this._jumpIndices = new Uint8Array(this.n);

    // Q' = Q - A*G  ->  we now hunt k' in [0, W) with Q' = k'*G
    const AG = EC.pmul(EC.pnew(), A);
    const negAG = EC.pneg(EC.pnew(), AG);
    this.Qprime = EC.padd(EC.pnew(), Q, negAG);

    const half = W / 2n;
    const stepPoint = EC.pmul(EC.pnew(), spacing);

    // Walk the start points incrementally: start(g+1) = start(g) + spacing*G.
    // A scalar multiply per kangaroo would be far too slow to initialise a large herd.
    const gBase = BigInt(herdId) * BigInt(this.n);

    let tameCur = EC.pmul(EC.pnew(), half + gBase * spacing);
    let wildCur = EC.padd(EC.pnew(), this.Qprime, EC.pmul(EC.pnew(), gBase * spacing));

    for (let i = 0; i < this.n; i++) {
      const tame = (i % 2) === 0;
      this.isTame[i] = tame;
      if (tame) {
        this.points.push({ x: Uint32Array.from(tameCur.x), y: Uint32Array.from(tameCur.y), inf: false });
      } else {
        this.points.push({ x: Uint32Array.from(wildCur.x), y: Uint32Array.from(wildCur.y), inf: false });
      }
      // advance both cursors by one spacing so start offsets stay in lockstep with g
      tameCur = EC.padd(EC.pnew(), tameCur, stepPoint);
      wildCur = EC.padd(EC.pnew(), wildCur, stepPoint);
    }

    this.dpMaskLimbs = Math.ceil(cfg.dpBits / 32);
    this.jumped = 0n;
  }


  snapshot() {
    return {
      version: 1,
      configId: snapshotConfigId(this.cfg),
      jumped: this.jumped.toString(),

      points: this.points.map(p => ({
        x: Array.from(p.x, v => v >>> 0),
        y: Array.from(p.y, v => v >>> 0),
        inf: !!p.inf
      })),

      dist: this.dist.map(d => d.toString()),
      isTame: [...this.isTame]
    };
  }

  static fromSnapshot(cfg, snap) {
    if (!snap || snap.version !== 1) {
      throw new Error('Unsupported kangaroo snapshot version');
    }

    if (snap.configId !== snapshotConfigId(cfg)) {
      throw new Error('Snapshot configuration mismatch');
    }

    const kang = new Kangaroo(cfg);

    if (
      !Array.isArray(snap.points) ||
      !Array.isArray(snap.dist) ||
      !Array.isArray(snap.isTame) ||
      snap.points.length !== kang.n ||
      snap.dist.length !== kang.n ||
      snap.isTame.length !== kang.n
    ) {
      throw new Error('Invalid snapshot herd size');
    }

    if (
  typeof snap.jumped !== 'string' ||
  !/^(0|[1-9]\d*)$/.test(snap.jumped)
) {
  throw new Error('Invalid snapshot jump counter');
}

const restoredJumps = BigInt(snap.jumped);

if (restoredJumps > BigInt(Number.MAX_SAFE_INTEGER)) {
  throw new Error('Snapshot jump counter exceeds safe integer limit');
}

if (restoredJumps % BigInt(kang.n) !== 0n) {
  throw new Error('Snapshot jump counter is inconsistent with herd size');
}

const rounds = restoredJumps / BigInt(kang.n);

const minJump = cfg.jumps.sizes.reduce(
  (min, value) => value < min ? value : min
);

const maxJump = cfg.jumps.sizes.reduce(
  (max, value) => value > max ? value : max
);

const minDistance = rounds * minJump;
const maxDistance = rounds * maxJump;

    for (let i = 0; i < kang.n; i++) {
      const p = snap.points[i];

      if (
        !p ||
        !Array.isArray(p.x) ||
        !Array.isArray(p.y) ||
        p.x.length !== 8 ||
        p.y.length !== 8 ||
        typeof p.inf !== 'boolean'
      ) {
        throw new Error(`Invalid snapshot point ${i}`);
      }

      for (const limb of [...p.x, ...p.y]) {
        if (
          !Number.isInteger(limb) ||
          limb < 0 ||
          limb > 0xFFFFFFFF
        ) {
          throw new Error(`Invalid coordinate limb ${i}`);
        }
      }

            if (!isValidSnapshotPoint(p)) {
        throw new Error(`Invalid curve point ${i}`);
      }

      if (typeof snap.isTame[i] !== 'boolean' ||
          snap.isTame[i] !== kang.isTame[i]) {
        throw new Error(`Invalid kangaroo type ${i}`);
      }

   if (
  typeof snap.dist[i] !== 'string' ||
  !/^(0|[1-9]\d*)$/.test(snap.dist[i])
) {
  throw new Error(`Invalid distance ${i}`);
}

const distance = BigInt(snap.dist[i]);

if (distance < minDistance || distance > maxDistance) {
  throw new Error(`Snapshot distance out of bounds at index ${i}`);
}

      kang.points[i] = {
        x: Uint32Array.from(p.x),
        y: Uint32Array.from(p.y),
        inf: p.inf
      };

kang.dist[i] = distance;

}

kang.jumped = restoredJumps;
    return kang;
  }


  /** Start offset of kangaroo i in this herd, as the server also computes it. */
  startOffset(i) {
    const g = BigInt(this.cfg.herdId) * BigInt(this.n) + BigInt(i);
    const base = g * this.cfg.spacing;
    return this.isTame[i] ? (this.cfg.W / 2n) + base : base;
  }

  isDistinguished(x) {
    const bits = this.cfg.dpBits;
    const full = bits >>> 5, rem = bits & 31;
    for (let i = 0; i < full; i++) if (x[i] !== 0) return false;
    if (rem && (x[full] & ((1 << rem) - 1)) !== 0) return false;
    return true;
  }

  /**
   * Advance the whole herd by `rounds` jumps, using one batched inversion per round.
   * Returns any distinguished points encountered.
   */

step(rounds) {
  const { jumps } = this.cfg;
  const found = [];
  const dxs = this._dxs;
  const invs = this._invs;
  const idx = this._jumpIndices;

  for (let r = 0; r < rounds; r++) {
    for (let i = 0; i < this.n; i++) {
      const first = this.points[i].x[1] & (JUMP_COUNT - 1);
      const d = dxs[i];
      let selected = false;

      for (let offset = 0; offset < JUMP_COUNT; offset++) {
        const j = (first + offset) & (JUMP_COUNT - 1);

        subInto(d, jumps.points[j].x, this.points[i].x);

        if (!isZero(d)) {
          idx[i] = j;
          selected = true;
          break;
        }
      }

      if (!selected) {
        throw new Error(`No valid jump denominator for kangaroo ${i}`);
      }
    }

    EC.batchInverse(invs, dxs, this.n);

    for (let i = 0; i < this.n; i++) {
      const j = idx[i];
      const jp = jumps.points[j];

      EC.paddWithInv(this.points[i], this.points[i], jp, invs[i]);

      this.dist[i] += jumps.sizes[j];
      this.jumped++;

      if (this.isDistinguished(this.points[i].x)) {
        found.push({
          x: toHex(this.points[i].x),
          yParity: this.points[i].y[0] & 1,
          herdId: this.cfg.herdId,
          index: i,
          tame: this.isTame[i],
          dist: this.dist[i],
        });
      }
    }
  }

  return found;
}
}

function subInto(r, a, b) {
  let borrow = 0;
  for (let i = 0; i < 8; i++) {
    const d = (a[i] >>> 0) - (b[i] >>> 0) - borrow;
    r[i] = d >>> 0;
    borrow = d < 0 ? 1 : 0;
  }
  if (borrow) {
    // add p back
    const P = [0xFFFFFC2F, 0xFFFFFFFE, 0xFFFFFFFF, 0xFFFFFFFF, 0xFFFFFFFF, 0xFFFFFFFF, 0xFFFFFFFF, 0xFFFFFFFF];
    let c = 0;
    for (let i = 0; i < 8; i++) {
      const s = (r[i] >>> 0) + P[i] + c;
      r[i] = s >>> 0;
      c = s >= 4294967296 ? 1 : 0;
    }
  }
  return r;
}

function isZero(a) { let z = 0; for (let i = 0; i < 8; i++) z |= a[i]; return z === 0; }

/**
 * Given a tame record and a wild record that landed on the same x, recover the key.
 *
 * absolute tame position = tameStart + tameDist
 * absolute wild position = k' + wildStart + wildDist
 * Equal positions give k' = tameStart + tameDist - wildStart - wildDist.
 *
 * If the two points share x but have opposite y, one is the negation of the other and
 * the sign flips. We simply return every candidate and let the caller verify against Q,
 * which is one scalar multiply and removes any need to reason about sign at collision time.
 */


function snapshotConfigId(cfg) {
  const limbs = a =>
    Array.from(a, v => (v >>> 0).toString(16).padStart(8, '0')).join('');

  const data = {
    A: cfg.A.toString(),
    W: cfg.W.toString(),
    dpBits: cfg.dpBits,
    herdSize: cfg.herdSize,
    herdId: cfg.herdId,
    spacing: cfg.spacing.toString(),
    Q: [limbs(cfg.Q.x), limbs(cfg.Q.y)],
    jumps: cfg.jumps.sizes.map((s, i) => ({
      size: s.toString(),
      x: limbs(cfg.jumps.points[i].x),
      y: limbs(cfg.jumps.points[i].y)
    }))
  };

  return JSON.stringify(data);
}


export function collisionCandidates(tameRec, wildRec, cfg, startOf) {
  const tPos = startOf(tameRec) + tameRec.dist;
  const wPos = startOf(wildRec) + wildRec.dist;
  const N = EC.N;
  const out = [];
  const norm = (v) => { let x = v % N; if (x < 0n) x += N; return x; };
  out.push(norm(tPos - wPos));      // same y
  out.push(norm(-tPos - wPos));     // opposite y
  return out.map((kp) => cfg.A + kp).filter((k) => k >= cfg.A && k < cfg.A + cfg.W);
}

/** Verify a candidate private key against the target point. */
export function verifyKey(k, Q) {
  const p = EC.pmul(EC.pnew(), k);
  return EC.pequal(p, Q);
}
