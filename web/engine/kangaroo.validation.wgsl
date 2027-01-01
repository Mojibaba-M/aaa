// puzzle140.com - secp256k1 kangaroo jump kernel (WebGPU / WGSL)
//
// !! READ THIS BEFORE TRUSTING IT - IT IS NOT WIRED UP AND HAS NEVER RUN !!
//
// This shader is a line-for-line transliteration of engine/field.js and engine/ec.js,
// both of which pass a randomised differential test against BigInt ground truth
// (50,445 checks) and solve real discrete logs end to end. The ALGORITHM is verified.
// The SHADER ITSELF has never executed - it was written in an environment with no GPU,
// and no WGSL validator was available either, so it may not even compile.
//
// THERE IS NO DRIVER. An earlier version of this comment claimed engine/gpu.js runs a
// known-answer self-test on the user's adapter. That file does not exist. Nothing loads
// this shader; app.js runs the CPU engine unconditionally. Before this can be used
// someone must write that driver, and it MUST gate on a known-answer self-test - a GPU
// that computes silently wrong points does not just waste electricity, it poisons the
// shared DP table for everyone.
//
// What a driver must get right, none of which is verified here:
//   * `dist` is BigInt in JS and array<u32,6> here; a packer/unpacker must exist
//   * the DP record below carries no tame flag - derive it as (k % 2 == 0), matching
//     kangaroo.js `const tame = (i % 2) === 0`
//   * dpCount is incremented unconditionally, so it can exceed maxDps; clamp on readback
//   * bindings 0/1 are separate arrays (Point stride 64, Dist stride 24), not interleaved
//   * several functions index array VALUES with a runtime index, which Tint/Naga usually
//     accept but is the most likely reason this fails to compile on a given adapter
//
// LAYOUT
// One invocation owns BATCH kangaroos. Each jump is an affine point addition against a
// precomputed jump point, which needs one modular inverse - by far the most expensive
// operation here. Montgomery's trick amortises a single inverse across all BATCH of them
// (one Fermat exponentiation plus three multiplies each), so the inverse stops mattering.

const LIMBS: u32 = 8u;
const BATCH: u32 = 16u;          // kangaroos per invocation
const JUMP_COUNT: u32 = 32u;

// p = 2^256 - 2^32 - 977
const P0: u32 = 0xFFFFFC2Fu;
const P1: u32 = 0xFFFFFFFEu;

struct Fe { l: array<u32, 8> };

struct Point { x: Fe, y: Fe };

// Distances need 192 bits, not 128. Each kangaroo sweeps roughly the whole interval by
// design, so dist approaches W = 2^139; a 128-bit field wraps after ~2^43 jumps and the
// wrapped value decodes to a wrong key that looks perfectly plausible.
struct Dist { l: array<u32, 6> };

struct Params {
  dpBits:     u32,
  rounds:     u32,
  kangaroos:  u32,
  maxDps:     u32,
};

@group(0) @binding(0) var<storage, read_write> points:   array<Point>;
@group(0) @binding(1) var<storage, read_write> dist:     array<Dist>;        // 192-bit distance
@group(0) @binding(2) var<storage, read>       jumpPts:  array<Point>;
@group(0) @binding(3) var<storage, read>       jumpSz:   array<Dist>;
@group(0) @binding(4) var<storage, read_write> dpOut:    array<u32>;        // packed DP records
@group(0) @binding(5) var<storage, read_write> dpCount:  atomic<u32>;
@group(0) @binding(6) var<uniform>             params:   Params;

// ---------------------------------------------------------------- 32x32 -> 64

struct U64 { lo: u32, hi: u32 };

fn mul32(a: u32, b: u32) -> U64 {
  let al = a & 0xffffu; let ah = a >> 16u;
  let bl = b & 0xffffu; let bh = b >> 16u;
  let ll = al * bl;
  let lh = al * bh;
  let hl = ah * bl;
  let hh = ah * bh;

  // low = ll + (lh<<16) + (hl<<16), carrying out of 32 bits
  var lo = ll;
  var carry: u32 = 0u;
  let t1 = lo + (lh << 16u);
  if (t1 < lo) { carry = carry + 1u; }
  lo = t1;
  let t2 = lo + (hl << 16u);
  if (t2 < lo) { carry = carry + 1u; }
  lo = t2;

  let hi = hh + (lh >> 16u) + (hl >> 16u) + carry;
  return U64(lo, hi);
}

// ---------------------------------------------------------------- 256-bit core

fn addc(a: u32, b: u32, cin: u32) -> U64 {
  let s1 = a + b;
  var c: u32 = 0u;
  if (s1 < a) { c = 1u; }
  let s2 = s1 + cin;
  if (s2 < s1) { c = c + 1u; }
  return U64(s2, c);
}

fn subb(a: u32, b: u32, bin: u32) -> U64 {
  let d1 = a - b;
  var bo: u32 = 0u;
  if (a < b) { bo = 1u; }
  let d2 = d1 - bin;
  if (d1 < bin) { bo = bo + 1u; }
  return U64(d2, bo);
}

fn geP(a: Fe) -> bool {
  // compare against p, most significant limb first
  for (var i: i32 = 7; i >= 0; i = i - 1) {
    let ai = a.l[u32(i)];
    var pi: u32 = 0xFFFFFFFFu;
    if (i == 0) { pi = P0; } else if (i == 1) { pi = P1; }
    if (ai < pi) { return false; }
    if (ai > pi) { return true; }
  }
  return true;
}

fn subP(a: Fe) -> Fe {
  var r: Fe;
  var borrow: u32 = 0u;
  for (var i: u32 = 0u; i < LIMBS; i = i + 1u) {
    var pi: u32 = 0xFFFFFFFFu;
    if (i == 0u) { pi = P0; } else if (i == 1u) { pi = P1; }
    let d = subb(a.l[i], pi, borrow);
    r.l[i] = d.lo; borrow = d.hi;
  }
  return r;
}

fn addP(a: Fe) -> Fe {
  var r: Fe;
  var carry: u32 = 0u;
  for (var i: u32 = 0u; i < LIMBS; i = i + 1u) {
    var pi: u32 = 0xFFFFFFFFu;
    if (i == 0u) { pi = P0; } else if (i == 1u) { pi = P1; }
    let s = addc(a.l[i], pi, carry);
    r.l[i] = s.lo; carry = s.hi;
  }
  return r;
}

fn fadd(a: Fe, b: Fe) -> Fe {
  var r: Fe;
  var carry: u32 = 0u;
  for (var i: u32 = 0u; i < LIMBS; i = i + 1u) {
    let s = addc(a.l[i], b.l[i], carry);
    r.l[i] = s.lo; carry = s.hi;
  }
  if (carry != 0u || geP(r)) { r = subP(r); }
  return r;
}

fn fsub(a: Fe, b: Fe) -> Fe {
  var r: Fe;
  var borrow: u32 = 0u;
  for (var i: u32 = 0u; i < LIMBS; i = i + 1u) {
    let d = subb(a.l[i], b.l[i], borrow);
    r.l[i] = d.lo; borrow = d.hi;
  }
  if (borrow != 0u) { r = addP(r); }
  return r;
}

// Fold everything at or above limb 8 of `w` back down, using 2^256 = 2^32 + 977 (mod p),
// i.e. H*c = (H << 32) + H*977. Mirrors foldHigh() in field.js.
fn foldOnce(w: ptr<function, array<u32, 17>>) {
  var H: array<u32, 9>;
  var any: bool = false;
  for (var i: u32 = 0u; i < 9u; i = i + 1u) {
    H[i] = (*w)[8u + i];
    if (H[i] != 0u) { any = true; }
    (*w)[8u + i] = 0u;
  }
  if (!any) { return; }

  // w += H * 977
  var carry: u32 = 0u;
  for (var i: u32 = 0u; i < 9u; i = i + 1u) {
    let m = mul32(H[i], 977u);
    let s1 = addc((*w)[i], m.lo, carry);
    (*w)[i] = s1.lo;
    carry = s1.hi + m.hi;
  }
  for (var k: u32 = 9u; k < 17u; k = k + 1u) {
    if (carry == 0u) { break; }
    let s = addc((*w)[k], carry, 0u);
    (*w)[k] = s.lo; carry = s.hi;
  }

  // w += H << 32   (one limb up)
  carry = 0u;
  for (var i: u32 = 0u; i < 9u; i = i + 1u) {
    let s = addc((*w)[i + 1u], H[i], carry);
    (*w)[i + 1u] = s.lo; carry = s.hi;
  }
  for (var k: u32 = 10u; k < 17u; k = k + 1u) {
    if (carry == 0u) { break; }
    let s = addc((*w)[k], carry, 0u);
    (*w)[k] = s.lo; carry = s.hi;
  }
}

fn fmul(a: Fe, b: Fe) -> Fe {
  var w: array<u32, 17>;
  for (var i: u32 = 0u; i < 17u; i = i + 1u) { w[i] = 0u; }

  for (var i: u32 = 0u; i < LIMBS; i = i + 1u) {
    let ai = a.l[i];
    if (ai == 0u) { continue; }
    var carry: u32 = 0u;
    for (var j: u32 = 0u; j < LIMBS; j = j + 1u) {
      let m = mul32(ai, b.l[j]);
      let s = addc(w[i + j], m.lo, carry);
      w[i + j] = s.lo;
      carry = s.hi + m.hi;
    }
    var k = i + LIMBS;
    loop {
      if (carry == 0u || k >= 17u) { break; }
      let s = addc(w[k], carry, 0u);
      w[k] = s.lo; carry = s.hi;
      k = k + 1u;
    }
  }

  // four folds is provably enough: 512 -> 289 -> 257 -> 256+e -> 256
  foldOnce(&w); foldOnce(&w); foldOnce(&w); foldOnce(&w);

  var r: Fe;
  for (var i: u32 = 0u; i < LIMBS; i = i + 1u) { r.l[i] = w[i]; }
  if (geP(r)) { r = subP(r); }
  if (geP(r)) { r = subP(r); }
  return r;
}

fn fsqr(a: Fe) -> Fe { return fmul(a, a); }

// a^(p-2) mod p.  p-2 = ...FFFFFFFE FFFFFC2D
fn finv(a: Fe) -> Fe {
  var result: Fe;
  for (var i: u32 = 0u; i < LIMBS; i = i + 1u) { result.l[i] = 0u; }
  result.l[0] = 1u;
  var base = a;

  for (var i: u32 = 0u; i < 256u; i = i + 1u) {
    var ei: u32;
    if (i < 32u) { ei = 0xFFFFFC2Du; }
    else if (i < 64u) { ei = 0xFFFFFFFEu; }
    else { ei = 0xFFFFFFFFu; }
    let bit = (ei >> (i & 31u)) & 1u;
    if (bit == 1u) { result = fmul(result, base); }
    base = fsqr(base);
  }
  return result;
}

// ---------------------------------------------------------------- 192-bit distance

fn add192(a: Dist, b: Dist) -> Dist {
  var r: Dist;
  var carry: u32 = 0u;
  for (var i: u32 = 0u; i < 6u; i = i + 1u) {
    let s = addc(a.l[i], b.l[i], carry);
    r.l[i] = s.lo; carry = s.hi;
  }
  // Sticky flag: host must reject any result with carry beyond bit 191.
  if (carry != 0u) { atomicOr(&dpCount, 0x80000000u); }
  return r;
}

fn isZeroFe(a: Fe) -> bool {
  var z: u32 = 0u;
  for (var i: u32 = 0u; i < LIMBS; i = i + 1u) { z = z | a.l[i]; }
  return z == 0u;
}

/** low `bits` bits of x are zero -> distinguished */
fn isDistinguished(x: Fe, bits: u32) -> bool {
  let full = bits >> 5u;
  let rem  = bits & 31u;
  for (var i: u32 = 0u; i < full; i = i + 1u) {
    if (x.l[i] != 0u) { return false; }
  }
  if (rem != 0u) {
    let mask = (1u << rem) - 1u;
    if ((x.l[full] & mask) != 0u) { return false; }
  }
  return true;
}

// ---------------------------------------------------------------- the jump kernel

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let base = gid.x * BATCH;
  if (base >= params.kangaroos) { return; }

  for (var round: u32 = 0u; round < params.rounds; round = round + 1u) {
    var dx: array<Fe, 16>;
    var idx: array<u32, 16>;

    // 1. pick each kangaroo's jump and form the denominator (jump.x - p.x)
    //    Bits 32..36 select the jump, deliberately clear of the low bits that decide
    //    the DP test, so distinguished points do not all take the same jump.
    for (var b: u32 = 0u; b < BATCH; b = b + 1u) {
      let k = base + b;
      if (k >= params.kangaroos) { break; }
      let first = (points[k].x.l[1] & (JUMP_COUNT - 1u));
      var j = first;
      var d = fsub(jumpPts[j].x, points[k].x);

      // Match the CPU engine exactly: scan the full cyclic jump table until a
      // non-zero denominator is found. Usually the first candidate is valid;
      // the full scan keeps this defensive edge case identical on CPU and GPU.
      if (isZeroFe(d)) {
        for (var offset = 1u; offset < JUMP_COUNT; offset = offset + 1u) {
          let candidate = (first + offset) & (JUMP_COUNT - 1u);
          let candidateDx = fsub(jumpPts[candidate].x, points[k].x);
          if (!isZeroFe(candidateDx)) {
            j = candidate;
            d = candidateDx;
            break;
          }
        }
      }
      idx[b] = j;
      dx[b] = d;
    }

    // 2. Montgomery batch inversion: one finv for the whole batch.
    var prefix: array<Fe, 16>;
    var run: Fe;
    for (var i: u32 = 0u; i < LIMBS; i = i + 1u) { run.l[i] = 0u; }
    run.l[0] = 1u;
    for (var b: u32 = 0u; b < BATCH; b = b + 1u) {
      prefix[b] = run;
      if (!isZeroFe(dx[b])) { run = fmul(run, dx[b]); }
    }
    var acc = finv(run);
    var inv: array<Fe, 16>;
    for (var t: u32 = 0u; t < BATCH; t = t + 1u) {
      let b = BATCH - 1u - t;
      if (isZeroFe(dx[b])) { continue; }
      inv[b] = fmul(acc, prefix[b]);
      acc = fmul(acc, dx[b]);
    }

    // 3. the additions themselves
    for (var b: u32 = 0u; b < BATCH; b = b + 1u) {
      let k = base + b;
      if (k >= params.kangaroos) { break; }
      if (isZeroFe(dx[b])) { continue; }   // landed on the jump point; skip this round

      let j = idx[b];
      let px = points[k].x;
      let py = points[k].y;
      let qx = jumpPts[j].x;
      let qy = jumpPts[j].y;

      let lam = fmul(fsub(qy, py), inv[b]);
      let x3  = fsub(fsub(fsqr(lam), px), qx);
      let y3  = fsub(fmul(lam, fsub(px, x3)), py);

      points[k].x = x3;
      points[k].y = y3;
      dist[k] = add192(dist[k], jumpSz[j]);

      if (isDistinguished(x3, params.dpBits)) {
        let slot = atomicAdd(&dpCount, 1u);
        if (slot < params.maxDps) {
          // record: 8 words x, 6 words dist, 1 word kangaroo index, 1 word y parity
          let o = slot * 16u;
          for (var i: u32 = 0u; i < LIMBS; i = i + 1u) { dpOut[o + i] = x3.l[i]; }
          for (var i: u32 = 0u; i < 6u; i = i + 1u) { dpOut[o + 8u + i] = dist[k].l[i]; }
          dpOut[o + 14u] = k;
          dpOut[o + 15u] = y3.l[0] & 1u;
        }
      }
    }
  }
}
