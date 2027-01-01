// Real app-owned Worker -> session queue -> LocalResolver -> IndexedDB restart E2E.
// Uses a disposable browser profile and a local mock API.
// A response-only app.js transform enables Resolver ingestion for TEST_SESSION_KEY;
// the user's source files and normal browser profile are never modified.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, extname, normalize, relative, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../web/', import.meta.url)));
const API_PORT = await freePort();
const API_ORIGIN = `http://127.0.0.1:${API_PORT}`;
const TARGET = '031f6a332d3c5c4f2de2378c012f429cd109ba07d69690c6c701b6bb87860d6640';
const JUMP_SEED = 'puzzle140.com/jumptable/v1';
const PUZZLE = 140;
const HERD_SIZE = 1024;
const A = 1n << 139n;
const W = 1n << 139n;
const KANGAROOS_GLOBAL = 1n << 18n;
function isqrt(n) { let x=n, y=(x+1n)/2n; while(y<x){x=y;y=(x+n/x)/2n;} return x; }
const SPACING = isqrt(W) / 4n;
const MEAN_JUMP = KANGAROOS_GLOBAL * SPACING;
const FINGERPRINT = `p${PUZZLE}|h${HERD_SIZE}|sp${SPACING}|mj${MEAN_JUMP}|${JUMP_SEED}`;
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

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.CHROMIUM_PATH,
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
    process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, 'Google/Chrome/Application/chrome.exe'),
    process.env['PROGRAMFILES(X86)'] && join(process.env['PROGRAMFILES(X86)'], 'Microsoft/Edge/Application/msedge.exe'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Microsoft/Edge/Application/msedge.exe')
  ].filter(Boolean);
  return candidates.find(p => existsSync(p)) || null;
}
function freePort() {
  return new Promise((resolvePort, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p=s.address().port; s.close(()=>resolvePort(p)); });
  });
}
async function waitFor(fn, label, timeout=20000) {
  const end=Date.now()+timeout; let last;
  while(Date.now()<end){ try { const v=await fn(); if(v) return v; } catch(e){last=e;} await delay(100); }
  throw new Error(`Timeout waiting for ${label}${last ? ': '+last.message : ''}`);
}
async function startChrome(chrome, profile, port) {
  const child = spawn(chrome, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--disable-background-networking', '--disable-component-update', '--no-first-run',
    '--no-default-browser-check', '--remote-allow-origins=*',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, 'about:blank'
  ], { stdio: 'ignore' });
  child.on('error', () => {});
  await waitFor(async()=>{
    const r=await fetch(`http://127.0.0.1:${port}/json/version`).catch(()=>null);
    return r && r.ok ? r.json() : null;
  }, 'Chrome DevTools endpoint', 20000);
  return child;
}
async function stopChrome(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([new Promise(r=>child.once('exit',r)), delay(3000)]);
  if (child.exitCode === null) child.kill('SIGKILL');
}
class CDP {

constructor(ws) {
  this.ws = ws;
  this.seq = 0;
  this.pending = new Map();
  this.events = [];

  ws.addEventListener('message', e => {
    const m = JSON.parse(e.data);

    if (!m.id) {
      this.events.push(m);
      return;
    }

    if (this.pending.has(m.id)) {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      m.error
        ? p.reject(new Error(m.error.message))
        : p.resolve(m.result);
    }
  });
}

  send(method, params={}, sessionId) { const id=++this.seq; const msg={id,method,params}; if(sessionId)msg.sessionId=sessionId; this.ws.send(JSON.stringify(msg)); return new Promise((resolve,reject)=>this.pending.set(id,{resolve,reject})); }
  static async connect(port) { const v=await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); const ws=new WebSocket(v.webSocketDebuggerUrl); await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});}); return new CDP(ws); }
  async page() { const t=await this.send('Target.createTarget',{url:'about:blank'}); const a=await this.send('Target.attachToTarget',{targetId:t.targetId,flatten:true}); return a.sessionId; }
  async eval(sessionId, expression, timeout=30000) { const r=await this.send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true,userGesture:true},sessionId); if(r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result?.value; }
}

const chrome = findChrome();
if (!chrome) throw new Error('Chromium/Chrome not found. Set CHROME_PATH to its executable.');
let dpRequests=0;
let resolverApiRequests=0;
const apiServer=createServer((req,res)=>{
  res.setHeader('Access-Control-Allow-Origin','*');
  res.setHeader('Access-Control-Allow-Headers','content-type');
  res.setHeader('Access-Control-Allow-Methods','GET,POST,OPTIONS');
  if(req.method==='OPTIONS'){res.writeHead(204);return res.end();}
  if(req.url==='/api/config' && req.method==='GET'){res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify(CONFIG));}
  if(req.url==='/api/stats' && req.method==='GET'){res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify({activeHerds:0,dpsStored:0,jumpsTotal:0,solved:false}));}
  if(req.url==='/api/dp'){dpRequests++;res.writeHead(500,{'content-type':'application/json'});return res.end(JSON.stringify({error:'DP submission forbidden in resolver pipeline E2E'}));}
  res.writeHead(404);res.end('not found');
});
await new Promise((r,j)=>apiServer.once('error',j).listen(API_PORT,r));

const webServer=createServer((req,res)=>{
  const pathname=decodeURIComponent(new URL(req.url,'http://localhost').pathname);
  const file=normalize(join(ROOT, pathname==='/'?'index.html':pathname.replace(/^\/+/,'')));
  const rel=relative(ROOT,file);
  if(rel.startsWith('..') || isAbsolute(rel)) {res.writeHead(403);return res.end();}
  try { let data=readFileSync(file); if (file.toLowerCase().endsWith('app.js')) {
    let source=data.toString('utf8');
    const apiLine="const API = location.hostname === 'localhost' ? 'http://localhost:8787' : API_FALLBACK;";
    if(!source.includes(apiLine)) throw new Error('Expected API declaration was not found in web/app.js');
    source=source.replace(apiLine, `const API = '${API_ORIGIN}';`);
    const resolverGuard='if (sessionStorageKey === TEST_SESSION_KEY) return Promise.resolve();';
    if(!source.includes(resolverGuard)) throw new Error('Expected TEST_SESSION_KEY Resolver isolation guard was not found. Refusing to run an unpatched test.');
    source=source.replace(resolverGuard, '// TEST-ONLY: allow isolated TEST_SESSION_KEY DPs into the disposable Resolver.');
    const dpBitsSetting='useRealDPs ? { ...cfg, dpBits: 1 } : cfg';
    if(!source.includes(dpBitsSetting)) throw new Error('Expected real-DP test configuration was not found.');
    source=source.replace(dpBitsSetting, 'useRealDPs ? { ...cfg, dpBits: 8 } : cfg');

    // TEST-ONLY scale instrumentation. Count every actual app-owned Worker DP batch.
    const workerAnchor = /function onWorker\(e\)\s*\{\s*const m = e\.data;/;
    if (!workerAnchor.test(source)) throw new Error('Could not locate onWorker instrumentation point.');
    source=source.replace(workerAnchor, match => match + `
  if (window.__p140ScaleStats) {
    if (m.type === 'progress' && Array.isArray(m.dps) && m.dps.length) {
      window.__p140ScaleStats.batches++;
      window.__p140ScaleStats.dpCount += m.dps.length;
      window.__p140ScaleStats.lastBatch = m.dps.length;
    }
    if (m.type === 'error') window.__p140ScaleStats.error = m.error || 'Worker error';
  }
`);

    // Scale-aware stop wait: stopped is observed before the app's serialized
    // queue/Resolver persistence chains have necessarily finished.
    
    const stopDeadlineLine = 'const stopDeadline = Date.now() + 15000;';

    if (!source.includes(stopDeadlineLine)) throw new Error('Could not locate isolated test Worker-stop deadline.');
    source=source.replace(stopDeadlineLine, `const stopDeadline = Date.now() + Math.max(15000, Math.min(3600000, options.scaleTimeoutMs || 3600000));`);
    const stopWaitLoop = /while \(worker && Date\.now\(\) < stopDeadline\) \{\s*await delay\(100\);\s*\}/;
    if (!stopWaitLoop.test(source)) throw new Error('Could not locate isolated Worker-stop wait loop.');
    source=source.replace(stopWaitLoop, `let stopDiagnosticAt = Date.now();
      while (worker && Date.now() < stopDeadline) {
        await delay(100);
        if (Date.now() - stopDiagnosticAt >= 10000) {
          stopDiagnosticAt = Date.now();
          console.log('WAITING FOR SAFE STOP / PERSISTENCE DRAIN', {
            workerStillAttached: !!worker,
            queuedDPs: pending.length,
            resolver: window.getLocalResolverStatus?.() || null
          });
        }
      }`);

    // Extend only the isolated test helper: keep the real Worker running until
    // the requested number of real DPs has passed through onWorker.
    const awaitProgress = /((?:const|let)\s+\w+\s*=\s*await\s+realProgressPromise\s*;)/;
    if (!awaitProgress.test(source)) throw new Error('Could not locate real-progress wait in runOfflineIntegrationTest.');
    source=source.replace(awaitProgress, `$1

  if (options.scaleTarget) {
    const scaleDeadline = Date.now() + (options.scaleTimeoutMs || 900000);
    while ((window.__p140ScaleStats?.dpCount || 0) < options.scaleTarget) {
      if (window.__p140ScaleStats?.error) throw new Error('Worker failed during scale run: ' + window.__p140ScaleStats.error);
      if (Date.now() >= scaleDeadline) throw new Error('Scale target timeout. Collected ' + (window.__p140ScaleStats?.dpCount || 0) + ' / ' + options.scaleTarget + ' DPs.');
      await delay(100);
    }
    console.log('PASS: Scale target reached with actual Worker DPs.', window.__p140ScaleStats);
  }
`);
    data=Buffer.from(source);
  } const ext=extname(file); const type={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.json':'application/json','.css':'text/css'}[ext]||'application/octet-stream'; res.writeHead(200,{'content-type':type,'cache-control':'no-store'});res.end(data); }
  
  catch(error){console.error('TEST SERVER FILE ERROR:',file,error?.stack||error);res.writeHead(500,{'content-type':'text/plain'});res.end(String(error?.message||error));}
  
});
await new Promise((r,j)=>webServer.once('error',j).listen(0,r));
const webPort=webServer.address().port;
const appURL=`http://127.0.0.1:${webPort}/`;
const profile=mkdtempSync(join(tmpdir(),'puzzle140-chrome-lifecycle-'));
let chromeProcess=null;

try {
  console.log('========== APP WORKER / QUEUE / LOCAL RESOLVER RESTART E2E ==========');
  console.log('1. Launching isolated Chromium profile...');
  let debugPort=await freePort();
  chromeProcess=await startChrome(chrome,profile,debugPort);
  let cdp=await CDP.connect(debugPort);
  let sid=await cdp.page();
  await cdp.send('Page.enable', {}, sid);
  await cdp.send('Runtime.enable', {}, sid);
  await cdp.send('Log.enable', {}, sid);
  await cdp.send('Page.navigate',{url:appURL},sid);
  await delay(500); console.log('DEBUG',await cdp.eval(sid,`({href:location.href,state:document.readyState,body:document.body?.innerText?.slice(0,600)})`));
  await waitFor(async()=>await cdp.eval(sid,`document.readyState==='complete' && !!document.querySelector('#k-fp')`), 'online app boot',30000);
  await delay(1500);

const swDiagnostic = await cdp.eval(sid, `(async()=>{
  const supported = 'serviceWorker' in navigator;
  const registrations = supported
    ? await navigator.serviceWorker.getRegistrations()
    : [];

  const swFetch = await fetch('./sw.js')
    .then(async r => ({
      status: r.status,
      contentType: r.headers.get('content-type'),
      body: (await r.text()).slice(0, 250)
    }))
    .catch(e => ({error: e.message}));

  return {
    secureContext: isSecureContext,
    supported,
    controller: supported && !!navigator.serviceWorker.controller,
    registrations: registrations.map(r => ({
      scope: r.scope,
      installing: r.installing?.state || null,
      waiting: r.waiting?.state || null,
      active: r.active?.state || null
    })),
    swFetch,
    appLog: document.querySelector('#log')?.textContent?.slice(-2000)
  };
})()`);

console.log('SERVICE WORKER DIAGNOSTICS:', JSON.stringify(swDiagnostic, null, 2));

const swAttempt = await cdp.eval(sid, `(async()=>{
  try {
    const reg = await navigator.serviceWorker.register('./sw.js');

    await new Promise(resolve => setTimeout(resolve, 3000));

    return {
      ok: true,
      scope: reg.scope,
      installing: reg.installing?.state || null,
      waiting: reg.waiting?.state || null,
      active: reg.active?.state || null,
      controller: !!navigator.serviceWorker.controller,
      registrations: (await navigator.serviceWorker.getRegistrations()).length,
      caches: await caches.keys(),
      appLog: document.querySelector('#log')?.textContent?.slice(-2000)
    };
  } catch(e) {
    return {
      ok: false,
      name: e.name,
      message: e.message,
      stack: e.stack
    };
  }
})()`);

console.log('DIRECT SW REGISTRATION RESULT:', JSON.stringify(swAttempt, null, 2));



const cacheDiagnostic = await cdp.eval(sid, `(async()=>{
  const files = [
    './',
    './index.html',
    './app.js',
    './cpu-worker.js',
    './engine/ec.js',
    './engine/field.js',
    './engine/kangaroo.js',
    './engine/params.js',
    './engine/resource-policy.js',
    './engine/jumptable.json'
  ];

  const results = await Promise.all(files.map(async path => {
    try {
      const r = await fetch(path, {cache:'no-store'});
      const body = await r.arrayBuffer();
      return {
        path,
        status: r.status,
        ok: r.ok,
        bytes: body.byteLength,
        contentType: r.headers.get('content-type')
      };
    } catch(e) {
      return {path, error:e.message};
    }
  }));

  const cache = await caches.open('puzzle140-shell-v6');
  const keys = await cache.keys();

  return {
    resources: results,
    cachedResources: keys.map(r => new URL(r.url).pathname),
    registrations: (await navigator.serviceWorker.getRegistrations()).length
  };
})()`);

console.log('CACHE INSTALL DIAGNOSTICS:', JSON.stringify(cacheDiagnostic, null, 2));


try {
  await waitFor(async()=>await cdp.eval(sid,`document.querySelector('#log')?.textContent?.includes('Config ready. Puzzle 140')`), 'verified online config');
} catch (e) {
  const boot = await cdp.eval(sid, `({
    log: document.querySelector('#log')?.textContent,
    api: performance.getEntriesByType('resource')
      .filter(x => x.name.includes('/api/'))
      .map(x => ({name:x.name,duration:x.duration,transferSize:x.transferSize}))
  })`);

  console.log('BOOT FAILURE DIAGNOSTIC:', JSON.stringify({
    ...boot,
    browserErrors: cdp.events.filter(x =>
      [
        'Runtime.exceptionThrown',
        'Runtime.consoleAPICalled',
        'Log.entryAdded'
      ].includes(x.method)
    )
  }, null, 2));

  throw e;
}

console.log('PASS: App booted in Chromium and validated local jump table/config.');
  const scaleTarget = Math.max(100, Number(process.env.P140_TARGET_DP || 1000000));
  const scaleTimeoutMs = Math.max(60000, Number(process.env.P140_SCALE_TIMEOUT_MS || 3600000));
  console.log(`2. Running actual app Worker until ${scaleTarget.toLocaleString()} real DPs are produced...`);
  const scaleStartedAt = Date.now();
  await cdp.eval(sid,`window.__p140ScaleStats={dpCount:0,batches:0,lastBatch:0,error:null}`);
  const initial=await cdp.eval(sid,`window.runOfflineIntegrationTest({realDPs:true,scaleTarget:${scaleTarget},scaleTimeoutMs:${scaleTimeoutMs}}).then(x=>({jumps:x.totalJumps,dpCount:x.dpCount,pending:x.pendingCount,snapshot:x.snapshot?.jumped,realSessionKeyTouched:false,scaleStats:window.__p140ScaleStats}))`,scaleTimeoutMs+60000);
  assert.ok(initial.pending>=scaleTarget,`at least ${scaleTarget} real DPs should be durably queued`);
  assert.ok(initial.scaleStats.dpCount>=scaleTarget,'Worker-observed real DP count must reach scale target');
  assert.ok(initial.snapshot,'snapshot should be persisted');
  const productionElapsedMs = Date.now() - scaleStartedAt;
  console.log('PASS: Actual CPU Worker produced and queued the requested real DP scale.',{...initial,productionElapsedMs});
  const resolverBefore=await cdp.eval(sid,`window.getLocalResolverStatus()`);
  assert.equal(resolverBefore.ready,true,'LocalResolver should remain ready');
  assert.equal(resolverBefore.blocked,false,'LocalResolver must not be blocked');
  assert.equal(resolverBefore.dpPipelineBlocked,false,'DP pipeline must not be blocked');
  assert.ok(Number(resolverBefore.recordCount)>0,'real Worker DPs must enter LocalResolver');
  assert.ok(Number(resolverBefore.recordCount)<=initial.pending,'Resolver unique-record count cannot exceed queued DP count');
  const memoryBeforeRestart=await cdp.eval(sid,`Promise.resolve(navigator.storage?.estimate?.()).then(storage=>({usedHeap:performance.memory?.usedJSHeapSize||null,totalHeap:performance.memory?.totalJSHeapSize||null,jsHeapLimit:performance.memory?.jsHeapSizeLimit||null,storage:storage||null}))`);
  console.log('PASS: App-owned DP pipeline ingested and durably persisted records in LocalResolver.',{resolver:resolverBefore,memory:memoryBeforeRestart});
  const queueReadStartedAt=Date.now();
  const stored=await cdp.eval(sid,`new Promise((resolve,reject)=>{const q=indexedDB.open('puzzle140-local',2);q.onerror=()=>reject(q.error);q.onsuccess=()=>{const tx=q.result.transaction('state','readonly');const st=tx.objectStore('state');const g=st.get('offline-integration-test');const prefix='__p140_dp_queue__:'+encodeURIComponent('offline-integration-test')+':';const c=st.openCursor(IDBKeyRange.bound(prefix,prefix+'\uffff'));let pending=0,chunks=0,metaReady=false,queueReady=false;const finish=()=>{if(!metaReady||!queueReady)return;resolve({exists:!!g.result,pending,chunks,snapshot:!!g.result?.snapshot,herdId:g.result?.herdId,legacyPendingField:Object.hasOwn(g.result||{},'pending'),queueCount:g.result?.queueCount});};g.onsuccess=()=>{metaReady=true;finish();};c.onerror=()=>reject(c.error);c.onsuccess=()=>{const cur=c.result;if(!cur){queueReady=true;finish();return;}chunks++;pending+=Array.isArray(cur.value?.dps)?cur.value.dps.length:0;cur.continue();};};})`);
  const queueReadMs=Date.now()-queueReadStartedAt;
  assert.equal(stored.exists,true); assert.ok(stored.pending>=scaleTarget, 'IndexedDB queue must contain the full scale target'); assert.equal(stored.snapshot,true); assert.equal(stored.legacyPendingField,false,'Session metadata must not contain a copied DP array'); assert.equal(stored.queueCount,stored.pending,'Queue metadata count must match durable chunks'); assert.ok(stored.chunks>0,'Append-only DP chunks must exist');
  console.log('PASS: Independent IndexedDB read confirmed the real-DP session queue.',stored);
  console.log('3. Closing Chromium and restarting with the SAME isolated profile...');
  const restartStartedAt=Date.now();
  await stopChrome(chromeProcess); chromeProcess=null;
  debugPort=await freePort();
  chromeProcess=await startChrome(chrome,profile,debugPort);
  cdp=await CDP.connect(debugPort); sid=await cdp.page();
  await cdp.send('Page.enable',{},sid); await cdp.send('Runtime.enable',{},sid);
  await cdp.send('Network.enable',{},sid);
  await cdp.send('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0},sid);
  await cdp.send('Page.navigate',{url:appURL},sid);
  await waitFor(async()=>await cdp.eval(sid,`document.readyState==='complete' && !!document.querySelector('#k-fp')`), 'offline app shell',30000);
  await waitFor(async()=>await cdp.eval(sid,`document.querySelector('#log')?.textContent?.includes('LocalResolver ready. Resume and synchronization durability gates are active.')`), 'LocalResolver restore after browser restart',30000);
  const restartElapsedMs=Date.now()-restartStartedAt;
  const net=await cdp.eval(sid,`Promise.resolve(navigator.storage?.estimate?.()).then(storage=>({online:navigator.onLine,controller:!!navigator.serviceWorker?.controller,fp:document.querySelector('#k-fp')?.textContent,storage:storage||null,memory:{usedHeap:performance.memory?.usedJSHeapSize||null,totalHeap:performance.memory?.totalJSHeapSize||null,jsHeapLimit:performance.memory?.jsHeapSizeLimit||null}}))`);
  assert.equal(net.online,false,'Chromium should be offline');
  assert.ok(net.fp && net.fp!=='â€”','cached configuration should be available offline');
  console.log('PASS: Browser restarted offline and app restored its verified config and LocalResolver.',net);
  console.log('4. Verifying Resolver history after restart...');
  const restoreCheckStartedAt=Date.now();
  const resolverAfter=await cdp.eval(sid,`window.getLocalResolverStatus()`);
  assert.equal(resolverAfter.ready,true,'LocalResolver must be ready after restart');
  assert.equal(resolverAfter.blocked,false,'LocalResolver must not be blocked after restart');
  assert.equal(resolverAfter.dpPipelineBlocked,false,'DP pipeline must not be blocked after restart');
  assert.equal(Number(resolverAfter.recordCount),Number(resolverBefore.recordCount),'Resolver record count must survive restart unchanged');
  assert.equal(resolverAfter.fingerprint,resolverBefore.fingerprint,'Resolver fingerprint must survive restart');
  const restoredQueue=await cdp.eval(sid,`new Promise((resolve,reject)=>{const q=indexedDB.open('puzzle140-local',2);q.onerror=()=>reject(q.error);q.onsuccess=()=>{const tx=q.result.transaction('state','readonly');const st=tx.objectStore('state');const g=st.get('offline-integration-test');const prefix='__p140_dp_queue__:'+encodeURIComponent('offline-integration-test')+':';const c=st.openCursor(IDBKeyRange.bound(prefix,prefix+'\uffff'));let pending=0,chunks=0,metaReady=false,queueReady=false;const finish=()=>{if(!metaReady||!queueReady)return;resolve({exists:!!g.result,pending,chunks,snapshot:!!g.result?.snapshot,legacyPendingField:Object.hasOwn(g.result||{},'pending'),queueCount:g.result?.queueCount});};g.onsuccess=()=>{metaReady=true;finish();};c.onerror=()=>reject(c.error);c.onsuccess=()=>{const cur=c.result;if(!cur){queueReady=true;finish();return;}chunks++;pending+=Array.isArray(cur.value?.dps)?cur.value.dps.length:0;cur.continue();};};})`);
  assert.equal(restoredQueue.exists,true); assert.ok(restoredQueue.pending>=scaleTarget, 'restored IndexedDB queue must retain the full scale target'); assert.equal(restoredQueue.snapshot,true); assert.equal(restoredQueue.legacyPendingField,false,'Restored session metadata must remain compact'); assert.equal(restoredQueue.queueCount,restoredQueue.pending,'Restored queue metadata count must match durable chunks'); assert.ok(restoredQueue.chunks>0,'Restored append-only DP chunks must exist');
  const restoreCheckElapsedMs=Date.now()-restoreCheckStartedAt;
  console.log('PASS: Independent Resolver history and session queue both survived browser restart.',{before:resolverBefore,after:resolverAfter,queue:restoredQueue,restoreCheckElapsedMs});
  console.log('5. Reconnecting without manual Sync; checking no automatic DP submission...');
  await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1},sid);
  await cdp.eval(sid,`window.dispatchEvent(new Event('online'))`);
  await delay(700);
  assert.equal(dpRequests,0,'no DP request may be sent automatically');
  console.log('PASS: Reconnection did not submit the test DP automatically.');
  console.log('========== APP WORKER / QUEUE / LOCAL RESOLVER RESTART E2E PASSED ==========');
  console.log(JSON.stringify({isolatedProfile:true,responseOnlyTestPatch:true,actualAppWorker:true,realWorkerDPs:true,scaleTarget,workerObservedDPs:initial.scaleStats.dpCount,workerBatches:initial.scaleStats.batches,queuedDPs:stored.pending,resolverRecords:Number(resolverBefore.recordCount),productionElapsedMs,queueReadMs,restartElapsedMs,restoreCheckElapsedMs,memoryBeforeRestart,afterRestartStorageAndMemory:net,sessionQueueIndexedDB:true,localResolverIngest:true,resolverIndexedDBPersistence:true,browserRestart:true,resolverHistoryRestored:true,autoSubmissionRequests:dpRequests,liveApiUsed:false,realSessionKeyTouched:false},null,2));
} finally {
  await stopChrome(chromeProcess);
  await new Promise(r=>webServer.close(r));
  await new Promise(r=>apiServer.close(r));
  try { rmSync(profile,{recursive:true,force:true,maxRetries:5,retryDelay:200}); } catch {}
}

