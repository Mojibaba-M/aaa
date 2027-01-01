// Full browser -> offline recovery -> manual Sync -> actual Worker -> isolated D1 test.
// All browser data is in a disposable Chromium profile. Never uses the live API.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, extname, normalize, relative, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import * as P from '../web/engine/params.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WEB_ROOT = join(ROOT, 'web');
const APP_PATH = join(WEB_ROOT, 'app.js');
const WORKER_PATH = join(ROOT, 'worker/src/index.js');
const SCHEMA_PATH = join(ROOT, 'worker/schema.sql');
const TEST_HERD_ID = 900000001;
const TEST_TOKEN = 'LOCAL-ONLY-TEST-NOT-A-SERVER-CREDENTIAL';
const PAYOUT = 'bc1qv9d6emjfwvrarartr4p5j9pqecfrj4r0jrm82t';
const ORDER = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;

// Resolve all package imports through worker/node_modules on Windows and POSIX.
const workerRequire = createRequire(new URL('../worker/package.json', import.meta.url));
const { build } = await import(pathToFileURL(workerRequire.resolve('esbuild')).href);
const { Miniflare, convertV4MiniflareOptions } = await import(pathToFileURL(workerRequire.resolve('miniflare')).href);
const secp = await import(pathToFileURL(workerRequire.resolve('@noble/secp256k1')).href);

function makeValidTameDP(herdId, index = 0, dist = 1n) {
  const g = BigInt(herdId) * BigInt(P.HERD_SIZE) + BigInt(index);
  const total = (P.W / 2n) + g * P.SPACING + dist;
  const point = secp.Point.BASE.multiply(total % ORDER);
  return { x: point.toHex(true).slice(2).toLowerCase(), tame: true, index, dist: dist.toString() };
}
function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(error => error ? reject(error) : resolvePort(port));
    });
  });
}
async function waitFor(fn, label, timeout = 30000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { const value = await fn(); if (value) return value; }
    catch (error) { last = error; }
    await delay(100);
  }
  throw new Error(`Timeout waiting for ${label}${last ? ': ' + last.message : ''}`);
}
async function uniquePort(used) {
  let port;
  do { port = await freePort(); } while (used.has(port));
  used.add(port);
  return port;
}
function findChrome() {
  const candidates = [
    process.env.CHROME_PATH, process.env.CHROMIUM_PATH,
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
    process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, 'Google/Chrome/Application/chrome.exe'),
    process.env['PROGRAMFILES(X86)'] && join(process.env['PROGRAMFILES(X86)'], 'Microsoft/Edge/Application/msedge.exe'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Microsoft/Edge/Application/msedge.exe')
  ].filter(Boolean);
  return candidates.find(path => existsSync(path)) || null;
}
async function startChrome(chrome, profile, port) {
  const child = spawn(chrome, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--disable-background-networking', '--disable-component-update', '--no-first-run',
    '--no-default-browser-check', '--remote-allow-origins=*',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, 'about:blank'
  ], { stdio: 'ignore' });
  child.on('error', () => {});
  await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`).catch(() => null);
    return response?.ok ? response.json() : null;
  }, 'Chromium DevTools endpoint', 25000);
  return child;
}
async function stopChrome(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([new Promise(resolveExit => child.once('exit', resolveExit)), delay(3000)]);
  if (child.exitCode === null) child.kill('SIGKILL');
}
class CDP {
  constructor(ws) {
    this.ws = ws; this.seq = 0; this.pending = new Map();
    ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const item = this.pending.get(message.id); this.pending.delete(message.id);
        message.error ? item.reject(new Error(message.error.message)) : item.resolve(message.result);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.seq; const message = { id, method, params };
    if (sessionId) message.sessionId = sessionId;
    this.ws.send(JSON.stringify(message));
    return new Promise((resolveSend, reject) => this.pending.set(id, { resolve: resolveSend, reject }));
  }
  static async connect(port) {
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolveOpen, reject) => {
      ws.addEventListener('open', resolveOpen, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    return new CDP(ws);
  }
  async page() {
    const target = await this.send('Target.createTarget', { url: 'about:blank' });
    return (await this.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId;
  }
  async eval(sessionId, expression) {
    const result = await this.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true
    }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result?.value;
  }
}

const chrome = findChrome();
if (!chrome) throw new Error('Chromium/Chrome not found. Set CHROME_PATH to its executable.');

console.log('========== FULL OFFLINE -> MANUAL SYNC E2E TEST ==========');
console.log('1. Building the actual Worker with a test-only DP threshold bypass...');
let thresholdPatched = false;
const bundle = await build({
  entryPoints: [WORKER_PATH], bundle: true, write: false, format: 'esm',
  platform: 'browser', target: 'es2022', outfile: 'worker-e2e-test.mjs',
  conditions: ['workerd', 'browser'], sourcemap: false,
  plugins: [{
    name: 'e2e-test-only-dp-threshold-bypass',
    setup(buildApi) {
      buildApi.onLoad({ filter: /worker[\\/]src[\\/]index\.js$/ }, async args => {
        let contents = readFileSync(args.path, 'utf8');
        const startMarker = 'function hasDpBits(xhex) {';
        const endMarker = '\nfunction hexToBytes(hex) {';
        const start = contents.indexOf(startMarker);
        const end = contents.indexOf(endMarker, start);
        if (start < 0 || end < 0) throw new Error('Exact Worker DP threshold function was not found.');
        contents = contents.slice(0, start) + 'function hasDpBits(xhex) { return true; }\n' + contents.slice(end + 1);
        thresholdPatched = true;
        return { contents, loader: 'js' };
      });
    }
  }]
});
assert.ok(bundle.outputFiles?.length);
assert.equal(thresholdPatched, true);
const workerScript = bundle.outputFiles[0].text;
console.log('PASS: Actual Worker built; production config and DP_BITS remain unchanged.');

const mfOptions = convertV4MiniflareOptions({ workers: [{
  name: 'puzzle140-full-e2e', script: workerScript, modules: true,
  compatibilityDate: '2026-01-01', d1Databases: { DB: 'puzzle140-full-e2e-db' }
}] });
const mf = new Miniflare(mfOptions);
const usedPorts = new Set();
const apiPort = await uniquePort(usedPorts);
const webPort = await uniquePort(usedPorts);
const debugPortFirst = await uniquePort(usedPorts);
const API_ORIGIN = `http://127.0.0.1:${apiPort}`;
const APP_URL = `http://127.0.0.1:${webPort}/`;
const profile = mkdtempSync(join(tmpdir(), 'puzzle140-full-e2e-'));
let chromeProcess = null;
let apiServer = null;
let webServer = null;
let dpRequests = 0;
const requestBodies = [];
const apiTrace = [];
let dropFirstDPResponse = true;
const validDP = makeValidTameDP(TEST_HERD_ID);

try {
  const db = await mf.getD1Database('DB');
  const schema = readFileSync(SCHEMA_PATH, 'utf8');
  const statements = schema.replace(/^\s*--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean);
  for (const statement of statements) await db.prepare(statement).run();
  await db.prepare(`INSERT INTO herds (id, token, payout_addr, created_at, last_seen) VALUES (?, ?, ?, ?, ?)`)
    .bind(TEST_HERD_ID, 'LOCAL-ONLY-TEST-NOT-A-SERVER-CREDENTIAL', PAYOUT, Date.now(), Date.now()).run();
  console.log('PASS: Isolated D1 initialized with one synthetic test herd.');

  apiServer = createServer(async (req, res) => {
    const chunks = [];
    try {
      for await (const chunk of req) chunks.push(chunk);
      const bodyText = Buffer.concat(chunks).toString('utf8');
      apiTrace.push({ method: req.method, url: req.url, at: Date.now() });
      if (req.url === '/api/dp' && req.method === 'POST') {
        dpRequests++;
        requestBodies.push(JSON.parse(bodyText));
      }
      const request = new Request(`https://puzzle140.test${req.url}`, {
        method: req.method,
        headers: { 'content-type': req.headers['content-type'] || 'application/json' },
        ...(req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS' ? {} : { body: bodyText })
      });
      // Miniflare's dispatchFetch expects a URL string, not a Request object.
      // Passing Request coerces it to '[object Request]' and causes URL parsing to fail.
      const workerResponse = await mf.dispatchFetch(request.url, {
        method: request.method,
        headers: request.headers,
        ...(request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS' ? {} : { body: bodyText })
      });
      const responseBody = Buffer.from(await workerResponse.arrayBuffer());
      if (req.url === '/api/dp' && req.method === 'POST' && dropFirstDPResponse) {
        dropFirstDPResponse = false;
        // Worker has committed to D1, but the browser receives no HTTP acknowledgment.
        res.destroy();
        return;
      }
      for (const [key, value] of workerResponse.headers) res.setHeader(key, value);
      res.writeHead(workerResponse.status);
      res.end(responseBody);
    } catch (error) {
      apiTrace.push({ handlerError: error.message, url: req.url, at: Date.now() }); if (!res.destroyed) { res.writeHead(500, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify({ error: error.message })); }
    }
  });
  await new Promise((resolveListen, reject) => { apiServer.once('error', reject); apiServer.listen(apiPort, '127.0.0.1', resolveListen); });

  let appSource = readFileSync(APP_PATH, 'utf8');
  const apiLine = "const API = location.hostname === 'localhost' ? 'http://localhost:8787' : API_FALLBACK;";
  if (!appSource.includes(apiLine)) throw new Error('Expected API declaration changed; refusing to patch app source.');
  appSource = appSource.replace(apiLine, `const API = '${API_ORIGIN}';`);
  const dpLine = "x: '00'.repeat(32),";
  if (!appSource.includes(dpLine)) throw new Error('Expected isolated test DP fixture was not found.');
  appSource = appSource.replace(dpLine, `x: '${validDP.x}',`);

  const syncHook = `\n// E2E-ONLY hook injected by the disposable test server.\nwindow.prepareOfflineTestSync = async function () {\n  const saved = await dbGet(TEST_SESSION_KEY);\n  if (!saved) throw new Error('Isolated test session is missing.');\n  validateSession(saved, cfg.herdSize);\n  if (saved.herdId !== ${TEST_HERD_ID} || saved.token !== '${TEST_TOKEN}') throw new Error('Unexpected synthetic test credentials.');\n  sessionStorageKey = TEST_SESSION_KEY;\n  session = structuredClone(saved);\n  herdId = saved.herdId; token = saved.token;\n  const durable = await dbQueueReadAll(TEST_SESSION_KEY); if (saved.queueCount !== durable.length) throw new Error('Durable queue metadata mismatch.'); pending = durable.map(dp => ({ ...dp }));\n  inflightBatch = saved.inflightBatch ? structuredClone(saved.inflightBatch) : null;\n  totalJumps = saved.totalJumps; dpCount = saved.dpCount; lastWorkerJumps = totalJumps;\n  await saveChain; updateSyncStatus();\n  return { herdId, pending: pending.length, jumps: totalJumps, inflight: !!inflightBatch };\n};\nwindow.readOfflineTestSyncState = async function () {\n  const saved = await dbGet(TEST_SESSION_KEY);\n  const durable = await dbQueueReadAll(TEST_SESSION_KEY); return saved ? { pending: durable.length, dpCount: saved.dpCount, totalJumps: saved.totalJumps, inflightBatch: saved.inflightBatch ? structuredClone(saved.inflightBatch) : null, snapshot: saved.snapshot?.jumped } : null;\n};\n`;
  const bootMarker = '\nboot();';
  if (!appSource.includes(bootMarker)) throw new Error('App boot marker changed; refusing test injection.');
  appSource = appSource.replace(bootMarker, `${syncHook}\nboot();`);

  webServer = createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, APP_URL).pathname);
    const file = normalize(join(WEB_ROOT, pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')));
    const rel = relative(WEB_ROOT, file);
    if (rel.startsWith('..') || isAbsolute(rel)) { res.writeHead(403); return res.end(); }
    try {
      const data = file === APP_PATH ? Buffer.from(appSource) : readFileSync(file);
      const ext = extname(file);
      const type = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.css': 'text/css' }[ext] || 'application/octet-stream';
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }); res.end(data);
    } catch { res.writeHead(404); res.end('not found'); }
  });
  await new Promise((resolveListen, reject) => { webServer.once('error', reject); webServer.listen(webPort, '127.0.0.1', resolveListen); });

  console.log('2. Launching isolated Chromium and validating the real app against local Worker config...');
  chromeProcess = await startChrome(chrome, profile, debugPortFirst);
  let cdp = await CDP.connect(debugPortFirst);
  let sid = await cdp.page();
  await cdp.send('Page.enable', {}, sid); await cdp.send('Runtime.enable', {}, sid);
  await cdp.send('Page.navigate', { url: APP_URL }, sid);
  await waitFor(async () => cdp.eval(sid, `document.readyState === 'complete' && !!document.querySelector('#k-fp')`), 'initial app boot');
  await waitFor(async () => cdp.eval(sid, `!!navigator.serviceWorker && navigator.serviceWorker.getRegistration('./').then(r => !!r)`), 'service worker registration');
  await waitFor(async () => cdp.eval(sid, `(() => { const t = document.querySelector('#log')?.textContent || ''; return t.includes('Config ready. Puzzle 140') || t.includes('Offline configuration unavailable:') || t.includes('SAVED SESSION INVALID:') || t.includes('LOCAL DATABASE ERROR:'); })()`), 'configuration validation result');
  const bootLog = await cdp.eval(sid, `document.querySelector('#log')?.textContent || ''`);
  if (!bootLog.includes('Config ready. Puzzle 140')) {
    throw new Error('App did not accept Worker config. Browser log: ' + bootLog + ' | local API trace: ' + JSON.stringify(apiTrace));
  }
  const initialResolver = await waitFor(async () => cdp.eval(sid, `(() => {
    const status = window.getLocalResolverStatus?.();
    const logText = document.querySelector('#log')?.textContent || '';
    return status?.ready || logText.includes('LOCAL RESOLVER INITIALIZATION FAILED')
      ? { status, logText }
      : null;
  })()`), 'initial LocalResolver initialization');
  if (!initialResolver.status?.ready) {
    throw new Error('Initial LocalResolver initialization failed: ' + JSON.stringify(initialResolver));
  }
  console.log('PASS: LocalResolver completed initialization before Worker startup.');

  console.log('PASS: Actual app booted; configuration came from the locally hosted actual Worker.');

  console.log('3. Running actual Kangaroo Worker and persisting a mathematically valid DP + Snapshot...');
  const initial = await cdp.eval(sid, `window.runOfflineIntegrationTest().then(x => ({ herdId:x.herdId, jumps:x.totalJumps, dpCount:x.dpCount, pending:x.pendingCount, snapshot:x.snapshot?.jumped }))`);
  assert.equal(initial.herdId, TEST_HERD_ID); assert.equal(initial.pending, 1); assert.ok(initial.snapshot);
  const persisted = await cdp.eval(sid, `window.readOfflineTestSyncState()`);
  assert.equal(persisted.pending, 1); assert.ok(persisted.snapshot);
  console.log('PASS: Real CPU Worker output, valid test DP, and snapshot persisted in IndexedDB.', initial);

  console.log('4. Closing Chromium, restarting with the same isolated profile, and booting offline...');
  await stopChrome(chromeProcess); chromeProcess = null;
  const debugPortSecond = await uniquePort(usedPorts);
  chromeProcess = await startChrome(chrome, profile, debugPortSecond);
  cdp = await CDP.connect(debugPortSecond); sid = await cdp.page();
  await cdp.send('Page.enable', {}, sid); await cdp.send('Runtime.enable', {}, sid); await cdp.send('Network.enable', {}, sid);
  await cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 }, sid);
  await cdp.send('Page.navigate', { url: APP_URL }, sid);
  await waitFor(async () => cdp.eval(sid, `document.readyState === 'complete' && !!document.querySelector('#k-fp')`), 'offline app shell');
  await waitFor(async () => cdp.eval(sid, `document.querySelector('#log')?.textContent?.includes('Using previously verified local configuration.')`), 'offline cached config');
  const offline = await cdp.eval(sid, `({ online:navigator.onLine, controller:!!navigator.serviceWorker?.controller })`);
  assert.equal(offline.online, false); assert.equal(offline.controller, true);
  const offlineResolver = await waitFor(async () => cdp.eval(sid, `(() => {
    const status = window.getLocalResolverStatus?.();
    const logText = document.querySelector('#log')?.textContent || '';
    return status?.ready || logText.includes('LOCAL RESOLVER INITIALIZATION FAILED')
      ? { status, logText }
      : null;
  })()`), 'offline LocalResolver initialization');
  if (!offlineResolver.status?.ready) {
    throw new Error('Offline LocalResolver initialization failed: ' + JSON.stringify(offlineResolver));
  }
  console.log('PASS: Offline LocalResolver restored and ready before snapshot recovery.');

  console.log('PASS: Browser restarted offline; Service Worker and cached verified config are active.');

  console.log('5. Restoring the saved Kangaroo snapshot and continuing offline...');
  const recoveryResult = await cdp.eval(sid, `window.runOfflineRecoveryTest().then(x => ({ restored:true, pending:x.pendingCount, originalJumps:x.snapshot?.jumped, finalJumps:x.totalJumps })).catch(e => ({ __error:e.message, __stack:e.stack, appLog:document.querySelector('#log')?.textContent || '' }))`);
  if (recoveryResult.__error) throw new Error('Offline recovery diagnostic: ' + JSON.stringify(recoveryResult));
  const recovery = recoveryResult;
  assert.equal(recovery.pending, 1);
  console.log('PASS: Actual Worker restored and continued the saved snapshot offline.', recovery);

  console.log('6. Reconnecting and verifying that no automatic DP submission occurs...');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, sid);
  await cdp.eval(sid, `window.dispatchEvent(new Event('online'))`);
  await delay(1000);
  assert.equal(dpRequests, 0, 'Network restoration must not auto-submit DPs.');
  console.log('PASS: Reconnection produced zero DP submissions.');

  console.log('7. Preparing the isolated session and clicking the actual Sync UI button...');
  const prepared = await cdp.eval(sid, `window.prepareOfflineTestSync()`);
  assert.equal(prepared.herdId, TEST_HERD_ID); assert.equal(prepared.pending, 1);
  await cdp.eval(sid, `document.querySelector('#sync').click()`);

  console.log('8. Verifying lost response after real Worker commit and automatic retry within the manually started Sync...');
  const lost = await waitFor(async () => {
    const state = await cdp.eval(sid, `window.readOfflineTestSyncState()`);
    return state?.inflightBatch ? state : null;
  }, 'durable in-flight batch after dropped response', 20000);
  // The app persists inflightBatch before starting fetch(). Seeing that durable
  // record is earlier than the HTTP request; wait for the POST before asserting.
  try {
    await waitFor(async () => dpRequests >= 1, 'first POST reached local Worker after durable batch persistence', 15000);
  } catch (error) {
    const browserLog = await cdp.eval(sid, `document.querySelector('#log')?.textContent || ''`).catch(() => 'unavailable');
    throw new Error(error.message + ' | browser log: ' + browserLog + ' | API trace: ' + JSON.stringify(apiTrace));
  }
  assert.equal(lost.inflightBatch.dps.length, 1);
  const committedCount = await db.prepare('SELECT COUNT(*) AS n FROM dps WHERE herd = ?').bind(TEST_HERD_ID).first();
  const committedStats = await db.prepare('SELECT dp_count, jumps FROM herds WHERE id = ?').bind(TEST_HERD_ID).first();
  assert.equal(Number(committedCount.n), 1);
  assert.equal(Number(committedStats.dp_count), 1);
  assert.equal(Number(committedStats.jumps), lost.inflightBatch.jumps);
  console.log('PASS: Actual Worker committed one DP; browser retained the exact in-flight batch after response loss.');

  // The app retries the same durable batch inside the manually initiated flush.
  // The first request's response is dropped; the second receives the completed
  // idempotent acknowledgment. Poll with >= because both requests can arrive
  // between polling intervals (the previous harness incorrectly required ===1).
  await waitFor(async () => dpRequests >= 2, 'idempotent retry reached local Worker', 20000);
  const cleared = await waitFor(async () => {
    const state = await cdp.eval(sid, `window.readOfflineTestSyncState()`);
    return state && !state.inflightBatch && state.pending === 0 ? state : null;
  }, 'valid retry acknowledgment persisted and local batch cleared', 20000);
  assert.equal(dpRequests, 2, 'expected one original POST and one retry');
  assert.equal(requestBodies[0].batchId, requestBodies[1].batchId);
  assert.deepEqual(requestBodies[0].dps, requestBodies[1].dps);
  assert.equal(requestBodies[0].jumps, requestBodies[1].jumps);
  assert.equal(requestBodies[0].dps[0].x, validDP.x);
  const finalCount = await db.prepare('SELECT COUNT(*) AS n FROM dps WHERE herd = ?').bind(TEST_HERD_ID).first();
  const finalStats = await db.prepare('SELECT dp_count, jumps FROM herds WHERE id = ?').bind(TEST_HERD_ID).first();
  const batch = await db.prepare('SELECT status, accepted FROM dp_batches WHERE herd_id = ? AND batch_id = ?')
    .bind(TEST_HERD_ID, requestBodies[0].batchId).first();
  assert.equal(Number(finalCount.n), 1, 'retry must not create duplicate DP rows');
  assert.equal(Number(finalStats.dp_count), 1, 'retry must not double-count DPs');
  assert.equal(Number(finalStats.jumps), requestBodies[0].jumps, 'retry must not double-count jumps');
  assert.equal(batch.status, 'completed'); assert.equal(Number(batch.accepted), 1);
  assert.equal(cleared.pending, 0); assert.equal(cleared.inflightBatch, null);
  console.log('PASS: Same batch ID and payload retried; Worker idempotency prevented duplicate D1 writes.');
  console.log('PASS: The manually initiated Sync cleared the local queue only after the retry acknowledgment was persisted.');

  console.log('========== FULL OFFLINE -> RECOVERY -> MANUAL SYNC E2E: ALL TESTS PASSED =========');
  console.log(JSON.stringify({
    isolatedChromiumProfile: true,
    realCpuWorker: true,
    indexedDBPersistence: true,
    browserRestart: true,
    offlineBoot: true,
    snapshotRecovery: true,
    offlineContinuation: true,
    reconnectAutoSubmissions: 0,
    actualSyncButton: true,
    actualWorkerCode: true,
    isolatedD1: true,
    mathematicallyValidDP: true,
    lostResponseRecovered: true,
    identicalBatchRetry: true,
    storedDPs: Number(finalCount.n),
    dpCount: Number(finalStats.dp_count),
    jumps: Number(finalStats.jumps),
    batchStatus: batch.status,
    liveApiUsed: false,
    realSessionKeyTouched: false
  }, null, 2));
} finally {
  await stopChrome(chromeProcess);
  if (webServer) await new Promise(resolveClose => webServer.close(resolveClose));
  if (apiServer) await new Promise(resolveClose => apiServer.close(resolveClose));
  await mf.dispose();
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
}
