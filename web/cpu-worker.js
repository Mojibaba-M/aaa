import { RESOURCE_PROFILES, normalizeResourceProfile, nextBatchSize } from './engine/resource-policy.js';

// Puzzle 140 CPU worker.
// Supports deterministic snapshot, restore and safe stop.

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

let kang = null;
let running = false;
let initialized = false;
let jumps = 0;

// Benchmark-only deterministic batch controls; unused by the production app.
let fixedTestRounds = null;
let fixedTestBatchLimit = null;
let fixedTestBatchesCompleted = 0;

let startedAt = 0;
let lastReportAt = 0;
let lastReportJumps = 0;

let currentResourceProfile = 'balanced';
let batchJumps = RESOURCE_PROFILES.balanced.initialBatchJumps;

function postError(error) {
  running = false;
  self.postMessage({
    type: 'error',
    error: String(error?.message || error)
  });
}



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
      'CPU worker configuration does not match local puzzle parameters'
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



async function initialize(m) {
  if (initialized) {
    throw new Error('Worker is already initialized');
  }

  const cfg = m.config;

  if (!cfg || !Number.isInteger(m.herdId) || m.herdId < 0) {
    throw new Error('Invalid worker configuration');
  }

  if (cfg.testFixedBatchRounds !== undefined && cfg.testFixedBatchRounds !== null) {
    if (!Number.isInteger(cfg.testFixedBatchRounds) || cfg.testFixedBatchRounds <= 0) {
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
    jumps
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

  if (!kang) {
    self.postMessage({
      type: 'stopped',
      snapshot: null
    });
    return;
  }

  // The message handler runs between synchronous loop iterations.
  // Therefore the snapshot represents a consistent Kangaroo state.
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

  self.postMessage({
    type: 'snapshot',
    snapshot: kang.snapshot()
  });
}

function loop() {
  if (!running || !kang) return;

  try {
    const batchStartedAt = performance.now();
    const rounds = fixedTestRounds !== null ? fixedTestRounds : batchJumps;
    const dps = kang.step(rounds);
    const batchElapsedMs = Math.max(performance.now() - batchStartedAt, 0.05);

    jumps = Number(kang.jumped);
    if (fixedTestRounds === null) {
      batchJumps = nextBatchSize(batchJumps, batchElapsedMs, currentResourceProfile);
    }

    if (!Number.isSafeInteger(jumps) || jumps < 0) {
      throw new Error('Invalid Kangaroo jump counter');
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
      dps: dps.map((dp) => ({
      x: dp.x,
      yParity: dp.yParity,
      herdId: dp.herdId,
      tame: !!dp.tame,
      index: dp.index,
      dist: dp.dist.toString()
      })),
      cpuTiming: fixedTestRounds !== null ? { stepMs: batchElapsedMs } : null,
      batchMs: batchElapsedMs
    });

    if (fixedTestBatchLimit !== null) {
      fixedTestBatchesCompleted++;
      if (fixedTestBatchesCompleted >= fixedTestBatchLimit) {
        running = false;
        self.postMessage({ type: 'stopped', snapshot: kang.snapshot() });
        return;
      }
    }

    if (running) {
      setTimeout(loop, RESOURCE_PROFILES[currentResourceProfile].idleDelayMs);
    }
  } catch (error) {
    postError(error);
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

      default:
        throw new Error(
          `Unknown worker command: ${String(m.type)}`
        );
    }
  } catch (error) {
    postError(error);
  }
};
