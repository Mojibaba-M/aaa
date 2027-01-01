// Isolated LocalResolver + IndexedDB stress test. No production DB/API is used.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, extname, normalize, relative, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../web/', import.meta.url)));
const PROFILE = mkdtempSync(join(tmpdir(), 'p140-resolver-stress-'));
const DB_NAME = 'p140-resolver-stress-isolated-v1';
const FINGERPRINT = 'p140-resolver-stress|isolated|v1';
const RUN_MILLION = process.env.P140_STRESS_MILLION === '1';

function findChrome() {
  const candidates = [process.env.CHROME_PATH, process.env.CHROMIUM_PATH,
    process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, 'Google/Chrome/Application/chrome.exe'),
    process.env['PROGRAMFILES(X86)'] && join(process.env['PROGRAMFILES(X86)'], 'Microsoft/Edge/Application/msedge.exe'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Microsoft/Edge/Application/msedge.exe'),
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].filter(Boolean);
  return candidates.find(existsSync) || null;
}
function freePort() { return new Promise((ok, fail) => { const s=createServer(); s.once('error',fail); s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>ok(p));}); }); }
async function waitFor(fn,label,timeout=30000) { const end=Date.now()+timeout; let last; while(Date.now()<end){try{const v=await fn();if(v)return v;}catch(e){last=e;} await delay(100);} throw new Error(`Timeout: ${label}${last?': '+last.message:''}`); }
async function startChrome(chrome,port) { const child=spawn(chrome,['--headless=new','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--disable-background-networking','--disable-component-update','--no-first-run','--no-default-browser-check','--remote-allow-origins=*',`--user-data-dir=${PROFILE}`,`--remote-debugging-port=${port}`,'about:blank'],{stdio:'ignore',detached:process.platform!=='win32'}); child.on('error',()=>{}); await waitFor(async()=>{const r=await fetch(`http://127.0.0.1:${port}/json/version`).catch(()=>null);return r&&r.ok? r.json():null;},'Chrome DevTools'); return child; }
async function stopChrome(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  const signalGroup = name => {
    if (process.platform !== 'win32' && child.pid) {
      try { process.kill(-child.pid, name); return; } catch {}
    }
    try { child.kill(name); } catch {}
  };
  signalGroup('SIGTERM');
  const graceful = await Promise.race([
    exited.then(() => true),
    delay(2500).then(() => false)
  ]);
  if (!graceful) {
    signalGroup('SIGKILL');
    await Promise.race([exited, delay(5000)]);
  }
}
class CDP {
  constructor(ws){this.ws=ws;this.seq=0;this.pending=new Map();ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(!m.id||!this.pending.has(m.id))return;const p=this.pending.get(m.id);this.pending.delete(m.id);m.error?p.reject(new Error(m.error.message)):p.resolve(m.result);});}
  send(method,params={},sessionId){const id=++this.seq;const m={id,method,params};if(sessionId)m.sessionId=sessionId;this.ws.send(JSON.stringify(m));return new Promise((resolve,reject)=>this.pending.set(id,{resolve,reject}));}
  static async connect(port){const v=await(await fetch(`http://127.0.0.1:${port}/json/version`)).json();const ws=new WebSocket(v.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});return new CDP(ws);}
  async page(){const t=await this.send('Target.createTarget',{url:'about:blank'});return (await this.send('Target.attachToTarget',{targetId:t.targetId,flatten:true})).sessionId;}
  async eval(sid,expression){const r=await this.send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true,userGesture:true},sid);if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result?.value;}
}

const html=`<!doctype html><meta charset="utf-8"><title>Resolver Stress</title><div id="status">loading</div><script type="module">
import { LocalResolver } from '/engine/local-resolver.js';
import { saveResolverState, loadResolverState } from '/engine/local-resolver-store.js';
const DB_NAME='${DB_NAME}', FINGERPRINT='${FINGERPRINT}';
function openDB(){return new Promise((resolve,reject)=>{const r=indexedDB.open(DB_NAME,1);r.onupgradeneeded=()=>{if(!r.result.objectStoreNames.contains('state'))r.result.createObjectStore('state');};r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});}
window.ready=(async()=>{const db=await openDB();const cfg={A:'1',W:'2',spacing:'1',herdSize:1024};const resolver=new LocalResolver({cfg,Q:{isolatedTestTarget:true}});let next=1;
window.stress={db,resolver,cfg,
 async runTo(total){const t0=performance.now();for(;next<=total;next++){const n=BigInt(next);const dp={x:n.toString(16).padStart(64,'0'),yParity:next&1,herdId:7,tame:(next&1)===0,index:(next-1)%1024,dist:(n*123456789n).toString()};const r=resolver.ingest(dp);if(r.status!=='stored')throw new Error('Unexpected ingest status '+r.status);}
 const ingestMs=performance.now()-t0;const state=resolver.exportState();const t1=performance.now();const saved=await saveResolverState(db,{fingerprint:FINGERPRINT,state,chunkSize:1000});const saveMs=performance.now()-t1;const heap=performance.memory?performance.memory.usedJSHeapSize:null;return {target:total,recordCount:resolver.getStats().recordCount,xGroups:resolver.getStats().xGroups,ingestMs:Math.round(ingestMs),exportAndSaveMs:Math.round(saveMs),heapBytes:heap,saved};},
 async verify(){const loaded=await loadResolverState(db,{fingerprint:FINGERPRINT});if(loaded.status!=='restored')throw new Error('Store restore status '+loaded.status);const restored=new LocalResolver({cfg,Q:{isolatedTestTarget:true}});const result=restored.restoreState(loaded.state);return {status:loaded.status,records:loaded.state.records.length,restored:result.recordCount,xGroups:restored.getStats().xGroups};},
 duplicateCheck(){const dp={x:'0'.repeat(63)+'1',yParity:1,herdId:7,tame:false,index:0,dist:'123456789'};const before=resolver.getStats().recordCount;const result=resolver.ingest(dp);return {status:result.status,before,after:resolver.getStats().recordCount};}
};document.querySelector('#status').textContent='READY';return true;})();
</script>`;
const server=createServer((req,res)=>{const pathname=decodeURIComponent(new URL(req.url,'http://localhost').pathname);if(pathname==='/'||pathname==='/test.html'){res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});return res.end(html);}const file=normalize(join(ROOT,pathname.replace(/^\/+/,'')));const rel=relative(ROOT,file);if(rel.startsWith('..')||isAbsolute(rel)){res.writeHead(403);return res.end();}try{const data=readFileSync(file);const ext=extname(file);res.writeHead(200,{'content-type':({'.js':'text/javascript; charset=utf-8','.json':'application/json','.html':'text/html; charset=utf-8'})[ext]||'application/octet-stream','cache-control':'no-store'});res.end(data);}catch{res.writeHead(404);res.end('not found');}});
await new Promise((r,j)=>{server.once('error',j);server.listen(0,'127.0.0.1',r);});
const chrome=findChrome();if(!chrome)throw new Error('Chrome/Chromium not found. Set CHROME_PATH.');
let child=null;
async function launch(){const port=await freePort();child=await startChrome(chrome,port);const cdp=await CDP.connect(port);const sid=await cdp.page();await cdp.send('Page.enable',{},sid);await cdp.send('Runtime.enable',{},sid);await cdp.send('Page.navigate',{url:`http://127.0.0.1:${server.address().port}/test.html`},sid);await waitFor(()=>cdp.eval(sid,"document.querySelector('#status')?.textContent==='READY'"),'stress page ready');await cdp.eval(sid,'window.ready');return {cdp,sid};}
try{
 console.log('========== LOCAL RESOLVER STRESS TEST (ISOLATED) ==========');
 console.log('1. Starting isolated Chromium and isolated IndexedDB...');let b=await launch();console.log('PASS: isolated browser and DB ready.');
 for(const n of [10000,100000]){console.log(`2. Ingesting and persisting ${n.toLocaleString()} DPs...`);const r=await b.cdp.eval(b.sid,`stress.runTo(${n})`);console.log('RESULT',r);assert.equal(r.recordCount,n);assert.equal(r.xGroups,n);const v=await b.cdp.eval(b.sid,'stress.verify()');console.log('RESTORE CHECK',v);assert.equal(v.records,n);assert.equal(v.restored,n);}
 const dup=await b.cdp.eval(b.sid,'stress.duplicateCheck()');console.log('DUPLICATE CHECK',dup);assert.equal(dup.status,'duplicate');assert.equal(dup.before,dup.after);
 if(RUN_MILLION){console.log('3. Million-record stage enabled. This can consume substantial RAM...');const r=await b.cdp.eval(b.sid,'stress.runTo(1000000)');console.log('RESULT',r);assert.equal(r.recordCount,1000000);}
 console.log('4. Restarting Chromium with the same isolated profile...');await stopChrome(child);child=null;b=await launch();const restored=await b.cdp.eval(b.sid,'stress.verify()');console.log('AFTER RESTART',restored);const expected=RUN_MILLION?1000000:100000;assert.equal(restored.records,expected);assert.equal(restored.restored,expected);
 console.log('========== STRESS TEST PASSED ==========',{isolatedProfile:true,isolatedDatabase:DB_NAME,records:expected,browserRestart:true,productionDBTouched:false,liveAPIUsed:false,millionStageEnabled:RUN_MILLION});
} finally {await stopChrome(child);server.close();rmSync(PROFILE,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
