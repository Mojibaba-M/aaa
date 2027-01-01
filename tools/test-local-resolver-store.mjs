import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import {
  join,
  resolve,
  extname,
  normalize,
  relative,
  isAbsolute
} from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../web/', import.meta.url)));
const PROFILE = mkdtempSync(join(tmpdir(), 'puzzle140-resolver-store-'));
const DB_NAME = 'resolver-store-isolated-test';
const FINGERPRINT = 'resolver-store-test-fingerprint-v1';
const EXPECTED_SOLUTION = '123456789';

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.CHROMIUM_PATH,
    process.env.PROGRAMFILES &&
      join(process.env.PROGRAMFILES, 'Google/Chrome/Application/chrome.exe'),
    process.env['PROGRAMFILES(X86)'] &&
      join(process.env['PROGRAMFILES(X86)'], 'Microsoft/Edge/Application/msedge.exe'),
    process.env.LOCALAPPDATA &&
      join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
    process.env.LOCALAPPDATA &&
      join(process.env.LOCALAPPDATA, 'Microsoft/Edge/Application/msedge.exe'),
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome'
  ].filter(Boolean);

  return candidates.find(path => existsSync(path)) || null;
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolvePort(port));
    });
  });
}

async function waitFor(fn, label, timeout = 20000) {
  const end = Date.now() + timeout;
  let lastError;

  while (Date.now() < end) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }

    await delay(100);
  }

  throw new Error(
    `Timeout waiting for ${label}${lastError ? ': ' + lastError.message : ''}`
  );
}

async function startChrome(chrome, profile, port) {
  const child = spawn(chrome, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--disable-component-update',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    'about:blank'
  ], { stdio: 'ignore' });

  child.on('error', () => {});

  await waitFor(async () => {
    const response = await fetch(
      `http://127.0.0.1:${port}/json/version`
    ).catch(() => null);

    return response && response.ok ? response.json() : null;
  }, 'Chrome DevTools endpoint');

  return child;
}

async function stopChrome(child) {
  if (!child || child.exitCode !== null) return;

  child.kill('SIGTERM');

  await Promise.race([
    new Promise(resolveExit => child.once('exit', resolveExit)),
    delay(3000)
  ]);

  if (child.exitCode === null) child.kill('SIGKILL');
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();

    ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);

      if (!message.id || !this.pending.has(message.id)) return;

      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);

      if (message.error) {
        pending.reject(new Error(message.error.message));
      } else {
        pending.resolve(message.result);
      }
    });
  }

  send(method, params = {}, sessionId) {
    const id = ++this.seq;
    const message = { id, method, params };

    if (sessionId) message.sessionId = sessionId;

    this.ws.send(JSON.stringify(message));

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
  }

  static async connect(port) {
    const version = await (
      await fetch(`http://127.0.0.1:${port}/json/version`)
    ).json();

    const ws = new WebSocket(version.webSocketDebuggerUrl);

    await new Promise((resolveOpen, rejectOpen) => {
      ws.addEventListener('open', resolveOpen, { once: true });
      ws.addEventListener('error', rejectOpen, { once: true });
    });

    return new CDP(ws);
  }

  async page() {
    const target = await this.send('Target.createTarget', {
      url: 'about:blank'
    });

    const attached = await this.send('Target.attachToTarget', {
      targetId: target.targetId,
      flatten: true
    });

    return attached.sessionId;
  }

  async eval(sessionId, expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true
    }, sessionId);

    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ||
        result.exceptionDetails.text
      );
    }

    return result.result?.value;
  }
}

const chrome = findChrome();

if (!chrome) {
  throw new Error(
    'Chromium/Chrome not found. Set CHROME_PATH to its executable.'
  );
}

const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Resolver Store Test</title></head>
<body>
<div id="status">Loading</div>
<script type="module">

import {
  saveResolverState,
  saveResolverDelta,
  loadResolverState,
  clearResolverState
} from '/engine/local-resolver-store.js';

const DB_NAME = '${DB_NAME}';

function openTestDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('state')) {
        db.createObjectStore('state');
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

window.resolverTestReady = (async () => {
  const db = await openTestDB();

  window.resolverTest = {
    db,

    save(state, fingerprint, verifier) {
      return saveResolverState(db, {
        fingerprint,
        state,
        verifySolution: verifier,
        chunkSize: 500
      });
    },

        delta(delta, fingerprint, verifier) {
      return saveResolverDelta(db, {
        fingerprint,
        delta,
        verifySolution: verifier,
        chunkSize: 500
      });
    },

    load(fingerprint, verifier) {
      return loadResolverState(db, {
        fingerprint,
        verifySolution: verifier
      });
    },

    clear() {
      return clearResolverState(db);
    },

    async put(key, value) {
      return new Promise((resolve, reject) => {
        const tx = db.transaction('state', 'readwrite');
        tx.objectStore('state').put(value, key);
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
        tx.onerror = () => reject(tx.error);
      });
    },

    async get(key) {
      return new Promise((resolve, reject) => {
        const tx = db.transaction('state', 'readonly');
        const request = tx.objectStore('state').get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    },

    async keys() {
      return new Promise((resolve, reject) => {
        const tx = db.transaction('state', 'readonly');
        const request = tx.objectStore('state').getAllKeys();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    },

        async tamperFirstChunkValid() {
      return new Promise((resolve, reject) => {
        const tx = db.transaction('state', 'readwrite');
        const store = tx.objectStore('state');
        const key = 'local-resolver-chunk-00000000';
        const request = store.get(key);

        let originalChunk;

        request.onsuccess = () => {
          try {
            const chunk = request.result;

            if (!chunk || !Array.isArray(chunk.records) || !chunk.records.length) {
              throw new Error('First chunk is missing or invalid');
            }

            originalChunk = structuredClone(chunk);

            // تغییر x به یک مقدار ۶۴ رقمی معتبر، اما متفاوت
            chunk.records[0].x = 'f'.repeat(64);

            store.put(chunk, key);
          } catch (error) {
            reject(error);
          }
        };

        request.onerror = () => reject(request.error);

        tx.oncomplete = () => resolve(originalChunk);
        tx.onabort = () => reject(tx.error || new Error('Tampering transaction aborted'));
        tx.onerror = () => reject(tx.error || new Error('Tampering transaction failed'));
      });
    },

    async corruptFirstChunk() {
      return new Promise((resolve, reject) => {
        const tx = db.transaction('state', 'readwrite');
        const store = tx.objectStore('state');
        const request = store.get('local-resolver-chunk-00000000');

        request.onsuccess = () => {
          const chunk = request.result;

          if (!chunk) {
            reject(new Error('First chunk not found'));
            return;
          }

          chunk.records[0].x = 'invalid-x';
          store.put(chunk, 'local-resolver-chunk-00000000');
        };

        request.onerror = () => reject(request.error);
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
    }
  };

  document.querySelector('#status').textContent = 'READY';
  return true;
})();
</script>
</body>
</html>`;

const webServer = createServer((request, response) => {
  const pathname = decodeURIComponent(
    new URL(request.url, 'http://localhost').pathname
  );

  if (pathname === '/' || pathname === '/test.html') {
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store'
    });
    response.end(html);
    return;
  }

  const file = normalize(join(ROOT, pathname.replace(/^\/+/, '')));
  const rel = relative(ROOT, file);

  if (rel.startsWith('..') || isAbsolute(rel)) {
    response.writeHead(403);
    response.end();
    return;
  }

  try {
    const data = readFileSync(file);
    const ext = extname(file);

    const types = {
      '.js': 'text/javascript; charset=utf-8',
      '.json': 'application/json',
      '.html': 'text/html; charset=utf-8'
    };

    response.writeHead(200, {
      'content-type': types[ext] || 'application/octet-stream',
      'cache-control': 'no-store'
    });

    response.end(data);
  } catch {
    response.writeHead(404);
    response.end('not found');
  }
});

await new Promise((resolveListen, rejectListen) => {
  webServer.once('error', rejectListen);
  webServer.listen(0, '127.0.0.1', resolveListen);
});

const webPort = webServer.address().port;
const appURL = `http://127.0.0.1:${webPort}/test.html`;

let chromeProcess = null;

function makeRecord(index) {
  return {
    x: index.toString(16).padStart(64, '0'),
    yParity: index % 2,
    herdId: 7001,
    tame: index % 2 === 0,
    index: index % 1024,
    dist: String(BigInt(index) * 1234567n)
  };
}

const records = Array.from({ length: 1001 }, (_, index) =>
  makeRecord(index)
);

const expandedRecords = Array.from({ length: 1203 }, (_, index) =>
  makeRecord(index)
);

const state = {
  version: 1,
  records,
  solution: EXPECTED_SOLUTION,
  recordCount: records.length,
  collisionChecks: 27
};

const expandedState = {
  version: 1,
  records: expandedRecords,
  solution: EXPECTED_SOLUTION,
  recordCount: expandedRecords.length,
  collisionChecks: 31
};

const verifierExpression =
  `key => key === BigInt('${EXPECTED_SOLUTION}')`;

async function launchBrowser() {
  const port = await freePort();
  chromeProcess = await startChrome(chrome, PROFILE, port);

  const cdp = await CDP.connect(port);
  const sessionId = await cdp.page();

  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Page.navigate', { url: appURL }, sessionId);

  await waitFor(
    () => cdp.eval(
      sessionId,
      `window.resolverTestReady === undefined ? false :
       window.resolverTestReady.then(() => true)`
    ),
    'Resolver test page initialization'
  );

  return { cdp, sessionId };
}

async function evaluate(browser, expression) {
  return browser.cdp.eval(browser.sessionId, expression);
}

try {
  console.log('========== REAL CHROMIUM / RESOLVER STORE TEST ==========');

  console.log('1. Launching isolated Chromium profile...');
  let browser = await launchBrowser();

  console.log('PASS: Isolated Chromium and IndexedDB initialized.');

  console.log('2. Preparing unrelated application data...');

  await evaluate(
    browser,
    `resolverTest.put('unrelated-app-record', {keep:true, value:42})`
  );

  console.log('3. Saving initial 1001 Resolver records...');

  const saveResult = await evaluate(
    browser,
    `resolverTest.save(
      ${JSON.stringify(state)},
      '${FINGERPRINT}',
      ${verifierExpression}
    )`
  );

  assert.equal(saveResult.saved, true);
  assert.equal(saveResult.recordCount, 1001);
  assert.equal(saveResult.chunkCount, 3);
  assert.equal(saveResult.hasSolution, true);

  const initialKeys = await evaluate(
    browser,
    `resolverTest.keys().then(keys => keys.map(String))`
  );

  for (const key of [
    'local-resolver-meta',
    'local-resolver-solution',
    'local-resolver-chunk-00000000',
    'local-resolver-chunk-00000001',
    'local-resolver-chunk-00000002'
  ]) {
    assert.ok(initialKeys.includes(key), `Missing key: ${key}`);
  }

   console.log('PASS: Initial 1001 records saved in three chunks.');

  console.log('4. Testing saveResolverDelta from 1001 to 1203...');

  const deltaPayload = {
    version: 1,
    fromRecordCount: 1001,
    records: expandedRecords.slice(1001),
    solution: EXPECTED_SOLUTION,
    recordCount: 1203,
    collisionChecks: 31
  };

  const appendResult = await evaluate(
    browser,
    `resolverTest.delta(
      ${JSON.stringify(deltaPayload)},
      '${FINGERPRINT}',
      ${verifierExpression}
    )`
  );

  assert.equal(appendResult.saved, true);
  assert.equal(appendResult.recordCount, 1203);
  assert.equal(appendResult.chunkCount, 3);
  assert.equal(appendResult.hasSolution, true);

  console.log('PASS: saveResolverDelta appended 202 records.');

    console.log('16. Testing duplicate Delta rejection...');

  const duplicateDelta = await evaluate(
    browser,
    `resolverTest.delta(
      ${JSON.stringify(deltaPayload)},
      '${FINGERPRINT}',
      ${verifierExpression}
    ).then(
      () => ({ rejected: false }),
      error => ({ rejected: true, message: error.message })
    )`
  );

  assert.equal(duplicateDelta.rejected, true);
  assert.match(duplicateDelta.message, /cursor mismatch/i);

  console.log('PASS: Previously committed Delta was rejected.');

  console.log('5. Testing restored Resolver state...');

  const appended = await evaluate(
    browser,
    `resolverTest.load(
      '${FINGERPRINT}',
      ${verifierExpression}
    ).then(result => ({
      status:result.status,
      count:result.state?.records?.length,
      first:result.state?.records?.[0]?.x,
      middle:result.state?.records?.[1000]?.x,
      last:result.state?.records?.[1202]?.x,
      solution:result.state?.solution,
      checks:result.state?.collisionChecks
    }))`
  );

  assert.equal(appended.status, 'restored');
  assert.equal(appended.count, 1203);
  assert.equal(appended.first, expandedRecords[0].x);
  assert.equal(appended.middle, expandedRecords[1000].x);
  assert.equal(appended.last, expandedRecords[1202].x);
  assert.equal(appended.solution, EXPECTED_SOLUTION);
  assert.equal(appended.checks, 31);

  console.log('PASS: Incremental append preserved order and all 1203 records.');
  console.log('PASS: Partial final chunk was extended correctly.');


    console.log('5. Testing detection of modified historical records...');

  const originalFirstChunk = await evaluate(
    browser,
    `resolverTest.tamperFirstChunkValid()`
  );

  const tamperedAppendRecords = [
    ...expandedRecords,
    makeRecord(1203)
  ];

  let tamperedSaveRejected = false;

  try {
    const tamperedSave = await evaluate(
      browser,
      `resolverTest.save(
        {
          version:1,
          records:${JSON.stringify(tamperedAppendRecords)},
          solution:'${EXPECTED_SOLUTION}',
          recordCount:1204,
          collisionChecks:32
        },
        '${FINGERPRINT}',
        ${verifierExpression}
      ).then(
        () => ({rejected:false}),
        error => ({rejected:true,message:error.message})
      )`
    );

    assert.equal(tamperedSave.rejected, true);
    tamperedSaveRejected = true;
  } finally {
    await evaluate(
      browser,
      `resolverTest.put(
        'local-resolver-chunk-00000000',
        ${JSON.stringify(originalFirstChunk)}
      )`
    );
  }

  assert.equal(tamperedSaveRejected, true);

  const afterTamperRestore = await evaluate(
    browser,
    `resolverTest.load(
      '${FINGERPRINT}',
      ${verifierExpression}
    ).then(result => ({
      status:result.status,
      count:result.state?.records?.length,
      first:result.state?.records?.[0]?.x,
      solution:result.state?.solution
    }))`
  );

  assert.equal(afterTamperRestore.status, 'restored');
  assert.equal(afterTamperRestore.count, 1203);
  assert.equal(afterTamperRestore.first, expandedRecords[0].x);
  assert.equal(afterTamperRestore.solution, EXPECTED_SOLUTION);

  console.log('PASS: Modified historical record was rejected.');
  console.log('PASS: Original chunk was restored successfully.');
  
  console.log('6. Testing protection against clearing a verified solution...');

  const clearSolutionAttempt = await evaluate(
    browser,
    `resolverTest.save(
      {
        version:1,
        records:${JSON.stringify(expandedRecords)},
        solution:null,
        recordCount:1203,
        collisionChecks:32
      },
      '${FINGERPRINT}',
      ${verifierExpression}
    ).then(
      () => ({rejected:false}),
      error => ({rejected:true,message:error.message})
    )`
  );

  assert.equal(clearSolutionAttempt.rejected, true);
  assert.match(
    clearSolutionAttempt.message,
    /cannot be cleared/i
  );

  console.log('PASS: Previously verified solution cannot be cleared.');

  console.log('7. Testing protection against replacing a verified solution...');

  const replaceSolutionAttempt = await evaluate(
    browser,
    `resolverTest.save(
      {
        version:1,
        records:${JSON.stringify(expandedRecords)},
        solution:'999',
        recordCount:1203,
        collisionChecks:32
      },
      '${FINGERPRINT}',
      key => true
    ).then(
      () => ({rejected:false}),
      error => ({rejected:true,message:error.message})
    )`
  );

  assert.equal(replaceSolutionAttempt.rejected, true);
  assert.match(
    replaceSolutionAttempt.message,
    /cannot be replaced/i
  );

  console.log('PASS: Previously verified solution cannot be replaced.');

  console.log('8. Testing invalid solution rejection...');

  const invalidSave = await evaluate(
    browser,
    `resolverTest.save(
      {
        version:1,
        records:${JSON.stringify(expandedRecords)},
        solution:'999',
        recordCount:1203,
        collisionChecks:32
      },
      '${FINGERPRINT}',
      key => false
    ).then(
      () => ({rejected:false}),
      error => ({rejected:true,message:error.message})
    )`
  );

  assert.equal(invalidSave.rejected, true);

  const stillSaved = await evaluate(
    browser,
    `resolverTest.load(
      '${FINGERPRINT}',
      ${verifierExpression}
    ).then(result => ({
      status:result.status,
      records:result.state?.records?.length,
      solution:result.state?.solution
    }))`
  );

  assert.equal(stillSaved.status, 'restored');
  assert.equal(stillSaved.records, 1203);
  assert.equal(stillSaved.solution, EXPECTED_SOLUTION);

  console.log('PASS: Invalid solution did not replace saved state.');

  console.log('9. Closing Chromium and restarting with the same profile...');

  await stopChrome(chromeProcess);
  chromeProcess = null;

  browser = await launchBrowser();

  console.log('PASS: Chromium restarted with the same isolated profile.');

  console.log('10. Restoring Resolver state after browser restart...');

  const restored = await evaluate(
    browser,
    `resolverTest.load(
      '${FINGERPRINT}',
      ${verifierExpression}
    ).then(result => ({
      status:result.status,
      records:result.state?.records?.length,
      firstX:result.state?.records?.[0]?.x,
      middleX:result.state?.records?.[1000]?.x,
      lastX:result.state?.records?.[1202]?.x,
      solution:result.state?.solution,
      collisionChecks:result.state?.collisionChecks
    }))`
  );

  assert.equal(restored.status, 'restored');
  assert.equal(restored.records, 1203);
  assert.equal(restored.firstX, expandedRecords[0].x);
  assert.equal(restored.middleX, expandedRecords[1000].x);
  assert.equal(restored.lastX, expandedRecords[1202].x);
  assert.equal(restored.solution, EXPECTED_SOLUTION);
  assert.equal(restored.collisionChecks, 31);

  console.log('PASS: All 1203 records and solution restored after restart.');

  console.log('11. Testing fingerprint mismatch...');

  const mismatch = await evaluate(
    browser,
    `resolverTest.load(
      'different-search-fingerprint',
      ${verifierExpression}
    ).then(result => ({
      status:result.status,
      reason:result.reason
    }))`
  );

  assert.equal(mismatch.status, 'incompatible');
  assert.equal(mismatch.reason, 'Resolver fingerprint mismatch');

  console.log('PASS: Different search configuration was rejected.');

  console.log('12. Testing cryptographic verifier rejection...');

  const badVerification = await evaluate(
    browser,
    `resolverTest.load(
      '${FINGERPRINT}',
      key => false
    ).then(result => ({
      status:result.status,
      reason:result.reason
    }))`
  );

  assert.equal(badVerification.status, 'corrupt');
  assert.match(
    badVerification.reason,
    /cryptographic verification/i
  );

  console.log('PASS: Saved solution rejected by verifier was not restored.');

  console.log('13. Testing damaged chunk detection...');

  await evaluate(
    browser,
    `resolverTest.corruptFirstChunk()`
  );

  const damaged = await evaluate(
    browser,
    `resolverTest.load(
      '${FINGERPRINT}',
      ${verifierExpression}
    ).then(result => ({
      status:result.status,
      reason:result.reason
    }))`
  );

  assert.equal(damaged.status, 'corrupt');
  assert.match(damaged.reason, /Invalid DP x/i);

  console.log('PASS: Corrupt DP chunk was detected and rejected.');

  console.log('14. Testing isolated Resolver cleanup...');

  await evaluate(
    browser,
    `resolverTest.clear()`
  );

  const afterClear = await evaluate(
    browser,
    `Promise.all([
      resolverTest.get('local-resolver-meta'),
      resolverTest.get('local-resolver-solution'),
      resolverTest.get('unrelated-app-record'),
      resolverTest.keys()
    ]).then(([meta,solution,unrelated,keys]) => ({
      metaExists:meta !== undefined,
      solutionExists:solution !== undefined,
      unrelated,
      resolverChunks:keys.filter(key =>
        String(key).startsWith('local-resolver-chunk-')
      ).length
    }))`
  );

  assert.equal(afterClear.metaExists, false);
  assert.equal(afterClear.solutionExists, false);
  assert.equal(afterClear.resolverChunks, 0);
  assert.deepEqual(afterClear.unrelated, {
    keep: true,
    value: 42
  });

  console.log('PASS: Resolver data cleared.');
  console.log('PASS: Unrelated IndexedDB data remained untouched.');

  console.log('========== ALL RESOLVER STORE TESTS PASSED ==========');

  console.log(JSON.stringify({
    isolatedChromium: true,
    realIndexedDB: true,
    initialRecordsSaved: 1001,
    incrementallyExtendedRecords: 1203,
    chunkCount: 3,
    recordOrderPreserved: true,
    partialChunkExtended: true,
    browserRestartRestore: true,
    fingerprintMismatchRejected: true,
    invalidSolutionRejected: true,
    verifiedSolutionCannotBeCleared: true,
    verifiedSolutionCannotBeReplaced: true,
    verifierRejectionTested: true,
    damagedChunkRejected: true,
    isolatedCleanup: true,
    unrelatedDataPreserved: true,
    liveApiUsed: false,
    productionDatabaseTouched: false
  }, null, 2));
} finally {
  await stopChrome(chromeProcess);
  await new Promise(resolveClose => webServer.close(resolveClose));

  try {
    rmSync(PROFILE, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200
    });
  } catch {}
}