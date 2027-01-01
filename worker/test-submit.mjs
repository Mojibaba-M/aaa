import { submitPrivately } from './src/claim.js';

let checks = 0;
let failures = 0;

const TXID = 'a'.repeat(64);
const WRONG_TXID = 'b'.repeat(64);
const RAW = '020000000001';

const originalFetch = globalThis.fetch;

function check(name, condition, detail = '') {
  checks++;

  if (condition) {
    console.log('ok  ', name);
  } else {
    failures++;
    console.log('FAIL', name, detail);
  }
}

async function runCase(
  name,
  handler,
  expectedAccepted,
  expectedCalls,
  extraChecks = null
) {
  let calls = 0;

  globalThis.fetch = async (url, options = {}) => {
    calls++;
    return handler(String(url), options, calls);
  };

  try {
    const result = await submitPrivately(
      RAW,
      {
        SLIPSTREAM_URL: '',
        REBAR_URL: '',
        ALLOW_PUBLIC_FALLBACK: 'true',
      },
      TXID
    );

    check(`${name}: accepted`, result.accepted === expectedAccepted);
    check(`${name}: fetch count`, calls === expectedCalls);

    if (extraChecks) {
      extraChecks(result);
    }
  } catch (error) {
    check(`${name}: no unexpected exception`, false, error.message);
  }
}

// 1. Normal public broadcast with matching TXID.
await runCase(
  'normal broadcast',
  async () => new Response(TXID, { status: 200 }),
  true,
  1,
  (result) => {
    check(
      'normal broadcast: matching TXID recorded',
      result.log[0]?.txid === TXID
    );
  }
);

// 2. Already-known, then confirmed by GET /tx/{txid}.
await runCase(
  'already known verified',
  async (url, options) => {
    if (options.method === 'POST') {
      return new Response('txn-already-known', { status: 400 });
    }

    return new Response('{}', { status: 200 });
  },
  true,
  2,
  (result) => {
    check(
      'already known: recognized',
      result.log[0]?.alreadyKnown === true
    );

    check(
      'already known: independently verified',
      result.log[0]?.verifiedKnown === true
    );
  }
);

// 3. Already-known without confirmation must not be accepted.
await runCase(
  'already known unverified',
  async (url, options) => {
    if (options.method === 'POST') {
      if (url.includes('mempool.space')) {
        return new Response('txn-already-known', { status: 400 });
      }

      return new Response('server error', { status: 400 });
    }

    return new Response('not found', { status: 404 });
  },
  false,
  3,
  (result) => {
    check(
      'unverified duplicate: not accepted',
      result.log.every((entry) => entry.ok !== true)
    );
  }
);

// 4. Wrong TXID must not be accepted.
await runCase(
  'wrong TXID',
  async (url) => {
    if (url.includes('mempool.space')) {
      return new Response(WRONG_TXID, { status: 200 });
    }

    return new Response('server error', { status: 400 });
  },
  false,
  2,
  (result) => {
    check(
      'wrong TXID: mismatch recorded',
      result.log[0]?.txidMatches === false
    );
  }
);

// 5. Ambiguous private relay response must fall back to public.
{
  let calls = 0;

  globalThis.fetch = async (url) => {
    calls++;

    if (String(url).includes('/relay')) {
      return new Response('accepted', { status: 200 });
    }

    return new Response(TXID, { status: 200 });
  };

  try {
    const result = await submitPrivately(
      RAW,
      {
        SLIPSTREAM_URL: 'https://mock.invalid/relay',
        REBAR_URL: '',
        ALLOW_PUBLIC_FALLBACK: 'true',
      },
      TXID
    );

    check('ambiguous relay: public fallback succeeds', result.accepted);
    check('ambiguous relay: fallback was used', calls === 2);
    check(
      'ambiguous relay: response not trusted',
      result.log[0]?.ok === false
    );
  } catch (error) {
    check('ambiguous relay: no exception', false, error.message);
  }
}

// 6. Private relay returning the exact TXID.
{
  let calls = 0;

  globalThis.fetch = async () => {
    calls++;

    return new Response(
      JSON.stringify({ txid: TXID }),
      { status: 200 }
    );
  };

  try {
    const result = await submitPrivately(
      RAW,
      {
        SLIPSTREAM_URL: 'https://mock.invalid/relay',
        REBAR_URL: '',
        ALLOW_PUBLIC_FALLBACK: 'true',
      },
      TXID
    );

    check('private relay: exact TXID accepted', result.accepted);
    check('private relay: fallback skipped', calls === 1);
  } catch (error) {
    check('private relay: no exception', false, error.message);
  }
}

// 7. Both public providers reject the transaction.
await runCase(
  'rejected transaction',
  async () => new Response('min relay fee not met', { status: 400 }),
  false,
  2
);

globalThis.fetch = originalFetch;

console.log('');
console.log(`${checks - failures}/${checks} checks passed`);

if (failures > 0) {
  process.exitCode = 1;
}