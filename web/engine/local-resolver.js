import { collisionCandidates, verifyKey } from './kangaroo.js';

const STATE_VERSION = 1;

function toBigInt(value, name) {
  try {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'string' && /^\d+$/.test(value)) {
      return BigInt(value);
    }
  } catch {
    // Handled by the validation error below.
  }

  throw new TypeError(`${name} must be a non-negative integer`);
}

function normalizeDP(dp, herdSize) {
  if (!dp || typeof dp !== 'object') {
    throw new TypeError('DP must be an object');
  }

  if (
    typeof dp.x !== 'string' ||
    !/^[0-9a-fA-F]{1,64}$/.test(dp.x)
  ) {
    throw new TypeError('Invalid DP x coordinate');
  }

  if (dp.yParity !== 0 && dp.yParity !== 1) {
    throw new TypeError('Invalid DP yParity');
  }

  if (!Number.isSafeInteger(dp.herdId) || dp.herdId < 0) {
    throw new TypeError('Invalid DP herdId');
  }

  if (typeof dp.tame !== 'boolean') {
    throw new TypeError('Invalid DP tame flag');
  }

  if (
    !Number.isSafeInteger(dp.index) ||
    dp.index < 0 ||
    dp.index >= herdSize
  ) {
    throw new TypeError('Invalid DP index');
  }

  const dist = toBigInt(dp.dist, 'DP dist');

  if (dist < 0n) {
    throw new RangeError('DP dist cannot be negative');
  }

  return {
    x: dp.x.toLowerCase().padStart(64, '0'),
    yParity: dp.yParity,
    herdId: dp.herdId,
    tame: dp.tame,
    index: dp.index,
    dist
  };
}

function serializeDP(dp) {
  return {
    x: dp.x,
    yParity: dp.yParity,
    herdId: dp.herdId,
    tame: dp.tame,
    index: dp.index,
    dist: dp.dist.toString()
  };
}

function recordId(dp) {
  return [
    dp.x,
    dp.yParity,
    dp.herdId,
    dp.tame ? 1 : 0,
    dp.index,
    dp.dist.toString()
  ].join(':');
}

function normalizeCounter(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`Invalid ${name}`);
  }

  return value;
}

export class LocalResolver {
  constructor({ cfg, Q }) {
    if (!cfg || typeof cfg !== 'object') {
      throw new TypeError('Resolver config is required');
    }

    const A = toBigInt(cfg.A, 'A');
    const W = toBigInt(cfg.W, 'W');
    const spacing = toBigInt(cfg.spacing, 'spacing');

    if (A < 0n || W <= 0n || spacing <= 0n) {
      throw new RangeError('Invalid Resolver search parameters');
    }

    if (!Number.isSafeInteger(cfg.herdSize) || cfg.herdSize <= 0) {
      throw new TypeError('Invalid Resolver herdSize');
    }

    if (!Q) {
      throw new TypeError('Resolver target point Q is required');
    }

    this.cfg = {
      ...cfg,
      A,
      W,
      spacing
    };

    this.Q = Q;
    this.herdSize = cfg.herdSize;

    this.dpStore = new Map();
    this.recordLog = [];

    this.solution = null;

    this.recordCount = 0;
    this.collisionChecks = 0;
  }

  startOf(rec) {
    const herdBase =
      BigInt(rec.herdId) * BigInt(this.herdSize);

    const globalIndex = herdBase + BigInt(rec.index);
    const base = globalIndex * this.cfg.spacing;

    return rec.tame
      ? this.cfg.W / 2n + base
      : base;
  }

  
  
  ingest(dp) {
    // Always validate incoming records.
    const rec = normalizeDP(dp, this.herdSize);

    // Do not process any more DPs after a verified solution.
if (this.solution !== null) {
  return {
    status: 'already-solved',
    solution: this.solution,
    verified: true,
    duplicate: false
  };
}

const key = rec.x;
const previous = this.dpStore.get(key);
const id = recordId(rec);

// Duplicate protection before storing a new DP.
if (previous && previous.some((item) => recordId(item) === id)) {
  return {
    status: 'duplicate',
    solution: null,
    duplicate: true
  };
}


    let group = previous;

    if (!group) {
      group = [];
      this.dpStore.set(key, group);
    }

    for (const oldRec of group) {
      if (oldRec.tame === rec.tame) continue;

      const tameRec = oldRec.tame ? oldRec : rec;
      const wildRec = oldRec.tame ? rec : oldRec;

      this.collisionChecks++;

      const candidates = collisionCandidates(
        tameRec,
        wildRec,
        this.cfg,
        (item) => this.startOf(item)
      );

      for (const candidate of candidates) {
        if (verifyKey(candidate, this.Q)) {
          this.solution = candidate;

            group.push(rec);
            this.recordLog.push(rec);
            this.recordCount++;

            return {
            status: 'solved',          
            solution: candidate,
            verified: true,
            duplicate: false
          };
        }
      }
    }

    group.push(rec);
    this.recordLog.push(rec);
    this.recordCount++;

    return {
      status: 'stored',
      solution: null,
      duplicate: false
    };
  }

  exportState() {
    const records = this.recordLog.map((rec) => serializeDP(rec));

    return {
      version: STATE_VERSION,
      records,
      solution: this.solution === null
        ? null
        : this.solution.toString(),
      recordCount: this.recordCount,
      collisionChecks: this.collisionChecks
    };
  }

  exportDelta(fromRecordCount) {
    if (
      !Number.isSafeInteger(fromRecordCount) ||
      fromRecordCount < 0 ||
      fromRecordCount > this.recordLog.length
    ) {
      throw new RangeError('Invalid Resolver delta cursor');
    }

    const records = this.recordLog
      .slice(fromRecordCount)
      .map((rec) => serializeDP(rec));

    return {
      version: STATE_VERSION,
      fromRecordCount,
      records,
      solution: this.solution === null
        ? null
        : this.solution.toString(),
      recordCount: this.recordCount,
      collisionChecks: this.collisionChecks
    };
  }
  

  restoreState(state) {
    if (!state || typeof state !== 'object') {
      throw new TypeError('Invalid Resolver state');
    }

    if (state.version !== STATE_VERSION) {
      throw new Error(
        `Unsupported Resolver state version: ${state.version}`
      );
    }

    if (!Array.isArray(state.records)) {
      throw new TypeError('Resolver records must be an array');
    }

    const recordCount = normalizeCounter(
      state.recordCount,
      'recordCount'
    );

    const collisionChecks = normalizeCounter(
      state.collisionChecks,
      'collisionChecks'
    );

    if (recordCount !== state.records.length) {
      throw new Error('Resolver record count mismatch');
    }

    const restoredStore = new Map();
    const seen = new Set();
    const restoredLog = [];


    for (const raw of state.records) {
      const rec = normalizeDP(raw, this.herdSize);
      const id = recordId(rec);

      if (seen.has(id)) {
        throw new Error('Duplicate DP in Resolver state');
      }

      seen.add(id);

      let group = restoredStore.get(rec.x);

      if (!group) {
        group = [];
        restoredStore.set(rec.x, group);
      }

      group.push(rec);
      restoredLog.push(rec);
    }

    let restoredSolution = null;

    if (state.solution !== null) {
      restoredSolution = toBigInt(
        state.solution,
        'Resolver solution'
      );

      if (restoredSolution < 0n) {
        throw new Error('Invalid Resolver solution');
      }

      if (!verifyKey(restoredSolution, this.Q)) {
        throw new Error(
          'Saved Resolver solution failed cryptographic verification'
        );
      }
    }

    // Replace current state only after the entire incoming state
    // has passed validation.
    this.dpStore = restoredStore;
    this.recordLog = restoredLog;
    this.solution = restoredSolution;
    this.recordCount = recordCount;
    this.collisionChecks = collisionChecks;

    return {
  restored: true,
  recordCount: this.recordCount,
  collisionChecks: this.collisionChecks,
  solved: this.solution !== null,
  solution: this.solution
};
    
  }

  getStats() {
    return {
      recordCount: this.recordCount,
      xGroups: this.dpStore.size,
      collisionChecks: this.collisionChecks,
      solved: this.solution !== null
    };
  }
}