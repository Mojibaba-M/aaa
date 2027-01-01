import { RESOURCE_PROFILES, normalizeResourceProfile } from './engine/resource-policy.js';
const API_FALLBACK = 'https://puzzle140-api.nathan-p140.workers.dev';
const API = location.hostname === 'localhost' ? 'http://localhost:8787' : API_FALLBACK;
const $ = (id) => document.getElementById(id);
const log = (s) => {
  const el = $('log');
  el.textContent += '\n' + s;
  el.scrollTop = el.scrollHeight;
};

const fmt = (n) => n >= 1e12 ? (n / 1e12).toFixed(2) + 'T'
  : n >= 1e9 ? (n / 1e9).toFixed(2) + 'G'
  : n >= 1e6 ? (n / 1e6).toFixed(2) + 'M'
  : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k'
  : String(Math.floor(n));

let cfg = null;
let worker = null;
let herdId = null;
let token = null;
let totalJumps = 0;
let lastWorkerJumps = 0;
let dpCount = 0;
let pending = [];
let inflightBatch = null;
let flushing = false;
let db = null;
let session = null;
let snapshotTimer = null;
let snapshotPending = false;
let snapshotTimeout = null;
let saveChain = Promise.resolve();
let stopping = false;
let dbReady = false;
let configCompatible = false;
let sessionInvalid = false;

// The local Resolver has its own durable history, independent of the
// session DP queue and server synchronization batches.
let LocalResolverClass = null;
let saveResolverState = null;
let loadResolverState = null;

let saveResolverDelta = null;
let resolverPersistedRecordCount = 0;

let verifyKeyLocal = null;
let resolverInstance = null;
let resolverQ = null;
let resolverFingerprint = null;
let resolverReady = false;
let resolverBlocked = false;
let resolverProcessingChain = Promise.resolve();
let dpPipelineChain = Promise.resolve();
// A rejected DP persistence chain must never be reused by a resumed Worker.
// Reloading replays the durable session queue into the independent Resolver.
let dpPipelineBlocked = false;
let resolverSolutionAnnounced = false;

const RESOLVER_ALGORITHM_VERSION = 1;
const RESOLVER_CHUNK_SIZE = 500;

const HEARTBEAT_MS = 900000;
const SNAPSHOT_MS = 15000;
const DB_NAME = 'puzzle140-local';
const DB_VERSION = 2;
const STORE = 'state';
const QUEUE_PREFIX = '__p140_dp_queue__:';
const QUEUE_CHUNK_SIZE = 128;
const SESSION_KEY = 'active-session';
const CONFIG_KEY = 'verified-config';

let sessionStorageKey = SESSION_KEY;
const TEST_SESSION_KEY = 'offline-integration-test';

const RESOURCE_PROFILE_KEY = 'puzzle140-resource-profile';
let selectedResourceProfile = (() => {
  try {
    return normalizeResourceProfile(localStorage.getItem(RESOURCE_PROFILE_KEY));
  } catch {
    return 'balanced';
  }
})();
let lastAppliedResourceProfile = null;

function effectiveResourceProfile() {
  // When the page is in the background, automatically yield more CPU time
  // to the user's other applications. Restore the selected mode on return.
  return document.visibilityState === 'hidden'
    ? 'low'
    : selectedResourceProfile;
}

function applyResourceProfile(forceLog = false) {
  const profileName = effectiveResourceProfile();
  const profile = RESOURCE_PROFILES[profileName];

  if (worker && profileName !== lastAppliedResourceProfile) {
    worker.postMessage({ type: 'resource-profile', profile: profileName });
    lastAppliedResourceProfile = profileName;
  }

  const selector = $('resource-profile');
  const status = $('resource-profile-status');
  if (selector && selector.value !== selectedResourceProfile) {
    selector.value = selectedResourceProfile;
  }
  if (status) {
    status.textContent = document.visibilityState === 'hidden'
      ? `${profile.label} (background)`
      : profile.label;
  }

  if (forceLog && worker) {
    log(`Resource mode: ${profile.label}${document.visibilityState === 'hidden' ? ' (background)' : ''}.`);
  }
}

function initializeResourceControls() {
  const selector = $('resource-profile');
  if (!selector) return;

  selector.value = selectedResourceProfile;
  selector.addEventListener('change', () => {
    selectedResourceProfile = normalizeResourceProfile(selector.value);
    try {
      localStorage.setItem(RESOURCE_PROFILE_KEY, selectedResourceProfile);
    } catch (error) {
      log('Resource preference could not be saved; this choice lasts for this tab only.');
    }
    lastAppliedResourceProfile = null;
    applyResourceProfile(true);
    log(`Saved resource preference: ${RESOURCE_PROFILES[selectedResourceProfile].label}.`);
  });

  applyResourceProfile(false);
}



initializeResourceControls();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('./sw.js')
      .then(registration => {
        log('Offline service worker registered.');
      })
      .catch(error => {
        log('Offline service worker registration failed: ' + error.message);
      });
  });
}

function isLocalSession(s = session) {
  return !!s && s.mode === 'local';
}

function isLinkedSession(s = session) {
  return !!s && Number.isSafeInteger(s.herdId) && s.herdId >= 0 &&
    typeof s.token === 'string' && s.token.length > 0;
}

function createLocalSession() {
  if (!cfg || !configCompatible && session) {
    throw new Error('A verified local configuration is required.');
  }
  if (session) throw new Error('A session already exists.');

  const engineId = crypto.getRandomValues(new Uint32Array(1))[0];
  session = {
    mode: 'local',
    herdId: null,
    token: null,
    engineHerdId: engineId,
    payout: validAddr(($('addr')?.value || '').trim()) ? $('addr').value.trim() : '',
    fingerprint: cfg.fingerprint,
    snapshot: null,
    pending: [],
    queueCount: 0,
    nextQueueChunkId: 0,
    inflightBatch: null,
    totalJumps: 0,
    dpCount: 0,
    savedAt: Date.now()
  };
  herdId = null;
  token = null;
  pending = [];
  session.pending = pending;
  inflightBatch = null;
  totalJumps = 0;
  dpCount = 0;
  $('k-herd').textContent = 'LOCAL';
  log('Created local-only session. No Herd was allocated and no server request was made.');
}

function validAddr(a) {
  return /^bc1[0-9a-z]{20,80}$/.test(a) ||
    /^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(a);
}

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = () => {
      const database = req.result;

      if (!database.objectStoreNames.contains(STORE)) {
        database.createObjectStore(STORE);
      }
    };

    req.onsuccess = () => {
      const database = req.result;

      database.onversionchange = () => {
        database.close();
        dbReady = false;
        log('Local database version changed. Connection closed safely.');
      };

      resolve(database);
    };

    req.onerror = () => reject(req.error);

    req.onblocked = () => {
      reject(new Error('Database upgrade blocked by another open tab.'));
    };
  });
}

function dbGet(key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
  });
}

function dbPut(key, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function dbDelete(key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(key);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}


function queueRecordKey(sessionKey, chunkId) {
  return QUEUE_PREFIX + encodeURIComponent(sessionKey) + ':' +
    String(chunkId).padStart(12, '0');
}

function dbPutSessionMetadata(key, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const get = store.get(key);
    get.onsuccess = () => {
      const previous = get.result || {};
      const copy = { ...value };
      delete copy.pending;
      copy.queueCount = Number.isSafeInteger(previous.queueCount)
        ? previous.queueCount
        : (Number.isSafeInteger(copy.queueCount) ? copy.queueCount : 0);
      copy.nextQueueChunkId = Number.isSafeInteger(previous.nextQueueChunkId)
        ? previous.nextQueueChunkId
        : (Number.isSafeInteger(copy.nextQueueChunkId) ? copy.nextQueueChunkId : 0);
      store.put(copy, key);
    };
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Session metadata transaction aborted'));
  });
}

function dbQueueAppend(sessionKey, dps, sessionRecord) {
  if (!Array.isArray(dps) || !dps.length) return Promise.resolve({ queueCount: 0, nextQueueChunkId: 0 });
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const get = store.get(sessionKey);
    let result = null;
    get.onsuccess = () => {
      const previous = get.result || sessionRecord || {};
      const chunkId = Number.isSafeInteger(previous.nextQueueChunkId)
        ? previous.nextQueueChunkId
        : 0;
      const queueCount = (Number.isSafeInteger(previous.queueCount) ? previous.queueCount : 0) + dps.length;
      const nextQueueChunkId = chunkId + 1;
      const record = {
        _p140QueueRecord: true,
        sessionKey,
        chunkId,
        dps: dps.map(dp => ({ ...dp }))
      };
      const metadata = { ...sessionRecord, queueCount, nextQueueChunkId };
      delete metadata.pending;
      store.put(record, queueRecordKey(sessionKey, chunkId));
      store.put(metadata, sessionKey);
      result = { queueCount, nextQueueChunkId };
    };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('DP append transaction aborted'));
  });
}

function dbQueueReset(sessionKey) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const prefix = QUEUE_PREFIX + encodeURIComponent(sessionKey) + ':';
    const range = IDBKeyRange.bound(prefix, prefix + '\uffff');
    const cursorReq = store.openCursor(range);
    const sessionReq = store.get(sessionKey);
    let cursorDone = false;
    let sessionReady = false;
    let failure = null;

    const finish = () => {
      if (!cursorDone || !sessionReady || failure) return;
      const record = sessionReq.result || {};
      record.queueCount = 0;
      record.nextQueueChunkId = 0;
      delete record.pending;
      store.put(record, sessionKey);
    };

    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor) {
        cursorDone = true;
        finish();
        return;
      }
      cursor.delete();
      cursor.continue();
    };
    sessionReq.onsuccess = () => {
      sessionReady = true;
      finish();
    };
    cursorReq.onerror = () => {
      failure = cursorReq.error || new Error('Could not scan durable DP queue');
      try { tx.abort(); } catch {}
    };
    sessionReq.onerror = () => {
      failure = sessionReq.error || new Error('Could not read session metadata');
      try { tx.abort(); } catch {}
    };
    tx.oncomplete = resolve;
    tx.onerror = () => reject(failure || tx.error);
    tx.onabort = () => reject(failure || tx.error || new Error('Test queue reset aborted'));
  });
}

function dbQueueReadAll(sessionKey) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const store = tx.objectStore(STORE);
    const prefix = QUEUE_PREFIX + encodeURIComponent(sessionKey) + ':';
    const range = IDBKeyRange.bound(prefix, prefix + '\uffff');
    const req = store.openCursor(range);
    const dps = [];
    let previousChunkId = -1;
    let failure = null;

    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;

      const row = cursor.value;
      if (
        !row ||
        row._p140QueueRecord !== true ||
        row.sessionKey !== sessionKey ||
        !Number.isSafeInteger(row.chunkId) ||
        row.chunkId < 0 ||
        row.chunkId <= previousChunkId ||
        cursor.key !== queueRecordKey(sessionKey, row.chunkId) ||
        !Array.isArray(row.dps) ||
        row.dps.length < 1
      ) {
        failure = new Error('Invalid durable DP queue chunk');
        try { tx.abort(); } catch {}
        return;
      }

      previousChunkId = row.chunkId;
      for (const dp of row.dps) dps.push(dp);
      cursor.continue();
    };
    req.onerror = () => {
      failure = req.error || new Error('Could not read durable DP queue');
      try { tx.abort(); } catch {}
    };
    tx.oncomplete = () => resolve(dps);
    tx.onerror = () => reject(failure || tx.error);
    tx.onabort = () => reject(failure || tx.error || new Error('DP queue read aborted'));
  });
}

function dbQueueMigrateLegacy(sessionKey, legacySession) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const get = store.get(sessionKey);
    let migrated = null;
    get.onsuccess = () => {
      const current = get.result;
      if (!current || !Array.isArray(current.pending)) {
        migrated = current;
        return;
      }
      const all = [
        ...(Array.isArray(current.inflightBatch?.dps) ? current.inflightBatch.dps : []),
        ...current.pending
      ];
      let chunkId = Number.isSafeInteger(current.nextQueueChunkId) ? current.nextQueueChunkId : 0;
      for (let offset = 0; offset < all.length; offset += QUEUE_CHUNK_SIZE) {
        const dps = all.slice(offset, offset + QUEUE_CHUNK_SIZE).map(dp => ({ ...dp }));
        const row = { _p140QueueRecord: true, sessionKey, chunkId, dps };
        store.put(row, queueRecordKey(sessionKey, chunkId));
        chunkId++;
      }
      migrated = { ...current, queueCount: all.length, nextQueueChunkId: chunkId };
      delete migrated.pending;
      store.put(migrated, sessionKey);
    };
    tx.oncomplete = () => resolve(migrated || legacySession);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Legacy DP queue migration aborted'));
  });
}

function dbQueueConsumeAndPutSession(sessionKey, expectedDps, sessionRecord) {
  const count = expectedDps.length;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const prefix = QUEUE_PREFIX + encodeURIComponent(sessionKey) + ':';
    const range = IDBKeyRange.bound(prefix, prefix + '\uffff');
    const cursorReq = store.openCursor(range);
    const sessionReq = store.get(sessionKey);
    let remaining = count;
    let cursorDone = false;
    let sessionReady = false;
    let failure = null;
    let result = null;

    const finish = () => {
      if (!cursorDone || !sessionReady || failure) return;
      if (remaining > 0) {
        failure = new Error('Durable DP queue is shorter than the acknowledged batch');
        tx.abort();
        return;
      }
      const previous = sessionReq.result || {};
      const previousCount = Number.isSafeInteger(previous.queueCount) ? previous.queueCount : 0;
      if (previousCount < count) {
        failure = new Error('Session queue count is shorter than the acknowledged batch');
        tx.abort();
        return;
      }
      const metadata = { ...sessionRecord };
      delete metadata.pending;
      metadata.queueCount = previousCount - count;
      metadata.nextQueueChunkId = Math.max(
        Number.isSafeInteger(metadata.nextQueueChunkId) ? metadata.nextQueueChunkId : 0,
        Number.isSafeInteger(previous.nextQueueChunkId) ? previous.nextQueueChunkId : 0
      );
      store.put(metadata, sessionKey);
      result = metadata.queueCount;
    };

    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor || remaining === 0) {
        cursorDone = true;
        finish();
        return;
      }

      const row = cursor.value;
      if (!row || row._p140QueueRecord !== true || row.sessionKey !== sessionKey || !Array.isArray(row.dps)) {
        failure = new Error('Invalid durable DP queue chunk');
        tx.abort();
        return;
      }

      let consumedFromChunk = 0;
      while (consumedFromChunk < row.dps.length && remaining > 0) {
        const actual = row.dps[consumedFromChunk];
        const expected = expectedDps[count - remaining];
        if (!expected || actual.x !== expected.x || actual.yParity !== expected.yParity ||
            actual.herdId !== expected.herdId || actual.tame !== expected.tame ||
            actual.index !== expected.index || actual.dist !== expected.dist) {
          failure = new Error('Durable DP queue prefix does not match the acknowledged batch');
          tx.abort();
          return;
        }
        consumedFromChunk++;
        remaining--;
      }

      if (consumedFromChunk === row.dps.length) {
        cursor.delete();
        cursor.continue();
      } else {
        cursor.update({ ...row, dps: row.dps.slice(consumedFromChunk) });
        cursorDone = true;
        finish();
      }
    };

    sessionReq.onsuccess = () => {
      sessionReady = true;
      finish();
    };
    cursorReq.onerror = () => { failure = cursorReq.error; tx.abort(); };
    sessionReq.onerror = () => { failure = sessionReq.error; tx.abort(); };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(failure || tx.error);
    tx.onabort = () => reject(failure || tx.error || new Error('DP acknowledgment transaction aborted'));
  });
}


function makeSessionRecord() {
  if (!session) return null;
  const copy = { ...session };
  delete copy.pending;
  copy.inflightBatch = inflightBatch
    ? {
        batchId: inflightBatch.batchId,
        dps: inflightBatch.dps.map(dp => ({ ...dp })),
        jumps: inflightBatch.jumps,
        createdAt: inflightBatch.createdAt
      }
    : null;
  // Keep the last checkpoint's jump count until a matching snapshot is persisted.
  // Live Worker progress is represented by the durable DP queue, not this checkpoint field.
  copy.totalJumps = Number.isSafeInteger(session.totalJumps) ? session.totalJumps : totalJumps;
  copy.dpCount = dpCount;
  copy.queueCount = Number.isSafeInteger(session.queueCount)
    ? session.queueCount
    : pending.length + (inflightBatch?.dps.length || 0);
  copy.nextQueueChunkId = Number.isSafeInteger(session.nextQueueChunkId)
    ? session.nextQueueChunkId
    : 0;
  copy.savedAt = Date.now();
  return copy;
}

function persist() {
  if (!session) return Promise.resolve();
  const copy = makeSessionRecord();
  const save = saveChain.then(() => dbPutSessionMetadata(sessionStorageKey, copy));
  saveChain = save.catch((e) => {
    log('LOCAL SAVE ERROR: ' + e.message);
  });
  return save;
}

function persistPendingQueue(dps) {
  if (!session || !Array.isArray(dps) || !dps.length) return Promise.resolve();
  const copy = makeSessionRecord();
  const save = saveChain.then(async () => {
    const result = await dbQueueAppend(sessionStorageKey, dps, copy);
    session.queueCount = result.queueCount;
    session.nextQueueChunkId = result.nextQueueChunkId;
  });
  saveChain = save.catch((e) => {
    log('LOCAL DP QUEUE SAVE ERROR: ' + e.message);
  });
  return save;
}

async function apiGet(path) {
  const r = await fetch(API + path);
  const ct = r.headers.get('content-type') || '';
  if (!r.ok || !ct.includes('json')) {
    throw new Error('Backend response is not JSON');
  }
  return r.json();
}



async function validateConfig(config) {
  if (!config || typeof config !== 'object') {
    throw new Error('Invalid configuration object');
  }

  if (
    typeof config.fingerprint !== 'string' ||
    typeof config.targetPubkey !== 'string' ||
    !/^[0-9a-f]{66}$/i.test(config.targetPubkey) ||
    !Number.isInteger(config.puzzle) ||
    !Number.isInteger(config.dpBits) ||
    config.dpBits < 1 ||
    config.dpBits > 256 ||
    !Number.isInteger(config.herdSize) ||
    config.herdSize < 2 ||
    config.herdSize % 2 !== 0
  ) {
    throw new Error('Invalid configuration fields');
  }

  for (const key of [
    'intervalStart',
    'intervalWidth',
    'spacing',
    'meanJump'
  ]) {
    if (
      typeof config[key] !== 'string' ||
      !/^[1-9]\d*$/.test(config[key])
    ) {
      throw new Error('Invalid configuration value: ' + key);
    }
  }

  const [response, kangarooModule, ecModule, paramsModule] =
    await Promise.all([
      fetch('./engine/jumptable.json'),
      import('./engine/kangaroo.js'),
      import('./engine/ec.js'),
      import('./engine/params.js')
    ]);

  if (!response.ok) {
    throw new Error('Local jump table unavailable');
  }

  const table = await response.json();

    if (
    config.puzzle !== paramsModule.PUZZLE ||
    config.targetPubkey.toLowerCase() !== paramsModule.TARGET_PUBKEY.toLowerCase() ||
    config.intervalStart !== paramsModule.A.toString() ||
    config.intervalWidth !== paramsModule.W.toString() ||
    config.spacing !== paramsModule.SPACING.toString() ||
    config.meanJump !== paramsModule.MEAN_JUMP.toString() ||
    config.herdSize !== paramsModule.HERD_SIZE
  ) {
    throw new Error(
      'Server configuration does not match local puzzle parameters'
    );
  }

  if (
    !table ||
    table.fingerprint !== config.fingerprint ||
    table.fingerprint !== paramsModule.CONFIG_FINGERPRINT ||
    table.meanJump !== config.meanJump ||
    !Array.isArray(table.sizes) ||
    !Array.isArray(table.points) ||
    table.sizes.length !== 32 ||
    table.points.length !== 32
  ) {
    throw new Error('Configuration and local jump table mismatch');
  }

  const expected = await kangarooModule.buildJumpTable(
    paramsModule.JUMP_SEED,
    BigInt(config.meanJump)
  );

  for (let i = 0; i < 32; i++) {
    if (
      typeof table.sizes[i] !== 'string' ||
      !/^[1-9]\d*$/.test(table.sizes[i]) ||
      BigInt(table.sizes[i]) !== expected.sizes[i]
    ) {
      throw new Error(
        'Invalid jump size at index ' + i
      );
    }

    if (
      typeof table.points[i] !== 'string' ||
      !/^[0-9a-f]{66}$/i.test(table.points[i])
    ) {
      throw new Error(
        'Invalid jump point encoding at index ' + i
      );
    }

    const actualPoint = ecModule.fromCompressed(
      table.points[i]
    );

    if (!ecModule.pequal(actualPoint, expected.points[i])) {
      throw new Error(
        'Jump point verification failed at index ' + i
      );
    }
  }

  ecModule.fromCompressed(config.targetPubkey);

  return true;
}



function validateSession(s, herdSize = null) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) {
    throw new Error('Invalid saved session object');
  }

  const localOnly = s.mode === 'local';
  const credentialsValid = localOnly
    ? (s.herdId === null && s.token === null &&
       Number.isSafeInteger(s.engineHerdId) && s.engineHerdId >= 0 &&
       typeof s.payout === 'string' &&
       (s.payout === '' || validAddr(s.payout)))
    : (Number.isSafeInteger(s.herdId) && s.herdId >= 0 &&
       typeof s.token === 'string' && s.token.length >= 1 &&
       s.token.length <= 512 && typeof s.payout === 'string' &&
       validAddr(s.payout));

  if (!credentialsValid || typeof s.fingerprint !== 'string' || s.fingerprint.length < 1) {
    throw new Error('Invalid saved session credentials');
  }
  if (s.engineHerdId !== undefined && (!Number.isSafeInteger(s.engineHerdId) || s.engineHerdId < 0)) {
    throw new Error('Invalid local engine Herd identifier');
  }

  const hasLegacyQueue = Array.isArray(s.pending);
  if (
    (!hasLegacyQueue && (!Number.isSafeInteger(s.queueCount) || s.queueCount < 0)) ||
    (s.queueCount !== undefined && (!Number.isSafeInteger(s.queueCount) || s.queueCount < 0)) ||
    (s.nextQueueChunkId !== undefined && (!Number.isSafeInteger(s.nextQueueChunkId) || s.nextQueueChunkId < 0)) ||
    !Number.isSafeInteger(s.totalJumps) ||
    s.totalJumps < 0 ||
    !Number.isSafeInteger(s.dpCount) ||
    s.dpCount < 0 ||
    !Number.isFinite(s.savedAt) ||
    s.savedAt <= 0
  ) {
    throw new Error('Invalid saved session counters or queue');
  }

  const validationQueue = hasLegacyQueue ? s.pending : [];
  for (let i = 0; i < validationQueue.length; i++) {
    const dp = validationQueue[i];

    if (
      !dp ||
      typeof dp !== 'object' ||
      typeof dp.x !== 'string' ||
      !/^[0-9a-fA-F]{64}$/.test(dp.x) ||
      !Number.isInteger(dp.yParity) ||
      ![0, 1].includes(dp.yParity) ||
      !Number.isSafeInteger(dp.herdId) || dp.herdId < 0 ||
      typeof dp.tame !== 'boolean' ||
      !Number.isSafeInteger(dp.index) ||
      dp.index < 0 ||
      (herdSize !== null && dp.index >= herdSize) ||
      typeof dp.dist !== 'string' ||
      !/^\d{1,60}$/.test(dp.dist)
    ) {
      throw new Error('Invalid saved DP at queue index ' + i);
    }
  }


  // Validate an in-flight batch.
  // Undefined is accepted for backward compatibility with older sessions.

  if (s.inflightBatch !== undefined && s.inflightBatch !== null) {
    const b = s.inflightBatch;

    if (
      !b ||
      typeof b !== 'object' ||
      !/^[a-zA-Z0-9_-]{16,80}$/.test(b.batchId) ||
      !Array.isArray(b.dps) ||
      b.dps.length < 1 ||
      b.dps.length > 128 ||
      !Number.isSafeInteger(b.jumps) ||
      b.jumps < 0 ||
      !Number.isFinite(b.createdAt) ||
      b.createdAt <= 0
    ) {
      throw new Error('Invalid in-flight batch');
    }

    for (let i = 0; i < b.dps.length; i++) {
      const dp = b.dps[i];

      if (
        !dp ||
        typeof dp !== 'object' ||
        typeof dp.x !== 'string' ||
        !/^[0-9a-fA-F]{64}$/.test(dp.x) ||
        !Number.isInteger(dp.yParity) ||
        ![0, 1].includes(dp.yParity) ||
        !Number.isSafeInteger(dp.herdId) || dp.herdId < 0 ||
        typeof dp.tame !== 'boolean' ||
        !Number.isSafeInteger(dp.index) ||
        dp.index < 0 ||
        (herdSize !== null && dp.index >= herdSize) ||
        typeof dp.dist !== 'string' ||
        !/^\d{1,60}$/.test(dp.dist)
      ) {
        throw new Error('Invalid in-flight DP at index ' + i);
      }
    }
  }


if (s.snapshot !== null && s.snapshot !== undefined) {
      const snap = s.snapshot;

    if (
      !snap ||
      typeof snap !== 'object' ||
      Array.isArray(snap) ||
      snap.version !== 1 ||
      typeof snap.configId !== 'string' ||
      !/^(0|[1-9]\d*)$/.test(snap.jumped) ||
      !Array.isArray(snap.points) ||
      !Array.isArray(snap.dist) ||
      !Array.isArray(snap.isTame)
    ) {
      throw new Error('Invalid snapshot structure');
    }
    console.log('JUMP DEBUG:', { totalJumps: s.totalJumps, snapshotJumped: snap.jumped });  
    if (BigInt(s.totalJumps) > BigInt(snap.jumped)) {

  throw new Error(`Jump mismatch: totalJumps=${s.totalJumps}, snapshotJumped=${snap.jumped}, difference=${BigInt(s.totalJumps)-BigInt(snap.jumped)}`);    
}

    if (
      herdSize !== null &&
      (
        snap.points.length !== herdSize ||
        snap.dist.length !== herdSize ||
        snap.isTame.length !== herdSize
      )
    ) {
      throw new Error('Snapshot herd size mismatch');
    }
  }

  return true;
}

function makeResolverFingerprint(config) {
  // Deliberately excludes herdId: Resolver history spans sessions and herds.
  // Every mathematical input and the Resolver algorithm version is included.
  return [
    'puzzle140-local-resolver',
    String(RESOLVER_ALGORITHM_VERSION),
    config.targetPubkey.toLowerCase(),
    BigInt(config.intervalStart).toString(),
    BigInt(config.intervalWidth).toString(),
    BigInt(config.spacing).toString(),
    String(config.herdSize)
  ].join('|');
}

function validateResolverDP(dp, index = -1) {
  const prefix = index >= 0 ? ` at index ${index}` : '';

  if (
    !dp || typeof dp !== 'object' || Array.isArray(dp) ||
    typeof dp.x !== 'string' || !/^[0-9a-f]{64}$/i.test(dp.x) ||
    !Number.isInteger(dp.yParity) || ![0, 1].includes(dp.yParity) ||
    !Number.isSafeInteger(dp.herdId) || dp.herdId < 0 ||
    typeof dp.tame !== 'boolean' ||
    !Number.isSafeInteger(dp.index) || dp.index < 0 ||
    !cfg || dp.index >= cfg.herdSize ||
    typeof dp.dist !== 'string' || !/^\d{1,60}$/.test(dp.dist)
  ) {
    throw new Error('Invalid six-field Resolver DP' + prefix);
  }

  return {
    x: dp.x.toLowerCase(),
    yParity: dp.yParity,
    herdId: dp.herdId,
    tame: dp.tame,
    index: dp.index,
    dist: dp.dist
  };
}

async function initializeLocalResolver() {
  if (!dbReady || !db || !cfg) {
    throw new Error('Database and verified configuration are required for LocalResolver.');
  }

  const [resolverModule, storeModule, ecModule, kangarooModule] = await Promise.all([
    import('./engine/local-resolver.js'),
    import('./engine/local-resolver-store.js'),
    import('./engine/ec.js'),
    import('./engine/kangaroo.js')
  ]);

  LocalResolverClass = resolverModule.LocalResolver;
  saveResolverState = storeModule.saveResolverState;
  loadResolverState = storeModule.loadResolverState;
  saveResolverDelta = storeModule.saveResolverDelta;
  verifyKeyLocal = kangarooModule.verifyKey;

  if (
    typeof LocalResolverClass !== 'function' ||
    typeof saveResolverState !== 'function' ||
    typeof loadResolverState !== 'function' ||
    typeof saveResolverDelta !== 'function' ||
    typeof verifyKeyLocal !== 'function'
  ) {
    throw new Error('LocalResolver module exports are incomplete.');
  }

  resolverQ = ecModule.fromCompressed(cfg.targetPubkey);
  const resolverCfg = {
    A: BigInt(cfg.intervalStart),
    W: BigInt(cfg.intervalWidth),
    spacing: BigInt(cfg.spacing),
    herdSize: cfg.herdSize
  };

  resolverFingerprint = makeResolverFingerprint(cfg);
  resolverInstance = new LocalResolverClass({ cfg: resolverCfg, Q: resolverQ });

  const verifySolution = key => verifyKeyLocal(BigInt(key), resolverQ);
  const loaded = await loadResolverState(db, {
    fingerprint: resolverFingerprint,
    verifySolution
  });


  if (loaded.status === 'restored') {
  const restoredCount = loaded.state?.recordCount;

  if (
    !Number.isSafeInteger(restoredCount) ||
    restoredCount < 0
  ) {
    throw new Error(
      'Restored LocalResolver record count is invalid.'
    );
  }

  resolverPersistedRecordCount = restoredCount;
} else {
  resolverPersistedRecordCount = 0;
}



  if (loaded.status === 'restored') {
    const restored = resolverInstance.restoreState(loaded.state);
    if (!restored || restored.restored !== true) {
      throw new Error('LocalResolver rejected its persisted state.');
    }
    resolverSolutionAnnounced = !!loaded.state.solution;
    log(
      'LocalResolver restored: ' +
      restored.recordCount.toLocaleString() +
      ' records; collision checks: ' +
      restored.collisionChecks.toLocaleString() + '.'
    );
  } else if (loaded.status === 'empty') {
    log('LocalResolver storage is empty. A new independent DP history will be created.');
  } else {
    const reason = loaded.reason || loaded.status || 'unknown storage state';
    throw new Error('LocalResolver state is ' + loaded.status + ': ' + reason + '. Existing data was preserved.');
  }

  resolverReady = true;
  resolverBlocked = false;
}


async function persistLocalResolverState() {
  if (
    !resolverReady ||
    resolverBlocked ||
    !resolverInstance ||
    !db ||
    typeof saveResolverDelta !== 'function'
  ) {
    throw new Error('LocalResolver is not ready for delta persistence');
  }

  const delta = resolverInstance.exportDelta(
    resolverPersistedRecordCount
  );

  const result = await saveResolverDelta(db, {
    fingerprint: resolverFingerprint,
    delta,
    verifySolution: key => verifyKeyLocal(BigInt(key), resolverQ),
    chunkSize: RESOLVER_CHUNK_SIZE
  });

  if (!result || result.saved !== true) {
    throw new Error('LocalResolver delta persistence failed');
  }

  resolverPersistedRecordCount = delta.recordCount;

  if (delta.solution !== null && !resolverSolutionAnnounced) {
    resolverSolutionAnnounced = true;
    log(
      '*** LOCAL SOLUTION VERIFIED AND DURABLY SAVED: ' +
      delta.solution +
      ' ***'
    );
  }

  return result;
}


function processLocalDPs(dps) {
  if (!Array.isArray(dps) || dps.length === 0) return Promise.resolve();

  // Browser lifecycle tests use a deliberately isolated session key. Their
  // synthetic/real test DPs must never enter the user's permanent Resolver.
  if (sessionStorageKey === TEST_SESSION_KEY) return Promise.resolve();

  const task = resolverProcessingChain.then(async () => {
    if (!resolverReady || resolverBlocked || !resolverInstance) {
      throw new Error('LocalResolver is unavailable or blocked.');
    }

    for (let i = 0; i < dps.length; i++) {
      const dp = validateResolverDP(dps[i], i);
      resolverInstance.ingest(dp);
    }

    // Persist even when every input was a duplicate. This makes the call a
    // durability barrier before any corresponding DP can be submitted.
    const saved = await persistLocalResolverState();
    if (saved.records !== undefined) {
      log('LocalResolver durable history: ' + saved.records.toLocaleString() + ' records.');
    }
    return saved;
  });

  resolverProcessingChain = task.catch(error => {
    resolverBlocked = true;
    resolverReady = false;
    log('CRITICAL LOCAL RESOLVER ERROR: ' + (error?.message || String(error)));
    log('Resolver sync and further hunting are blocked. The session DP queue remains preserved.');
    if (worker && !stopping) stopWorker();
    updateStartAvailability();
    updateSyncStatus();
    throw error;
  });

  return resolverProcessingChain;
}

async function replaySavedDPsIntoResolver() {
  await dpPipelineChain;
  if (!session || sessionInvalid) return;

  const replay = [];
  // The in-flight batch predates the remaining pending queue.
  if (inflightBatch?.dps?.length) replay.push(...inflightBatch.dps);
  if (pending.length) replay.push(...pending);

  if (!replay.length) return;

  await processLocalDPs(replay);
  log('Crash-recovery replay complete: ' + replay.length.toLocaleString() + ' queued DPs checked against LocalResolver.');
}

async function boot() {
  try {
    db = await openDB();
    dbReady = true;

    session = await dbGet(SESSION_KEY);

if (session) {
  try {
    validateSession(session);
    if (Array.isArray(session.pending)) {
      session = await dbQueueMigrateLegacy(SESSION_KEY, session);
    }

    herdId = isLinkedSession(session) ? session.herdId : null;
    token = isLinkedSession(session) ? session.token : null;

    inflightBatch = session.inflightBatch
      ? {
          batchId: session.inflightBatch.batchId,
          dps: session.inflightBatch.dps.map(dp => ({ ...dp })),
          jumps: session.inflightBatch.jumps,
          createdAt: session.inflightBatch.createdAt
        }
      : null;

    const durableQueue = await dbQueueReadAll(SESSION_KEY);
    if (durableQueue.length !== session.queueCount) {
      throw new Error('Durable DP queue count does not match session metadata');
    }
    const inflightCount = inflightBatch?.dps.length || 0;
    if (inflightCount > durableQueue.length) {
      throw new Error('In-flight batch is missing from the durable DP queue');
    }
    if (inflightBatch) {
      for (let i = 0; i < inflightCount; i++) {
        const a = durableQueue[i];
        const b = inflightBatch.dps[i];
        if (a.x !== b.x || a.yParity !== b.yParity || a.herdId !== b.herdId ||
            a.tame !== b.tame || a.index !== b.index || a.dist !== b.dist) {
          throw new Error('In-flight batch does not match the durable DP queue prefix');
        }
      }
    }
    pending = durableQueue.slice(inflightCount);
    for (let i = 0; i < durableQueue.length; i++) {
      const dp = durableQueue[i];
      if (!dp || typeof dp !== 'object' || Array.isArray(dp) ||
          typeof dp.x !== 'string' || !/^[0-9a-fA-F]{64}$/.test(dp.x) ||
          !Number.isInteger(dp.yParity) || ![0, 1].includes(dp.yParity) ||
          !Number.isSafeInteger(dp.herdId) || dp.herdId < 0 ||
          typeof dp.tame !== 'boolean' || !Number.isSafeInteger(dp.index) ||
          dp.index < 0 || (Number.isSafeInteger(cfg?.herdSize) && dp.index >= cfg.herdSize) ||
          typeof dp.dist !== 'string' || !/^\d{1,60}$/.test(dp.dist)) {
        throw new Error('Invalid durable DP at queue index ' + i);
      }
    }
    session.pending = pending;
    session.queueCount = durableQueue.length;
    session.nextQueueChunkId = Number.isSafeInteger(session.nextQueueChunkId) ? session.nextQueueChunkId : 0;

totalJumps = session.totalJumps;
dpCount = session.dpCount;

if (inflightBatch) {
  log('Recovered in-flight batch: ' + inflightBatch.batchId);
  log('Recovered batch DPs: ' + inflightBatch.dps.length);
}

    $('k-herd').textContent = isLinkedSession(session) ? ('#' + herdId) : 'LOCAL';
    $('k-dps').textContent = dpCount;
    $('addr').value = session.payout || '';

    log(isLinkedSession(session) ? ('Local session found: Herd #' + herdId) : 'Local-only session found. No server Herd is attached.');
    log('Saved DP queue: ' + pending.length);
    log('Saved jumps awaiting submission: ' + fmt(totalJumps));
  } catch (e) {
    sessionInvalid = true;
    configCompatible = false;

    log('SAVED SESSION INVALID: ' + e.message);
    log('Resume and new Herd allocation are blocked.');
    log('Original IndexedDB record has been preserved.');
  }
}


    } catch (e) {
    dbReady = false;
    sessionInvalid = true;
    configCompatible = false;

    log('LOCAL DATABASE ERROR: ' + e.message);
    log('Hunting and Herd allocation blocked.');
    log('Existing local data has not been deleted.');
  }

  if (dbReady) {
    try {
      cfg = await apiGet('/api/config');
      await validateConfig(cfg);
      await dbPut(CONFIG_KEY, cfg);

      log('Online configuration validated and saved locally.');
    } catch (onlineError) {
      log('Online configuration unavailable: ' + onlineError.message);

      try {
        const cachedConfig = await dbGet(CONFIG_KEY);

        if (!cachedConfig) {
          throw new Error('No previously saved configuration');
        }

        await validateConfig(cachedConfig);
        cfg = cachedConfig;

        log('Using previously verified local configuration.');
      } catch (localError) {
        cfg = null;
        log('Offline configuration unavailable: ' + localError.message);
      }
    }
  }

  if (cfg) {
    $('k-fp').textContent = cfg.fingerprint.slice(0, 30) + '...';
    $('k-size').textContent = cfg.herdSize.toLocaleString();

       if (session && !sessionInvalid) {
      try {
        validateSession(session, cfg.herdSize);
      } catch (e) {
        sessionInvalid = true;
        log('SAVED SESSION VALIDATION FAILED: ' + e.message);
      }
    }

    configCompatible =
      !sessionInvalid &&
      (!session || session.fingerprint === cfg.fingerprint);


    if (!configCompatible) {
      log('WARNING: Saved session configuration differs.');
      log('Resume blocked.');
    } else {
      log('Config ready. Puzzle ' + cfg.puzzle);
    }
  } else {
    configCompatible = false;
  }

  if (cfg && dbReady) {
    try {
      await initializeLocalResolver();
      await replaySavedDPsIntoResolver();
      log('LocalResolver ready. Resume and synchronization durability gates are active.');
    } catch (resolverError) {
      resolverReady = false;
      resolverBlocked = true;
      configCompatible = false;
      log('LOCAL RESOLVER INITIALIZATION FAILED: ' + resolverError.message);
      log('No Resolver data was deleted. Hunting and synchronization remain blocked.');
    }
  } else {
    resolverReady = false;
    resolverBlocked = true;
  }

  refreshStats();
  setInterval(refreshStats, 60000);

    $('s-engine').textContent = 'CPU';

  updateStartAvailability();
  updateNetworkUI();
}


function updateLocalStats(jumps) {
  const n = Number(jumps);
  if (!Number.isFinite(n) || n < 0) return;
  document.getElementById('s-total').textContent = fmt(n);
  const frac = n / 1.2e21;
  document.getElementById('s-prog').textContent = (frac * frac * 100) < 0.000001 ? '< 0.000001%' : (frac * frac * 100).toExponential(1) + '%';
}

async function refreshStats() {
  // Remote statistics are unavailable offline.
  // Keep the last displayed values without generating network errors.
  if (!isLinkedSession(session)) return;
  if (!navigator.onLine) return;

  try {
    const s = await apiGet('/api/stats');

    $('s-herds').textContent = s.activeHerds ?? '—';
    $('s-dps').textContent = fmt(s.dpsStored || 0);
    $('s-total').textContent = fmt(s.jumpsTotal || 0);

    const frac = (s.jumpsTotal || 0) / 1.2e21;
    $('s-prog').textContent =
      (frac * frac * 100) < 0.000001
        ? '< 0.000001%'
        : (frac * frac * 100).toExponential(1) + '%';

    if (s.solved) {
      log('*** SOLVED ' + new Date(s.solved.at).toISOString());
    }
  } catch {
    // Statistics are optional and must never interrupt local computation.
  }
}




async function allocateHerd(addr) {
  if (sessionInvalid) throw new Error('Saved session is invalid. Herd allocation blocked.');
  if (!session || !isLocalSession(session)) {
    throw new Error('Only a local-only session can be linked to a new Herd.');
  }
  if (!dbReady || !db) throw new Error('Local database is not ready. Herd allocation blocked.');
  if (!navigator.onLine || !API) throw new Error('Online connection required for Herd allocation.');
  if (!validAddr(addr)) throw new Error('Invalid Bitcoin payout address.');
  if (!cfg || session.fingerprint !== cfg.fingerprint) throw new Error('Local session configuration mismatch.');

  const response = await fetch(API + '/api/herd', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ payout: addr, label: $('label').value.trim() || null })
  });
  const r = await response.json();
  if (!response.ok || r.error) throw new Error(r.error || 'Herd allocation failed');
  if (!Number.isInteger(r.herdId) || r.herdId < 0 || typeof r.token !== 'string' || !r.token || !r.config || typeof r.config.fingerprint !== 'string') {
    throw new Error('Invalid herd allocation response');
  }

  // Never attach local work to a server Herd using a different puzzle configuration.
  await validateConfig(r.config);
  if (r.config.fingerprint !== session.fingerprint) {
    throw new Error('Server configuration differs from the local session. Local work remains untouched; the newly allocated remote Herd was not linked.');
  }

  session.mode = 'linked';
  session.herdId = r.herdId;
  session.token = r.token;
  session.payout = addr;
  herdId = r.herdId;
  token = r.token;
  await dbPut(CONFIG_KEY, r.config);
  cfg = r.config;
  configCompatible = true;
  await persist();
  $('k-herd').textContent = '#' + herdId;
  log('Local session linked to new Herd #' + herdId + '. Existing DP queue and Kangaroo snapshot were preserved.');
}

function updateSyncStatus() {
  const network = $('k-network');
  const pendingDisplay = $('k-pending');
  const batchDisplay = $('k-batch');
  const syncButton = $('sync');

  if (!network || !pendingDisplay || !batchDisplay || !syncButton) {
    return;
  }const online = navigator.onLine;

  const pendingCount = Array.isArray(pending)
    ? pending.length
    : 0;

  const inflightCount =
    inflightBatch && Array.isArray(inflightBatch.dps)
      ? inflightBatch.dps.length
      : 0;

  const totalWaiting = pendingCount + inflightCount;

  network.textContent = online
    ? 'Online (network detected)'
    : 'Offline';

  pendingDisplay.textContent =
    totalWaiting.toLocaleString();

  if (inflightBatch) {
    batchDisplay.textContent =
      'Awaiting confirmation · ' +
      inflightCount.toLocaleString() +
      ' DPs';
  } else if (pendingCount > 0) {
    batchDisplay.textContent =
      'Local queue · ' +
      pendingCount.toLocaleString() +
      ' DPs';
  } else {
    batchDisplay.textContent = 'No pending batch';
  }

  const hasQueue = totalWaiting > 0;
  const canLinkLocal = isLocalSession() && validAddr(($('addr')?.value || '').trim());
  const canSync = online && !!API && dbReady && !!db && !!session &&
    resolverReady && !resolverBlocked &&
    (isLinkedSession() || canLinkLocal) && hasQueue && !flushing;

  syncButton.disabled = !canSync;
  syncButton.textContent = flushing
    ? 'Synchronizing…'
    : !online
      ? 'Offline · saved locally'
      : isLocalSession() && hasQueue
        ? 'Register Herd & sync'
        : inflightBatch
          ? 'Retry saved batch'
          : hasQueue
            ? 'Sync pending data'
          : 'No pending data';
}


function updateStartAvailability() {
  const pendingCount = Array.isArray(session?.pending)
    ? session.pending.length
    : 0;

  const sessionWorkWithoutSnapshot =
    !!session &&
    !session.snapshot &&
    (
      (Number.isSafeInteger(session.totalJumps) && session.totalJumps > 0) ||
      (Number.isSafeInteger(session.dpCount) && session.dpCount > 0) ||
      pendingCount > 0 ||
      !!session.inflightBatch
    );

  const blocked =
    !dbReady ||
    !db ||
    sessionInvalid ||
    !configCompatible ||
    !cfg ||
    !resolverReady ||
    resolverBlocked ||
    dpPipelineBlocked ||
    sessionWorkWithoutSnapshot;

  $('start').disabled = blocked;

  if (sessionInvalid || !configCompatible || sessionWorkWithoutSnapshot) {
    $('start').textContent = 'Resume blocked';
  } else if (session) {
    $('start').textContent = isLocalSession()
      ? 'Resume local search'
      : 'Resume saved herd';
  } else {
    $('start').textContent = 'Start hunting';
  }
}

async function startWorker(workerConfig = cfg) {
  // Local database must be available.
  if (!dbReady || !db) {
    throw new Error('Local database is not ready. Hunting blocked.');
  }

  // Never start from an invalid saved session.
  if (sessionInvalid) {
    throw new Error('Saved session is invalid. Hunting blocked.');
  }

  // A verified configuration and an existing session are mandatory.
  if (!configCompatible) {
    throw new Error('Configuration mismatch. Resume blocked.');
  }

  if (dpPipelineBlocked) {
    throw new Error('DP persistence pipeline failed. Reload the page to replay the saved queue before resuming.');
  }

  if (!resolverReady || resolverBlocked || !resolverInstance) {
    throw new Error('LocalResolver is not ready. Hunting is blocked to protect DP history.');
  }

  if (!cfg || !session) {
    throw new Error('Local session or verified configuration missing.');
  }

  // Revalidate the complete session immediately before worker startup.
  validateSession(session, cfg.herdSize);

  if (isLinkedSession(session) && (session.herdId !== herdId || session.token !== token)) {
    throw new Error('Active session credentials do not match saved session.');
  }
  if (isLocalSession(session) && (herdId !== null || token !== null)) {
    throw new Error('Local-only session unexpectedly contains remote credentials.');
  }

  if (session.fingerprint !== cfg.fingerprint) {
    throw new Error('Configuration fingerprint mismatch.');
  }

  // Never initialize a fresh Kangaroo when previous work exists
  // but its exact snapshot is missing.
  if (
    !session.snapshot &&
    (
      session.totalJumps > 0 ||
      session.dpCount > 0 ||
      session.pending.length > 0 ||
      !!session.inflightBatch
    )
  ) {
    throw new Error(
      'Saved work exists but its Kangaroo snapshot is missing. Resume blocked to protect existing progress.'
    );
  }

  stopping = false;
  lastWorkerJumps = 0;

  worker = new Worker('./cpu-worker.js', { type: 'module' });

  worker.onmessage = (e) => {
  onWorker(e);

  if (typeof window.__p140TestObserver === 'function') {
    window.__p140TestObserver(e.data);
  }
};

  worker.onerror = (e) => {
    log('WORKER CRASH: ' + (e.message || 'Unknown worker error'));

    clearInterval(snapshotTimer);
    snapshotTimer = null;
    snapshotPending = false;

    clearTimeout(snapshotTimeout);
    snapshotTimeout = null;

    if (worker) {
      worker.terminate();
      worker = null;
      lastAppliedResourceProfile = null;
    }

    stopping = false;

updateStartAvailability();
  if (typeof updateSyncStatus === 'function') updateSyncStatus();
  
  $('stop').disabled = true;

    log('Worker terminated after crash.');
    log('Last successfully saved local state was preserved.');
  };

  // Register handlers before sending the profile message; the Worker may
  // acknowledge its selected pacing as soon as its module has loaded.
  if (typeof lastAppliedResourceProfile !== 'undefined') {
    lastAppliedResourceProfile = null;
  }
  if (typeof applyResourceProfile === 'function') {
    applyResourceProfile(false);
  }

  worker.postMessage({
    type: 'init',
    config: workerConfig,
    herdId: Number.isSafeInteger(session.engineHerdId) ? session.engineHerdId : herdId,
    snapshot: session.snapshot || null
  });

  log(
    session.snapshot
      ? 'Restoring saved Kangaroo state...'
      : 'Initializing new Kangaroo herd...'
  );
}



$('start').onclick = async () => {
  if (worker) return;
  $('start').disabled = true;
  if (!dbReady || !db) {
    log('START BLOCKED: Local database is not ready.');
    updateStartAvailability();
    return;
  }

  try {
    if (sessionInvalid) throw new Error('Saved session is invalid. Starting is blocked.');
    if (!cfg) throw new Error('No verified configuration is available locally. Connect once to cache the configuration before first offline use.');

    if (session) {
      if (session.fingerprint !== cfg.fingerprint) throw new Error('Saved session configuration does not match the verified local configuration.');
      herdId = isLinkedSession(session) ? session.herdId : null;
      token = isLinkedSession(session) ? session.token : null;
      log(isLinkedSession(session) ? ('Resuming existing Herd #' + herdId) : 'Resuming local-only session. No server request will be made.');
    } else {
      createLocalSession();
      await persist();
    }

    $('k-herd').textContent = isLinkedSession(session) ? ('#' + herdId) : 'LOCAL';
    await startWorker();
  } catch (e) {
    log('START FAILED: ' + e.message);
    updateStartAvailability();
  }
};

function requestSnapshot() {
  if (!worker || stopping || snapshotPending) return;

  snapshotPending = true;

  snapshotTimeout = setTimeout(() => {
    snapshotTimeout = null;

    if (!snapshotPending) return;

    snapshotPending = false;

    log('SNAPSHOT TIMEOUT: Worker did not respond within 30 seconds.');
    log('Stopping Worker to preserve the last saved state.');

    stopWorker();
  }, 30000);

  try {
    worker.postMessage({ type: 'snapshot' });
  } catch (e) {
    clearTimeout(snapshotTimeout);
    snapshotTimeout = null;
    snapshotPending = false;

    log('SNAPSHOT REQUEST ERROR: ' + e.message);
    stopWorker();
  }
}


function onWorker(e) {
  const m = e.data;

  if (m.type === 'error') {
  log('WORKER ERROR: ' + m.error);

  clearInterval(snapshotTimer);
  snapshotTimer = null;
  snapshotPending = false;
  clearTimeout(snapshotTimeout);
  snapshotTimeout = null;

  if (worker) {
    worker.terminate();
    worker = null;
  }

  stopping = false;

  updateStartAvailability();
  $('stop').disabled = true;

  log('Worker terminated. No snapshot was taken after the error.');
  log('Last saved local snapshot preserved.');

  return;
}

  
  if (m.type === 'ready') {
    lastWorkerJumps = m.jumps;
    if (!isLinkedSession(session)) updateLocalStats(m.jumps);
    

    $('k-self').innerHTML = '<span class="badge on">verified</span>';
    $('stop').disabled = false;
    $('start').disabled = true;

    log('Kangaroo ready. Hunting.');

    worker.postMessage({ type: 'start' });

    clearInterval(snapshotTimer);
    snapshotTimer = setInterval(requestSnapshot, SNAPSHOT_MS);

    return;
  }

  if (m.type === 'progress') {
    const delta = m.jumps - lastWorkerJumps;

    if (delta >= 0) totalJumps += delta;
    lastWorkerJumps = m.jumps;
    if (!isLinkedSession(session)) updateLocalStats(m.jumps);

    $('s-rate').textContent = fmt(m.rate);

    if (m.dps && m.dps.length) {

     pending.push(...m.dps);
     if (session) session.pending = pending;
     dpCount += m.dps.length;
     $('k-dps').textContent = dpCount;

    if (typeof updateSyncStatus === 'function') updateSyncStatus();

  log('New distinguished points: ' + m.dps.length);

  
  const queueSave = persistPendingQueue(m.dps);
  dpPipelineChain = dpPipelineChain
    .then(() => queueSave)
    .then(() => processLocalDPs(m.dps));

  dpPipelineChain
    .then(() => {
      if (worker && !stopping && !snapshotPending) {
        requestSnapshot();
      }
    })
    .catch((e) => {
      dpPipelineBlocked = true;
      log('CRITICAL: DP queue / LocalResolver persistence failed: ' + e.message);
      log('Stopping Worker. Reload is required so the durable queue can be replayed safely.');
      stopWorker();
      updateStartAvailability();
      updateSyncStatus();
    });


// TEMP: automatic DP submission paused for diagnosis  
  }

    return;
  }

  if (m.type === 'snapshot') {
    snapshotPending = false;
    clearTimeout(snapshotTimeout);
    snapshotTimeout = null;
  if (m.error || !m.snapshot) {
    log(
      'SNAPSHOT REQUEST FAILED: ' +
      (m.error || 'Worker returned an empty snapshot')
    );

    log('Stopping Worker to preserve the last saved state.');
    stopWorker();

    return;
  }

  if (!session) {
    log('SNAPSHOT SAVE BLOCKED: Local session is missing.');
    stopWorker();
    return;
  }

  session.snapshot = m.snapshot;
  session.totalJumps = totalJumps;
  session.dpCount = dpCount;
  session.pending = pending;

  dpPipelineChain
    .then(() => resolverProcessingChain)
    .then(() => persist())
    .catch((e) => {
      log('SNAPSHOT / RESOLVER SAVE FAILED: ' + e.message);
      stopWorker();
    });

  return;
}

if (m.type === 'stopped') {
  clearInterval(snapshotTimer);
  snapshotTimer = null;
  snapshotPending = false;
  clearTimeout(snapshotTimeout);
  snapshotTimeout = null;

  if (m.snapshot && session) {
    session.snapshot = m.snapshot;
  }

  if (session) {
    session.totalJumps = totalJumps;
    session.dpCount = dpCount;
    session.pending = pending;
  }

    if (worker) {
    worker.terminate();
    worker = null;
  }

  dpPipelineChain
    .then(() => resolverProcessingChain)
    .then(() => persist())
    .then(() => {
      if (worker) {
        worker.terminate();
        worker = null;
      }

      stopping = false;
      updateStartAvailability();
      $('stop').disabled = true;

      log('Stopped. Session and LocalResolver state are saved.');
    })
    .catch(async (e) => {
      stopping = false;
      $('start').disabled = true;
      $('stop').disabled = true;

      // Retry the session checkpoint independently. Even if Resolver storage
      // failed, the pending/in-flight DP queue is the recovery source of truth.
      try {
        await persist();
        log('Session DP queue checkpoint retry succeeded.');
      } catch (sessionSaveError) {
        log('SESSION QUEUE CHECKPOINT RETRY FAILED: ' + sessionSaveError.message);
      }

      if (worker) {
        worker.terminate();
        worker = null;
      }

      log('FINAL SESSION / RESOLVER SAVE FAILED: ' + e.message);
      log('Resume and synchronization remain blocked until Resolver recovery succeeds.');
      updateStartAvailability();
      updateSyncStatus();
    });

  return;
}
}


function stopWorker() {
  if (!worker || stopping) return;

  stopping = true;

  try {
    worker.postMessage({ type: 'stop' });
  } catch (e) {
    stopping = false;

    log('STOP REQUEST FAILED: ' + e.message);
    log('Worker state is preserved. Stop can be retried.');
  }
}

$('stop').onclick = stopWorker;


async function flush() {
  // Submission is manual only. Network restoration never sends DPs by itself.
  if (!API) {
    log('DP submission blocked: no API endpoint is configured.');
    updateSyncStatus();
    return;
  }

  if (flushing || !dbReady || !db || !session) return;

  if (!inflightBatch && !pending.length) {
    return;
  }

  if (dpPipelineBlocked) {
    log('DP submission blocked: the DP persistence pipeline failed. Reload to replay the saved queue.');
    updateSyncStatus();
    return;
  }

  if (!resolverReady || resolverBlocked || !resolverInstance) {
    log('DP submission blocked: LocalResolver is not ready.');
    updateSyncStatus();
    return;
  }

  if (!navigator.onLine) {
    await persist();
    updateSyncStatus();
    return;
  }

  flushing = true;
  updateSyncStatus();

  try {
    // Never submit a DP until its Resolver history is durable locally.
    await dpPipelineChain;
    await resolverProcessingChain;
    if (inflightBatch?.dps?.length) {
      await processLocalDPs(inflightBatch.dps);
    } else if (pending.length) {
      await processLocalDPs(pending.slice(0, 128));
    }

    // Linking is explicit: it happens only when the user presses the Sync button.
    if (!isLinkedSession()) {
      const addr = ($('addr')?.value || '').trim();
      if (!isLocalSession() || !validAddr(addr)) {
        throw new Error('Enter a valid payout address before registering this local session for sync.');
      }
      await allocateHerd(addr);
    }

    if (herdId === null || !token) throw new Error('Remote Herd credentials are unavailable.');

    // Create a batch only if no previous batch is awaiting confirmation.
    if (!inflightBatch) {
      const batch = pending.slice(0, 128);

      if (!batch.length) return;

      // The append-only queue already contains these DPs durably.
      // Confirm Resolver history before creating/sending the batch.
      await processLocalDPs(batch);

      inflightBatch = {
        batchId: crypto.randomUUID(),
        dps: batch.map(dp => ({ ...dp })),
        jumps: totalJumps,
        createdAt: Date.now()
      };
      session.inflightBatch = inflightBatch;

      // Remove from pending only after creating the durable batch.
      pending = pending.slice(batch.length);
      session.pending = pending;
      totalJumps = 0;
      // Submitted jumps now belong to the durable in-flight batch.
      session.totalJumps = 0;

      // Persist before making any network request.
      await persist();
    }

    const batch = inflightBatch;

    log(
      'Submitting batch ' +
      batch.batchId +
      ' with ' +
      batch.dps.length +
      ' DPs.'
    );

    const response = await fetch(API + '/api/dp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        herdId,
        token,
        batchId: batch.batchId,
        dps: batch.dps,
        jumps: batch.jumps
      })
    });

    const responseText = await response.text();

    let result = {};

    try {
      result = responseText
        ? JSON.parse(responseText)
        : {};
    } catch {
      throw new Error('Server returned invalid JSON');
    }

    if (!response.ok) {
      throw new Error(
        'HTTP ' +
        response.status +
        ': ' +
        (result.error || responseText || 'Unknown error')
      );
    }

    if (result.batchId !== undefined && result.batchId !== batch.batchId) {
      throw new Error('Server acknowledgment batch ID mismatch');
    }

    // HTTP 202 means the batch is still being processed.
    if (
      result.retry === true ||
      !Number.isSafeInteger(result.accepted) ||
      result.accepted < 0
    ) {
      throw new Error(
        result.error || 'Batch has not been confirmed yet'
      );
    }

    if (result.accepted > batch.dps.length) {
      throw new Error('Invalid accepted DP count');
    }

    // Clear only the exact batch that was acknowledged.
    if (inflightBatch?.batchId !== batch.batchId) {
      throw new Error('In-flight batch identity changed');
    }

       // Remove the acknowledged prefix and clear inflightBatch in one
    // IndexedDB transaction. A crash can therefore never lose the batch.
    const acknowledgedBatch = inflightBatch;
    inflightBatch = null;
    session.inflightBatch = null;
    session.pending = pending;
    const ackRecord = makeSessionRecord();
    const ackSave = saveChain.then(async () => {
      const remaining = await dbQueueConsumeAndPutSession(
        sessionStorageKey,
        acknowledgedBatch.dps,
        ackRecord
      );
      session.queueCount = remaining;
    });
    saveChain = ackSave.catch(error => {
      log('LOCAL ACK SAVE ERROR: ' + error.message);
    });
    try {
      await ackSave;
    } catch (saveError) {
      inflightBatch = acknowledgedBatch;
      session.inflightBatch = acknowledgedBatch;
      throw saveError;
    }

    log(
      'Batch acknowledged: ' +
      batch.batchId +
      ' | Accepted: ' +
      result.accepted
    );

    if (result.duplicate) {
      log('Server confirmed this was an already completed batch.');
    }

    if (result.solved) {
      log('*** SOLVED: server verified a solution. ***');
    }

  } catch (e) {
    // Keep inflightBatch unchanged.
    // The next attempt must use the exact same ID and payload.

    log(
      'DP submission failed: ' +
      (e?.message || String(e)) +
      '. In-flight batch retained locally.'
    );

    try {
      await persist();
    } catch (saveError) {
      log(
        'CRITICAL: Could not persist in-flight batch: ' +
        saveError.message
      );
    }

  } finally {
    flushing = false;
    updateSyncStatus();
  }
}

$('sync').onclick = () => {
  flush().catch((error) => {
    log('DP synchronization error: ' + (error?.message || String(error)));
    updateSyncStatus();
  });
};

$('addr')?.addEventListener('input', updateSyncStatus);

setInterval(() => {
  if (worker) requestSnapshot();
  // TEMP: automatic DP submission paused
}, HEARTBEAT_MS);


function updateNetworkUI() {
  const online = navigator.onLine;
  const indicator = $('header-indicator');
  const status = $('header-status');

  if (indicator) {
    indicator.style.background = online ? '#83b99a' : '#d58c8c';
  }

  if (status) {
    status.textContent = online ? 'Network available' : 'Offline mode';
  }

  if (typeof updateSyncStatus === 'function') {
    updateSyncStatus();
  }
}

window.addEventListener('online', () => {
  updateNetworkUI();
  log('Network restored. DP submission remains paused.');
});

window.addEventListener('offline', () => {
  updateNetworkUI();
  log('Network lost. Local processing and storage remain available.');
});



function saveOnPageExit() {
  if (!session || !dbReady || !db) return;
  const copy = makeSessionRecord();
  const save = saveChain.then(() => dbPutSessionMetadata(sessionStorageKey, copy));
  saveChain = save.catch((e) => {
    log('LOCAL EXIT SAVE ERROR: ' + e.message);
  });
  return save;
}


document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    if (worker) {
      log('Page hidden. Search continues in reduced-resource background mode.');
      applyResourceProfile(true);
      // Capture a fresh checkpoint on background transition. This is a request,
      // not a stop: the Worker keeps running and the browser remains free to throttle it.
      requestSnapshot();
    } else {
      saveOnPageExit();
    }
  } else {
    applyResourceProfile(true);
    if (worker) log('Page visible. Restored the selected resource mode.');
  }
});

window.addEventListener('pagehide', () => {
  saveOnPageExit();
});

window.addEventListener('beforeunload', () => {
  saveOnPageExit();
});

const copyBtn = $('don-copy');

if (copyBtn) {
  copyBtn.onclick = async () => {
    const addr = $('don-addr').textContent.trim();

    try {
      await navigator.clipboard.writeText(addr);
      copyBtn.textContent = 'Copied';
      copyBtn.classList.add('done');

      setTimeout(() => {
        copyBtn.textContent = 'Copy';
        copyBtn.classList.remove('done');
      }, 1800);

    } catch {
      const range = document.createRange();
      range.selectNodeContents($('don-addr'));

      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);

      copyBtn.textContent = 'Select + copy';
    }
  };
}

// LOCAL OFFLINE INTEGRATION TEST
// Uses the real Worker and IndexedDB.
// Never claims a Herd or submits DPs.

if (
  location.hostname === '127.0.0.1' ||
  location.hostname === 'localhost'
) {
window.runOfflineIntegrationTest = async function (options = {}) {
  const TEST_KEY = TEST_SESSION_KEY;

    if (!dbReady || !db || !cfg) {
      throw new Error('Database or verified config is not ready.');
    }

    if (worker) {
      throw new Error('Stop the existing Worker before testing.');
    }

    if (!configCompatible || sessionInvalid) {
      throw new Error('Application configuration is not compatible.');
    }

    const useRealDPs = options.realDPs === true;

    const previous = {
      session,
      pending,
      inflightBatch,
      totalJumps,
      dpCount,
      herdId,
      token,
      sessionInvalid,
      configCompatible,
      sessionStorageKey,
      lastWorkerJumps
    };

    let readyResolve;
    let readyReject;
    let snapshotResolve;
    let snapshotReject;
    let stoppedResolve;
    let stoppedReject;

    const makeWaiter = (type, timeout = 15000) => {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error('Worker message timeout: ' + type));
        }, timeout);

        const waiter = {
          type,
          resolve(value) {
            clearTimeout(timer);
            resolve(value);
          },
          reject(error) {
            clearTimeout(timer);
            reject(error);
          }
        };

        window.__p140TestWaiters.push(waiter);
      });
    };

    window.__p140TestWaiters = [];

  
    window.__p140TestObserver = (message) => {
  for (const waiter of [...window.__p140TestWaiters]) {

    if (message.type === 'error') {
      window.__p140TestWaiters =
        window.__p140TestWaiters.filter(x => x !== waiter);

      waiter.reject(
        new Error(message.error || 'Worker error')
      );

      continue;
    }

    const isProgressWithDPs =
      waiter.type === 'progress-with-dps' &&
      message.type === 'progress' &&
      Array.isArray(message.dps) &&
      message.dps.length > 0;

    const isMatchingMessage =
      message.type === waiter.type;

    if (isProgressWithDPs || isMatchingMessage) {
      window.__p140TestWaiters =
        window.__p140TestWaiters.filter(x => x !== waiter);

      waiter.resolve(message);
    }
  }
};

    const delay = ms =>
      new Promise(resolve => setTimeout(resolve, ms));

    try {
      console.log('1. Preparing isolated test session...');

      sessionStorageKey = TEST_KEY;
      await dbQueueReset(TEST_KEY);

      herdId = 900000001;
      token = 'LOCAL-ONLY-TEST-NOT-A-SERVER-CREDENTIAL';

      session = {
        herdId,
        token,
        payout: 'bc1qv9d6emjfwvrarartr4p5j9pqecfrj4r0jrm82t',
        fingerprint: cfg.fingerprint,
        snapshot: null,
        pending: [],
        queueCount: 0,
        nextQueueChunkId: 0,
        inflightBatch: null,
        totalJumps: 0,
        dpCount: 0,
        savedAt: Date.now()
      };

      pending = [];
      session.pending = pending;
      inflightBatch = null;
      totalJumps = 0;
      dpCount = 0;
      lastWorkerJumps = 0;

      validateSession(session, cfg.herdSize);

      await persist();

      console.log('PASS: Isolated session saved.');

      console.log('2. Starting actual CPU Worker...');

      const readyPromise = makeWaiter('ready');

      await startWorker(
      useRealDPs ? { ...cfg, dpBits: 1 } : cfg
      );

      const readyMessage = await readyPromise;

      console.log('PASS: Worker initialized.', readyMessage);

      await delay(2000);

      console.log('3. Requesting real Worker snapshot...');

      const snapshotPromise = makeWaiter('snapshot');

      worker.postMessage({ type: 'snapshot' });

      const snapshotMessage = await snapshotPromise;

      if (!snapshotMessage.snapshot) {
        throw new Error('Worker returned no snapshot.');
      }

      console.log('PASS: Real snapshot received.');

      console.log('4. Testing real Worker DP queue...');

      let secondSnapshotPromise;

if (useRealDPs) {
  // Register both waiters before the real progress event arrives.

  secondSnapshotPromise = makeWaiter('snapshot', 30000);
  const realProgressPromise = makeWaiter('progress-with-dps', 30000);

  console.log('Waiting for real Worker DPs...');

  const progressMessage = await realProgressPromise;
  const receivedDPs = progressMessage.dps;

  if (!receivedDPs.length) {
    throw new Error('Worker progress contained no real DPs.');}

  await saveChain;

  const queueRecord = await dbGet(TEST_KEY);
  const durableDPs = await dbQueueReadAll(TEST_KEY);

  if (
    !queueRecord ||
    !Number.isSafeInteger(queueRecord.queueCount) ||
    queueRecord.queueCount !== durableDPs.length ||
    durableDPs.length < receivedDPs.length
  ) {
    throw new Error('Real DP queue was not persisted correctly.');
  }

  // Verify all six fields of every persisted DP.
  for (const [i, dp] of durableDPs.entries()) {
    if (
      typeof dp.x !== 'string' ||
      !/^[0-9a-f]{64}$/i.test(dp.x) ||
      !Number.isInteger(dp.yParity) ||
      ![0, 1].includes(dp.yParity) ||
      !Number.isSafeInteger(dp.herdId) ||
      typeof dp.tame !== 'boolean' ||
      !Number.isSafeInteger(dp.index) ||
      typeof dp.dist !== 'string' ||
      !/^\d+$/.test(dp.dist)
    ) {
      throw new Error(
        `Invalid real DP record at pending index ${i}.`
      );
    }
  }

  console.log(
    `PASS: ${durableDPs.length} real DPs persisted and all six fields validated.`
  );

  console.log('5. Waiting for updated snapshot...');

  const secondSnapshot = await secondSnapshotPromise;

  if (!secondSnapshot.snapshot) {
    throw new Error('Updated snapshot missing.');
  }

  await saveChain;

  console.log('PASS: Updated snapshot received.');

} else {
  console.log('4. Testing actual DP queue handler locally...');

  const testDP = {
    x: '00'.repeat(32),
    yParity: 0,
    herdId,
    tame: true,
    index: 0,
    dist: '1'
  };

  secondSnapshotPromise = makeWaiter('snapshot');
  
  onWorker({
    data: {
      type: 'progress',
      jumps: lastWorkerJumps,
      rate: 0,
      dps: [testDP]
    }
  });

  await saveChain;

  const queueRecord = await dbGet(TEST_KEY);
  const durableDPs = await dbQueueReadAll(TEST_KEY);

  if (
    !queueRecord ||
    durableDPs.length !== 1 ||
    durableDPs[0].x !== testDP.x
  ) {
    throw new Error('Local DP queue persistence failed.');
  }

  console.log('PASS: DP queue saved through actual handler.');

  console.log('5. Saving updated snapshot...');

  const secondSnapshot = await secondSnapshotPromise;

  if (!secondSnapshot.snapshot) {
    throw new Error('Updated snapshot missing.');
  }

  await saveChain;

  console.log('PASS: Updated snapshot received.');
}


      // onWorker(progress) requested this snapshot automatically.
      const secondSnapshot = await secondSnapshotPromise;

      if (!secondSnapshot.snapshot) {
        throw new Error('Updated snapshot missing.');
      }

      await saveChain;

      console.log('PASS: Updated snapshot received.');

      console.log('6. Stopping Worker safely...');

      const stoppedPromise = makeWaiter('stopped');

      stopWorker();

      await stoppedPromise;

      const stopDeadline = Date.now() + 15000;

      while (worker && Date.now() < stopDeadline) {
        await delay(100);
      }

      if (worker) {
        throw new Error('Worker did not terminate after stop.');
      }

     
      await dpPipelineChain;
await resolverProcessingChain;
await saveChain;

// Final durable checkpoint after all DP processing has drained.
await persist();
await saveChain;

console.log('PASS: Worker stopped and final save completed.');

console.log('7. Reading persisted test session...');


const saved = await dbGet(TEST_KEY);
const savedQueue = await dbQueueReadAll(TEST_KEY);
const requiredPendingDPs = useRealDPs
  ? Math.max(1, Number(options.scaleTarget || 100))
  : 1;

if (saved.queueCount !== savedQueue.length) {
  throw new Error('Persisted queue metadata count does not match durable chunks.');
}

if (
  useRealDPs
    ? savedQueue.length < requiredPendingDPs
    : savedQueue.length !== requiredPendingDPs
) {
  throw new Error(
    `Persisted DP queue mismatch. Expected at least ${requiredPendingDPs}, received ${savedQueue.length}.`
  );
}

validateSession(saved, cfg.herdSize);

      if (!saved.snapshot) {
        throw new Error('Persisted snapshot missing.');
      }

     
      if (
        saved.snapshot.points.length !== cfg.herdSize ||
        saved.snapshot.dist.length !== cfg.herdSize ||
        saved.snapshot.isTame.length !== cfg.herdSize
      ) {
        throw new Error('Snapshot dimensions mismatch.');
      }

      console.log('PASS: Persisted session passed validation.');

      console.log('========== OFFLINE INTEGRATION TEST PASSED ==========');

      console.log({
        testKey: TEST_KEY,
        herdId: saved.herdId,
        jumps: saved.totalJumps,
        dpCount: saved.dpCount,
        pendingDPs: savedQueue.length,
        snapshotJumped: saved.snapshot.jumped,
        snapshotPoints: saved.snapshot.points.length,
        workerTerminated: worker === null,
        realSessionKeyTouched: false
      });

      return { ...saved, pendingCount: savedQueue.length };

    } finally {
      if (worker) {
        try {
          stopWorker();
        } catch {}
      }

      const cleanupDeadline = Date.now() + 10000;

      while (worker && Date.now() < cleanupDeadline) {
        await delay(100);
      }

      await saveChain;

      window.__p140TestObserver = null;
      window.__p140TestWaiters = [];

      session = previous.session;
      pending = previous.pending;
      inflightBatch = previous.inflightBatch;
      totalJumps = previous.totalJumps;
      dpCount = previous.dpCount;
      herdId = previous.herdId;
      token = previous.token;
      sessionInvalid = previous.sessionInvalid;
      configCompatible = previous.configCompatible;
      sessionStorageKey = previous.sessionStorageKey;
      lastWorkerJumps = previous.lastWorkerJumps;

      stopping = false;
      snapshotPending = false;

      updateStartAvailability();

      console.log('Test isolation restored.');
      console.log('Original active-session was not modified.');
    }
  };
}
// Read-only Resolver diagnostics. No state is mutated or cleared.
if (location.hostname === '127.0.0.1' || location.hostname === 'localhost') {
  window.getLocalResolverStatus = () => ({
    ready: resolverReady,
    blocked: resolverBlocked,
    dpPipelineBlocked,
    fingerprint: resolverFingerprint,
    ...(resolverInstance ? resolverInstance.getStats() : {})
  });
}

// LOCAL OFFLINE SNAPSHOT RESTORE TEST
// Restores only the isolated test session.
// Never claims a Herd or submits DPs.

if (
  location.hostname === '127.0.0.1' ||
  location.hostname === 'localhost'
) {
window.runOfflineRecoveryTest = async function (options = {}) {
  const TEST_KEY = TEST_SESSION_KEY;

    if (!dbReady || !db || !cfg) {
      throw new Error('Database or verified config is not ready.');
    }

    if (navigator.onLine) {
      throw new Error('Set browser Network to Offline first.');
    }

    if (worker) {
      throw new Error('Another Worker is running.');
    }

    if (!configCompatible || sessionInvalid) {
      throw new Error('Application configuration is not compatible.');
    }

    const previous = {
      session,
      pending,
      inflightBatch,
      totalJumps,
      dpCount,
      herdId,
      token,
      sessionInvalid,
      configCompatible,
      sessionStorageKey,
      lastWorkerJumps,
      observer: window.__p140TestObserver,
      waiters: window.__p140TestWaiters
    };

    let testStarted = false;

    const delay = ms =>
      new Promise(resolve => setTimeout(resolve, ms));

    window.__p140TestWaiters = [];

    const waitFor = (type, timeout = 20000) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          window.__p140TestWaiters =
            window.__p140TestWaiters.filter(x => x !== waiter);

          reject(new Error('Worker message timeout: ' + type));
        }, timeout);

        const waiter = {
          type,
          resolve(value) {
            clearTimeout(timer);
            resolve(value);
          },
          reject(error) {
            clearTimeout(timer);
            reject(error);
          }
        };

        window.__p140TestWaiters.push(waiter);
      });

    window.__p140TestObserver = message => {
      for (const waiter of [...window.__p140TestWaiters]) {
        if (message.type === waiter.type) {
          window.__p140TestWaiters =
            window.__p140TestWaiters.filter(x => x !== waiter);

          waiter.resolve(message);
        } else if (message.type === 'error') {
          window.__p140TestWaiters =
            window.__p140TestWaiters.filter(x => x !== waiter);

          waiter.reject(
            new Error(message.error || 'Worker error')
          );
        }
      }
    };

    try {

const workerConfig = options.realDPs === true
  ? { ...cfg, dpBits: 1 }
  : cfg;

      console.log('1. Reading saved isolated session...');

      const saved = await dbGet(TEST_KEY);
      const savedQueue = await dbQueueReadAll(TEST_KEY);

      if (!saved || !saved.snapshot) {
        throw new Error('Saved test session or snapshot is missing.');
      }

      validateSession(saved, cfg.herdSize);

      if (saved.fingerprint !== cfg.fingerprint) {
        throw new Error('Saved session fingerprint mismatch.');
      }

      const expectedJumps = Number(saved.snapshot.jumped);

      if (!Number.isSafeInteger(expectedJumps) || expectedJumps < 0) {
        throw new Error('Saved snapshot jump counter is invalid.');
      }

      console.log('PASS: Saved snapshot validated.');
      console.log('EXPECTED RESTORE JUMPS:', expectedJumps);

      console.log('2. Preparing isolated in-memory session...');

      sessionStorageKey = TEST_KEY;
      session = structuredClone(saved);

      herdId = session.herdId;
      token = session.token;
      const restoredInflightCount = session.inflightBatch?.dps?.length || 0;
      if (restoredInflightCount > savedQueue.length) {
        throw new Error('Saved in-flight batch is missing from the durable queue.');
      }
      pending = savedQueue.slice(restoredInflightCount);
      session.pending = pending;
      session.queueCount = savedQueue.length;
      inflightBatch = session.inflightBatch
        ? structuredClone(session.inflightBatch)
        : null;

      totalJumps = session.totalJumps;
      dpCount = session.dpCount;
      lastWorkerJumps = 0;

      console.log('3. Starting actual Worker from saved snapshot...');

      const readyPromise = waitFor('ready');

   
      await startWorker(workerConfig);
      
      testStarted = true;

      const ready = await readyPromise;

      console.log('WORKER RESTORE RESULT:', ready);

      if (ready.restored !== true) {
        throw new Error('Worker did not restore the saved snapshot.');
      }

      if (ready.jumps !== expectedJumps) {
        throw new Error(
          'Restored jump mismatch: expected ' +
          expectedJumps + ', received ' + ready.jumps
        );
      }

      console.log('PASS: Exact saved Kangaroo state restored.');

      console.log('4. Requesting snapshot from restored Worker...');

      const snapshotPromise = waitFor('snapshot');

      worker.postMessage({ type: 'snapshot' });

      const snapshotMessage = await snapshotPromise;

      if (!snapshotMessage.snapshot) {
        throw new Error('Restored Worker returned no snapshot.');
      }

      if (
        Number(snapshotMessage.snapshot.jumped) < expectedJumps
      ) {
        throw new Error('Restored snapshot jump counter moved backwards.');
      }

      console.log('PASS: Restored Worker produced a valid snapshot.');

      console.log('5. Stopping Worker and saving local state...');

      const stoppedPromise = waitFor('stopped');

      stopWorker();

      await stoppedPromise;

      const deadline = Date.now() + 15000;

      while (worker && Date.now() < deadline) {
        await delay(50);
      }

      if (worker) {
        throw new Error('Worker did not terminate.');
      }

      await saveChain;

      console.log('6. Verifying final IndexedDB record...');

      const finalRecord = await dbGet(TEST_KEY);
      const finalQueue = await dbQueueReadAll(TEST_KEY);

      if (!finalRecord || !finalRecord.snapshot) {
        throw new Error('Final restored session was not saved.');
      }

      validateSession(finalRecord, cfg.herdSize);
      if (finalRecord.queueCount !== finalQueue.length) {
        throw new Error('Recovered queue metadata count does not match durable chunks.');
      }

      // Verify that every original DP survived recovery unchanged.
const dpFields = [
  'x',
  'yParity',
  'herdId',
  'tame',
  'index',
  'dist'
];

const originalDPs = savedQueue.map(dp => {
  const record = {};

  for (const field of dpFields) {
    record[field] = dp[field];
  }

  return record;
});

const recoveredDPs = finalQueue
  .slice(0, originalDPs.length)
  .map(dp => {
    const record = {};

    for (const field of dpFields) {
      record[field] = dp[field];
    }

    return record;
  });

if (finalQueue.length < originalDPs.length) {
  throw new Error(
    'Recovery lost one or more previously saved DP records.'
  );
}

for (let i = 0; i < originalDPs.length; i++) {
  for (const field of dpFields) {
    if (originalDPs[i][field] !== recoveredDPs[i][field]) {
      throw new Error(
        `DP recovery mismatch at record ${i}, field ${field}.`
      );
    }
  }
}

console.log(
  `PASS: All six fields of ${originalDPs.length} original DPs survived recovery.`
);


      console.log('========== OFFLINE RESTORE TEST PASSED ==========');

      console.log({
        restored: ready.restored,
        originalSnapshotJumps: expectedJumps,
        workerReadyJumps: ready.jumps,
        finalSnapshotJumps: finalRecord.snapshot.jumped,
        finalTotalJumps: finalRecord.totalJumps,
        pendingDPs: finalQueue.length,
        workerTerminated: worker === null,
        realSessionKeyTouched: false
      });

      return { ...finalRecord, pendingCount: finalQueue.length - (finalRecord.inflightBatch?.dps.length || 0) };

    } finally {
      if (worker) {
        try {
          const stoppedPromise = waitFor('stopped', 10000);
          stopWorker();
          await stoppedPromise;
        } catch (e) {
          console.error('Worker cleanup warning:', e);
        }
      }

      const deadline = Date.now() + 10000;

      while (worker && Date.now() < deadline) {
        await delay(100);
      }

      await saveChain;

      if (worker) {
        worker.terminate();
        worker = null;
      }

      session = previous.session;
      pending = previous.pending;
      inflightBatch = previous.inflightBatch;
      totalJumps = previous.totalJumps;
      dpCount = previous.dpCount;
      herdId = previous.herdId;
      token = previous.token;
      sessionInvalid = previous.sessionInvalid;
      configCompatible = previous.configCompatible;
      sessionStorageKey = previous.sessionStorageKey;
      lastWorkerJumps = previous.lastWorkerJumps;

      stopping = false;
      snapshotPending = false;
      clearTimeout(snapshotTimeout);
      snapshotTimeout = null;
      clearInterval(snapshotTimer);
      snapshotTimer = null;

      window.__p140TestObserver = previous.observer;
      window.__p140TestWaiters = previous.waiters || [];

      updateStartAvailability();

      console.log('Test isolation restored.');
      console.log('Original active-session was not modified.');
    }
  };
}


boot();