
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

const WEB_ROOT = resolve(
  fileURLToPath(new URL('../web/', import.meta.url))
);

const PROFILE = mkdtempSync(
  join(tmpdir(), 'p140-resolver-scale-')
);

const DB_NAME = 'p140-resolver-scale-isolated-v1';
const FINGERPRINT = 'p140-resolver-scale-100k-v1';

const FILLER_COUNT = 100000;

const EXPECTED_KEY = 3040n;
const A = 1000n;
const W = 4096n;
const SPACING = 8n;

const HERD_SIZE = 2;
const HERD_ID = 0;
const DP_BITS = 1;

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.CHROMIUM_PATH,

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
      ),

    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome'
  ].filter(Boolean);

  return candidates.find(existsSync) || null;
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

async function waitFor(fn, label, timeout = 30000) {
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
    `Timeout: ${label}` +
    (lastError ? `: ${lastError.message}` : '')
  );
}

async function startChrome(chrome, port) {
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
      `--user-data-dir=${PROFILE}`,
      `--remote-debugging-port=${port}`,
      'about:blank'
    ],
    { stdio: 'ignore', detached: process.platform !== 'win32' }
  );

  child.on('error', () => {});

  await waitFor(async () => {
    const response = await fetch(
      `http://127.0.0.1:${port}/json/version`
    ).catch(() => null);

    return response && response.ok
      ? response.json()
      : null;
  }, 'Chrome DevTools');

  return child;
}

async function stopChrome(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;

  const exited = new Promise(resolveExit =>
    child.once('exit', resolveExit)
  );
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
  constructor(ws) {
    this.ws = ws;
    this.sequence = 0;
    this.pending = new Map();

    ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);

      if (
        !message.id ||
        !this.pending.has(message.id)
      ) return;

      const pending = this.pending.get(message.id);

      this.pending.delete(message.id);

      if (message.error) {
        pending.reject(
          new Error(message.error.message)
        );
      } else {
        pending.resolve(message.result);
      }
    });
  }

  send(method, params = {}, sessionId) {
    const id = ++this.sequence;

    const message = {
      id,
      method,
      params
    };

    if (sessionId) {
      message.sessionId = sessionId;
    }

    this.ws.send(JSON.stringify(message));

    return new Promise((resolveResult, reject) => {
      this.pending.set(id, {
        resolve: resolveResult,
        reject
      });
    });
  }

  static async connect(port) {
    const version = await (
      await fetch(
        `http://127.0.0.1:${port}/json/version`
      )
    ).json();

    const ws = new WebSocket(
      version.webSocketDebuggerUrl
    );

    await new Promise((resolveOpen, reject) => {
      ws.addEventListener(
        'open',
        resolveOpen,
        { once: true }
      );

      ws.addEventListener(
        'error',
        reject,
        { once: true }
      );
    });

    return new CDP(ws);
  }

  async page() {
    const target = await this.send(
      'Target.createTarget',
      { url: 'about:blank' }
    );

    const attached = await this.send(
      'Target.attachToTarget',
      {
        targetId: target.targetId,
        flatten: true
      }
    );

    return attached.sessionId;
  }

  async evaluate(sessionId, expression) {
    const response = await this.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true
      },
      sessionId
    );

    if (response.exceptionDetails) {
      throw new Error(
        response.exceptionDetails.exception?.description ||
        response.exceptionDetails.text
      );
    }

    return response.result?.value;
  }
}

const pageHtml = `<!doctype html>
<meta charset="utf-8">
<title>Resolver 100k Collision Test</title>

<div id="status">loading</div>

<script type="module">

import * as EC from '/engine/ec.js';

import {
  Kangaroo,
  buildJumpTable
} from '/engine/kangaroo.js';

import {
  LocalResolver
} from '/engine/local-resolver.js';

import {
  saveResolverState,
  loadResolverState
} from '/engine/local-resolver-store.js';


const DB_NAME = '${DB_NAME}';
const FINGERPRINT = '${FINGERPRINT}';

const FILLER_COUNT = ${FILLER_COUNT};

const EXPECTED_KEY = ${EXPECTED_KEY}n;

const A = ${A}n;
const W = ${W}n;
const SPACING = ${SPACING}n;

const HERD_SIZE = ${HERD_SIZE};
const HERD_ID = ${HERD_ID};
const DP_BITS = ${DP_BITS};


function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);

    request.onupgradeneeded = () => {
      if (
        !request.result.objectStoreNames.contains('state')
      ) {
        request.result.createObjectStore('state');
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}


window.ready = (async () => {

  const db = await openDatabase();

  const Q = EC.pmul(
    EC.pnew(),
    EXPECTED_KEY
  );

  const jumps = await buildJumpTable(
    'local-resolver-integration-test-v1',
    8n
  );

  const cfg = {
    A,
    W,
    Q,
    herdSize: HERD_SIZE,
    herdId: HERD_ID,
    dpBits: DP_BITS,
    spacing: SPACING,
    jumps
  };

  const resolver = new LocalResolver({
    cfg,
    Q
  });


  window.test = {

    db,
    Q,
    cfg,
    resolver,


    async ingestFillerAndPersist() {

      const started = performance.now();

      for (
        let i = 1;
        i <= FILLER_COUNT;
        i++
      ) {

        const value = BigInt(i);

        const dp = {
          x: value
            .toString(16)
            .padStart(64, '0'),

          yParity: i & 1,

          herdId: 700000001,

          tame: (i & 1) === 0,

          index: (i - 1) % HERD_SIZE,

          dist: (
            value * 123456789n
          ).toString()
        };

        const result = resolver.ingest(dp);

        if (result.status !== 'stored') {
          throw new Error(
            'Filler ingest failed at ' +
            i +
            ': ' +
            result.status
          );
        }
      }

      const ingestMs = Math.round(
        performance.now() - started
      );

      const stats = resolver.getStats();

      if (
        stats.recordCount !== FILLER_COUNT ||
        stats.xGroups !== FILLER_COUNT
      ) {
        throw new Error(
          'Unexpected filler stats: ' +
          JSON.stringify(stats)
        );
      }

      const state = resolver.exportState();

      const saveStarted = performance.now();

      const saved = await saveResolverState(db, {
      fingerprint: FINGERPRINT,
      state: resolver.exportState(),

     verifySolution: (candidate) => {
     const candidatePoint = EC.pmul(
      EC.pnew(),
      candidate
    );

    return EC.pequal(candidatePoint, Q);
  },

  chunkSize: 1000
});
      

      return {
        inserted: FILLER_COUNT,
        recordCount: stats.recordCount,
        xGroups: stats.xGroups,
        ingestMs,

        exportAndSaveMs: Math.round(
          performance.now() - saveStarted
        ),

        heapBytes:
          performance.memory?.usedJSHeapSize ?? null,

        saved
      };
    },


    async verifyFillerState() {

      const loaded = await loadResolverState(
        db,
        { fingerprint: FINGERPRINT }
      );

      if (loaded.status !== 'restored') {
        throw new Error(
          'Resolver store status: ' +
          loaded.status
        );
      }

      const restored = new LocalResolver({
        cfg,
        Q
      });

      const result = restored.restoreState(
        loaded.state
      );

      if (
        result.solved ||
        restored.getStats().recordCount !== FILLER_COUNT
      ) {
        throw new Error(
          '100k filler state restore failed'
        );
      }

      return {
        status: loaded.status,
        storedRecords: loaded.state.records.length,
        restoredRecords:
          restored.getStats().recordCount,
        xGroups:
          restored.getStats().xGroups,
        solved:
          restored.getStats().solved
      };
    },


    async runActualKangarooCollision() {

      const kangaroo = new Kangaroo(cfg);

      let rounds = 0;
      let totalDPs = 0;
      let tameDPs = 0;
      let wildDPs = 0;

      let solved = null;

      while (
        rounds < 10000 &&
        !solved
      ) {

        const generated = kangaroo.step(1);

        rounds++;

        for (const dp of generated) {

          totalDPs++;

          if (dp.tame) tameDPs++;
          else wildDPs++;

          const wireDP = {
            x: dp.x,
            yParity: dp.yParity,
            herdId: dp.herdId,
            tame: !!dp.tame,
            index: dp.index,
            dist: dp.dist.toString()
          };

          const result = resolver.ingest(wireDP);

          if (result.status === 'solved') {
            solved = result;
            break;
          }
        }
      }

      if (!solved) {
        throw new Error(
          'Actual Kangaroo collision not found in 10000 rounds'
        );
      }

      if (
        solved.status !== 'solved' ||
        solved.verified !== true ||
        solved.solution !== EXPECTED_KEY
      ) {
        throw new Error(
          'Unexpected or unverified solution'
        );
      }

      if (
        !EC.pequal(
          EC.pmul(EC.pnew(), solved.solution),
          Q
        )
      ) {
        throw new Error(
          'Independent secp256k1 verification failed'
        );
      }

      return {
        rounds,
        totalDPs,
        tameDPs,
        wildDPs,

        engineJumps:
          kangaroo.jumped.toString(),

        solution:
          solved.solution.toString(),

        verified:
          solved.verified,

        stats:
          resolver.getStats()
      };
    },


       async persistSolvedState() {

      const state = resolver.exportState();

      const saved = await saveResolverState(
        db,
        {
          fingerprint: FINGERPRINT,
          state,

          verifySolution: (candidate) => {
            const candidatePoint = EC.pmul(
              EC.pnew(),
              candidate
            );

            return EC.pequal(candidatePoint, Q);
          },

          chunkSize: 1000
        }
      );

      return {
        saved,
        exportedRecords: state.records.length,
        solution: state.solution
      };
    },
    


    async verifyPersistedState() {

      const loaded = await loadResolverState(
  db,
  {
    fingerprint: FINGERPRINT,

    verifySolution: (candidate) => {
      const candidatePoint = EC.pmul(
        EC.pnew(),
        candidate
      );

      return EC.pequal(candidatePoint, Q);
    }
  }
);

      if (loaded.status !== 'restored') {
        throw new Error(
          'Resolver store status: ' +
          loaded.status
        );
      }

      const restored = new LocalResolver({
        cfg,
        Q
      });

      const result = restored.restoreState(
        loaded.state
      );

      if (
        !result.solved ||
        result.solution !== EXPECTED_KEY
      ) {
        throw new Error(
          'Restored resolver solution mismatch'
        );
      }

      if (
        !EC.pequal(
          EC.pmul(EC.pnew(), result.solution),
          Q
        )
      ) {
        throw new Error(
          'Restored solution failed EC verification'
        );
      }

      return {
        status: loaded.status,

        storedRecords:
          loaded.state.records.length,

        restoredRecords:
          restored.getStats().recordCount,

        xGroups:
          restored.getStats().xGroups,

        solved:
          restored.getStats().solved,

        solution:
          result.solution.toString(),

        cryptographicallyVerified: true
      };
    }

  };

  document.querySelector('#status').textContent = 'READY';

  return true;

})();

</script>`;


const server = createServer(
  (request, response) => {

    const pathname = decodeURIComponent(
      new URL(
        request.url,
        'http://127.0.0.1'
      ).pathname
    );

    if (
      pathname === '/' ||
      pathname === '/test.html'
    ) {

      response.writeHead(
        200,
        {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store'
        }
      );

      return response.end(pageHtml);
    }

    const file = normalize(
      join(
        WEB_ROOT,
        pathname.replace(/^\/+/, '')
      )
    );

    const rel = relative(WEB_ROOT, file);

    if (
      rel.startsWith('..') ||
      isAbsolute(rel)
    ) {
      response.writeHead(403);
      return response.end('forbidden');
    }

    try {

      const data = readFileSync(file);

      const extension = extname(file);

      const type = {
        '.js': 'text/javascript; charset=utf-8',
        '.json': 'application/json',
        '.html': 'text/html; charset=utf-8'
      }[extension] ||
        'application/octet-stream';

      response.writeHead(
        200,
        {
          'content-type': type,
          'cache-control': 'no-store'
        }
      );

      response.end(data);

    } catch {

      response.writeHead(404);
      response.end('not found');
    }
  }
);


await new Promise((resolveListen, reject) => {

  server.once('error', reject);

  server.listen(
    0,
    '127.0.0.1',
    resolveListen
  );
});


const chrome = findChrome();

if (!chrome) {

  server.close();

  await delay(500);
  rmSync(
    PROFILE,
    {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 250
    }
  );

  throw new Error(
    'Chrome/Chromium not found. Set CHROME_PATH.'
  );
}


let chromeProcess = null;


async function launchBrowser() {

  const port = await freePort();

  chromeProcess = await startChrome(
    chrome,
    port
  );

  const cdp = await CDP.connect(port);

  const sessionId = await cdp.page();

  await cdp.send(
    'Page.enable',
    {},
    sessionId
  );

  await cdp.send(
    'Runtime.enable',
    {},
    sessionId
  );

  await cdp.send(
    'Page.navigate',
    {
      url:
        `http://127.0.0.1:${server.address().port}/test.html`
    },
    sessionId
  );

  await waitFor(
    () =>
      cdp.evaluate(
        sessionId,
        "document.querySelector('#status')?.textContent === 'READY'"
      ),
    'test page ready'
  );

  await cdp.evaluate(
    sessionId,
    'window.ready'
  );

  return {
    cdp,
    sessionId
  };
}


try {

  console.log(
    '========== LOCAL RESOLVER 100K + REAL COLLISION =========='
  );

  console.log(
    '1. Starting isolated Chromium and IndexedDB...'
  );

  let browser = await launchBrowser();

  console.log(
    'PASS: isolated browser and database ready'
  );


  console.log(
    '2. Ingesting and persisting 100,000 synthetic DPs...'
  );

  const scale = await browser.cdp.evaluate(
    browser.sessionId,
    'test.ingestFillerAndPersist()'
  );

  console.log(
    'SCALE RESULT:',
    scale
  );

  assert.equal(
    scale.recordCount,
    FILLER_COUNT
  );

  assert.equal(
    scale.xGroups,
    FILLER_COUNT
  );


  console.log(
    '3. Restoring the 100k-record state...'
  );

  const fillerRestore = await browser.cdp.evaluate(
    browser.sessionId,
    'test.verifyFillerState()'
  );

  console.log(
    'FILLER RESTORE:',
    fillerRestore
  );

  assert.equal(
    fillerRestore.restoredRecords,
    FILLER_COUNT
  );


  console.log(
    '4. Running actual Kangaroo collision...'
  );

  const collision = await browser.cdp.evaluate(
    browser.sessionId,
    'test.runActualKangarooCollision()'
  );

  console.log(
    'REAL COLLISION RESULT:',
    collision
  );

  assert.equal(
    collision.verified,
    true
  );

  assert.equal(
    collision.solution,
    EXPECTED_KEY.toString()
  );

  assert.ok(collision.tameDPs >= 1);
  assert.ok(collision.wildDPs >= 1);


  console.log(
    '5. Persisting solved 100k+ record state...'
  );

  const persisted = await browser.cdp.evaluate(
    browser.sessionId,
    'test.persistSolvedState()'
  );

  console.log(
    'SOLVED STATE PERSIST:',
    persisted
  );

  assert.equal(
    persisted.solution,
    EXPECTED_KEY.toString()
  );

  assert.ok(
    persisted.exportedRecords >= FILLER_COUNT + 2
  );


  console.log(
    '6. Verifying persisted solution before restart...'
  );

  const beforeRestart = await browser.cdp.evaluate(
    browser.sessionId,
    'test.verifyPersistedState()'
  );

  console.log(
    'BEFORE RESTART:',
    beforeRestart
  );

  assert.equal(
    beforeRestart.solved,
    true
  );

  assert.equal(
    beforeRestart.storedRecords,
    persisted.exportedRecords
  );


  console.log(
    '7. Restarting Chromium with same isolated profile...'
  );

  await stopChrome(chromeProcess);

  chromeProcess = null;

  browser = await launchBrowser();


  const afterRestart = await browser.cdp.evaluate(
    browser.sessionId,
    'test.verifyPersistedState()'
  );

  console.log(
    'AFTER RESTART:',
    afterRestart
  );

  assert.equal(
    afterRestart.solved,
    true
  );

  assert.equal(
    afterRestart.storedRecords,
    persisted.exportedRecords
  );

  assert.equal(
    afterRestart.solution,
    EXPECTED_KEY.toString()
  );

  assert.equal(
    afterRestart.cryptographicallyVerified,
    true
  );


  console.log(
    '========== COLLISION SCALE TEST PASSED =========='
  );

  console.log({
    isolatedProfile: true,
    isolatedDatabase: DB_NAME,
    syntheticRecords: FILLER_COUNT,
    actualKangarooCollision: true,
    resolverSolutionVerified: true,
    indexedDBPersistence: true,
    browserRestartRestore: true,
    productionDatabaseTouched: false,
    liveAPIUsed: false
  });

} finally {

  await stopChrome(chromeProcess);

  server.close();

  rmSync(
    PROFILE,
    {
      recursive: true,
      force: true
    }
  );
}
