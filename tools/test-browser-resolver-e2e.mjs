// Puzzle140: real Kangaroo + LocalResolver + real IndexedDB + Chromium restart.
// Uses an isolated temporary Chromium profile and a uniquely named test database.
// Does not load app.js, contact the API, or touch the production session database.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, extname, normalize, relative, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../web/', import.meta.url)));
const DB_NAME = 'puzzle140-resolver-e2e-isolated-v1';
const EXPECTED_KEY = '3040';
const FINGERPRINT = 'p140-resolver-e2e|key3040|A1000|W4096|sp8|herd2|dp1|v1';

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.CHROMIUM_PATH,
    process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, 'Google/Chrome/Application/chrome.exe'),
    process.env['PROGRAMFILES(X86)'] && join(process.env['PROGRAMFILES(X86)'], 'Microsoft/Edge/Application/msedge.exe'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Microsoft/Edge/Application/msedge.exe'),
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'
  ].filter(Boolean);
  return candidates.find(p => existsSync(p)) || null;
}
function freePort() {
  return new Promise((resolvePort, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolvePort(port));
    });
  });
}
async function waitFor(fn, label, timeout = 30000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) { last = error; }
    await delay(100);
  }
  throw new Error(`Timeout waiting for ${label}${last ? `: ${last.message}` : ''}`);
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
  }, 'Chrome DevTools endpoint');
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
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (!message.id || !this.pending.has(message.id)) return;
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      message.error ? pending.reject(new Error(message.error.message)) : pending.resolve(message.result);
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.seq;
    const message = { id, method, params };
    if (sessionId) message.sessionId = sessionId;
    this.ws.send(JSON.stringify(message));
    return new Promise((resolveSend, rejectSend) => this.pending.set(id, { resolve: resolveSend, reject: rejectSend }));
  }
  static async connect(port) {
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolveOpen, rejectOpen) => {
      ws.addEventListener('open', resolveOpen, { once: true });
      ws.addEventListener('error', rejectOpen, { once: true });
    });
    return new CDP(ws);
  }
  async page() {
    const target = await this.send('Target.createTarget', { url: 'about:blank' });
    const attached = await this.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    return attached.sessionId;
  }
  async eval(sessionId, expression, timeout = 30000) {
    const result = await this.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true
    }, sessionId);
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result?.value;
  }
}

const chrome = findChrome();
if (!chrome) throw new Error('Chromium/Chrome not found. Set CHROME_PATH to its executable.');

const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Resolver E2E</title></head>
<body><pre id="status">BOOTING</pre>
<script type="module">
import * as EC from '/engine/ec.js';
import { Kangaroo, buildJumpTable } from '/engine/kangaroo.js';
import { LocalResolver } from '/engine/local-resolver.js';
import { saveResolverState, loadResolverState, clearResolverState } from '/engine/local-resolver-store.js';

const DB_NAME = '${DB_NAME}';
const EXPECTED_KEY = BigInt('${EXPECTED_KEY}');
const FINGERPRINT = '${FINGERPRINT}';
const A = 1000n, W = 4096n, spacing = 8n;
const herdSize = 2, herdId = 0, dpBits = 1;
const Q = EC.pmul(EC.pnew(), EXPECTED_KEY);
const cfg = { A, W, Q, herdSize, herdId, dpBits, spacing, jumps: null };

function openTestDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains('state')) {
        request.result.createObjectStore('state');
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
function verifySolution(key) {
  try {
    const candidate = typeof key === 'bigint' ? key : BigInt(key);
    return candidate === EXPECTED_KEY &&
      EC.pequal(EC.pmul(EC.pnew(), candidate), Q);
  } catch { return false; }
}

window.e2eReady = (async () => {
  const db = await openTestDB();
  cfg.jumps = await buildJumpTable('local-resolver-integration-test-v1', 8n);
  window.e2e = {
    db,
    async createAndSave() {
      const tameStart = W / 2n;
      const wildStart = (EXPECTED_KEY - A) + spacing;
      if (tameStart !== wildStart) throw new Error('Controlled Tame/Wild starts do not match');

      const kangaroo = new Kangaroo(cfg);
      const resolver = new LocalResolver({ cfg, Q });
      let solved = null, rounds = 0, totalDPs = 0, tameDPs = 0, wildDPs = 0;
      while (rounds < 10000 && solved === null) {
        const generated = kangaroo.step(1);
        rounds++;
        for (const dp of generated) {
          totalDPs++;
          const wireDP = {
            x: dp.x, yParity: dp.yParity, herdId: dp.herdId,
            tame: !!dp.tame, index: dp.index, dist: dp.dist.toString()
          };
          if (wireDP.tame) tameDPs++; else wildDPs++;
          const result = resolver.ingest(wireDP);
          if (result.status === 'solved') { solved = result; break; }
        }
      }
      if (!solved || solved.verified !== true || solved.solution !== EXPECTED_KEY) {
        throw new Error('Actual Kangaroo/Resolver collision was not cryptographically verified');
      }
      const state = resolver.exportState();
      if (!state || state.records.length < 2 || state.solution !== EXPECTED_KEY.toString()) {
        throw new Error('Exported Resolver state is incomplete');
      }
      const saved = await saveResolverState(db, {
        fingerprint: FINGERPRINT,
        state,
        verifySolution,
        chunkSize: 500
      });
      return {
        saved: saved.saved,
        recordCount: saved.recordCount,
        chunkCount: saved.chunkCount,
        hasSolution: saved.hasSolution,
        rounds, totalDPs, tameDPs, wildDPs,
        engineJumps: kangaroo.jumped.toString(),
        solution: state.solution,
        fingerprint: FINGERPRINT
      };
    },
    async restoreAndVerify() {
      const loaded = await loadResolverState(db, {
        fingerprint: FINGERPRINT,
        verifySolution
      });
      if (loaded.status !== 'restored' || !loaded.state) {
        throw new Error('Resolver state did not restore: ' + JSON.stringify(loaded));
      }
      const resolver = new LocalResolver({ cfg, Q });
      const restored = resolver.restoreState(loaded.state);
      const stats = resolver.getStats();
      const solution = BigInt(loaded.state.solution);
      const verified = restored.solved === true &&
        restored.solution === EXPECTED_KEY &&
        verifySolution(solution) &&
        stats.solved === true &&
        stats.recordCount === loaded.state.records.length;
      if (!verified) throw new Error('Restored Solution failed independent cryptographic verification');
      return {
        status: loaded.status,
        records: loaded.state.records.length,
        solution: solution.toString(),
        verified,
        stats,
        fingerprint: FINGERPRINT
      };
    },
    async clear() { return clearResolverState(db); }
  };
  document.querySelector('#status').textContent = 'READY';
  return true;
})();
</script></body></html>`;

const webServer = createServer((request, response) => {
  const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
  if (pathname === '/' || pathname === '/test.html') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(html);
    return;
  }
  const file = normalize(join(ROOT, pathname.replace(/^\/+/, '')));
  const rel = relative(ROOT, file);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    response.writeHead(403); response.end(); return;
  }
  try {
    const data = readFileSync(file);
    const ext = extname(file);
    const types = {
      '.js': 'text/javascript; charset=utf-8',
      '.json': 'application/json',
      '.html': 'text/html; charset=utf-8'
    };
    response.writeHead(200, { 'content-type': types[ext] || 'application/octet-stream', 'cache-control': 'no-store' });
    response.end(data);
  } catch {
    response.writeHead(404); response.end('not found');
  }
});
await new Promise((resolveListen, rejectListen) => {
  webServer.once('error', rejectListen);
  webServer.listen(0, '127.0.0.1', resolveListen);
});
const webPort = webServer.address().port;
const appURL = `http://127.0.0.1:${webPort}/test.html`;
const profile = mkdtempSync(join(tmpdir(), 'puzzle140-resolver-e2e-'));
let chromeProcess = null;
let browser = null;

async function launchBrowser() {
  const port = await freePort();
  chromeProcess = await startChrome(chrome, profile, port);
  const cdp = await CDP.connect(port);
  const sessionId = await cdp.page();
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Page.navigate', { url: appURL }, sessionId);
  await waitFor(async () => await cdp.eval(sessionId,
    `document.readyState === 'complete' && document.querySelector('#status')?.textContent === 'READY' &&
     window.e2eReady ? window.e2eReady.then(() => true) : false`),
    'test page modules and IndexedDB readiness');
  return { cdp, sessionId };
}
async function evaluate(target, expression) {
  return target.cdp.eval(target.sessionId, expression);
}

try {
  console.log('========== REAL KANGAROO / RESOLVER / INDEXEDDB RESTART E2E ==========');
  console.log('1. Launching isolated Chromium profile and isolated IndexedDB database...');
  browser = await launchBrowser();
  console.log('PASS: Chromium, actual engine modules and real IndexedDB initialized.');

  console.log('2. Generating a real Tame/Wild collision with the actual Kangaroo engine...');
  const saved = await evaluate(browser, 'window.e2e.createAndSave()');
  assert.equal(saved.saved, true);
  assert.ok(saved.recordCount >= 2);
  assert.ok(saved.chunkCount >= 1);
  assert.equal(saved.hasSolution, true);
  assert.equal(saved.solution, EXPECTED_KEY);
  assert.ok(saved.tameDPs >= 1);
  assert.ok(saved.wildDPs >= 1);
  console.log('PASS: Actual engine collision was verified and persisted.', saved);

  console.log('3. Independently checking persisted IndexedDB keys...');
  const keys = await evaluate(browser, `new Promise((resolve,reject) => {
    const tx = e2e.db.transaction('state','readonly');
    const req = tx.objectStore('state').getAllKeys();
    req.onsuccess = () => resolve(req.result.map(String));
    req.onerror = () => reject(req.error);
  })`);
  assert.ok(keys.includes('local-resolver-meta'));
  assert.ok(keys.includes('local-resolver-solution'));
  assert.ok(keys.some(key => key.startsWith('local-resolver-chunk-')));
  console.log('PASS: Resolver metadata, solution and DP chunks exist in IndexedDB.');

  console.log('4. Closing Chromium and restarting with the SAME isolated profile...');
  await stopChrome(chromeProcess);
  chromeProcess = null;
  browser = await launchBrowser();
  console.log('PASS: Chromium restarted with the same temporary profile.');

  console.log('5. Loading Resolver state and cryptographically verifying Solution after restart...');
  const restored = await evaluate(browser, 'window.e2e.restoreAndVerify()');
  assert.equal(restored.status, 'restored');
  assert.ok(restored.records >= 2);
  assert.equal(restored.solution, EXPECTED_KEY);
  assert.equal(restored.verified, true);
  assert.equal(restored.fingerprint, FINGERPRINT);
  console.log('PASS: All Resolver records and the verified Solution survived browser restart.', restored);

  console.log('========== REAL KANGAROO / RESOLVER / INDEXEDDB E2E PASSED ==========');
  console.log(JSON.stringify({
    isolatedChromiumProfile: true,
    actualKangarooEngine: true,
    actualLocalResolver: true,
    realIndexedDB: true,
    controlledCollisionVerified: true,
    resolverRecordsPersisted: saved.recordCount,
    verifiedSolutionPersisted: saved.solution,
    browserRestart: true,
    solutionCryptographicallyReverifiedAfterRestart: true,
    productionSessionDatabaseTouched: false,
    liveApiUsed: false
  }, null, 2));
} finally {
  await stopChrome(chromeProcess);
  await new Promise(resolveClose => webServer.close(resolveClose));
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {}
}
