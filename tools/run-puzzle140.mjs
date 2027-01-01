
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

import * as EC from '../web/engine/ec.js';
import {
  Kangaroo,
  buildJumpTable,
  collisionCandidates,
  verifyKey
} from '../web/engine/kangaroo.js';

import {
  A,
  W,
  TARGET_PUBKEY,
  HERD_SIZE,
  SPACING,
  MEAN_JUMP,
  JUMP_SEED
} from '../web/engine/params.js';

// ------------------------------------------------------------
// LOCAL PUZZLE 140 RUNNER
// ------------------------------------------------------------

const SETTINGS = {
  herdSize: HERD_SIZE,
  herdId: 0,
  dpBits: 20,
  roundsPerBatch: 8,
  checkpointSeconds: 30,
  logSeconds: 10,
  defaultMinutes: 60
};

const RUN_DIR = join(process.cwd(), 'tools', 'puzzle140-local-run');
const CHECKPOINT = join(RUN_DIR, 'checkpoint.json');
const SOLUTION = join(RUN_DIR, 'solution.json');

const FINGERPRINT = [
  'puzzle140-local-v1',
  `herd=${SETTINGS.herdSize}`,
  `herdId=${SETTINGS.herdId}`,
  `dp=${SETTINGS.dpBits}`,
  `spacing=${SPACING}`,
  `mean=${MEAN_JUMP}`,
  `seed=${JUMP_SEED}`,
  `pubkey=${TARGET_PUBKEY}`
].join('|');

let stopRequested = false;

process.on('SIGINT', () => {
  console.log('\nStop requested. Saving checkpoint...');
  stopRequested = true;
});

process.on('SIGTERM', () => {
  stopRequested = true;
});

function parseMinutes() {
  const i = process.argv.indexOf('--minutes');
  if (i < 0) return SETTINGS.defaultMinutes;

  const value = Number(process.argv[i + 1]);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error('Invalid --minutes value');
  }
  return value;
}

function makeStartOf(rec) {
  const g =
    BigInt(rec.herdId) * BigInt(SETTINGS.herdSize) +
    BigInt(rec.index);

  const base = g * SPACING;
  return rec.tame ? W / 2n + base : base;
}

function serializeDP(rec) {
  return {
    x: rec.x,
    yParity: rec.yParity,
    herdId: rec.herdId,
    index: rec.index,
    tame: rec.tame,
    dist: rec.dist.toString()
  };
}

function deserializeDP(rec) {
  return {
    ...rec,
    dist: BigInt(rec.dist)
  };
}

async function atomicWrite(path, content) {
  const temp = path + '.tmp';
  await writeFile(temp, content, 'utf8');
  await rename(temp, path);
}

async function saveCheckpoint(kangaroo, dpStore) {
  const points = kangaroo.points.map(p => ({
    x: Array.from(p.x),
    y: Array.from(p.y)
  }));

  const snapshot = {
    version: 1,
    fingerprint: FINGERPRINT,
    savedAt: new Date().toISOString(),
    jumped: kangaroo.jumped.toString(),
    points,
    dist: kangaroo.dist.map(x => x.toString()),
    isTame: kangaroo.isTame,
    dpRecords: [...dpStore.values()].flat().map(serializeDP)
  };

  await atomicWrite(CHECKPOINT, JSON.stringify(snapshot));
}

async function restoreCheckpoint(kangaroo) {
  let saved;

  try {
    saved = JSON.parse(await readFile(CHECKPOINT, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }

  if (saved.fingerprint !== FINGERPRINT) {
    throw new Error(
      'Checkpoint configuration mismatch. Do not reuse this checkpoint.'
    );
  }

  const n = SETTINGS.herdSize;

  if (
    saved.points?.length !== n ||
    saved.dist?.length !== n ||
    saved.isTame?.length !== n
  ) {
    throw new Error('Checkpoint has invalid herd state.');
  }

  for (let i = 0; i < n; i++) {
    if (
      saved.points[i].x.length !== 8 ||
      saved.points[i].y.length !== 8
    ) {
      throw new Error(`Invalid saved point at index ${i}`);
    }

    kangaroo.points[i].x.set(saved.points[i].x);
    kangaroo.points[i].y.set(saved.points[i].y);
    kangaroo.points[i].inf = false;

    kangaroo.dist[i] = BigInt(saved.dist[i]);
    kangaroo.isTame[i] = Boolean(saved.isTame[i]);
  }

  kangaroo.jumped = BigInt(saved.jumped);

  const dpStore = new Map();

  for (const raw of saved.dpRecords ?? []) {
    const rec = deserializeDP(raw);

    if (!dpStore.has(rec.x)) {
      dpStore.set(rec.x, []);
    }

    dpStore.get(rec.x).push(rec);
  }

  return {
    dpStore,
    savedAt: saved.savedAt
  };
}

function insertDP(dp, dpStore, Q, cfg) {
  const rec = deserializeDP(serializeDP(dp));
  const previous = dpStore.get(rec.x) ?? [];

  for (const old of previous) {
    if (old.tame === rec.tame) continue;

    const tameRec = old.tame ? old : rec;
    const wildRec = old.tame ? rec : old;

    const candidates = collisionCandidates(
      tameRec,
      wildRec,
      cfg,
      makeStartOf
    );

    for (const candidate of candidates) {
      if (verifyKey(candidate, Q)) {
        return candidate;
      }
    }
  }

  previous.push(rec);
  dpStore.set(rec.x, previous);

  return null;
}

async function main() {
  await mkdir(RUN_DIR, { recursive: true });

  const minutes = parseMinutes();

  console.log('==========================================');
  console.log('PUZZLE 140 - LOCAL PERSISTENT KANGAROO');
  console.log('==========================================');
  console.log('Target:', TARGET_PUBKEY);
  console.log('Herd size:', SETTINGS.herdSize);
  console.log('DP bits:', SETTINGS.dpBits);
  console.log('Duration:', minutes, 'minutes');
  console.log('Checkpoint:', CHECKPOINT);

  const Q = EC.fromCompressed(TARGET_PUBKEY);

  // Validate the target point before starting.
  if (EC.compressed(Q).toLowerCase() !== TARGET_PUBKEY.toLowerCase()) {
    throw new Error('Target public key validation failed.');
  }

  const jumps = await buildJumpTable(JUMP_SEED, MEAN_JUMP);

  const cfg = {
    A,
    W,
    Q,
    dpBits: SETTINGS.dpBits,
    herdSize: SETTINGS.herdSize,
    herdId: SETTINGS.herdId,
    spacing: SPACING,
    jumps
  };

  const kangaroo = new Kangaroo(cfg);

  let dpStore = new Map();

  const restored = await restoreCheckpoint(kangaroo);

  if (restored) {
    dpStore = restored.dpStore;

    console.log('\nRESUMED PREVIOUS CHECKPOINT');
    console.log('Previous saved:', restored.savedAt);
  } else {
    console.log('\nStarting a new independent herd.');
  }

  console.log('Previously completed jumps:', kangaroo.jumped.toString());
  console.log('Previously stored DP records:', 
    [...dpStore.values()].reduce((s, a) => s + a.length, 0)
  );

  const sessionStart = performance.now();
  let lastCheckpoint = sessionStart;
  let lastLog = sessionStart;
  let lastJumpCount = kangaroo.jumped;
  let solution = null;

  const durationMs = minutes * 60 * 1000;

  while (
    !stopRequested &&
    performance.now() - sessionStart < durationMs
  ) {
    const records = kangaroo.step(SETTINGS.roundsPerBatch);

    for (const dp of records) {
      const candidate = insertDP(dp, dpStore, Q, cfg);

      if (candidate !== null) {
        solution = candidate;
        break;
      }
    }

    if (solution !== null) break;

    const now = performance.now();

    if (now - lastLog >= SETTINGS.logSeconds * 1000) {
      const elapsed = (now - sessionStart) / 1000;
      const current = kangaroo.jumped;
      const delta = current - lastJumpCount;
      const speed = Number(delta) / (now - lastLog) * 1000;

      const dpCount = [...dpStore.values()]
        .reduce((s, a) => s + a.length, 0);

      console.log(
        `[${elapsed.toFixed(0)}s]`,
        `jumps=${current}`,
        `speed=${speed.toFixed(0)}/s`,
        `DP=${dpCount}`
      );

      lastJumpCount = current;
      lastLog = now;
    }

    if (now - lastCheckpoint >= SETTINGS.checkpointSeconds * 1000) {
      await saveCheckpoint(kangaroo, dpStore);
      lastCheckpoint = now;
      console.log('Checkpoint saved.');
    }

    // Yield briefly so Windows can process signals and other tasks.
    await sleep(1);
  }

  // Always save the latest state before exiting.
  await saveCheckpoint(kangaroo, dpStore);

  console.log('\n==========================================');
  console.log('RUN FINISHED');
  console.log('Total jumps:', kangaroo.jumped.toString());
  console.log(
    'DP records:',
    [...dpStore.values()].reduce((s, a) => s + a.length, 0)
  );

  if (solution !== null) {
    const result = {
      puzzle: 140,
      privateKeyDecimal: solution.toString(),
      privateKeyHex: solution.toString(16).padStart(64, '0'),
      verified: verifyKey(solution, Q),
      foundAt: new Date().toISOString(),
      totalJumps: kangaroo.jumped.toString()
    };

    await atomicWrite(SOLUTION, JSON.stringify(result, null, 2));

    console.log('\n*** VERIFIED SOLUTION FOUND ***');
    console.log('Private key saved to:', SOLUTION);
  } else {
    console.log('No verified solution found in this session.');
    console.log('Checkpoint is ready for resume.');
  }

  console.log('==========================================');
}

main().catch(err => {
  console.error('\nFATAL ERROR:', err);
  process.exitCode = 1;
});
