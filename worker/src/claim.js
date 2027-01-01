// Claiming the coins.
//
// THREAT MODEL, HONESTLY STATED
//
// The puzzle-69 theft (April 2025): the solver broadcast a normal transaction, it revealed
// the public key in the mempool, bots ran kangaroo over the 69-bit interval, recovered the
// key in minutes and replaced the transaction with a higher-fee one. 6.888 BTC gone.
//
// That attack DOES NOT APPLY to puzzle 140. Its public key has been on chain since 2017 -
// broadcasting reveals nothing new - and nobody solves a 2^70 interval in the ten minutes
// before a block confirms. The choice of puzzle already defused it.
//
// So the real risks here are boring operational ones, and that is what this file defends:
//   * paying the wrong address          -> assertSane compares every output SCRIPT to the
//                                          address we intended, not just the arithmetic
//   * a stuck transaction               -> fee is derived from the real vsize, clamped at
//                                          both ends, and RBF is LEFT ENABLED (see below)
//   * a silently-failed broadcast       -> every response body is parsed, not just status
//   * one bad payout address killing it -> reject before signing; never divert a finder's share
//
// WHY RBF IS ENABLED
// An earlier version disabled it. That was cargo-culted from the puzzle-69 story, which
// does not apply here. Disabling RBF removes the only cheap remedy for the failure mode
// that IS plausible - a fee estimate that was too low during a mempool spike - in exchange
// for protection against an attack nobody can mount. Enabled is the better trade.

import { Transaction, p2pkh, Address, OutScript } from '@scure/btc-signer';
import { hexToBytes, bytesToHex } from '@noble/hashes/utils';
import * as secp from '@noble/secp256k1';

const MEMPOOL = 'https://mempool.space/api';
const FALLBACKS = ['https://blockstream.info/api'];

/** Full checksum validation. Shape-only regexes let bad addresses through to claim time. */
export function isValidAddress(addr) {
  try {
    if (typeof addr !== 'string' || !addr) return false;
    OutScript.encode(Address().decode(addr));
    return true;
  } catch { return false; }
}

/**
 * Build the fully signed claim transaction.
 *
 * finderPayouts: [{addr, herd}, {addr, herd}] - always TWO entries, one per colliding
 * point. Both may name the same herd (a tame/wild merge inside one herd is a normal
 * collision) or the same address; either way each gets its own output. Collapsing them
 * would silently short a finder by 6 BTC. An invalid/missing payout aborts the build so
 * the operator can never receive a finder's share by accident.
 */
export async function buildClaimTx({ privkeyHex, finderPayouts, operatorAddr, finderShareSats }) {
  if (typeof privkeyHex !== 'string' || !/^[0-9a-f]{64}$/i.test(privkeyHex)) {
    throw new Error('private key must be exactly 32 bytes of hexadecimal');
  }
  if (!Array.isArray(finderPayouts) || finderPayouts.length !== 2) {
    throw new Error('exactly two finder payouts are required');
  }
  if (!finderPayouts.every((f) => f && isValidAddress(f.addr))) {
    throw new Error('both finder payout addresses must be valid; claim was not built');
  }
  if (!isValidAddress(operatorAddr)) {
    throw new Error('operator payout address is invalid');
  }

  const share = BigInt(finderShareSats);
  if (share <= 546n) throw new Error('finder share must exceed the dust limit');

  const priv = hexToBytes(privkeyHex);

  // Puzzle 140's address derives from the COMPRESSED public key - verified against the
  // on-chain address, not assumed. The uncompressed form yields a different address and
  // a scriptSig that cannot spend.
  const pub = secp.getPublicKey(priv, true);
  const fromAddr = Address().encode(OutScript.decode(p2pkh(pub).script));

  const utxos = await fetchJson((base) => `${base}/address/${fromAddr}/utxo`);
  const confirmed = utxos.filter((u) => u.status && u.status.confirmed);
  if (!confirmed.length) throw new Error(`no confirmed outputs at ${fromAddr}`);
  const totalIn = confirmed.reduce((s, u) => s + BigInt(u.value), 0n);

  const tx = new Transaction({ allowUnknownOutputs: false });
  const parents = await Promise.all(
    confirmed.map((u) => fetchText((base) => `${base}/tx/${u.txid}/hex`))
  );
  confirmed.forEach((u, i) => {
    tx.addInput({
      txid: u.txid,
      index: u.vout,
      nonWitnessUtxo: hexToBytes(parents[i]),
      sequence: 0xfffffffd,     // RBF enabled - see the note at the top of this file
    });
  });

  // Plan the outputs first so assertSane has an independent statement of intent to
  // compare the built transaction against.
  const plan = finderPayouts.map((f) => ({
    addr: f.addr,
    amount: share,
    herd: f.herd,
  }));

  const fee = await estimateFee(confirmed.length, plan.length + 1);
  const remainder = totalIn - BigInt(plan.length) * share - fee;
  if (remainder <= 546n) {
    throw new Error(`shortfall: in=${totalIn} finders=${plan.length * Number(share)} fee=${fee}`);
  }
  plan.push({ addr: operatorAddr, amount: remainder, operator: true });

  for (const o of plan) tx.addOutputAddress(o.addr, o.amount);
  for (let i = 0; i < confirmed.length; i++) tx.signIdx(priv, i);
  tx.finalize();

  assertSane({ tx, plan, totalIn, fee });

  return {
    hex: bytesToHex(tx.extract()), txid: tx.id,
    totalIn, fee, plan: plan.map((o) => ({ addr: o.addr, amount: o.amount.toString() })),
  };
}

/**
 * Compare the BUILT transaction against the PLAN, output by output.
 *
 * The previous version of this function only checked arithmetic derived from the same
 * variables it was policing, so every assertion was a tautology - it would have happily
 * passed a transaction sending 14 BTC to the wrong place, which is exactly what it
 * claimed to prevent. Decoding each output script back to an address is the check that
 * actually means something.
 */
function assertSane({ tx, plan, totalIn, fee }) {
  if (tx.outputsLength !== plan.length) {
    throw new Error(`output count ${tx.outputsLength} != planned ${plan.length}`);
  }
  let sum = 0n;
  for (let i = 0; i < plan.length; i++) {
    const out = tx.getOutput(i);
    const gotAddr = Address().encode(OutScript.decode(out.script));
    if (gotAddr !== plan[i].addr) {
      throw new Error(`output ${i} pays ${gotAddr}, expected ${plan[i].addr}`);
    }
    if (out.amount !== plan[i].amount) {
      throw new Error(`output ${i} amount ${out.amount} != planned ${plan[i].amount}`);
    }
    sum += out.amount;
  }
  if (sum + fee !== totalIn) throw new Error(`value leak: ${sum} + ${fee} != ${totalIn}`);
  if (fee <= 0n) throw new Error('non-positive fee');
  if (fee > totalIn / 200n) throw new Error(`fee ${fee} exceeds 0.5% of the prize`);
  for (let i = 0; i < tx.inputsLength; i++) {
    if (!tx.getInput(i).finalScriptSig) throw new Error(`input ${i} is not signed`);
  }
}

async function estimateFee(nIn, nOut) {
  const vbytes = BigInt(nIn * 148 + nOut * 34 + 10);
  // The default has to survive the case where the fee oracle is unreachable - and oracles
  // get rate-limited precisely during the fee spikes that make a low estimate dangerous.
  // So the floor is set high enough to clear a busy mempool on its own.
  let satPerVb = 120n;
  try {
    const f = await fetchJson((base) => `${base}/v1/fees/recommended`);
    const fastest = Number(f.fastestFee) || 0;
    if (fastest > 0) satPerVb = BigInt(Math.max(60, Math.ceil(fastest * 2)));
  } catch { /* keep the floor */ }
  if (satPerVb > 2000n) satPerVb = 2000n;   // upper clamp: never overpay unboundedly
  return vbytes * satPerVb;
}

async function fetchJson(urlFor) {
  const r = await fetchWithFallback(urlFor);
  return r.json();
}
async function fetchText(urlFor) {
  const r = await fetchWithFallback(urlFor);
  return (await r.text()).trim();
}

/** One provider going down must not cost the prize. Try each base, twice. */
async function fetchWithFallback(urlFor) {
  const bases = [MEMPOOL, ...FALLBACKS];
  let last = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const base of bases) {
      try {
        const r = await fetch(urlFor(base));
        if (r.ok) return r;
        last = new Error(`${r.status} from ${base}`);
      } catch (e) { last = e; }
    }
  }
  throw last || new Error('all providers failed');
}


/**
 * Submit through private relays first, then the public network.
 *
 * A relay response is accepted only when it identifies the submitted TXID.
 * "Already known" is accepted only after the same TXID is confirmed through
 * that provider's public transaction endpoint.
 */
export async function submitPrivately(rawHex, env, expectedTxid) {
  if (typeof rawHex !== 'string' || rawHex.length === 0 || rawHex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(rawHex)) {
    throw new Error('raw transaction must be non-empty even-length hexadecimal');
  }
  if (typeof expectedTxid !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedTxid.trim())) {
    throw new Error('a valid expected TXID is required before submission');
  }

  const log = [];
  let accepted = false;
  const validExpected = expectedTxid.trim().toLowerCase();

  const relays = [
    {
      name: 'slipstream',
      url: env.SLIPSTREAM_URL,
      body: JSON.stringify({ tx_hex: rawHex }),
    },
    {
      name: 'rebar-shield',
      url: env.REBAR_URL,
      body: JSON.stringify({
        jsonrpc: '1.0',
        id: 'p140',
        method: 'sendrawtransaction',
        params: [rawHex],
      }),
    },
  ].filter((t) => t.url);

  // Private relays: accept only an exact TXID response.
  for (const t of relays) {
    try {
      const r = await fetch(t.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: t.body,
        signal: AbortSignal.timeout(20000),
      });

      const text = (await r.text()).slice(0, 400);
      const returnedTxid = extractReturnedTxid(text);

      const matchesExpected = returnedTxid !== null &&
        (!validExpected || returnedTxid === validExpected);

      const ok = r.ok && matchesExpected;

      log.push({
        target: t.name,
        status: r.status,
        ok,
        txid: returnedTxid,
        txidMatches: returnedTxid === null
          ? null
          : matchesExpected,
        body: text,
      });

      if (ok) {
        accepted = true;
        break;
      }
    } catch (e) {
      log.push({
        target: t.name,
        error: String(e.message || e),
      });
    }
  }

  // Public fallback.
  if (!accepted && env.ALLOW_PUBLIC_FALLBACK === 'true') {
    for (const base of [MEMPOOL, ...FALLBACKS]) {
      try {
        const r = await fetch(`${base}/tx`, {
          method: 'POST',
          body: rawHex,
          signal: AbortSignal.timeout(20000),
        });

        const text = (await r.text()).slice(0, 400);
        const returnedTxid = extractReturnedTxid(text);

        const matchesExpected = returnedTxid !== null &&
          (!validExpected || returnedTxid === validExpected);

        let ok = r.ok && matchesExpected;
        let alreadyKnown = false;
        let verifiedKnown = false;

        // A duplicate response alone is not proof of acceptance.
        if (!ok && validExpected && looksAlreadyKnown(text)) {
          alreadyKnown = true;

          try {
            const check = await fetch(
              `${base}/tx/${validExpected}`,
              { signal: AbortSignal.timeout(15000) }
            );

            verifiedKnown = check.ok;
            ok = verifiedKnown;
          } catch {
            verifiedKnown = false;
          }
        }

        log.push({
          target: base,
          status: r.status,
          ok,
          alreadyKnown,
          verifiedKnown,
          txid: returnedTxid,
          txidMatches: returnedTxid === null
            ? null
            : matchesExpected,
          body: text,
        });

        if (ok) {
          accepted = true;
          break;
        }
      } catch (e) {
        log.push({
          target: base,
          error: String(e.message || e),
        });
      }
    }
  }

  return { accepted, log };
}

function extractReturnedTxid(text) {
  if (!text) return null;

  const value = text.trim();

  if (/^[0-9a-f]{64}$/i.test(value)) {
    return value.toLowerCase();
  }

  try {
    const data = JSON.parse(value);

    const candidates = [
      data?.txid,
      data?.result,
      data?.data?.txid,
    ];

    for (const candidate of candidates) {
      if (
        typeof candidate === 'string' &&
        /^[0-9a-f]{64}$/i.test(candidate.trim())
      ) {
        return candidate.trim().toLowerCase();
      }
    }
  } catch {
    // Not JSON.
  }

  return null;
}

function looksAlreadyKnown(text) {
  if (!text) return false;

  return /\b(?:txn[-_ ]already[-_ ](?:in[-_ ]mempool|known)|already(?:\s+in)?\s+(?:the\s+)?(?:mempool|block\s+chain)|already\s+known|already\s+have\s+(?:this\s+)?transaction|transaction\s+already\s+(?:known|in\s+(?:the\s+)?(?:mempool|block\s+chain)))\b/i.test(text);
}