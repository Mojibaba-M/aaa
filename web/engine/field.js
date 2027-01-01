
// secp256k1 field arithmetic over F_p, p = 2^256 - 2^32 - 977
//
// Representation: Uint32Array(8), LITTLE-endian limbs.
// l[0] is least significant.
//
// Multiplication uses 16-bit halves to calculate exact 32x32 -> 64 products.

export const LIMBS = 8;

// p = 2^256 - 2^32 - 977
export const P = new Uint32Array([
  0xFFFFFC2F, 0xFFFFFFFE, 0xFFFFFFFF, 0xFFFFFFFF,
  0xFFFFFFFF, 0xFFFFFFFF, 0xFFFFFFFF, 0xFFFFFFFF,
]);

// 2^256 mod p = 2^32 + 977 = 0x1000003D1.
const C_LO = 0x000003D1;
const C_HI = 0x00000001;

// Reusable synchronous scratch buffers.
// Each JavaScript worker has its own module instance.
const MUL_SCRATCH = new Uint32Array(16);
const MUL32_SCRATCH = new Uint32Array(2);
const REDUCE_SCRATCH = new Uint32Array(17);
const FOLD_SCRATCH = new Uint32Array(9);

export function fnew() {
  return new Uint32Array(LIMBS);
}

export function fset(dst, src) {
  dst.set(src);
  return dst;
}

export function fzero(a) {
  let z = 0;
  for (let i = 0; i < LIMBS; i++) z |= a[i];
  return z === 0;
}

/**
 * Exact unsigned 32x32 -> 64 multiplication.
 * Writes low and high 32-bit halves into out[0] and out[1].
 * Does not allocate memory.
 */
function mul32(a, b, out) {
  const al = a & 0xffff;
  const ah = a >>> 16;
  const bl = b & 0xffff;
  const bh = b >>> 16;

  const ll = al * bl;
  const lh = al * bh;
  const hl = ah * bl;
  const hh = ah * bh;

  let t = ll + (lh & 0xffff) * 0x10000;
  t += (hl & 0xffff) * 0x10000;

  const lo = t >>> 0;
  const carry = Math.floor(t / 4294967296);
  const hi = (
    hh + (lh >>> 16) + (hl >>> 16) + carry
  ) >>> 0;

  out[0] = lo;
  out[1] = hi;
}

/** Compare a and b. Returns -1, 0 or 1. */
export function fcmp(a, b) {
  for (let i = LIMBS - 1; i >= 0; i--) {
    const x = a[i] >>> 0;
    const y = b[i] >>> 0;

    if (x < y) return -1;
    if (x > y) return 1;
  }

  return 0;
}

/** r = a + b over 256 bits. Returns carry out. */
function add256(r, a, b) {
  let carry = 0;

  for (let i = 0; i < LIMBS; i++) {
    const s = (a[i] >>> 0) + (b[i] >>> 0) + carry;

    r[i] = s >>> 0;
    carry = s >= 4294967296 ? 1 : 0;
  }

  return carry;
}

/** r = a - b over 256 bits. Returns borrow out. */
function sub256(r, a, b) {
  let borrow = 0;

  for (let i = 0; i < LIMBS; i++) {
    const d = (a[i] >>> 0) - (b[i] >>> 0) - borrow;

    r[i] = d >>> 0;
    borrow = d < 0 ? 1 : 0;
  }

  return borrow;
}

/** r = a + b mod p */
export function fadd(r, a, b) {
  const carry = add256(r, a, b);

  if (carry === 1 || fcmp(r, P) >= 0) {
    sub256(r, r, P);
  }

  return r;
}

/** r = a - b mod p */
export function fsub(r, a, b) {
  const borrow = sub256(r, a, b);

  if (borrow === 1) {
    add256(r, r, P);
  }

  return r;
}

/**
 * Fold everything at or above limb index nlow back into the low part.
 * Uses reusable scratch buffers.
 */
function foldHigh(w, nlow) {
  const n = w.length;
  let any = false;

  for (let i = nlow; i < n; i++) {
    if (w[i] !== 0) {
      any = true;
      break;
    }
  }

  if (!any) return false;

  const hLen = n - nlow;

  for (let i = 0; i < hLen; i++) {
    FOLD_SCRATCH[i] = w[nlow + i];
    w[nlow + i] = 0;
  }

  // w += H * 977
  let carry = 0;

  for (let i = 0; i < hLen; i++) {
    mul32(FOLD_SCRATCH[i], 977, MUL32_SCRATCH);

    const lo = MUL32_SCRATCH[0];
    const hi = MUL32_SCRATCH[1];

    const s = (w[i] >>> 0) + lo + carry;

    w[i] = s >>> 0;
    carry = Math.floor(s / 4294967296) + hi;
  }

  for (let k = hLen; carry !== 0 && k < n; k++) {
    const s = (w[k] >>> 0) + carry;

    w[k] = s >>> 0;
    carry = Math.floor(s / 4294967296);
  }

  // w += H << 32
  carry = 0;

  for (let i = 0; i < hLen && i + 1 < n; i++) {
    const s =
      (w[i + 1] >>> 0) +
      (FOLD_SCRATCH[i] >>> 0) +
      carry;

    w[i + 1] = s >>> 0;
    carry = Math.floor(s / 4294967296);
  }

  for (let k = hLen + 1; carry !== 0 && k < n; k++) {
    const s = (w[k] >>> 0) + carry;

    w[k] = s >>> 0;
    carry = Math.floor(s / 4294967296);
  }

  return true;
}

/**
 * Reduce a 512-bit value modulo p into r.
 * Uses a reusable reduction buffer.
 */
function reduce512(r, t) {
  const w = REDUCE_SCRATCH;

  for (let i = 0; i < 16; i++) {
    w[i] = t[i];
  }

  w[16] = 0;

  foldHigh(w, LIMBS);
  foldHigh(w, LIMBS);
  foldHigh(w, LIMBS);
  foldHigh(w, LIMBS);

  for (let i = 0; i < LIMBS; i++) {
    r[i] = w[i];
  }

  if (fcmp(r, P) >= 0) sub256(r, r, P);
  if (fcmp(r, P) >= 0) sub256(r, r, P);

  return r;
}

/** r = a * b mod p */
export function fmul(r, a, b) {
  const t = MUL_SCRATCH;
  const product = MUL32_SCRATCH;

  t.fill(0);

  for (let i = 0; i < LIMBS; i++) {
    let carry = 0;
    const ai = a[i] >>> 0;

    if (ai === 0) continue;

    for (let j = 0; j < LIMBS; j++) {
      mul32(ai, b[j], product);

      const lo = product[0];
      const hi = product[1];

      const s = (t[i + j] >>> 0) + lo + carry;

      t[i + j] = s >>> 0;
      carry = Math.floor(s / 4294967296) + hi;
    }

    let k = i + LIMBS;

    while (carry !== 0 && k < 16) {
      const s = (t[k] >>> 0) + carry;

      t[k] = s >>> 0;
      carry = Math.floor(s / 4294967296);
      k++;
    }
  }

  return reduce512(r, t);
}

/** r = a^2 mod p */
export function fsqr(r, a) {
  return fmul(r, a, a);
}

/** r = a^(-1) mod p, via Fermat: a^(p-2). */
export function finv(r, a) {
  const e = new Uint32Array([
    0xFFFFFC2D, 0xFFFFFFFE, 0xFFFFFFFF, 0xFFFFFFFF,
    0xFFFFFFFF, 0xFFFFFFFF, 0xFFFFFFFF, 0xFFFFFFFF,
  ]);

  const result = fnew();
  result[0] = 1;

  const base = fnew();
  fset(base, a);

  const tmp = fnew();

  for (let i = 0; i < 256; i++) {
    const bit = (e[i >>> 5] >>> (i & 31)) & 1;

    if (bit) {
      fmul(tmp, result, base);
      fset(result, tmp);
    }

    fsqr(tmp, base);
    fset(base, tmp);
  }

  fset(r, result);
  return r;
}

// ------------------------------------------------------------------
// Encoding and conversion helpers

export function fromHex(hex) {
  const h = hex.replace(/^0x/, '').padStart(64, '0');
  const r = fnew();

  for (let i = 0; i < LIMBS; i++) {
    const slice = h.slice(64 - 8 * (i + 1), 64 - 8 * i);
    r[i] = parseInt(slice, 16) >>> 0;
  }

  return r;
}

export function toHex(a) {
  let s = '';

  for (let i = LIMBS - 1; i >= 0; i--) {
    s += (a[i] >>> 0).toString(16).padStart(8, '0');
  }

  return s;
}

export function fromBigInt(n) {
  let v = BigInt(n);
  const r = fnew();

  for (let i = 0; i < LIMBS; i++) {
    r[i] = Number(v & 0xffffffffn) >>> 0;
    v >>= 32n;
  }

  return r;
}

export function toBigInt(a) {
  let v = 0n;

  for (let i = LIMBS - 1; i >= 0; i--) {
    v = (v << 32n) | BigInt(a[i] >>> 0);
  }

  return v;
}
