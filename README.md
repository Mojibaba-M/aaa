# puzzle140.com

> **CI verification update (2027-01-01, PR #4):** the Windows GitHub Actions runner passed the complete Windows validation script on Node 22.24.0, including local D1/Worker, Chromium IndexedDB, offline recovery, and manual-only idempotent synchronization. The expanded Node regression job also passed. The expanded Linux browser suite also passed, including real-browser resolver recovery, 100,000-record stress, and the 100K collision-scale test. The application remains CPU-only; no production API, remote D1, deployment, live submission, claim, signing, or broadcast was used. GPU hardware validation remains a separate gate. See REVIEW-RESULTS.md.

A distributed Pollard's Kangaroo pool hunting the private key to **Bitcoin Puzzle 140**
(14.000016 BTC). Static page plus a serverless backend. Runs on Cloudflare's free tier.

Live at **[puzzle140.com](https://puzzle140.com)**.

---

## Why puzzle 140 specifically

The [1000 BTC puzzle](https://privatekeys.pw/puzzles/bitcoin-puzzle-tx) hid one key in each
of 160 progressively larger intervals. Most are still unsolved, and for good reason: an
address only exposes `hash160(pubkey)`, so recovering key *n* means brute-forcing a
2^(n-1) interval and hashing every candidate.

Puzzle 140 is different. In 2017 the creator spent 1000 satoshi from that address, and the
spend published the **public key**:

```
031f6a332d3c5c4f2de2378c012f429cd109ba07d69690c6c701b6bb87860d6640
```

That turns the problem from a search into a **discrete logarithm over a known interval**,
which Pollard's Kangaroo solves in O(√W) instead of O(W):

| | public key | method | work |
|---|---|---|---|
| Puzzle **141**+ | not exposed | brute force only | 2^140 ≈ 1.4·10^42 |
| Puzzle **140** | on chain since 2017 | Pollard's Kangaroo | ~2^70 ≈ 1.2·10^21 |

A factor of 2^69. Still enormous — but no longer physically impossible, which is the whole
reason this repo targets 140 and not 141.

Verified, not assumed:

- `031f6a33…0d6640` → `1QKBaU6WAeycb3DbKbLBkX7vJiaS8r42Xo` ✓
- on chain: 1,400,002,600 sat funded, 1000 sat spent — that spend is what exposed the key
- the address derives from the **compressed** pubkey; the uncompressed form gives a
  different address and an unspendable scriptSig. Pinned in the test suite.

## How the search works

Two herds of virtual kangaroos hop across the curve. Jump size is a deterministic function
of the current point's x-coordinate — same position, same jump.

- **Tame** kangaroos start at a known offset.
- **Wild** kangaroos start at the target point. We don't know where that is, but we know
  they started *there*.

If a wild kangaroo ever lands on a point a tame one already visited, both follow the same
path from then on. The trails merge. Each kangaroo tracks the total distance it has
travelled, so a merge gives:

```
knownStart + tameDistance  ==  secretKey + wildDistance
```

One equation, one unknown. Rearrange and the key falls out.

Storing every hop is impossible, so only **distinguished points** are reported: positions
whose x-coordinate ends in 26 zero bits, roughly one hop in 67 million. That is what the
server accumulates, and the two halves of the winning collision are almost always
contributed by two different machines.

## No duplicate work, by construction

Most browser pools hand out random ranges and accept ~2× redundancy in exchange for being
stateless. This one uses an atomic counter instead:

```
kangaroo g = herd_id * HERD_SIZE + i     start offset = g * SPACING
```

`herd_id` comes from `UPDATE counters SET value = value + 1 … RETURNING value`. Distinct
herds get disjoint ranges of `g`, so two clients cannot walk the same path. Not unlikely —
impossible. A random seed only buys you the former.

## Architecture

```
web/                        Cloudflare Pages (static)
  app.js                    orchestration, herd assignment, DP upload
  cpu-worker.js             search loop in a Web Worker
  engine/
    field.js                F_p arithmetic, 8 x 32-bit limbs (no BigInt in the hot loop)
    ec.js                   group law, Montgomery batch inversion
    kangaroo.js             herds, jumps, DP detection, collision solving
    params.js               frozen global parameters + tuning record
    jumptable.json          32 precomputed jump points, verified as s*G
    kangaroo.wgsl           GPU kernel — NOT wired up, see below
worker/                     Cloudflare Worker + D1
  src/index.js              herd counter, DP ingest, collision detection
  src/claim.js              transaction construction, private submission
tools/                      tests and the tuning record
```

Field arithmetic is hand-rolled in 8×32-bit limbs rather than BigInt, and one batched
modular inverse is amortised across all 1024 kangaroos in a herd (Montgomery's trick), so
the inverse stops being the bottleneck.

## What is tested, and what is not

| Component | Current evidence |
|---|---|
| Field arithmetic | 50,445 differential checks against BigInt were reported in prior Surface runs. |
| EC group law and batch inversion | 65 checks were reported in prior Surface runs. |
| Kangaroo CPU engine | User's Surface run solved 22-, 26- and 30-bit multi-client tests with exact key matches. This is not a solve of the 140-bit puzzle. |
| Session, Snapshot, recovery and boot/resume | Automated tests passed in the supplied source set; the six dependency-free suites were rerun during this revision. |
| Manual DP synchronization | Actual browser/Worker/D1 offline-to-manual-sync E2E passed. Reconnection caused zero automatic submissions; the dropped acknowledgment was retried with the identical batch ID and payload, with no duplicate D1 writes. |
| Worker input validation | Passed in this review environment using the included locked dependencies. |
| Local Worker + D1 | Passed on a Windows GitHub Actions runner using isolated local D1: canonical migrations, stats, herd allocation, counters, invalid-DP accounting, ban threshold, full-table persistence, restart, collision and Worker restart. No remote D1 was used. |
| DP batch idempotency | Passed local Worker validation and full browser E2E: after a committed DP's response was dropped, the same batch was retried and acknowledged without duplicate D1 rows or counters. |
| Browser lifecycle | Passed on Windows GitHub Actions: real CPU Worker, 229,067 persisted DPs, six-field integrity, browser restart/offline recovery, and zero automatic submissions. |\n| Claim path | Source and local safety tests exist. No live UTXO build, claim, or broadcast was performed. Scheduled recovery does not invoke transaction construction or broadcast. |
| GPU / WebGPU | Diagnostic now compares points, 192-bit distances and DP records, and shader status flags report overflow/capacity errors. WGSL is still not compiled or run on Iris Xe and is not connected to the app. The app still runs CPU. |

A successful small-interval Kangaroo test validates implementation behavior on those test
intervals only. It does not establish that the 140-bit target has been solved or that the
pool has enough compute capacity to solve it.

### The GPU shader is not usable yet

`engine/kangaroo.wgsl` exists and is a line-for-line transliteration of the tested
JavaScript, but **there is no driver**. Nothing loads it; `app.js` runs the CPU engine
unconditionally. It was written without a GPU and without a WGSL validator, so it may not
even compile.

Whoever writes that driver **must** gate it behind a known-answer self-test. A GPU that
computes silently wrong points doesn't just waste electricity — it poisons the shared
distinguished-point table for everyone. Requirements are listed in the file header.

## Tuning record

Cost is quoted as a multiple of √W, the theoretical floor. State of the art
([RCKangaroo](https://github.com/RetiredC/RCKangaroo)) reaches ~1.15; textbook Pollard ~2.

| meanMul | spacing = mean | spacing = mean/N |
|--------:|---------------:|-----------------:|
| 0.125 | 124.9 | — |
| 0.5 | 38.4 | — |
| 1.0 | 14.5 | — |
| 2.0 | 7.8 | 3.8 |
| 8.0 | — | 3.5 |
| 32.0 | — | 2.9 |

The dominant error was `spacing`, not jump size: spreading a herd of N kangaroos across
N mean jumps instead of one scattered them so far apart their trails rarely overlapped.
Fixing it moved the constant from 20–125× down to **2.9–3.8×**. After the fix the result is
only weakly sensitive to jump size, which is what you want — the pool doesn't degrade when
the live kangaroo count drifts from the configured estimate.

Remaining gap to SOTA is mostly the endomorphism/symmetry trick, which folds a point and
its negation into one. That is a v2 item: easy to get subtly wrong in a way that silently
produces no collisions at all.

Reproduce:

```bash
node tools/test-field.mjs      # 50,445 differential checks vs BigInt
node tools/test-migration-parity.mjs # versioned D1 migration/schema parity
node tools/test-gpu-contract.mjs    # static GPU safety contract only
# On Windows Surface, run the environment-gated suite:
.\tools\run-surface-validation.ps1
node tools/test-ec.mjs         # group law, batch inversion, puzzle 140 pubkey
node tools/test-kangaroo.mjs   # real solves, multi-client
node tools/smoke.mjs           # loads the real site in Chromium and runs the engine
cd worker && node test-claim.mjs
```

## Claiming, and the trust model

Be clear about this, because it is inherent to any kangaroo pool: **a collision spans two
different clients, so no single client can detect it.** The server necessarily recovers the
key and builds the transaction. That is stated on the site too.

What the claim path does about it:

- the candidate is written to `pending_claims` **before** expensive verification, so a
  CPU-limit interruption does not lose the candidate; the scheduled handler retries
  collision verification and repairs persisted state
- transaction construction and broadcast are deliberately not wired to the scheduled
  handler or a public manual API route in this revision; the claim processor remains dormant
- the isolated claim module validates transaction outputs and parses relay response bodies,
  but no live UTXO lookup, signing, or broadcast was performed in this review
- RBF is left **enabled**. The famous puzzle-69 mempool theft does not apply here (140's
  pubkey has been public since 2017, and nobody solves 2^70 in ten minutes), so keeping the
  ability to bump a too-low fee is worth more than the protection it would buy.

Split on a hit: **6 BTC** to each of the two contributing clients, remainder (~2 BTC) to the
operator. The operator address is in `wrangler.toml`, in the open.

## Running your own

For local-only validation, install the exact locked dependencies in `worker/` and run:

```powershell
cd worker
npm ci
npm run test:d1
npm run test:dp-validation
```

The D1 integration test uses a newly-created temporary local persistence directory. It does
not contact the production API or remote D1. Do not run `wrangler deploy`, `--remote`,
production migrations, or Pages deployment as part of these tests. Production schema
reconciliation and deployment require a separate review and explicit authorization.

### Capacity

| | free tier | at 1000 concurrent users |
|---|---|---|
| Worker requests | ~65 users | 1.54M/day → paid plan ($5/mo) |
| D1 writes | ~1040 users | 96k/day → fits free |
| D1 row reads | independent of user count | 2.9M/day → fits free |

`/api/stats` is edge-cached for 30 seconds and sums over the herd table rather than running
`COUNT(*)` on the distinguished-point table — that query alone read every stored point on
every poll, which is a billion row-reads a day at a million points.

## The odds

Expected work is ~3·√W ≈ 2.2·10^21 jumps at this implementation's measured constant.

- a thousand browsers hunting for a year: roughly **1 in a million**
- probability grows with the **square** of time spent, not linearly
- the current browser app uses CPU only; no GPU throughput is claimed or assumed. A native CUDA client may offer a higher ceiling, but it needs its own measured, verified implementation.

If you want this to have a real chance, the lever is a native client speaking the same
three JSON endpoints, not a faster browser. Spend only electricity you are happy to spend.

## Open items

1. Validate the WGSL shader on real hardware; do not remove the self-test gate
2. A native client (fork RCKangaroo, add the pool protocol — a few hundred lines)
3. Endomorphism/symmetry, worth the remaining ~2.5× to SOTA
4. Back the D1 database up to R2. The distinguished-point table is the entire accumulated
   work of the pool; losing it loses everything anyone has contributed.

## Licence

MIT.


### 2027-01-01 Windows Surface revalidation

The user reran `tools/run-surface-validation.ps1` on the Surface with Node.js
22.21.0 after the r9 test-harness corrections. All eight suites passed:
local Worker/D1 integration, full D1 persistence, D1 restart, DP collision,
DP validation, Worker collision/restart recovery, full offline-to-manual-sync
E2E, and real Chromium browser lifecycle/recovery.

The browser lifecycle test generated 130,554 test-session DP records through
the actual CPU Worker, persisted and verified all six DP fields, then restored
the session after an offline browser restart and continued computation.
The full E2E verified offline continuation, zero automatic submissions after
reconnection, manual Sync, and idempotent retry of the identical in-flight
batch after a dropped response.

The browser test server also logged a missing `web/favicon.ico` request.
This was non-fatal and all tests passed. It is a cosmetic missing asset, not
a computation or persistence failure.

These are isolated local tests. No production API, remote D1, deployment,
live DP submission, real puzzle key, claim, signing, or broadcast was used.
GPU remains disabled in the application and is not part of this pass.
