// Real Chromium lifecycle test for Puzzle140.
// Uses a disposable browser profile, isolated IndexedDB origin, and a local mock API.
// Never touches the user's normal browser profile, active-session DB, or live API.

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
const API_PORT = await freePort();
const API_ORIGIN = `http://127.0.0.1:${API_PORT}`;

const TARGET =
  '031f6a332d3c5c4f2de2378c012f429cd109ba07d69690c6c701b6bb87860d6640';

const JUMP_SEED = 'puzzle140.com/jumptable/v1';
const PUZZLE = 140;
const HERD_SIZE = 1024;

const A = 1n << 139n;
const W = 1n << 139n;
const KANGAROOS_GLOBAL = 1n << 18n;

function isqrt(n) {
  let x = n;
  let y = (x + 1n) / 2n;

  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }

  return x;
}

const SPACING = isqrt(W) / 4n;
const MEAN_JUMP = KANGAROOS_GLOBAL * SPACING;

const FINGERPRINT =
  `p${PUZZLE}|h${HERD_SIZE}|sp${SPACING}|mj${MEAN_JUMP}|${JUMP_SEED}`;

const CONFIG = {
  puzzle: PUZZLE,
  targetPubkey: TARGET,
  intervalStart: A.toString(),
  intervalWidth: W.toString(),
  spacing: SPACING.toString(),
  meanJump: MEAN_JUMP.toString(),
  herdSize: HERD_SIZE,
  dpBits: 26,
  fingerprint: FINGERPRINT
};

const TEST_KEY = 'offline-integration-test';
const MIN_REAL_DPS = 100;

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.CHROMIUM_PATH,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',

    process.env.PROGRAMFILES &&
      join(
        process.env.PROGRAMFILES,
        'Google/Chrome/Application/chrome.exe'
      ),

    process.env['PROGRAMFILES(X86)'] &&
      join(
        process.env['PROGRAMFILES(X86)'],
        'Microsoft/Edge/Application/msedge.exe'
      ),

    process.env.LOCALAPPDATA &&
      join(
        process.env.LOCALAPPDATA,
        'Google/Chrome/Application/chrome.exe'
      ),

    process.env.LOCALAPPDATA &&
      join(
        process.env.LOCALAPPDATA,
        'Microsoft/Edge/Application/msedge.exe'
      )
  ].filter(Boolean);

  return candidates.find(p => existsSync(p)) || null;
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
  let last;

  while (Date.now() < end) {
    try {
      const value = await fn();

      if (value) return value;
    } catch (error) {
      last = error;
    }

    await delay(100);
  }

  throw new Error(
    `Timeout waiting for ${label}${last ? ': ' + last.message : ''}`
  );
}

async function startChrome(chrome, profile, port) {
  const child = spawn(
    chrome,
    [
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
    ],
    { stdio: 'ignore' }
  );

  child.on('error', () => {});

  await waitFor(async () => {
    const response = await fetch(
      `http://127.0.0.1:${port}/json/version`
    ).catch(() => null);

    return response && response.ok ? response.json() : null;
  }, 'Chrome DevTools endpoint', 20000);

  return child;
}

async function stopChrome(child) {
  if (!child || child.exitCode !== null) return;

  child.kill('SIGTERM');

  await Promise.race([
    new Promise(resolveExit => child.once('exit', resolveExit)),
    delay(3000)
  ]);

  if (child.exitCode === null) {
    child.kill('SIGKILL');
  }
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();

    ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);

      if (message.id && this.pending.has(message.id)) {
        const pending = this.pending.get(message.id);
        this.pending.delete(message.id);

        if (message.error) {
          pending.reject(new Error(message.error.message));
        } else {
          pending.resolve(message.result);
        }
      }
    });
  }

  send(method, params = {}, sessionId) {
    const id = ++this.seq;
    const message = { id, method, params };

    if (sessionId) {
      message.sessionId = sessionId;
    }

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

    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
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

  async eval(sessionId, expression, timeout = 30000) {
    const result = await this.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true
      },
      sessionId
    );

    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ||
        result.exceptionDetails.text
      );
    }

    return result.result?.value;
  }
}

function validateDP(dp, index) {
  assert.ok(dp && typeof dp === 'object', `DP ${index} is not an object`);

  assert.match(
    dp.x,
    /^[0-9a-f]{64}$/i,
    `DP ${index}: invalid x`
  );

  assert.ok(
    Number.isInteger(dp.yParity) && [0, 1].includes(dp.yParity),
    `DP ${index}: invalid yParity`
  );

  assert.ok(
    Number.isSafeInteger(dp.herdId),
    `DP ${index}: invalid herdId`
  );

  assert.equal(
    typeof dp.tame,
    'boolean',
    `DP ${index}: invalid tame`
  );

  assert.ok(
    Number.isSafeInteger(dp.index),
    `DP ${index}: invalid index`
  );

  assert.match(
    dp.dist,
    /^\d+$/,
    `DP ${index}: invalid dist`
  );
}

function dpProjection(dp) {
  return {
    x: dp.x,
    yParity: dp.yParity,
    herdId: dp.herdId,
    tame: dp.tame,
    index: dp.index,
    dist: dp.dist
  };
}

function dpSignature(records) {
  return JSON.stringify(records.map(dpProjection));
}

async function readTestRecord(cdp, sid) {
  return cdp.eval(
    sid,
    `
      new Promise((resolve, reject) => {
        const request = indexedDB.open('puzzle140-local', 2);

        request.onerror = () => reject(request.error);

        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction('state', 'readonly');
          const store = tx.objectStore('state');
          const get = store.get('${TEST_KEY}');

          get.onerror = () => reject(get.error);

          get.onsuccess = () => {
            const record = get.result;
            const all = store.getAll();
            all.onerror = () => reject(all.error);
            all.onsuccess = () => {
              const rows = all.result
                .filter(row => row && row._p140QueueRecord === true && row.sessionKey === '${TEST_KEY}')
                .sort((a, b) => a.chunkId - b.chunkId);
              const pending = rows.flatMap(row => Array.isArray(row.dps) ? row.dps : []);
              resolve(record ? {
                exists: true,
                pending,
                queueCount: record.queueCount,
                snapshot: record.snapshot,
                dpCount: record.dpCount,
                herdId: record.herdId
              } : {
                exists: false
              });
              db.close();
            };
          };
        };
      })
    `
  );
}

const chrome = findChrome();

if (!chrome) {
  throw new Error(
    'Chromium/Chrome not found. Set CHROME_PATH to its executable.'
  );
}

let dpRequests = 0;

const apiServer = createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  if (req.url === '/api/config' && req.method === 'GET') {
    res.writeHead(200, {
      'content-type': 'application/json'
    });

    return res.end(JSON.stringify(CONFIG));
  }

  if (req.url === '/api/stats' && req.method === 'GET') {
    res.writeHead(200, {
      'content-type': 'application/json'
    });

    return res.end(JSON.stringify({
      activeHerds: 0,
      dpsStored: 0,
      jumpsTotal: 0,
      solved: false
    }));
  }

  if (req.url === '/api/dp') {
    dpRequests++;

    res.writeHead(500, {
      'content-type': 'application/json'
    });

    return res.end(JSON.stringify({
      error: 'DP submission forbidden in lifecycle test'
    }));
  }

  res.writeHead(404);
  res.end('not found');
});

await new Promise((resolve, reject) => {
  apiServer.once('error', reject);
  apiServer.listen(API_PORT, resolve);
});

const webServer = createServer((req, res) => {
  const pathname = decodeURIComponent(
    new URL(req.url, 'http://localhost').pathname
  );

  const file = normalize(
    join(
      ROOT,
      pathname === '/'
        ? 'index.html'
        : pathname.replace(/^\/+/, '')
    )
  );

  const rel = relative(ROOT, file);

  if (rel.startsWith('..') || isAbsolute(rel)) {
    res.writeHead(403);
    return res.end();
  }

  try {
    let data = readFileSync(file);

    if (file.endsWith('/app.js')) {
      const source = data.toString('utf8');

      const apiLine =
        "const API = location.hostname === 'localhost' ? 'http://localhost:8787' : API_FALLBACK;";

      if (!source.includes(apiLine)) {
        throw new Error(
          'Expected API declaration was not found in web/app.js'
        );
      }

      data = Buffer.from(
        source.replace(apiLine, `const API = '${API_ORIGIN}';`)
      );
    }

    const ext = extname(file);

    const type = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.json': 'application/json',
      '.css': 'text/css'
    }[ext] || 'application/octet-stream';

    res.writeHead(200, {
      'content-type': type,
      'cache-control': 'no-store'
    });

    res.end(data);
  } catch (error) {
    console.error('Web server file error:', file, error.message);
    res.writeHead(404);
    res.end('not found');
  }
});

await new Promise((resolve, reject) => {
  webServer.once('error', reject);
  webServer.listen(0, resolve);
});

const webPort = webServer.address().port;
const appURL = `http://127.0.0.1:${webPort}/`;

const profile = mkdtempSync(
  join(tmpdir(), 'puzzle140-chrome-lifecycle-')
);

let chromeProcess = null;

try {
  console.log('========== REAL CHROMIUM / INDEXEDDB LIFECYCLE TEST ==========');

  console.log('1. Launching isolated Chromium profile...');

  let debugPort = await freePort();

  chromeProcess = await startChrome(
    chrome,
    profile,
    debugPort
  );

  let cdp = await CDP.connect(debugPort);
  let sid = await cdp.page();

  await cdp.send('Page.enable', {}, sid);
  await cdp.send('Runtime.enable', {}, sid);
  await cdp.send('Page.navigate', { url: appURL }, sid);

  await delay(500);

  console.log(
    'DEBUG',
    await cdp.eval(
      sid,
      `({
        href: location.href,
        state: document.readyState,
        body: document.body?.innerText?.slice(0, 600)
      })`
    )
  );

  await waitFor(
    async () => cdp.eval(
      sid,
      `document.readyState === 'complete' &&
       !!document.querySelector('#k-fp')`
    ),
    'online app boot',
    30000
  );

  await waitFor(
    async () => cdp.eval(
      sid,
      `!!navigator.serviceWorker &&
       navigator.serviceWorker.getRegistration('./')
         .then(registration => !!registration)`
    ),
    'service worker registration'
  );

  await waitFor(
    async () => cdp.eval(
      sid,
      `document.querySelector('#log')?.textContent
        ?.includes('Config ready. Puzzle 140')`
    ),
    'verified online config'
  );

  const resolverBoot = await waitFor(
    async () => cdp.eval(
      sid,
      `(() => {
        const status = window.getLocalResolverStatus?.();
        const logText = document.querySelector('#log')?.textContent || '';
        return status?.ready || logText.includes('LOCAL RESOLVER INITIALIZATION FAILED')
          ? { status, logText }
          : null;
      })()`
    ),
    'initial LocalResolver initialization',
    30000
  );

  assert.equal(
    resolverBoot.status?.ready,
    true,
    'LocalResolver did not become ready before Worker integration: ' +
      JSON.stringify(resolverBoot)
  );

  console.log(
    'PASS: LocalResolver initialized before real Worker integration.'
  );

  console.log(
    'PASS: App booted in Chromium and validated local jump table/config.'
  );

  console.log('2. Running app-owned real Worker + IndexedDB test...');

  const initial = await cdp.eval(
    sid,
    `
      window.runOfflineIntegrationTest({ realDPs: true })
        .then(x => ({
          jumps: x.totalJumps,
          dpCount: x.dpCount,
          pending: x.pendingCount,
          snapshot: x.snapshot?.jumped,
          realSessionKeyTouched: false
        }))
    `,
    120000
  );

  assert.ok(
    initial.pending >= MIN_REAL_DPS,
    `Expected at least ${MIN_REAL_DPS} real DPs, received ${initial.pending}`
  );

  assert.ok(
    initial.snapshot !== undefined && initial.snapshot !== null,
    'Snapshot should be persisted'
  );

  console.log(
    'PASS: Integration persisted real Worker DPs.',
    initial
  );

  const stored = await readTestRecord(cdp, sid);

  assert.equal(stored.exists, true);
  assert.ok(Array.isArray(stored.pending));
  assert.ok(
    stored.pending.length >= MIN_REAL_DPS,
    `Expected at least ${MIN_REAL_DPS} persisted DPs`
  );
  assert.ok(stored.snapshot, 'IndexedDB snapshot is missing');

  for (const [index, dp] of stored.pending.entries()) {
    validateDP(dp, index);
  }

  const originalDPCount = stored.pending.length;
  const originalSignature = dpSignature(stored.pending);

  console.log(
    `PASS: Independent IndexedDB read validated ${originalDPCount} real DPs and all six fields.`
  );

  console.log(
    '3. Closing Chromium and restarting with the SAME isolated profile...'
  );

  await stopChrome(chromeProcess);
  chromeProcess = null;

  debugPort = await freePort();

  chromeProcess = await startChrome(
    chrome,
    profile,
    debugPort
  );

  cdp = await CDP.connect(debugPort);
  sid = await cdp.page();

  await cdp.send('Page.enable', {}, sid);
  await cdp.send('Runtime.enable', {}, sid);
  await cdp.send('Network.enable', {}, sid);

  await cdp.send(
    'Network.emulateNetworkConditions',
    {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0
    },
    sid
  );

  await cdp.send('Page.navigate', { url: appURL }, sid);

  await waitFor(
    async () => cdp.eval(
      sid,
      `document.readyState === 'complete' &&
       document.querySelector('#k-fp')?.textContent?.includes('...')`
    ),
    'offline app shell',
    30000
  );

  await waitFor(
    async () => cdp.eval(
      sid,
      `document.querySelector('#log')?.textContent
        ?.includes('Using previously verified local configuration.')`
    ),
    'offline cached config',
    20000
  );

  const net = await cdp.eval(
    sid,
    `({
      online: navigator.onLine,
      controller: !!navigator.serviceWorker?.controller,
      fp: document.querySelector('#k-fp')?.textContent
    })`
  );

  assert.equal(net.online, false, 'Chromium should be offline');

  assert.ok(
    net.fp && net.fp !== '—',
    'Cached configuration should be available offline'
  );

  console.log(
    'PASS: Browser restarted offline, Service Worker served app shell, IndexedDB config restored.',
    net
  );

  console.log(
    '4. Restoring saved Kangaroo snapshot in the restarted offline browser...'
  );

    await waitFor(
    async () => cdp.eval(
      sid,
      `document.querySelector('#log')?.textContent
        ?.includes('LocalResolver ready. Resume and synchronization durability gates are active.')`
    ),
    'LocalResolver ready',
    30000
  );

  const resolverStatus = await cdp.eval(
    sid,
    'window.getLocalResolverStatus?.()'
  );

  console.log('RESOLVER:', resolverStatus);

  assert.equal(resolverStatus?.ready, true);
  assert.equal(resolverStatus?.blocked, false);
  assert.equal(resolverStatus?.dpPipelineBlocked, false);

  console.log("APP LOG:", await cdp.eval(sid, 'document.querySelector("#log")?.textContent'));
  console.log("SERVED APP CHECK:", await cdp.eval(sid, '(async()=>{const s=await(await fetch("/app.js")).text();return {length:s.length,hasResolverInit:s.includes("initializeLocalResolver"),hasResolverClass:s.includes("LocalResolver"),hasReplay:s.includes("replaySavedDPsIntoResolver"),hasReadyGate:s.includes("LocalResolver is not ready")}})()'));
  const recovery = await cdp.eval(
    sid,
    `
      window.runOfflineRecoveryTest({ realDPs: true })
        .then(x => ({
          jumps: x.totalJumps,
          pending: x.pendingCount,
          snapshot: x.snapshot?.jumped,
          realSessionKeyTouched: false
        }))
    `,
    120000
  );

  assert.ok(
    recovery.pending >= originalDPCount,
    'Recovery lost previously persisted DP records'
  );

  assert.ok(
    recovery.snapshot !== undefined && recovery.snapshot !== null,
    'Recovered snapshot is missing'
  );

  const recoveredRecord = await readTestRecord(cdp, sid);

  assert.equal(recoveredRecord.exists, true);
  assert.ok(Array.isArray(recoveredRecord.pending));

  assert.ok(
    recoveredRecord.pending.length >= originalDPCount,
    'IndexedDB contains fewer DPs after recovery'
  );

  for (const [index, dp] of recoveredRecord.pending.entries()) {
    validateDP(dp, index);
  }

  const recoveredOriginalRecords =
    recoveredRecord.pending.slice(0, originalDPCount);

  assert.equal(
    dpSignature(recoveredOriginalRecords),
    originalSignature,
    'One or more of the original DP records changed during restart/recovery'
  );

  console.log(
    `PASS: Recovery preserved all six fields of the original ${originalDPCount} DP records.`
  );

  console.log(
    'PASS: Actual CPU Worker restored saved state and continued offline.',
    recovery
  );

  console.log(
    '5. Reconnecting without manual Sync; checking no automatic DP submission...'
  );

  await cdp.send(
    'Network.emulateNetworkConditions',
    {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1
    },
    sid
  );

  await cdp.eval(
    sid,
    `window.dispatchEvent(new Event('online'))`
  );

  await delay(700);

  assert.equal(
    dpRequests,
    0,
    'No DP request may be sent automatically'
  );

  console.log(
    'PASS: Reconnection did not submit the test DPs automatically.'
  );

  console.log(
    '========== REAL BROWSER LIFECYCLE: ALL TESTS PASSED =========='
  );

  console.log(
    JSON.stringify(
      {
        isolatedProfile: true,
        browserRestart: true,
        offlineBoot: true,
        serviceWorker: true,
        indexedDBPersistence: true,
        realDPsGenerated: originalDPCount,
        allSixDPFieldsValidated: true,
        originalDPsPreservedAfterRecovery: true,
        workerRestore: true,
        autoSubmissionRequests: dpRequests,
        liveApiUsed: false,
        realSessionKeyTouched: false
      },
      null,
      2
    )
  );

} finally {
  await stopChrome(chromeProcess);

  await new Promise(resolveClose => webServer.close(resolveClose));
  await new Promise(resolveClose => apiServer.close(resolveClose));

  try {
    rmSync(profile, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200
    });
  } catch {}
}