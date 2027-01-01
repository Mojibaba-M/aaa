// Puzzle140 WebGPU validation V13 cooperative segmented batch inversion B16.
// 4 kangaroos per lane, 64 lanes per workgroup.
//
// This is an isolated validation copy, NOT the production shader loaded by app.js.
// It preserves the R5 arithmetic kernel and uses the full cyclic jump-table scan when
// a candidate denominator is zero, matching the CPU Kangaroo.step() fallback.
// V9 established basic 32-kangaroo parity. V7's separate test page checks production
// puzzle constants, a full 1024-kangaroo herd, 192-bit distance carry, and the fallback.
//
// Do not deploy or connect this file to the shared DP pipeline until the V9 report has
// passed on the target adapter and a later sustained benchmark/lifecycle test is complete.
// No API, browser storage, or production worker is accessed by the validation page.

const LIMBS: u32 = 8u;
const COOP_BATCH: u32 = 16u;  // 16-lane segment; 4 independent leader(s) per workgroup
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
  baseIndex:  u32,
  endIndex:   u32,
  _pad0:      u32,
  _pad1:      u32,
};

@group(0) @binding(0) var<storage, read_write> points:   array<Point>;
@group(0) @binding(1) var<storage, read_write> dist:     array<Dist>;        // 192-bit distance
@group(0) @binding(2) var<storage, read>       jumpPts:  array<Point>;
@group(0) @binding(3) var<storage, read>       jumpSz:   array<Dist>;
@group(0) @binding(4) var<storage, read_write> dpOut:    array<u32>;        // packed DP records
@group(0) @binding(5) var<storage, read_write> dpCount:  atomic<u32>;
@group(0) @binding(6) var<uniform>             params:   Params;
@group(0) @binding(7) var<storage, read_write> workerStatus: atomic<u32>;

// Workgroup-cooperative Montgomery batch inversion.
// A 64-lane workgroup is divided into COOP_BATCH-sized independent segments.
// Each segment leader performs one field inversion for that segment; leaders
// operate concurrently. This sweeps the tradeoff between inversion count and
// serial prefix/suffix work without a single 64-element straggler.
var<workgroup> wgDenominators: array<Fe, 64>;
var<workgroup> wgPrefixes: array<Fe, 64>;
var<workgroup> wgInverses: array<Fe, 64>;
var<workgroup> wgJumpIndex: array<u32, 64>;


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
  // Reserve dpCount's high bit as a sticky arithmetic-overflow flag.
  // The host MUST reject the entire GPU result if this bit is set.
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
fn main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) localId: vec3<u32>,
  @builtin(workgroup_id) workgroupId: vec3<u32>
) {
  let lane = localId.x;
  let k = workgroupId.x * 64u + lane + params.baseIndex;
  let laneEnabled = k < params.endIndex && k < params.kangaroos;

  for (var round: u32 = 0u; round < params.rounds; round = round + 1u) {
    var selectedIndex = 0xffffffffu;
    var denominator: Fe;
    for (var limb: u32 = 0u; limb < LIMBS; limb = limb + 1u) {
      denominator.l[limb] = 0u;
    }
    denominator.l[0] = 1u;

    if (laneEnabled) {
      let first = points[k].x.l[1] & (JUMP_COUNT - 1u);
      for (var offset: u32 = 0u; offset < JUMP_COUNT; offset = offset + 1u) {
        let candidate = (first + offset) & (JUMP_COUNT - 1u);
        let candidateDx = fsub(jumpPts[candidate].x, points[k].x);
        if (!isZeroFe(candidateDx)) {
          selectedIndex = candidate;
          denominator = candidateDx;
          break;
        }
      }
    }

    if (laneEnabled && selectedIndex == 0xffffffffu) { atomicOr(&workerStatus, 1u); }
    // Inactive/invalid lanes contribute multiplicative identity.
    wgDenominators[lane] = denominator;
    wgJumpIndex[lane] = selectedIndex;
    workgroupBarrier();

    // Each COOP_BATCH-sized segment has its own leader. Leaders work in parallel,
    // and each performs one Montgomery inversion for its disjoint segment.
    if ((lane % COOP_BATCH) == 0u) {
      let segmentStart = lane;
      let segmentEnd = segmentStart + COOP_BATCH;
      var run: Fe;
      for (var limb: u32 = 0u; limb < LIMBS; limb = limb + 1u) { run.l[limb] = 0u; }
      run.l[0] = 1u;
      var hasValid = false;

      for (var i: u32 = segmentStart; i < segmentEnd; i = i + 1u) {
        wgPrefixes[i] = run;
        if (wgJumpIndex[i] != 0xffffffffu) {
          run = fmul(run, wgDenominators[i]);
          hasValid = true;
        }
      }

      if (hasValid) {
        var acc = finv(run);
        for (var step: u32 = 0u; step < COOP_BATCH; step = step + 1u) {
          let i = segmentEnd - 1u - step;
          if (wgJumpIndex[i] != 0xffffffffu) {
            wgInverses[i] = fmul(acc, wgPrefixes[i]);
            acc = fmul(acc, wgDenominators[i]);
          } else {
            for (var limb: u32 = 0u; limb < LIMBS; limb = limb + 1u) {
              wgInverses[i].l[limb] = 0u;
            }
          }
        }
      } else {
        for (var i: u32 = segmentStart; i < segmentEnd; i = i + 1u) {
          for (var limb: u32 = 0u; limb < LIMBS; limb = limb + 1u) {
            wgInverses[i].l[limb] = 0u;
          }
        }
      }
    }
    workgroupBarrier();

    if (laneEnabled && wgJumpIndex[lane] != 0xffffffffu) {
      let j = wgJumpIndex[lane];
      let px = points[k].x;
      let py = points[k].y;
      let qx = jumpPts[j].x;
      let qy = jumpPts[j].y;
      let lam = fmul(fsub(qy, py), wgInverses[lane]);
      let x3 = fsub(fsub(fsqr(lam), px), qx);
      let y3 = fsub(fmul(lam, fsub(px, x3)), py);

      points[k].x = x3;
      points[k].y = y3;
      dist[k] = add192(dist[k], jumpSz[j]);

      if (isDistinguished(x3, params.dpBits)) {
        let slot = atomicAdd(&dpCount, 1u);
        if (slot < params.maxDps) {
          let o = slot * 16u;
          for (var i: u32 = 0u; i < LIMBS; i = i + 1u) { dpOut[o + i] = x3.l[i]; }
          for (var i: u32 = 0u; i < 6u; i = i + 1u) { dpOut[o + 8u + i] = dist[k].l[i]; }
          dpOut[o + 14u] = k;
          dpOut[o + 15u] = y3.l[0] & 1u;
        }
      }
    }
    workgroupBarrier();
  }
}
