import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const workerDir = resolve(dirname(fileURLToPath(import.meta.url)), '../worker');
const wranglerCli = resolve(workerDir, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const persistDir = await mkdtemp(join(tmpdir(), 'puzzle140-d1-'));
let dev;
let devSpawnError = null;
let output = '';
let cleanupWarning = null;

if (!existsSync(wranglerCli)) {
  throw new Error(`Local Wrangler CLI not found: ${wranglerCli}. Run npm ci in worker/ first.`);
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

// Run Wrangler through the current Node executable directly. Calling npx.cmd with
// shell:true leaves a cmd.exe -> npx -> Wrangler process tree on Windows; killing the
// wrapper can leave Miniflare alive with SQLite files locked. Direct spawn avoids that
// wrapper. The PID is also available for a narrowly-scoped taskkill fallback.
function spawnWrangler(args) {
  return spawn(process.execPath, [wranglerCli, ...args], {
    cwd: workerDir,
    env: { ...process.env, CI: '1' },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function runWrangler(args, timeoutMs = 120_000) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawnWrangler(args);
    let log = '';
    let settled = false;
    const timer = setTimeout(async () => {
      if (settled) return;
      const stopped = await stopWrangler(child);
      if (settled) return;
      settled = true;
      rejectRun(new Error(
        `Wrangler command timed out after ${timeoutMs}ms; process stopped: ${stopped}\n${log}`
      ));
    }, timeoutMs);

    child.stdout.on('data', chunk => { log += chunk; });
    child.stderr.on('data', chunk => { log += chunk; });
    child.once('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectRun(error);
    });
    child.once('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolveRun(log);
      else rejectRun(new Error(`wrangler exited ${code}\n${log}`));
    });
  });
}

function waitForClose(child, timeoutMs) {
  if (child.closed) return Promise.resolve(true);
  return new Promise(resolveClose => {
    let finished = false;
    const done = value => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolveClose(value);
    };
    child.once('close', () => done(true));
    const timer = setTimeout(() => done(false), timeoutMs);
  });
}

function runTaskkill(pid) {
  return new Promise(resolveKill => {
    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore'
    });
    const timer = setTimeout(() => {
      killer.kill();
      resolveKill(false);
    }, 5000);
    killer.once('error', () => {
      clearTimeout(timer);
      resolveKill(false);
    });
    killer.once('close', code => {
      clearTimeout(timer);
      resolveKill(code === 0);
    });
  });
}

async function stopWrangler(child) {
  if (!child) return true;
  if (child.exitCode === null && child.signalCode === null) child.kill();
  let closed = await waitForClose(child, 5000);

  if (!closed && process.platform === 'win32' && child.pid) {
    await runTaskkill(child.pid);
    closed = await waitForClose(child, 5000);
  } else if (!closed) {
    child.kill('SIGKILL');
    closed = await waitForClose(child, 3000);
  }
  return closed;
}

async function waitForServer(baseUrl) {
  const deadline = Date.now() + 90_000;
  let lastError;
  while (Date.now() < deadline) {
    if (devSpawnError) throw new Error(`Wrangler dev failed to spawn: ${devSpawnError.message}\n${output}`);
    if (dev?.closed || dev?.signalCode || (dev?.exitCode !== null && dev?.exitCode !== undefined)) {
      throw new Error(`Wrangler dev exited early (code=${dev.exitCode}, signal=${dev.signalCode})\n${output}`);
    }
    try {
      const response = await fetch(`${baseUrl}/api/config`);
      if (response.ok) return;
    } catch (error) { lastError = error; }
    await delay(500);
  }
  throw new Error(`Local Worker did not become ready: ${String(lastError)}\n${output}`);
}

try {
  console.log('========== LOCAL WORKER + D1 INTEGRATION TEST ==========');
  console.log('1. Applying migrations to an isolated temporary D1 database...');
  const migrationLog = await runWrangler([
    'd1', 'migrations', 'apply', 'puzzle140', '--local',
    '--persist-to', persistDir, '--force'
  ]);
  assert.match(migrationLog, /0001_initial_schema/i, 'baseline migration was not reported');
  assert.match(migrationLog, /0002_dp_batch_idempotency/i, 'idempotency migration was not reported');
  console.log('PASS: Both D1 migrations applied to isolated local D1');

  const port = await freePort();
  dev = spawnWrangler([
    'dev', '--local', '--ip', '127.0.0.1', '--port', String(port),
    '--persist-to', persistDir
  ]);
  dev.stdout.on('data', chunk => { output += chunk; });
  dev.stderr.on('data', chunk => { output += chunk; });
  dev.once('error', error => { devSpawnError = error; });
  const base = `http://127.0.0.1:${port}`;
  await waitForServer(base);
  console.log('PASS: Worker started against isolated D1');

  let response = await fetch(`${base}/api/stats`);
  assert.equal(response.status, 200);
  let stats = await response.json();
  assert.equal(stats.jumpsTotal, 0);
  assert.equal(stats.dpsStored, 0);
  console.log('PASS: Stats query works against migrated D1');

  response = await fetch(`${base}/api/herd`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ payout: 'bc1qv9d6emjfwvrarartr4p5j9pqecfrj4r0jrm82t', label: 'local-d1-test' })
  });
  const herdBody = await response.json();
  assert.equal(response.status, 200, JSON.stringify(herdBody));
  const herd = herdBody;
  assert.equal(herd.herdId, 0);
  assert.ok(herd.token);
  assert.equal(herd.config.puzzle, 140);
  console.log('PASS: Herd allocation and counter persistence work');

  const invalid = {
    herdId: herd.herdId,
    token: herd.token,
    jumps: 1,
    dps: [{ x: '0'.repeat(64), tame: true, index: 0, dist: '1' }]
  };
  for (let i = 0; i < 3; i++) {
    response = await fetch(`${base}/api/dp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...invalid, batchId: `local-invalid-${String(i).padStart(16, '0')}` })
    });
    assert.equal(response.status, 400, `invalid DP attempt ${i + 1}`);
  }
  console.log('PASS: Invalid DP attempts update the herd record in D1');

  response = await fetch(`${base}/api/dp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...invalid, batchId: 'local-invalid-final-0001' })
  });
  assert.equal(response.status, 403);
  assert.match((await response.json()).error, /banned/);
  console.log('PASS: Ban threshold persists and is enforced');

  response = await fetch(`${base}/api/herd`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ payout: 'bc1qv9d6emjfwvrarartr4p5j9pqecfrj4r0jrm82t' })
  });
  assert.equal(response.status, 200);
  const herd2 = await response.json();
  assert.equal(herd2.herdId, 1);
  console.log('PASS: Herd counter remains monotonic across allocations');

  console.log('ALL LOCAL WORKER + D1 INTEGRATION TESTS PASSED');
} finally {
  const stopped = await stopWrangler(dev);
  if (stopped) {
    console.log('PASS: Local Wrangler process stopped');
  } else {
    cleanupWarning = 'Wrangler process did not close within the shutdown window';
    console.warn(`WARNING: ${cleanupWarning}`);
  }

  if (stopped) {
    let cleaned = false;
    for (let attempt = 1; attempt <= 6; attempt++) {
      try {
        await rm(persistDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 });
        cleaned = true;
        break;
      } catch (error) {
        if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error?.code)) throw error;
        await delay(300 * attempt);
      }
    }
    if (cleaned) {
      console.log('PASS: Temporary local D1 data cleaned up');
    } else {
      cleanupWarning = `Temporary local D1 directory remains locked: ${persistDir}`;
      console.warn(`WARNING: ${cleanupWarning}`);
    }
  } else {
    console.warn(`WARNING: Temporary D1 directory preserved for safety: ${persistDir}`);
  }
}
