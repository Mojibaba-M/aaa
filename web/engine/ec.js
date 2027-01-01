// secp256k1 group operations in affine coordinates, built on engine/field.js.
//
// Affine (not Jacobian) is the right choice for kangaroo on a GPU: every jump is a
// point addition with a *fixed* precomputed operand, and Montgomery's batch-inversion
// trick amortises the one modular inverse across the whole herd. At a herd size of
// 2^14 the inverse costs well under 1% of a jump.

import {
  fnew, fset, fadd, fsub, fmul, fsqr, finv, fcmp, fzero,
  fromBigInt, toBigInt, toHex, fromHex, P as FP,
} from './field.js';

// Group order
export const N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;

export const Gx = fromHex('79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798');
export const Gy = fromHex('483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8');

/** A point is {x: Uint32Array(8), y: Uint32Array(8), inf: bool}. */
export function pnew() { return { x: fnew(), y: fnew(), inf: true }; }
export function pset(d, s) { fset(d.x, s.x); fset(d.y, s.y); d.inf = s.inf; return d; }
export function pgen() { return { x: Uint32Array.from(Gx), y: Uint32Array.from(Gy), inf: false }; }

export function pequal(a, b) {
  if (a.inf || b.inf) return a.inf === b.inf;
  return fcmp(a.x, b.x) === 0 && fcmp(a.y, b.y) === 0;
}

export function pneg(r, a) {
  fset(r.x, a.x);
  if (fzero(a.y)) fset(r.y, a.y); else fsub(r.y, FP, a.y);
  r.inf = a.inf;
  return r;
}

const _t1 = fnew(), _t2 = fnew(), _lam = fnew(), _x3 = fnew();

/** r = a + b, using a caller-supplied inverse of (b.x - a.x). Core of the jump loop. */
export function paddWithInv(r, a, b, invDx) {
  // lambda = (b.y - a.y) * invDx
  fsub(_t1, b.y, a.y);
  fmul(_lam, _t1, invDx);
  // x3 = lambda^2 - a.x - b.x
  fsqr(_t2, _lam);
  fsub(_t1, _t2, a.x);
  fsub(_x3, _t1, b.x);
  // y3 = lambda*(a.x - x3) - a.y
  fsub(_t1, a.x, _x3);
  fmul(_t2, _lam, _t1);
  fsub(r.y, _t2, a.y);
  fset(r.x, _x3);
  r.inf = false;
  return r;
}

export function pdouble(r, a) {
  if (a.inf || fzero(a.y)) { r.inf = true; return r; }
  // lambda = 3x^2 / 2y
  fsqr(_t1, a.x);
  fset(_t2, _t1); fadd(_t2, _t2, _t1); fadd(_t2, _t2, _t1);  // 3x^2
  const d = fnew(); fadd(d, a.y, a.y);                        // 2y
  const di = fnew(); finv(di, d);
  fmul(_lam, _t2, di);
  fsqr(_t1, _lam);
  fsub(_t2, _t1, a.x);
  fsub(_x3, _t2, a.x);
  fsub(_t1, a.x, _x3);
  fmul(_t2, _lam, _t1);
  fsub(r.y, _t2, a.y);
  fset(r.x, _x3);
  r.inf = false;
  return r;
}

/** General addition. Slow (one inverse); used for setup, never in the jump loop. */
export function padd(r, a, b) {
  if (a.inf) return pset(r, b);
  if (b.inf) return pset(r, a);
  if (fcmp(a.x, b.x) === 0) {
    const sum = fnew(); fadd(sum, a.y, b.y);
    if (fzero(sum)) { r.inf = true; return r; }
    return pdouble(r, a);
  }
  const dx = fnew(); fsub(dx, b.x, a.x);
  const inv = fnew(); finv(inv, dx);
  return paddWithInv(r, a, b, inv);
}

/** r = k*G, or k*base if given. Double-and-add; setup only. */
export function pmul(r, k, base) {
  const acc = pnew();
  const cur = base ? pset(pnew(), base) : pgen();
  const tmp = pnew();
  let v = BigInt(k) % N;
  if (v < 0n) v += N;
  while (v > 0n) {
    if (v & 1n) { padd(tmp, acc, cur); pset(acc, tmp); }
    padd(tmp, cur, cur); pset(cur, tmp);
    v >>= 1n;
  }
  return pset(r, acc);
}

/**
 * Montgomery batch inversion: given d[0..n-1], produce inv[i] = d[i]^-1, using
 * ONE modular inverse plus 3n multiplies. Any zero input is left as zero.
 */

/**
 * Montgomery batch inversion.
 * One modular inverse plus 3n multiplies.
 * Zero inputs remain zero.
 *
 * Uses one contiguous prefix buffer instead of allocating
 * one Uint32Array per element.
 */
let BATCH_PREFIX = new Uint32Array(0);
const BATCH_RUN = fnew();
const BATCH_ACC = fnew();
const BATCH_TMP = fnew();
const BATCH_PREFIX_POINT = fnew();

export function batchInverse(inv, d, n) {
  const required = n * 8;
  if (BATCH_PREFIX.length < required) {
    BATCH_PREFIX = new Uint32Array(required);
  }

  const prefix = BATCH_PREFIX;
  const run = BATCH_RUN;
  const acc = BATCH_ACC;
  const tmp = BATCH_TMP;
  const prefixPoint = BATCH_PREFIX_POINT;

  run.fill(0);
  run[0] = 1;

  // Forward pass: store cumulative products.
  for (let i = 0; i < n; i++) {
    prefix.set(run, i * 8);

    if (!fzero(d[i])) {
      fmul(tmp, run, d[i]);
      fset(run, tmp);
    }
  }

  // Invert the total product once.
  finv(acc, run);

  // Backward pass: recover individual inverses.
  for (let i = n - 1; i >= 0; i--) {
    if (fzero(d[i])) {
      inv[i].fill(0);
      continue;
    }

    // Read this element's prefix without allocating a subarray.
    const offset = i * 8;
    for (let j = 0; j < 8; j++) {
      prefixPoint[j] = prefix[offset + j];
    }

    fmul(inv[i], acc, prefixPoint);

    fmul(tmp, acc, d[i]);
    fset(acc, tmp);
  }

  return inv;
}


// ------------------------------------------------------------------ encoding

export function pointToBigInts(p) { return { x: toBigInt(p.x), y: toBigInt(p.y) }; }

export function compressed(p) {
  const prefix = (p.y[0] & 1) ? '03' : '02';
  return prefix + toHex(p.x);
}

export function fromCompressed(hex) {
  const h = hex.replace(/^0x/, '');
  const odd = h.slice(0, 2) === '03';
  const x = fromHex(h.slice(2));
  // y^2 = x^3 + 7
  const x3 = fnew(); fsqr(x3, x); const t = fnew(); fmul(t, x3, x);
  const seven = fnew(); seven[0] = 7;
  const rhs = fnew(); fadd(rhs, t, seven);
  // y = rhs^((p+1)/4)
  const y = fnew(); sqrtMod(y, rhs);
  if (((y[0] & 1) === 1) !== odd) { const ny = fnew(); fsub(ny, FP, y); fset(y, ny); }
  // verify
  const chk = fnew(); fsqr(chk, y);
  if (fcmp(chk, rhs) !== 0) throw new Error('point not on curve: ' + hex);
  return { x, y, inf: false };
}

/** y = a^((p+1)/4) mod p. Valid because p = 3 mod 4. */
function sqrtMod(r, a) {
  // (p+1)/4
  const e = fromHex('3FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFBFFFFF0C');
  const result = fnew(); result[0] = 1;
  const base = fnew(); fset(base, a);
  const tmp = fnew();
  for (let i = 0; i < 256; i++) {
    const bit = (e[i >>> 5] >>> (i & 31)) & 1;
    if (bit) { fmul(tmp, result, base); fset(result, tmp); }
    fsqr(tmp, base); fset(base, tmp);
  }
  return fset(r, result);
}

export { toBigInt, fromBigInt, toHex, fromHex };
