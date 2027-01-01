// Puzzle140 experimental GPU worker (V1 shader: kangaroo.gpu-worker-v1.wgsl).
//
// CONTRACT
// This worker follows the exact message protocol and data contracts of
// web/cpu-worker.js (r9):
//
//   inbound  : init {config, herdId, snapshot?}, resource-profile {profile},
//              start, snapshot, stop
//   outbound : ready {restored, jumps}, resource-profile {profile, batchJumps,
//              targetSliceMs, delayMs}, progress {jumps, rate, dps:[{x, tame,
//              index, dist}]}, snapshot {snapshot} | {error}, stopped {snapshot},
//              error {error}
//
// CPU/GPU equivalence contract (verified by tests, see REPORT-gpu-worker.md):
//   - The CPU Kangaroo instance remains the single source of truth. A GPU batch
//     packs kang.points/kang.dist into the shader storage buffers, dispatches,
//     unpacks the result back into the same Kangaroo, and adds exactly
//     rounds * herdSize to kang.jumped. A CPU kangaroo that runs the same
//     rounds must reach a byte-identical state.
//   - DP records decoded from dpOut: 16 u32 words per record,
//     [0..7] = x limbs (little-endian), [8..13] = 192-bit distance
//     (little-endian), [14] = kangaroo index, [15] = y parity (ignored here,
//     matching cpu-worker.js which also drops yParity). They are emitted as
//     {x, tame, index, dist:string} with x formatted by field toHex via ec.js,
//     exactly like cpu-worker.js.
//   - dpCount bit 31 is the sticky 192-bit distance overflow flag.
//     workerStatus bit 0 is the invalid-jump flag (no valid jump denominator).
//     dpCount > maxDps means the shader dropped DP records for capacity.
//   - ANY GPU batch failure (flag, capacity, device loss, validation error)
//     discards ALL GPU results of that batch, restores the exact pre-batch
//     snapshot, re-runs the same batch on CPU, and disables the GPU for the
//     rest of the session. Jumps are never double-counted because kang.jumped
//     is restored with the snapshot before the CPU re-run.
//
// TEST SEAMS (inert unless explicitly supplied by the caller; production app.js
// never sends these):
//   - init.config.testFixedBatchRounds (positive integer): pins the batch round
//     count so tests can replay exact CPU references.
//   - init.config.testFixedBatchCount (positive integer): automatically stops
//     after exactly this many completed batches; requires testFixedBatchRounds.
//   - init.shaderText (string): use this WGSL source instead of fetching
//     ./engine/kangaroo.gpu-worker-v1.wgsl, so tests can compile a fault-injected
//     copy without touching any shader file on disk.
//   - init.gpu === false: start CPU-only (also used to verify the no-WebGPU path).
//
// RESTRICTIONS HONORED: cpu-worker.js, app.js and the original V13/V1 shader
// files are not modified; GPU is not activated in production (app.js still
// spawns cpu-worker.js); no production API is contacted and no DP record is
// submitted remotely by this file.

import { RESOURCE_PROFILES, normalizeResourceProfile, nextBatchSize } from './engine/resource-policy.js';

import { Kangaroo, buildJumpTable } from './engine/kangaroo.js';
import * as EC from './engine/ec.js';
import {
  JUMP_SEED,
  PUZZLE,
  TARGET_PUBKEY,
  A,
  W,
  SPACING,
  MEAN_JUMP,
  HERD_SIZE,
  CONFIG_FINGERPRINT
} from './engine/params.js';

// ---------------------------------------------------------------- GPU constants
// Must mirror kangaroo.gpu-worker-v1.wgsl exactly.
const WORKGROUP_SIZE = 64;          // @workgroup_size(64)
const LIMBS = 8;                    // field limbs per coordinate
const DIST_LIMBS = 6;               // 192-bit distance limbs
const JUMP_COUNT = 32;              // jump table entries
const DP_WORDS = 16;                // u32 words per packed DP record
const DP_OVERFLOW_FLAG = 0x80000000;  // dpCount bit 31 (sticky overflow flag)
const INVALID_JUMP_FLAG = 1;          // workerStatus bit 0 (invalid jump flag)
const SHADER_PATH = './engine/kangaroo.gpu-worker-v1.wgsl';
// Keep each individual GPU dispatch within the 32-round size already validated
// on the target Intel adapter. Larger logical batches are chained as ordered
// queue submissions while state and DP counters remain GPU-resident.
const MAX_GPU_DISPATCH_ROUNDS = 32;

// DP output capacity: sized from the config so that with the production
// dpBits a capacity failure is impossible, while degenerate test configs
// (tiny dpBits) safely fall back to CPU instead of dropping records.
const MIN_MAX_DPS = 64;
const MAX_MAX_DPS = 65536;

const SHADER_WORKGROUP_STORAGE_BYTES = 6400; // 3 x 64 Fe + 64 u32

let kang = null;
let running = false;
let initialized = false;
let jumps = 0;
let gpuBatchCount = 0;
let cpuBatchCount = 0;

let startedAt = 0;
let lastReportAt = 0;
let lastReportJumps = 0;

let currentResourceProfile = 'balanced';
let batchJumps = RESOURCE_PROFILES.balanced.initialBatchJumps;

// Test seams: pinned batch size and optional finite batch count (see header).
let fixedTestRounds = null;
let fixedTestBatchLimit = null;
let fixedTestBatchesCompleted = 0;

// GPU session state.
let gpu = null; // null until init attempted; {enabled, reason, ...} afterwards

// Batch-in-flight bookkeeping so stop/snapshot remain safe mid-batch.
let inFlight = false;
let pendingSnapshotRequest = false;
let pendingStopRequest = false;

function postError(error) {
  running = false;
  pendingStopRequest = false;
  pendingSnapshotRequest = false;

  // A fatal worker error ends this session. Release an already-created GPU
  // device so failed snapshot restoration / Kangaroo construction / loop
  // errors cannot leave an enabled device allocated until Worker termination.
  const message = String(error?.message || error);
  if (gpu && gpu.enabled) {
    disableGpu(`Worker error: ${message}`);
  }

  self.postMessage({
    type: 'error',
    error: message
  });
}

function postMessageSafe(message) {
  self.postMessage(message);
}

// ---------------------------------------------------------------- config
// Identical validation and jump table verification to cpu-worker.js.

async function getJumpTable(cfg) {
  if (
    !cfg ||
    cfg.puzzle !== PUZZLE ||
    typeof cfg.targetPubkey !== 'string' ||
    cfg.targetPubkey.toLowerCase() !== TARGET_PUBKEY.toLowerCase() ||
    cfg.intervalStart !== A.toString() ||
    cfg.intervalWidth !== W.toString() ||
    cfg.spacing !== SPACING.toString() ||
    cfg.meanJump !== MEAN_JUMP.toString() ||
    cfg.herdSize !== HERD_SIZE ||
    cfg.fingerprint !== CONFIG_FINGERPRINT ||
    !Number.isInteger(cfg.dpBits) ||
    cfg.dpBits < 1 ||
    cfg.dpBits > 256
  ) {
    throw new Error(
      'GPU worker configuration does not match local puzzle parameters'
    );
  }

  const response = await fetch('./engine/jumptable.json');

  if (!response.ok) {
    throw new Error(
      `Jump table HTTP error: ${response.status}`
    );
  }

  const table = await response.json();

  if (
    !table ||
    table.fingerprint !== cfg.fingerprint ||
    table.meanJump !== cfg.meanJump ||
    !Array.isArray(table.sizes) ||
    !Array.isArray(table.points) ||
    table.sizes.length !== 32 ||
    table.points.length !== 32
  ) {
    throw new Error('Invalid jump table structure or fingerprint');
  }

  const expected = await buildJumpTable(
    JUMP_SEED,
    BigInt(cfg.meanJump)
  );

  const sizes = [];
  const points = [];

  for (let i = 0; i < 32; i++) {
    if (
      typeof table.sizes[i] !== 'string' ||
      !/^[1-9]\d*$/.test(table.sizes[i])
    ) {
      throw new Error(
        `Invalid jump size at index ${i}`
      );
    }

    const size = BigInt(table.sizes[i]);

    if (size !== expected.sizes[i]) {
      throw new Error(
        `Jump size verification failed at index ${i}`
      );
    }

    if (
      typeof table.points[i] !== 'string' ||
      !/^[0-9a-f]{66}$/i.test(table.points[i])
    ) {
      throw new Error(
        `Invalid jump point encoding at index ${i}`
      );
    }

    const point = EC.fromCompressed(table.points[i]);

    if (!EC.pequal(point, expected.points[i])) {
      throw new Error(
        `Jump point verification failed at index ${i}`
      );
    }

    sizes.push(size);
    points.push(point);
  }

  return { sizes, points };
}

// ---------------------------------------------------------- pack/unpack helpers

function bigintToDistLimbs(value) {
  let v = BigInt(value);
  const out = new Uint32Array(DIST_LIMBS);
  for (let i = 0; i < DIST_LIMBS; i++) {
    out[i] = Number(v & 0xffffffffn);
    v >>= 32n;
  }
  if (v !== 0n) {
    throw new Error('Distance exceeds GPU 192-bit limb capacity');
  }
  return out;
}

function distLimbsToBigint(words, offset) {
  let v = 0n;
  for (let i = DIST_LIMBS - 1; i >= 0; i--) {
    v = (v << 32n) | BigInt(words[offset + i] >>> 0);
  }
  return v;
}

function packPoints(points) {
  const out = new Uint32Array(points.length * 16);
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (p.inf) throw new Error('Cannot pack point at infinity');
    if (p.x.length !== 8 || p.y.length !== 8) {
      throw new Error('Invalid point limb layout');
    }
    out.set(p.x, i * 16);
    out.set(p.y, i * 16 + 8);
  }
  return out;
}

function packDistances(values) {
  const out = new Uint32Array(values.length * DIST_LIMBS);
  for (let i = 0; i < values.length; i++) {
    out.set(bigintToDistLimbs(values[i]), i * DIST_LIMBS);
  }
  return out;
}

// Exact pre-batch state capture for GPU rollback.
function captureState() {
  return {
    jumped: kang.jumped,
    points: kang.points.map(p => ({
      x: Uint32Array.from(p.x),
      y: Uint32Array.from(p.y)
    })),
    dist: kang.dist.slice()
  };
}

function restoreState(state) {
  kang.jumped = state.jumped;
  for (let i = 0; i < kang.n; i++) {
    kang.points[i] = {
      x: Uint32Array.from(state.points[i].x),
      y: Uint32Array.from(state.points[i].y),
      inf: false
    };
    kang.dist[i] = state.dist[i];
  }
}

// ---------------------------------------------------------------- GPU session

function gpuAdapterLabel(adapter) {
  const info = adapter && adapter.info ? adapter.info : null;
  if (!info) return 'unknown adapter';
  const parts = [];
  if (info.vendor) parts.push(info.vendor);
  if (info.architecture) parts.push(info.architecture);
  if (info.device) parts.push(info.device);
  return parts.length ? parts.join(' ') : 'adapter (no info)';
}

function computeMaxDps(dpBits, herdSize) {
  const maxBatchRounds = RESOURCE_PROFILES.maximum.maxBatchJumps;
  const worstCase = Math.ceil((maxBatchRounds * herdSize) / Math.pow(2, dpBits)) * 2;
  return Math.max(MIN_MAX_DPS, Math.min(MAX_MAX_DPS, worstCase));
}

function disableGpu(reason) {
  if (gpu && gpu.enabled) {
    gpu.enabled = false;
    gpu.reason = String(reason);
    try { if (gpu.device) gpu.device.destroy(); } catch { /* already lost */ }
    gpu.device = null;
  } else if (gpu) {
    gpu.reason = String(reason);
  }
}

async function initGpuSession(cfg, table, initMessage) {
  const session = {
    enabled: false,
    reason: null,
    adapterLabel: null,
    device: null,
    pipeline: null,
    buffers: null,
    staging: null,
    maxDps: 0,
    herdSize: cfg.herdSize
  };

  try {
    if (initMessage.gpu === false) {
      throw new Error('GPU disabled by init option');
    }

    const nav = self.navigator;
    if (!nav || !nav.gpu) {
      throw new Error('WebGPU is not available in this worker environment');
    }

    const adapter = await nav.gpu.requestAdapter({
      powerPreference: 'high-performance'
    });
    if (!adapter) {
      throw new Error('No WebGPU adapter returned');
    }
    session.adapterLabel = gpuAdapterLabel(adapter);

    const limits = adapter.limits || {};
    if (
      !Number.isInteger(limits.maxComputeInvocationsPerWorkgroup) ||
      limits.maxComputeInvocationsPerWorkgroup < WORKGROUP_SIZE ||
      (Number.isInteger(limits.maxComputeWorkgroupSizeX) &&
        limits.maxComputeWorkgroupSizeX < WORKGROUP_SIZE)
    ) {
      throw new Error(`Adapter does not support workgroup size ${WORKGROUP_SIZE}`);
    }
    if (
      Number.isInteger(limits.maxComputeWorkgroupStorageSize) &&
      limits.maxComputeWorkgroupStorageSize < SHADER_WORKGROUP_STORAGE_BYTES
    ) {
      throw new Error('Insufficient workgroup storage for the shader');
    }

    const device = await adapter.requestDevice();
    session.device = device;
    device.lost.then((info) => {
      disableGpu(`GPU device lost: ${info && info.reason ? info.reason : 'unknown'}`);
    });

    // Shader source: explicit text override (test seam) or the default file.
    let shaderSource = null;
    if (typeof initMessage.shaderText === 'string' && initMessage.shaderText.length > 0) {
      shaderSource = initMessage.shaderText;
    } else {
      const shaderResponse = await fetch(SHADER_PATH);
      if (!shaderResponse.ok) {
        throw new Error(`GPU shader HTTP error: ${shaderResponse.status}`);
      }
      shaderSource = await shaderResponse.text();
    }

    const module = device.createShaderModule({
      label: 'kangaroo.gpu-worker-v1',
      code: shaderSource
    });

    if (typeof module.getCompilationInfo === 'function') {
      const compilation = await module.getCompilationInfo();
      const errors = compilation.messages.filter(m => m.type === 'error');
      if (errors.length) {
        throw new Error(
          `WGSL compilation failed: ${errors.map(e => e.message).join('; ')}`
        );
      }
    }

    device.pushErrorScope('validation');
    let pipeline = null;
    try {
      pipeline = device.createComputePipeline({
        layout: 'auto',
        compute: { module, entryPoint: 'main' }
      });
    } catch (e) {
      throw new Error(`GPU pipeline creation failed: ${e.message}`);
    }
    const pipelineError = await device.popErrorScope();
    if (pipelineError) {
      throw new Error(`GPU pipeline validation failed: ${pipelineError.message}`);
    }
    session.pipeline = pipeline;

    const herdSize = cfg.herdSize;
    const maxDps = computeMaxDps(cfg.dpBits, herdSize);
    const pointsBytes = herdSize * 64;
    const distBytes = herdSize * 24;
    const dpOutBytes = maxDps * 64;

    const totalStagingBytes = pointsBytes + distBytes + dpOutBytes + 8;
    const maxBufferSize = Number.isInteger(limits.maxBufferSize)
      ? limits.maxBufferSize
      : Number.MAX_SAFE_INTEGER;
    const maxStorageBinding = Number.isInteger(limits.maxStorageBufferBindingSize)
      ? limits.maxStorageBufferBindingSize
      : Number.MAX_SAFE_INTEGER;
    if (totalStagingBytes > maxBufferSize) {
      throw new Error('Adapter maxBufferSize too small for consolidated readback');
    }
    if (
      Math.max(pointsBytes, distBytes, dpOutBytes) > maxStorageBinding
    ) {
      throw new Error('Adapter maxStorageBufferBindingSize too small for herd buffers');
    }

    const usage = GPUBufferUsage;
    const buffers = {
      points: device.createBuffer({ size: pointsBytes, usage: usage.STORAGE | usage.COPY_SRC | usage.COPY_DST }),
      dist: device.createBuffer({ size: distBytes, usage: usage.STORAGE | usage.COPY_SRC | usage.COPY_DST }),
      jumpPts: device.createBuffer({ size: JUMP_COUNT * 64, usage: usage.STORAGE | usage.COPY_DST }),
      jumpSz: device.createBuffer({ size: JUMP_COUNT * 24, usage: usage.STORAGE | usage.COPY_DST }),
      dpOut: device.createBuffer({ size: dpOutBytes, usage: usage.STORAGE | usage.COPY_SRC | usage.COPY_DST }),
      dpCount: device.createBuffer({ size: 4, usage: usage.STORAGE | usage.COPY_SRC | usage.COPY_DST }),
      status: device.createBuffer({ size: 4, usage: usage.STORAGE | usage.COPY_SRC | usage.COPY_DST }),
      params: device.createBuffer({ size: 32, usage: usage.UNIFORM | usage.COPY_DST })
    };

    // Jump table is static for the whole session.
    device.queue.writeBuffer(buffers.jumpPts, 0, packPoints(table.points));
    device.queue.writeBuffer(buffers.jumpSz, 0, packDistances(table.sizes));

    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: buffers.points } },
        { binding: 1, resource: { buffer: buffers.dist } },
        { binding: 2, resource: { buffer: buffers.jumpPts } },
        { binding: 3, resource: { buffer: buffers.jumpSz } },
        { binding: 4, resource: { buffer: buffers.dpOut } },
        { binding: 5, resource: { buffer: buffers.dpCount } },
        { binding: 6, resource: { buffer: buffers.params } },
        { binding: 7, resource: { buffer: buffers.status } }
      ]
    });

    // Persistent consolidated readback buffer: points + dist + dpOut + dpCount + status.
    const statusOffset = pointsBytes + distBytes + dpOutBytes + 4;
    const staging = device.createBuffer({
      size: statusOffset + 4,
      usage: usage.COPY_DST | usage.MAP_READ
    });

    session.buffers = buffers;
    session.bindGroup = bindGroup;
    session.staging = staging;
    session.stagingLayout = {
      pointsBytes,
      distBytes,
      dpOutBytes,
      dpCountOffset: pointsBytes + distBytes + dpOutBytes,
      statusOffset
    };
    session.maxDps = maxDps;
    session.workgroups = Math.max(1, Math.ceil(herdSize / WORKGROUP_SIZE));
    session.enabled = true;
    session.reason = null;

    return session;
  } catch (e) {
    session.enabled = false;
    session.reason = String(e?.message || e);
    if (session.device) {
      try { session.device.destroy(); } catch { /* ignore */ }
      session.device = null;
    }
    return session;
  }
}

function gpuLostSignal(session) {
  // Resolves when the device is lost; races against queue completion so a
  // lost device can never hang the batch.
  if (!session.device || !session.device.lost) {
    return new Promise(() => { /* never settles; device already gone */ });
  }
  return session.device.lost.then(info => {
    throw new Error(`GPU device lost during batch: ${info && info.reason ? info.reason : 'unknown'}`);
  });
}

async function runGpuBatch(session, rounds, preState) {
  const batchTimingStart = performance.now();
  const timing = { packAndWriteMs: 0, dispatchSubmitMs: 0, dispatchWaitMs: 0, readbackSubmitMs: 0, readbackQueueWaitMs: 0, mapAsyncMs: 0 };
  const { device, buffers, bindGroup, staging, stagingLayout } = session;
  const herdSize = kang.n;

  // 1. Pack the exact pre-batch Kangaroo state into the GPU buffers.
  const pointsData = packPoints(kang.points);
  const distData = packDistances(kang.dist);
  device.queue.writeBuffer(buffers.points, 0, pointsData);
  device.queue.writeBuffer(buffers.dist, 0, distData);

  // 2. Clear the flags and counters for this batch.
  device.queue.writeBuffer(buffers.dpCount, 0, new Uint32Array([0]));
  device.queue.writeBuffer(buffers.status, 0, new Uint32Array([0]));

  timing.packAndWriteMs = performance.now() - batchTimingStart;

  // 3. Chain bounded dispatches for one logical batch. Each individual shader
  //    invocation stays at or below the 32-round size validated on the target
  //    adapter. Queue ordering preserves state between dispatches; points,
  //    distances and DP counters remain on-device until the single readback.
  //    This avoids one long-running shader dispatch for 64/128-round batches.
  device.pushErrorScope('validation');
  try {
    let completedRounds = 0;
    while (completedRounds < rounds) {
      const chunkRounds = Math.min(
        MAX_GPU_DISPATCH_ROUNDS,
        rounds - completedRounds
      );
      const paramsData = new Uint32Array([
        kang.cfg.dpBits,
        chunkRounds,
        herdSize,
        session.maxDps,
        0,          // baseIndex
        herdSize,   // endIndex
        0, 0
      ]);
      device.queue.writeBuffer(buffers.params, 0, paramsData);

      const encoder = device.createCommandEncoder({
        label: `gpu-worker batch ${completedRounds / MAX_GPU_DISPATCH_ROUNDS + 1}`
      });
      const pass = encoder.beginComputePass();
      pass.setPipeline(session.pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(session.workgroups);
      pass.end();

      const submitStartedAt = performance.now();
      device.queue.submit([encoder.finish()]);
      timing.dispatchSubmitMs += performance.now() - submitStartedAt;
      completedRounds += chunkRounds;
    }
  } catch (e) {
    await device.popErrorScope().catch(() => null);
    throw new Error(`GPU dispatch failed: ${e.message}`);
  }

  try {
    const dispatchWaitStartedAt = performance.now();
    await Promise.race([
      device.queue.onSubmittedWorkDone(),
      gpuLostSignal(session)
    ]);
    timing.dispatchWaitMs = performance.now() - dispatchWaitStartedAt;
    const validationError = await Promise.race([
      device.popErrorScope(),
      gpuLostSignal(session)
    ]);
    if (validationError) {
      throw new Error(`GPU validation error: ${validationError.message}`);
    }
  } catch (e) {
    throw new Error(String(e?.message || e));
  }

  // 5. Consolidated readback: points, dist, dpOut, dpCount, status.
  const { pointsBytes, distBytes, dpOutBytes, dpCountOffset, statusOffset } = stagingLayout;
  const readEncoder = device.createCommandEncoder({ label: 'gpu-worker readback' });
  readEncoder.copyBufferToBuffer(buffers.points, 0, staging, 0, pointsBytes);
  readEncoder.copyBufferToBuffer(buffers.dist, 0, staging, pointsBytes, distBytes);
  readEncoder.copyBufferToBuffer(buffers.dpOut, 0, staging, pointsBytes + distBytes, dpOutBytes);
  readEncoder.copyBufferToBuffer(buffers.dpCount, 0, staging, dpCountOffset, 4);
  readEncoder.copyBufferToBuffer(buffers.status, 0, staging, statusOffset, 4);
  const readbackSubmitStartedAt = performance.now();
  device.queue.submit([readEncoder.finish()]);
  timing.readbackSubmitMs = performance.now() - readbackSubmitStartedAt;

  try {
    const readbackWaitStartedAt = performance.now();
    await Promise.race([
      device.queue.onSubmittedWorkDone(),
      gpuLostSignal(session)
    ]);
    timing.readbackQueueWaitMs = performance.now() - readbackWaitStartedAt;
    const mapStartedAt = performance.now();
    await Promise.race([
      staging.mapAsync(GPUMapMode.READ),
      gpuLostSignal(session)
    ]);
    timing.mapAsyncMs = performance.now() - mapStartedAt;
  } catch (e) {
    try { staging.unmap(); } catch { /* not mapped */ }
    throw new Error(String(e?.message || e));
  }

  const mapped = new Uint8Array(staging.getMappedRange());
  const words = new Uint32Array(
    mapped.buffer,
    mapped.byteOffset,
    mapped.byteLength / 4
  );
  const gpuPoints = words.slice(0, pointsBytes / 4);
  const gpuDists = words.slice(pointsBytes / 4, (pointsBytes + distBytes) / 4);
  const dpWords = words.slice(
    (pointsBytes + distBytes) / 4,
    dpCountOffset / 4
  );
  const rawDpCount = words[dpCountOffset / 4];
  const rawStatus = words[statusOffset / 4];
  staging.unmap();

  // 6. Contract flags: overflow (dpCount bit 31), invalid jump (status bit 0),
  //    DP capacity. Any of these rejects the whole batch.
  const arithmeticOverflow = (rawDpCount & DP_OVERFLOW_FLAG) !== 0;
  const dpCount = rawDpCount & 0x7fffffff;
  const invalidJump = (rawStatus & INVALID_JUMP_FLAG) !== 0;

  if (arithmeticOverflow) {
    throw new Error('GPU batch rejected: 192-bit distance arithmetic overflow flag set');
  }
  if (invalidJump) {
    throw new Error('GPU batch rejected: invalid jump flag set (no valid jump denominator)');
  }
  if (dpCount > session.maxDps) {
    throw new Error(
      `GPU batch rejected: DP capacity exceeded (${dpCount} > ${session.maxDps})`
    );
  }

  // 7. Decode DP records exactly per the shader contract.
  const found = [];
  const xBuf = new Uint32Array(LIMBS);
  for (let s = 0; s < dpCount; s++) {
    const off = s * DP_WORDS;
    for (let i = 0; i < LIMBS; i++) xBuf[i] = dpWords[off + i];
    const index = dpWords[off + 14] >>> 0;
    if (index >= herdSize) {
      throw new Error(`GPU batch rejected: DP record index out of range (${index})`);
    }
    const dist = distLimbsToBigint(dpWords, off + 8);
    found.push({
      x: EC.toHex(xBuf),
      tame: (index & 1) === 0,
      index,
      dist
    });
  }

  // 8. Unpack herd state and validate the per-kangaroo distance deltas before
  //    committing. Every kangaroo performed exactly `rounds` jumps, each jump
  //    size lying within [minJump, maxJump].
  const sizes = kang.cfg.jumps.sizes;
  let minJump = sizes[0];
  let maxJump = sizes[0];
  for (const s of sizes) {
    if (s < minJump) minJump = s;
    if (s > maxJump) maxJump = s;
  }
  const minDelta = BigInt(rounds) * minJump;
  const maxDelta = BigInt(rounds) * maxJump;

  const newPoints = new Array(herdSize);
  const newDists = new Array(herdSize);
  for (let i = 0; i < herdSize; i++) {
    const base = i * 16;
    const x = gpuPoints.slice(base, base + 8);
    const y = gpuPoints.slice(base + 8, base + 16);
    const d = distLimbsToBigint(gpuDists, i * DIST_LIMBS);
    const delta = d - preState.dist[i];
    if (delta < minDelta || delta > maxDelta) {
      throw new Error(
        `GPU batch rejected: distance delta out of bounds at index ${i} (${delta})`
      );
    }
    newPoints[i] = { x, y, inf: false };
    newDists[i] = d;
  }

  // 9. Commit: the Kangaroo instance stays the single source of truth.
  for (let i = 0; i < herdSize; i++) {
    kang.points[i] = newPoints[i];
    kang.dist[i] = newDists[i];
  }
  kang.jumped = preState.jumped + BigInt(rounds) * BigInt(herdSize);

  timing.totalMs = performance.now() - batchTimingStart;
  found.gpuTiming = timing;
  return found;
}

// ---------------------------------------------------------------- worker core

async function initialize(m) {
  if (initialized) {
    throw new Error('Worker is already initialized');
  }

  const cfg = m.config;

  if (!cfg || !Number.isInteger(m.herdId) || m.herdId < 0) {
    throw new Error('Invalid worker configuration');
  }

  // Test seam: pinned batch rounds (see header).
  if (
    cfg.testFixedBatchRounds !== undefined &&
    cfg.testFixedBatchRounds !== null
  ) {
    if (
      !Number.isInteger(cfg.testFixedBatchRounds) ||
      cfg.testFixedBatchRounds <= 0
    ) {
      throw new Error('Invalid testFixedBatchRounds');
    }
    fixedTestRounds = cfg.testFixedBatchRounds;
  }

  if (cfg.testFixedBatchCount !== undefined && cfg.testFixedBatchCount !== null) {
    if (!Number.isInteger(cfg.testFixedBatchCount) || cfg.testFixedBatchCount <= 0 || fixedTestRounds === null) {
      throw new Error('Invalid testFixedBatchCount: requires positive testFixedBatchRounds');
    }
    fixedTestBatchLimit = cfg.testFixedBatchCount;
    fixedTestBatchesCompleted = 0;
  }

  const table = await getJumpTable(cfg);

  // GPU session is set up before any Kangaroo state exists, so a GPU setup
  // failure can never lose or corrupt state; the worker simply falls back to
  // the CPU path (requirement 12).
  gpu = await initGpuSession(cfg, table, m);

  const kangarooConfig = {
    A: BigInt(cfg.intervalStart),
    W: BigInt(cfg.intervalWidth),
    Q: EC.fromCompressed(cfg.targetPubkey),
    dpBits: cfg.dpBits,
    herdSize: cfg.herdSize,
    herdId: m.herdId,
    jumps: table,
    spacing: BigInt(cfg.spacing)
  };

  if (m.snapshot) {
    kang = Kangaroo.fromSnapshot(
      kangarooConfig,
      m.snapshot
    );

    jumps = Number(kang.jumped);

    if (!Number.isSafeInteger(jumps) || jumps < 0) {
      throw new Error('Invalid restored jump counter');
    }
  } else {
    kang = new Kangaroo(kangarooConfig);
    jumps = Number(kang.jumped || 0);
  }

  initialized = true;
  startedAt = performance.now();
  lastReportAt = startedAt;
  lastReportJumps = jumps;

  self.postMessage({
    type: 'ready',
    restored: !!m.snapshot,
    jumps,
    gpu: {
      enabled: !!(gpu && gpu.enabled),
      adapter: gpu && gpu.enabled ? gpu.adapterLabel : null,
      maxDps: gpu && gpu.enabled ? gpu.maxDps : null,
      reason: gpu ? gpu.reason : 'GPU session not initialised'
    }
  });
}

function setResourceProfile(profileValue) {
  const profileName = normalizeResourceProfile(profileValue);
  const profile = RESOURCE_PROFILES[profileName];
  currentResourceProfile = profileName;
  batchJumps = Math.max(profile.minBatchJumps, Math.min(profile.maxBatchJumps, batchJumps));
  if (fixedTestRounds !== null) {
    batchJumps = Math.max(profile.minBatchJumps, Math.min(profile.maxBatchJumps, fixedTestRounds));
  }

  self.postMessage({
    type: 'resource-profile',
    profile: currentResourceProfile,
    batchJumps,
    targetSliceMs: profile.targetSliceMs,
    delayMs: profile.idleDelayMs
  });
}

function start() {
  if (!initialized || !kang) {
    throw new Error('Kangaroo is not initialized');
  }

  if (running) return;

  running = true;

  startedAt = performance.now();
  lastReportAt = startedAt;
  lastReportJumps = jumps;

  loop();
}

function stop() {
  running = false;

  if (inFlight) {
    // A GPU batch is executing; the loop posts 'stopped' with a consistent
    // snapshot as soon as the batch settles. Message handling only happens
    // between batches, so this is the GPU analogue of cpu-worker's guarantee.
    pendingStopRequest = true;
    return;
  }

  finishStop();
}

function finishStop() {
  pendingStopRequest = false;

  if (!kang) {
    self.postMessage({
      type: 'stopped',
      snapshot: null
    });
    return;
  }

  self.postMessage({
    type: 'stopped',
    snapshot: kang.snapshot()
  });
}

function sendSnapshot() {
  if (!kang) {
    self.postMessage({
      type: 'snapshot',
      error: 'Kangaroo not initialized'
    });
    return;
  }

  if (inFlight) {
    // Deferred to the end of the current batch so the snapshot always
    // represents a consistent Kangaroo state.
    pendingSnapshotRequest = true;
    return;
  }

  self.postMessage({
    type: 'snapshot',
    snapshot: kang.snapshot()
  });
}

function mapDps(dps) {
  return dps.map((dp) => ({
    x: dp.x,
    tame: !!dp.tame,
    index: dp.index,
    dist: dp.dist.toString()
  }));
}

async function loop() {
  if (!running || !kang || inFlight) return;

  inFlight = true;

  try {
    while (running) {
      const batchStartedAt = performance.now();
      // Test seam: when fixedTestRounds is pinned, the executed round count is
      // exact (clamping to profile bounds would make reference replay
      // impossible); production runs always take batchJumps.
      const rounds = fixedTestRounds !== null ? fixedTestRounds : batchJumps;
      let dps = null;
      let backend = 'cpu';

      if (gpu && gpu.enabled) {
        const preState = captureState();
        try {
          dps = await runGpuBatch(gpu, rounds, preState);
          backend = 'gpu';
        } catch (gpuError) {
          // Requirement 9: discard every GPU result of this batch, restore the
          // exact pre-batch snapshot, run the same batch on CPU, and disable
          // the GPU for the remainder of the session. Restoring kang.jumped
          // with the snapshot guarantees jumps are never double-counted.
          restoreState(preState);
          disableGpu(gpuError.message || String(gpuError));
          dps = null;
        }
      }

      if (dps === null) {
        // CPU batch (initial path, fallback path, or GPU disabled).
        dps = kang.step(rounds);
        backend = 'cpu';
      }
      if (backend === 'gpu') gpuBatchCount++;
      else cpuBatchCount++;

      const batchElapsedMs = Math.max(performance.now() - batchStartedAt, 0.05);

      jumps = Number(kang.jumped);

      if (!Number.isSafeInteger(jumps) || jumps < 0) {
        throw new Error('Invalid Kangaroo jump counter');
      }

      if (fixedTestRounds !== null) {
        batchJumps = Math.max(
          RESOURCE_PROFILES[currentResourceProfile].minBatchJumps,
          Math.min(
            RESOURCE_PROFILES[currentResourceProfile].maxBatchJumps,
            fixedTestRounds
          )
        );
      } else {
        batchJumps = nextBatchSize(batchJumps, batchElapsedMs, currentResourceProfile);
      }

      const now = performance.now();
      const elapsed = Math.max(
        (now - lastReportAt) / 1000,
        0.001
      );

      const delta = jumps - lastReportJumps;
      const rate = Math.max(0, delta / elapsed);

      lastReportAt = now;
      lastReportJumps = jumps;

      self.postMessage({
        type: 'progress',
        jumps,
        rate: Math.round(rate),
        dps: mapDps(dps),
        gpuTiming: backend === 'gpu' && dps.gpuTiming ? dps.gpuTiming : null,
        batchMs: batchElapsedMs,
        // Diagnostic telemetry: reports the backend that actually completed this batch.
        backend,
        gpu: {
          enabled: !!(gpu && gpu.enabled),
          reason: gpu ? gpu.reason : 'GPU session not initialised',
          gpuBatches: gpuBatchCount,
          cpuBatches: cpuBatchCount
        }
      });

      if (fixedTestBatchLimit !== null) {
        fixedTestBatchesCompleted++;
        if (fixedTestBatchesCompleted >= fixedTestBatchLimit) {
          // Deterministic test-only stop: do not let the Worker race ahead while
          // the main thread performs expensive independent DP verification.
          running = false;
          finishStop();
          break;
        }
      }

      if (pendingSnapshotRequest) {
        pendingSnapshotRequest = false;
        self.postMessage({
          type: 'snapshot',
          snapshot: kang.snapshot()
        });
      }

      if (pendingStopRequest || !running) {
        finishStop();
        break;
      }

      if (running) {
        await new Promise(resolve =>
          setTimeout(resolve, RESOURCE_PROFILES[currentResourceProfile].idleDelayMs)
        );
      }
    }

    // Stop/snapshot requests that arrived while the loop was already winding
    // down (e.g. during the idle delay) are flushed here so no request is lost.
    if (pendingSnapshotRequest && kang) {
      pendingSnapshotRequest = false;
      self.postMessage({
        type: 'snapshot',
        snapshot: kang.snapshot()
      });
    }
    if (pendingStopRequest) {
      finishStop();
    }
  } catch (error) {
    postError(error);
  } finally {
    inFlight = false;
  }
}

self.onmessage = async (event) => {
  const m = event.data || {};

  try {
    switch (m.type) {
      case 'init':
        await initialize(m);
        break;

      case 'resource-profile':
        setResourceProfile(m.profile);
        break;

      case 'start':
        start();
        break;

      case 'snapshot':
        sendSnapshot();
        break;

      case 'stop':
        stop();
        break;

      // Explicit test-harness teardown: wait for the browser to finish
      // processing device.destroy() before allowing the next Worker to request
      // an adapter. destroy() initiates loss asynchronously; acknowledging it
      // immediately can race the next adapter request on constrained devices.
      case 'release-gpu': {
        running = false;
        const device = gpu && gpu.device ? gpu.device : null;
        disableGpu('GPU released by test harness');
        if (device && device.lost) {
          await Promise.race([
            device.lost,
            new Promise(resolve => setTimeout(resolve, 10000))
          ]);
        }
        self.postMessage({ type: 'gpu-released' });
        break;
      }

      default:
        throw new Error(
          `Unknown worker command: ${String(m.type)}`
        );
    }
  } catch (error) {
    postError(error);
  }
};
