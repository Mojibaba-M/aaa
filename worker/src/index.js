
// puzzle140.com backend - Cloudflare Worker
//
// Responsibilities:
//   1. hand out globally unique herd ids + a secret token
//   2. accept distinguished points and detect tame/wild collisions
//   3. spot-check submissions
//   4. persist a verified solution; transaction claiming remains separately gated
//
// Claim recovery design:
//   - Persist collision candidates before elliptic-curve verification.
//   - Process pending collisions under an expiring ownership lease.
//   - Process the solution under a separate ownership lease.
//   - Persist signed raw_hex before broadcasting.
//   - Never rebuild a transaction when raw_hex already exists.

import * as secp from '@noble/secp256k1';
import * as P from '../../web/engine/params.js';
import {
  buildClaimTx,
  submitPrivately,
  isValidAddress,
} from './claim.js';

const Point = secp.Point;

const JSON_HEADERS = {
  'content-type': 'application/json',
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
};

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: JSON_HEADERS,
  });

const ORDER =
  0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;

// Leases are deliberately longer than the normal processing time.
// An interrupted operation becomes recoverable after its lease expires.
const PENDING_LEASE_MS = 30 * 60 * 1000;
const CLAIM_LEASE_MS = 30 * 60 * 1000;

function newLockToken() {
  return crypto.randomUUID();
}

// ---------------------------------------------------------------- Worker entry points

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: JSON_HEADERS });
    }

    const url = new URL(request.url);

    try {
   
      switch (url.pathname) {
        case '/api/herd':
          if (request.method !== 'POST') {
            return new Response(JSON.stringify({ error: 'method not allowed' }), {
              status: 405,
              headers: { ...JSON_HEADERS, 'allow': 'POST, OPTIONS' },
            });
          }
          return await claimHerd(request, env);

        case '/api/dp':
          if (request.method !== 'POST') {
            return new Response(JSON.stringify({ error: 'method not allowed' }), {
              status: 405,
              headers: { ...JSON_HEADERS, 'allow': 'POST, OPTIONS' },
            });
          }
          return await submitDPs(request, env, ctx);

        case '/api/stats':
          if (request.method !== 'GET') {
            return new Response(JSON.stringify({ error: 'method not allowed' }), {
              status: 405,
              headers: { ...JSON_HEADERS, 'allow': 'GET, OPTIONS' },
            });
          }
          return await stats(env, request, ctx);

        case '/api/config':
          if (request.method !== 'GET') {
            return new Response(JSON.stringify({ error: 'method not allowed' }), {
              status: 405,
              headers: { ...JSON_HEADERS, 'allow': 'GET, OPTIONS' },
            });
          }
          return json(publicConfig());

        default:
          return json({ error: 'not found' }, 404);
      }

    } catch (err) {
      console.error('Worker request failed:', err);
      return json({
        error: String(err && err.message || err),
      }, 500);
    }
  },

// Scheduled recovery for persisted collisions only. Claim is manual and separate.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(retryPendingClaims(env));
  },
};

// ---------------------------------------------------------------- public configuration

function publicConfig() {
  return {
    puzzle: P.PUZZLE,
    targetPubkey: P.TARGET_PUBKEY,
    targetAddress: P.TARGET_ADDRESS,
    intervalStart: P.A.toString(),
    intervalWidth: P.W.toString(),
    spacing: P.SPACING.toString(),
    meanJump: P.MEAN_JUMP.toString(),
    dpBits: P.DP_BITS,
    herdSize: P.HERD_SIZE,
    fingerprint: P.CONFIG_FINGERPRINT,
  };
}

// ---------------------------------------------------------------- herd allocation

async function claimHerd(request, env) {
  const body = await request.json().catch(() => ({}));
  const payout = String(body.payout || '').trim();

  if (!isValidAddress(payout)) {
    return json({
      error: 'not a valid bitcoin address (checksum failed)',
    }, 400);
  }

  const label = body.label
    ? String(body.label).slice(0, 40)
    : null;

  const row = await env.DB.prepare(
    `UPDATE counters
        SET value = value + 1
      WHERE name = 'herd_next'
      RETURNING value`
  ).first();

  if (!row) {
    throw new Error('herd counter is missing');
  }

  const herdId = row.value - 1;
  const token = crypto.randomUUID();
  const now = Date.now();

  await env.DB.prepare(
    `INSERT INTO herds
       (id, token, payout_addr, created_at, last_seen, label)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(
    herdId,
    token,
    payout,
    now,
    now,
    label
  ).run();

  return json({
    herdId,
    token,
    config: publicConfig(),
  });
}

// ---------------------------------------------------------------- DP ingest


async function dpBatchHash(herdId, jumps, dps) {
  const canonical = {
    herdId,
    jumps,
    dps: dps.map((dp) => ({
      x: dp.x.toLowerCase(),
      tame: dp.tame,
      index: dp.index,
      dist: String(dp.dist),
    })),
  };

  const bytes = new TextEncoder().encode(
    JSON.stringify(canonical)
  );

  const digest = await crypto.subtle.digest('SHA-256', bytes);

  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}


async function submitDPs(request, env, ctx) {
  const body = await request.json().catch(() => ({}));

  const herdId = Number(body.herdId);
  const token = String(body.token || '');
  const batchId = String(body.batchId || '');

  if (!Number.isSafeInteger(herdId) || herdId < 0) {
    return json({ error: 'invalid herd ID' }, 400);
  }

  if (!/^[a-zA-Z0-9_-]{16,80}$/.test(batchId)) {
    return json({ error: 'invalid batch ID' }, 400);
  }

  if (
    !Array.isArray(body.dps) ||
    body.dps.length === 0 ||
    body.dps.length > 128
  ) {
    return json({ error: 'invalid DP batch size' }, 400);
  }

  const dps = body.dps;

  const jumps = Number(body.jumps);
  if (!Number.isSafeInteger(jumps) || jumps < 0 || jumps > 1e12) {
    return json({ error: 'invalid jump count' }, 400);
  }

  const herd = await env.DB.prepare(
    `SELECT * FROM herds WHERE id = ?`
  ).bind(herdId).first();

  if (!herd) {
    return json({ error: 'unknown herd' }, 404);
  }

  if (herd.token !== token) {
    return json({ error: 'bad token' }, 403);
  }

  if (herd.banned) {
    return json({
      error: 'herd banned for invalid submissions',
    }, 403);
  }

  // Validate the entire batch before creating its idempotency record.
  for (const dp of dps) {
    if (
      !validShape(dp) ||
      !hasDpBits(dp.x) ||
      !verifyDP(dp, herdId)
    ) {
      await env.DB.prepare(
        `UPDATE herds
            SET bad_dps = bad_dps + 1,
                banned = CASE
                  WHEN bad_dps + 1 >= 3 THEN 1
                  ELSE 0
                END
          WHERE id = ?`
      ).bind(herdId).run();

      return json({
        error: 'DP batch rejected: invalid point',
      }, 400);
    }
  }

  const contentHash = await dpBatchHash(
    herdId,
    jumps,
    dps
  );

  const now = Date.now();
  const leaseMs = 30 * 60 * 1000;
  const leaseToken = crypto.randomUUID();
  const leaseUntil = now + leaseMs;

  // Try to create this batch and acquire its processing lease.
  const created = await env.DB.prepare(
    `INSERT OR IGNORE INTO dp_batches
       (herd_id, batch_id, content_hash, jumps,
        status, accepted, lease_token, lease_until, created_at)
     VALUES (?, ?, ?, ?, 'processing', 0, ?, ?, ?)`
  ).bind(
    herdId,
    batchId,
    contentHash,
    jumps,
    leaseToken,
    leaseUntil,
    now
  ).run();

  let ownsLease = !!(
    created.meta &&
    created.meta.changes > 0
  );

  if (!ownsLease) {
    const existing = await env.DB.prepare(
      `SELECT *
         FROM dp_batches
        WHERE herd_id = ? AND batch_id = ?`
    ).bind(herdId, batchId).first();

    if (!existing) {
      return json({ error: 'batch state unavailable' }, 503);
    }

    if (existing.content_hash !== contentHash) {
      return json({
        error: 'batch ID reused with different content',
      }, 409);
    }

    if (existing.status === 'completed') {
      const solution = await env.DB.prepare(
        `SELECT id FROM solution WHERE id = 1`
      ).first();

      return json({
        batchId,
        accepted: existing.accepted,
        solved: !!solution,
        duplicate: true,
      });
    }

    // An unfinished batch can be recovered after its lease expires.
    const acquired = await env.DB.prepare(
      `UPDATE dp_batches
          SET lease_token = ?,
              lease_until = ?
        WHERE herd_id = ?
          AND batch_id = ?
          AND status = 'processing'
          AND (lease_until IS NULL OR lease_until <= ?)`
    ).bind(
      leaseToken,
      leaseUntil,
      herdId,
      batchId,
      now
    ).run();

    ownsLease = !!(
      acquired.meta &&
      acquired.meta.changes > 0
    );

    if (!ownsLease) {
      const latest = await env.DB.prepare(
        `SELECT status, accepted
           FROM dp_batches
          WHERE herd_id = ? AND batch_id = ?`
      ).bind(herdId, batchId).first();

      if (latest && latest.status === 'completed') {
        const solution = await env.DB.prepare(
          `SELECT id FROM solution WHERE id = 1`
        ).first();

        return json({
          batchId,
          accepted: latest.accepted,
          solved: !!solution,
          duplicate: true,
        });
      }

      return json({
        error: 'batch is already being processed',
        retry: true,
      }, 202);
    }
  }

  // Only the lease owner may process this batch.
  const processNow = Date.now();

  for (const dp of dps) {
    const xkey = hexToBytes(dp.x);

    const prev = await env.DB.prepare(
      `SELECT tame, herd, idx, dist
         FROM dps
        WHERE xkey = ?`
    ).bind(xkey).first();

    if (prev) {
      if (prev.tame !== (dp.tame ? 1 : 0)) {
        const mine = {
          tame: dp.tame ? 1 : 0,
          herd: herdId,
          idx: dp.index,
          dist: dp.dist,
        };

        const tame = prev.tame ? prev : mine;
        const wild = prev.tame ? mine : prev;

        await handleCandidate(env, ctx, tame, wild);
      }

      continue;
    }

    const inserted = await env.DB.prepare(
      `INSERT OR IGNORE INTO dps
         (xkey, tame, herd, idx, dist, ts, batch_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      xkey,
      dp.tame ? 1 : 0,
      herdId,
      dp.index,
      String(dp.dist),
      processNow,
      batchId
    ).run();

    if (inserted.meta && inserted.meta.changes > 0) {
      continue;
    }

    // Another request may have inserted this xkey first.
    const raced = await env.DB.prepare(
      `SELECT tame, herd, idx, dist
         FROM dps
        WHERE xkey = ?`
    ).bind(xkey).first();

    if (raced && raced.tame !== (dp.tame ? 1 : 0)) {
      const mine = {
        tame: dp.tame ? 1 : 0,
        herd: herdId,
        idx: dp.index,
        dist: dp.dist,
      };

      const tame = raced.tame ? raced : mine;
      const wild = raced.tame ? mine : raced;

      await handleCandidate(env, ctx, tame, wild);
    }
  }

  // Count all DPs inserted by this batch, including work recovered
  // after an interrupted earlier attempt.
  const countRow = await env.DB.prepare(
    `SELECT COUNT(*) AS n
       FROM dps
      WHERE herd = ? AND batch_id = ?`
  ).bind(herdId, batchId).first();

  const accepted = Number(countRow?.n || 0);
  const completedAt = Date.now();

  // Update herd statistics and complete the batch atomically.
  const finalized = await env.DB.batch([
    env.DB.prepare(
      `UPDATE herds
          SET last_seen = ?,
              dp_count = dp_count + ?,
              jumps = jumps + ?
        WHERE id = ?
          AND EXISTS (
            SELECT 1
              FROM dp_batches
             WHERE herd_id = ?
               AND batch_id = ?
               AND status = 'processing'
               AND lease_token = ?
               AND lease_until > ?
          )`
    ).bind(
      completedAt,
      accepted,
      jumps,
      herdId,
      herdId,
      batchId,
      leaseToken,
      completedAt
    ),

    env.DB.prepare(
      `UPDATE dp_batches
          SET status = 'completed',
              accepted = ?,
              completed_at = ?,
              lease_token = NULL,
              lease_until = NULL
        WHERE herd_id = ?
          AND batch_id = ?
          AND status = 'processing'
          AND lease_token = ?
          AND lease_until > ?`
    ).bind(
      accepted,
      completedAt,
      herdId,
      batchId,
      leaseToken,
      completedAt
    ),
  ]);

  if (
    !finalized[0].meta ||
    finalized[0].meta.changes !== 1 ||
    !finalized[1].meta ||
    finalized[1].meta.changes !== 1
  ) {
    return json({
      error: 'batch finalization incomplete',
      retry: true,
    }, 503);
  }

  const solution = await env.DB.prepare(
    `SELECT id FROM solution WHERE id = 1`
  ).first();

  return json({
    batchId,
    accepted,
    solved: !!solution,
    duplicate: false,
  });
}


// ---------------------------------------------------------------- key recovery

function startOffset(herd, idx, tame) {
  const g =
    BigInt(herd) * BigInt(P.HERD_SIZE) + BigInt(idx);

  const base = g * P.SPACING;

  return tame
    ? (P.W / 2n) + base
    : base;
}

/**
 * A shared x can represent equal points or opposite points.
 * Therefore test both possible private-key candidates.
 */
function candidateKeys(tame, wild) {
  const tPos =
    startOffset(tame.herd, tame.idx, true) +
    BigInt(tame.dist);

  const wPos =
    startOffset(wild.herd, wild.idx, false) +
    BigInt(wild.dist);

  const N = secp.CURVE ? secp.CURVE.n : ORDER;

  const norm = (v) => {
    let x = v % N;
    if (x < 0n) x += N;
    return x;
  };

  const out = [];

  for (const kp of [
    norm(tPos - wPos),
    norm(-tPos - wPos),
  ]) {
    const k = P.A + kp;

    if (k >= P.A && k < P.A + P.W) {
      out.push(k);
    }
  }

  return [...new Set(out.map(String))].map(BigInt);
}

function verifyKey(k) {
  try {
    return Point.BASE
      .multiply(k)
      .equals(Point.fromHex(P.TARGET_PUBKEY));
  } catch {
    return false;
  }
}

/**
 * Persist the collision before verification.
 *
 * The singleton pending row is preserved while processing.
 * An invalid row can be replaced by a later collision.
 */
async function handleCandidate(env, ctx, tame, wild) {
  const candidates = candidateKeys(tame, wild);

  if (!candidates.length) {
    return false;
  }

  const now = Date.now();

  const inserted = await env.DB.prepare(
    `INSERT OR IGNORE INTO pending_claims
       (id, created_at, tame_herd, wild_herd, candidates, state)
     VALUES (1, ?, ?, ?, ?, 'new')`
  ).bind(
    now,
    tame.herd,
    wild.herd,
    candidates.join(',')
  ).run();

  let changed = inserted.meta &&
    inserted.meta.changes > 0;

  // An invalid previous collision must not permanently block
  // a later genuine collision.
  if (!changed) {
    const replaced = await env.DB.prepare(
      `UPDATE pending_claims
          SET created_at = ?,
              tame_herd = ?,
              wild_herd = ?,
              candidates = ?,
              state = 'new',
              processing_token = NULL,
              processing_lease_until = NULL
        WHERE id = 1
          AND state = 'invalid'
          AND NOT EXISTS (
            SELECT 1 FROM solution WHERE id = 1
          )`
    ).bind(
      now,
      tame.herd,
      wild.herd,
      candidates.join(',')
    ).run();

    changed = replaced.meta &&
      replaced.meta.changes > 0;
  }

  // Even if another request already inserted the row,
  // asking the recovery function to run is harmless.
  ctx.waitUntil(retryPendingClaims(env));
return !!changed;
}

/** Recompute a submitted DP independently using noble secp256k1. */
function verifyDP(dp, herdId) {
  try {
    const total =
      startOffset(herdId, dp.index, !!dp.tame) +
      BigInt(dp.dist);

    let pt;

    if (dp.tame) {
      pt = Point.BASE.multiply(total % ORDER);
    } else {
      const Q = Point.fromHex(P.TARGET_PUBKEY);

      const Qp = Q.add(
        Point.BASE
          .multiply(P.A % ORDER)
          .negate()
      );

      pt = Qp.add(
        Point.BASE.multiply(total % ORDER)
      );
    }

    return (
      pt.toHex(true).slice(2).toLowerCase() ===
      String(dp.x).toLowerCase()
    );
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- pending collision processing

/**
 * Acquire the pending collision lease.
 *
 * A new collision can be acquired immediately.
 * A processing collision can only be acquired again after
 * its previous lease expires.
 */

async function processPendingCollision(env) {
  const token = newLockToken();
  const now = Date.now();

  const pending = await env.DB.prepare(
    `UPDATE pending_claims
        SET state = 'processing',
            processing_token = ?,
            processing_lease_until = ?,
            processing_attempts = processing_attempts + 1
      WHERE id = 1
        AND (
          state = 'new'
          OR (
            state = 'processing'
            AND (
              processing_lease_until IS NULL
              OR processing_lease_until < ?
            )
          )
        )
      RETURNING *`
  ).bind(
    token,
    now + PENDING_LEASE_MS,
    now
  ).first();

  if (!pending) return;

  try {
    const candidates = String(pending.candidates || '')
      .split(',')
      .filter(Boolean)
      .map((value) => {
        try {
          return BigInt(value);
        } catch {
          return null;
        }
      })
      .filter((value) => value !== null);

    const key = candidates.find(verifyKey);

    if (key === undefined) {
      await env.DB.prepare(
        `UPDATE pending_claims
            SET state = 'invalid',
                processing_token = NULL,
                processing_lease_until = NULL
          WHERE id = 1
            AND processing_token = ?
            AND processing_lease_until > ?`
      ).bind(token, Date.now()).run();

      return;
    }

    const hex = key.toString(16).padStart(64, '0');
    const insertTime = Date.now();

    // Insert the solution only if this worker still owns
    // an unexpired pending-processing lease.
    await env.DB.prepare(
      `INSERT OR IGNORE INTO solution
         (id, found_at, privkey_hex,
          tame_herd, wild_herd, claim_status)
       SELECT 1, ?, ?, ?, ?, 'KEY_FOUND'
       WHERE EXISTS (
         SELECT 1
           FROM pending_claims
          WHERE id = 1
            AND processing_token = ?
            AND processing_lease_until > ?
       )`
    ).bind(
      insertTime,
      hex,
      pending.tame_herd,
      pending.wild_herd,
      token,
      insertTime
    ).run();

    // Mark verified only while this worker still owns
    // the unexpired lease.
    await env.DB.prepare(
      `UPDATE pending_claims
          SET state = 'verified',
              processing_token = NULL,
              processing_lease_until = NULL
        WHERE id = 1
          AND processing_token = ?
          AND processing_lease_until > ?`
    ).bind(token, Date.now()).run();

  } catch (err) {
    await env.DB.prepare(
      `UPDATE pending_claims
          SET state = 'new',
              processing_token = NULL,
              processing_lease_until = NULL
        WHERE id = 1
          AND processing_token = ?`
    ).bind(token).run();

    throw err;
  }
}


// ---------------------------------------------------------------- dormant claim processor

/**
 * Claim processor intentionally has no route or scheduled caller in this revision.
 * It must remain dormant until a separately reviewed manual-approval flow is added.
 * Acquire the solution lease, construct or reuse the signed transaction, and submit it.
 *
 * raw_hex is immutable once saved. All subsequent attempts reuse it.
 */

async function processSolutionClaim(env) {
  const token = newLockToken();
  const now = Date.now();

  const locked = await env.DB.prepare(
    `UPDATE solution
        SET claim_token = ?,
            claim_lease_until = ?,
            claim_attempts = claim_attempts + 1,
            claim_status = 'claiming'
      WHERE id = 1
        AND (
          claim_token IS NULL
          OR claim_lease_until IS NULL
          OR claim_lease_until < ?
        )
        AND (
          claim_status IS NULL
          OR claim_status NOT LIKE 'BROADCAST%'
        )
      RETURNING *`
  ).bind(
    token,
    now + CLAIM_LEASE_MS,
    now
  ).first();

  if (!locked) return;

  try {
    let rawHex = locked.raw_hex;
    let txid = locked.claim_txid;

    if (!rawHex) {
      const [t, w] = await Promise.all([
        env.DB.prepare(
          `SELECT payout_addr FROM herds WHERE id = ?`
        ).bind(locked.tame_herd).first(),

        env.DB.prepare(
          `SELECT payout_addr FROM herds WHERE id = ?`
        ).bind(locked.wild_herd).first(),
      ]);

      const tx = await buildClaimTx({
        privkeyHex: locked.privkey_hex,

        finderPayouts: [
          {
            addr: t && t.payout_addr,
            herd: locked.tame_herd,
          },
          {
            addr: w && w.payout_addr,
            herd: locked.wild_herd,
          },
        ],

        operatorAddr: env.OPERATOR_ADDRESS,

        finderShareSats: BigInt(
          env.FINDER_SHARE_SATS || '600000000'
        ),
      });

      if (!tx || !tx.hex || !tx.txid) {
        throw new Error(
          'claim builder returned an invalid transaction'
        );
      }

      rawHex = tx.hex;
      txid = tx.txid.toLowerCase();

      if (!/^[0-9a-f]{64}$/.test(txid)) {
        throw new Error('claim builder returned an invalid TXID');
      }

      // Persist the immutable signed transaction before broadcasting.
      const saved = await env.DB.prepare(
        `UPDATE solution
            SET raw_hex = ?,
                claim_txid = ?
          WHERE id = 1
            AND claim_token = ?
            AND claim_lease_until > ?
            AND raw_hex IS NULL`
      ).bind(
        rawHex,
        txid,
        token,
        Date.now()
      ).run();

      if (!saved.meta || saved.meta.changes !== 1) {
        return;
      }
    }

    // Never broadcast without a valid expected TXID.
    if (
      typeof txid !== 'string' ||
      !/^[0-9a-f]{64}$/i.test(txid)
    ) {
      throw new Error(
        'stored transaction is missing a valid claim TXID'
      );
    }

    txid = txid.toLowerCase();

    // Renew the lease and verify ownership immediately before broadcast.
    const lease = await env.DB.prepare(
      `UPDATE solution
          SET claim_lease_until = ?
        WHERE id = 1
          AND claim_token = ?
          AND claim_lease_until > ?
          AND raw_hex = ?
          AND claim_txid = ?
      RETURNING id`
    ).bind(
      Date.now() + CLAIM_LEASE_MS,
      token,
      Date.now(),
      rawHex,
      txid
    ).first();

    if (!lease) {
      console.warn(
        'Claim broadcast skipped: lease lost or transaction changed'
      );
      return;
    }

    // Always submit the exact persisted transaction and its expected TXID.
    const result = await submitPrivately(
      rawHex,
      env,
      txid
    );

    const status = result.accepted
  ? 'BROADCAST '
  : 'NOT BROADCAST ';

const savedStatus = await env.DB.prepare(
  `UPDATE solution
      SET claim_status = ?,
          claim_token = NULL,
          claim_lease_until = NULL
    WHERE id = 1
      AND claim_token = ?`
).bind(
  status + JSON.stringify(result.log).slice(0, 1500),
  token
).run();

// A stale worker must never complete the pending claim.
if (!savedStatus.meta || savedStatus.meta.changes !== 1) {
  console.warn(
    'Claim result ignored: worker no longer owns the claim lease'
  );
  return;
}

if (result.accepted) {
  await env.DB.prepare(
    `UPDATE pending_claims
        SET state = 'done',
            processing_token = NULL,
            processing_lease_until = NULL
      WHERE id = 1`
  ).run();
}

  } catch (err) {
    console.error('Claim processing failed:', err);

    await env.DB.prepare(
      `UPDATE solution
          SET claim_status = ?,
              claim_token = NULL,
              claim_lease_until = NULL
        WHERE id = 1
          AND claim_token = ?`
    ).bind(
      'FAILED: ' + String(err.message || err).slice(0, 400),
      token
    ).run();
  }
}


// ---------------------------------------------------------------- scheduled recovery


async function retryPendingClaims(env) {
  // A failure in pending collision processing must not prevent
  // recovery of a solution that has already been persisted.
  try {
    await processPendingCollision(env);
  } catch (err) {
    console.error('Pending collision recovery failed:', err);
  }

  // Repair the state if the transaction was already accepted
  // but completing the pending claim previously failed.
  try {
    await env.DB.prepare(
      `UPDATE pending_claims
          SET state = 'done',
              processing_token = NULL,
              processing_lease_until = NULL
        WHERE id = 1
          AND state != 'done'
          AND EXISTS (
            SELECT 1
              FROM solution
             WHERE id = 1
               AND claim_status LIKE 'BROADCAST%'
          )`
    ).run();
  } catch (err) {
    console.error('Broadcast pending recovery failed:', err);
  }


}


// ---------------------------------------------------------------- stats

async function stats(env, request, ctx) {
  const cache = caches.default;

  const key = new Request(
    new URL(request.url).origin + '/api/stats',
    { method: 'GET' }
  );

  const hit = await cache.match(key);

  if (hit) {
    return hit;
  }

  const [agg, s] = await Promise.all([
    env.DB.prepare(
      `SELECT
         COALESCE(SUM(jumps), 0) jumps,
         COALESCE(SUM(dp_count), 0) dps,
         COALESCE(
           SUM(CASE WHEN last_seen > ? THEN 1 ELSE 0 END),
           0
         ) active
       FROM herds`
    ).bind(Date.now() - ACTIVE_WINDOW_MS).first(),

    env.DB.prepare(
      `SELECT found_at, claim_txid, claim_status
       FROM solution
       WHERE id = 1`
    ).first(),
  ]);

  const res = new Response(
    JSON.stringify({
      jumpsTotal: agg ? Number(agg.jumps) : 0,
      activeHerds: agg ? Number(agg.active) : 0,
      dpsStored: agg ? Number(agg.dps) : 0,

      solved: s
        ? {
            at: s.found_at,
            txid: s.claim_txid || null,
            claimStatus: s.claim_status || 'KEY_FOUND',
          }
        : null,
    }),
    {
      status: 200,
      headers: {
        ...JSON_HEADERS,
        'cache-control': 'public, max-age=30',
      },
    }
  );

  if (ctx) {
    ctx.waitUntil(cache.put(key, res.clone()));
  }

  return res;
}

// ---------------------------------------------------------------- validation helpers

const ACTIVE_WINDOW_MS = 25 * 60 * 1000;


function validShape(dp) {
  return (
    dp !== null &&
    typeof dp === 'object' &&
    typeof dp.x === 'string' &&
    /^[0-9a-fA-F]{64}$/.test(dp.x) &&
    typeof dp.tame === 'boolean' &&
    Number.isInteger(dp.index) &&
    dp.index >= 0 &&
    dp.index < P.HERD_SIZE &&
    typeof dp.dist === 'string' &&
    /^\d{1,60}$/.test(dp.dist)
  );
}


/** Structural check: the low DP_BITS bits of x must be zero. */
function hasDpBits(xhex) {
  const full = P.DP_BITS >> 2;
  const rem = P.DP_BITS & 3;

  if (
    full &&
    !/^0+$/.test(xhex.slice(xhex.length - full))
  ) {
    return false;
  }

  if (rem) {
    const nyb = parseInt(
      xhex[xhex.length - full - 1],
      16
    );

    if ((nyb & ((1 << rem) - 1)) !== 0) {
      return false;
    }
  }

  return true;
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);

  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(
      hex.substr(i * 2, 2),
      16
    );
  }

  return out;
}
