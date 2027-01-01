import { Worker } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  PUZZLE,
  TARGET_PUBKEY,
  A,
  W,
  SPACING,
  MEAN_JUMP,
  HERD_SIZE,
  CONFIG_FINGERPRINT
} from '../web/engine/params.js';

const workerPath = fileURLToPath(
  new URL('../web/cpu-worker.js', import.meta.url)
);

const tablePath = resolve(
  dirname(workerPath),
  'engine',
  'jumptable.json'
);

const herdId = 7001;

const config = {
  puzzle: PUZZLE,
  targetPubkey: TARGET_PUBKEY,
  intervalStart: A.toString(),
  intervalWidth: W.toString(),
  spacing: SPACING.toString(),
  meanJump: MEAN_JUMP.toString(),
  herdSize: HERD_SIZE,
  fingerprint: CONFIG_FINGERPRINT,
  dpBits: 1
};

const bootstrap = `
const { parentPort, workerData } = require('node:worker_threads');
const { readFile } = require('node:fs/promises');

globalThis.self = {
  postMessage(message) {
    parentPort.postMessage(message);
  }
};

globalThis.fetch = async (url) => {
  if (String(url) !== './engine/jumptable.json') {
    throw new Error('Unexpected Worker fetch: ' + url);
  }

  return {
    ok: true,
    status: 200,
    async json() {
      return JSON.parse(
        await readFile(workerData.tablePath, 'utf8')
      );
    }
  };
};

parentPort.on('message', (data) => {
  if (typeof self.onmessage === 'function') {
    self.onmessage({ data });
  }
});

(async () => {
  await import(workerData.workerUrl);
  parentPort.postMessage({ type: 'bootstrap-ready' });
})().catch((error) => {
  parentPort.postMessage({
    type: 'bootstrap-error',
    error: String(error.stack || error)
  });
});
`;

const worker = new Worker(bootstrap, {
  eval: true,
  workerData: {
    workerUrl: pathToFileURL(workerPath).href,
    tablePath
  }
});

const messages = [];
const waiters = [];

worker.on('message', (message) => {
  const waiter = waiters.shift();

  if (waiter) {
    clearTimeout(waiter.timer);
    waiter.resolve(message);
  } else {
    messages.push(message);
  }
});

worker.on('error', (error) => {
  while (waiters.length) {
    const waiter = waiters.shift();
    clearTimeout(waiter.timer);
    waiter.reject(error);
  }
});

function nextMessage(timeoutMs = 30000) {
  if (messages.length) {
    return Promise.resolve(messages.shift());
  }

  return new Promise((resolve, reject) => {
    const waiter = {
      resolve,
      reject,
      timer: setTimeout(() => {
        const index = waiters.indexOf(waiter);

        if (index >= 0) waiters.splice(index, 1);

        reject(new Error('Worker message timeout'));
      }, timeoutMs)
    };

    waiters.push(waiter);
  });
}

async function expectMessage(type) {
  const message = await nextMessage();

  if (message.type === 'error' ||
      message.type === 'bootstrap-error') {
    throw new Error(message.error);
  }

  if (message.type !== type) {
    throw new Error(
      `Expected ${type}, received ${message.type}`
    );
  }

  return message;
}

async function main() {
  console.log('========== REAL CPU WORKER DP TRANSFER ==========');

  try {
    console.log('1. Starting actual CPU Worker module...');

    await expectMessage('bootstrap-ready');

    console.log('PASS: Actual cpu-worker.js module loaded');

    console.log('2. Initializing actual Kangaroo engine...');

    worker.postMessage({
      type: 'init',
      config,
      herdId
    });

    const ready = await expectMessage('ready');

    console.log('PASS: Worker initialized');
    console.log('INITIAL JUMPS:', ready.jumps);

    console.log('3. Starting actual Worker loop...');

    worker.postMessage({ type: 'start' });

    let progress;

    while (true) {
      const message = await nextMessage(60000);

      if (message.type === 'error') {
        throw new Error(message.error);
      }

      if (message.type !== 'progress') {
        continue;
      }

      if (Array.isArray(message.dps) && message.dps.length > 0) {
        progress = message;
        break;
      }
    }

    console.log('PASS: Received real Worker progress message');

    assertProgress(progress);

    console.log('PASS: All six DP fields verified');

    console.log('DP COUNT:', progress.dps.length);
    console.log('TOTAL JUMPS:', progress.jumps);

    console.log('4. Stopping actual Worker...');

    worker.postMessage({ type: 'stop' });

    let stopped;

    while (true) {
    const message = await nextMessage(30000);

    if (message.type === 'error') {
    throw new Error(message.error);
    }

    if (message.type === 'stopped') {
    stopped = message;
    break;
    }
   }
   
    if (!stopped.snapshot) {
      throw new Error('Worker did not return a stop snapshot');
    }

    console.log('PASS: Worker stopped safely');
    console.log('SNAPSHOT JUMPS:', stopped.snapshot.jumped);

    console.log('ALL REAL CPU WORKER TRANSFER TESTS PASSED');
  } finally {
    await worker.terminate();
  }
}

function assertProgress(progress) {
  if (!Number.isSafeInteger(progress.jumps)) {
    throw new Error('Invalid progress jump counter');
  }

  if (!Array.isArray(progress.dps) || progress.dps.length === 0) {
    throw new Error('No DP received from actual Worker');
  }

  const required = [
    'x',
    'yParity',
    'herdId',
    'tame',
    'index',
    'dist'
  ];

  for (const [i, dp] of progress.dps.entries()) {
    for (const key of required) {
      if (!Object.hasOwn(dp, key)) {
        throw new Error(`DP ${i}: missing field ${key}`);
      }
    }

    if (!/^[0-9a-f]{64}$/i.test(dp.x)) {
      throw new Error(`DP ${i}: invalid X coordinate`);
    }

    if (dp.yParity !== 0 && dp.yParity !== 1) {
      throw new Error(`DP ${i}: invalid yParity`);
    }

    if (dp.herdId !== herdId) {
      throw new Error(`DP ${i}: incorrect herdId`);
    }

    if (typeof dp.tame !== 'boolean') {
      throw new Error(`DP ${i}: tame must be boolean`);
    }

    if (!Number.isInteger(dp.index) ||
        dp.index < 0 ||
        dp.index >= HERD_SIZE) {
      throw new Error(`DP ${i}: invalid index`);
    }

    if (typeof dp.dist !== 'string' ||
        !/^\d+$/.test(dp.dist)) {
      throw new Error(`DP ${i}: invalid distance`);
    }
  }
}

main().catch((error) => {
  console.error('TEST FAILED:', error.stack || error);
  process.exitCode = 1;
});