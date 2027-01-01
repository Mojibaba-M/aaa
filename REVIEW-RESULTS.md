# Puzzle140 review results

## Revision r7 (2026-12-26)

### Changes made

1. Fixed a real local-persistence race in `web/app.js`. When the CPU Worker
   reports new DPs while a manual synchronization batch is in flight,
   `persistPendingQueue()` previously copied `session.inflightBatch`, which can
   be stale. That could erase the durable in-flight batch from IndexedDB and
   make a lost-response retry unrecoverable. It now writes a defensive copy of
   the current `inflightBatch` variable, including the exact batch ID, DP list,
   jump count, and creation time; it writes `null` only when there is no batch.
   This also prevents a later progress save from resurrecting an already
   acknowledged batch when the in-memory `session` object is stale.
2. Extended `tools/test-app-persistence.mjs` to reproduce the race: an in-flight
   batch exists, additional Worker progress arrives, and the persistence layer
   must retain that exact batch while updating the pending DP queue. The test
   also checks that a subsequent snapshot save still retains the batch and that
   a stale session copy cannot resurrect a batch after acknowledgment.
3. Archived the redundant `tools/test-app-worker-sync-integration.mjs` under
   `backup-superseded-sync-harness-20261226`. Its direct VM/Miniflare harness
   reported a D1 count inconsistent with the supplied full-browser E2E result.
   The canonical integration test is `tools/test-full-offline-sync-e2e.mjs`,
   which exercises the actual browser app, Worker, isolated D1, dropped response,
   exact idempotent retry, and durable local acknowledgment. The archived test
   is retained for audit and is no longer in the runnable `test-*.mjs` set.
4. Refreshed the project inventory and SHA-256 manifest for the delivered tree.

### Verification performed in this review environment

- `node --check` across every active `.js` and `.mjs` file: passed.
- JSON parse validation across all JSON files: passed.
- Field arithmetic: 50,445/50,445 passed.
- Elliptic-curve layer: 65/65 passed.
- App persistence including the new in-flight-batch race regression: passed.
- Background lifecycle: passed.
- Boot/resume: passed.
- Flush behavior: 6/6 passed.
- Offline local-session behavior: passed.
- Recovery: passed.
- Resource policy: passed.
- Session validation: 14/14 passed.
- Snapshot: passed.
- Manual sync: passed.

### Verification not performed in this review environment

- The full browser/Worker/D1 E2E was not rerun here because this environment
  does not include the project's installed `worker/node_modules` dependencies
  or a usable Chromium/Edge browser. The supplied Surface run in this
  conversation reports `test-full-offline-sync-e2e.mjs` passed, including the
  real Worker/D1 lost-response retry path.
- The 30-bit Kangaroo run exceeded this environment's short execution limit.
  The supplied Surface run reports the 22-, 26-, and 30-bit tests passed.
- Wrangler deployment, production D1, live API, real puzzle key, transaction
  signing, and broadcast were not accessed or changed.
- GPU/WebGPU remains uncompiled/unvalidated and is not used by the app.

### Operational boundary

The application remains CPU-only. Offline local computation, IndexedDB
persistence, checkpoint/recovery, and manual-only DP synchronization remain the
active design. No production deployment or D1 migration is included in this
revision.


## Independent re-verification of the Project ZIP (2026-12-26)

The exact Project archive was extracted and checked. ZIP integrity passed. The r7 in-flight DP persistence implementation is present in `web/app.js`, and its regression test passed. The earlier r7 report's core test claims were independently rechecked where this runtime allowed.

### Passed in this runtime

- JavaScript/MJS syntax checks across active `web/`, `worker/src/`, and `tools/` sources.
- JSON parsing: 19/19 files.
- Field arithmetic: 50,445/50,445; EC layer: 65/65.
- Session validation: 14/14; snapshot; recovery; app persistence; boot/resume; mock manual sync; claim safety (no network); Worker input validation; resource policy; background lifecycle; flush (6/6); offline local session; actual Worker/App handler integration.
- SQLite comparison: migrations 0001 + 0002 produce exactly the same six tables and columns as `worker/schema.sql`.
- SHA-256 manifest: 133 active source/documentation files, all verified.

### Blocked or incomplete in this runtime

- Kangaroo: 22-bit and 26-bit end-to-end cases passed with exact key matches. The 30-bit case exceeded the review process time limit. Prior Surface test results in project history report success at 22/26/30 bits; this review does not independently reproduce the 30-bit result.
- `test-worker-d1.mjs`: blocked before migration assertions because installed Wrangler requires Node >=22.19 and this runtime is Node 22.16.
- `worker/test-dp-validation.mjs`: blocked because the archive contains the Windows `workerd` binary but this review runtime is Linux.
- Browser lifecycle: Chromium organization policy blocks navigation to both `localhost` and `127.0.0.1`, so the test cannot reach the local app server. Full offline-sync E2E was not independently certified.
- GPU shader compilation and Iris Xe parity were not run.

### GPU static findings requiring correction before any driver or production use

- `add192()` discards the carry out of limb 6 and does not report 192-bit distance overflow.
- `dpCount` increments even when the DP output buffer is full. A future driver must reject the entire round when the reported count exceeds `maxDps`; it must never consume truncated output as complete.
- If all 32 jump denominators are zero, the WGSL path has no explicit error signal matching the CPU engine's exception.
- These findings do not affect the current app: `app.js` does not load the shader, and the application remains CPU-only.

No production API, remote D1, deployment, live DP submission, claim, signing, or broadcast was performed.


## Revision r8 independent review (2026-12-26)

### Revision-diff correction

A normalized path and SHA-256 comparison of the uploaded source ZIP and r7 ZIP found that no
executable source file changed in r7. Only six documentation/manifest files changed. In
particular, `web/app.js` and `tools/test-app-persistence.mjs` have identical hashes in both
archives. The in-flight DP persistence logic was already in the uploaded baseline; r7 verified
it but did not introduce it.

### r8 changes made

- Replaced stale Worker tests that expected scheduled claim/broadcast with tests that assert the
  scheduled handler never claims or broadcasts, including concurrent and expired-lease cases.
- Updated the claim builder test for the current result shape; 17/17 checks now pass.
- Updated `test-d1-full-persistence.mjs`, `test-dp-collision.mjs`, and
  `test-dp-worker-restart.mjs` to apply only the current versioned migrations, not the legacy ALTER
  scripts on top of an already-current schema. Marked those ALTER scripts legacy-only.
- Added `tools/test-migration-parity.mjs` and `tools/test-gpu-contract.mjs`; they confirm migrations
  0001 + 0002 exactly match the consolidated `worker/schema.sql`, and statically verify the GPU
  error/status contract without claiming WGSL compilation. Added
  `tools/run-surface-validation.ps1` to run the Windows-only gates and report all outcomes.
- Bounded `tools/test-engine-worker-dp.mjs` with test-only DP_BITS=12 while leaving production
  DP_BITS=26 unchanged. It passed 1,048,576 jumps and 263 DPs with zero engine-rule, Worker-rule,
  or cryptographic verification failures.
- Added shader status flags for 192-bit distance overflow, all-32-denominators-zero, and DP buffer
  overflow. Expanded `gpu-kernel-e2e.html` to compare exact DP records and updated the launcher.

### Passed in this runtime

- JavaScript/MJS syntax checks across active source files.
- Field arithmetic: 50,445/50,445; EC layer: 65/65; session validation: 14/14.
- Kangaroo 22-, 26-, and 30-bit intervals: all solved with exact key matches.
- Engine/Worker DP differential: 1,048,576 jumps; 263 DPs; zero validation mismatches.
- App persistence including in-flight batch race and stale acknowledged-batch protection.
- Snapshot, recovery, boot/resume, manual sync, flush (6/6), offline local session, resource policy,
  background lifecycle, Worker input validation, and actual Worker/App handler integration.
- Worker claim builder 17/17; claim lock 8/8; pending lock 8/8; pending insert lock 6/6; submit 20/20;
  broadcast recovery, stale-worker recovery, and revised scheduled claim-boundary tests.
- D1 schema parity using SQLite: all six tables and their columns match exactly.

### Blocked / not certified

- `tools/test-worker-d1.mjs`: Wrangler requires Node >=22.19; this runtime is Node 22.16.
- Miniflare tests (`test-full-offline-sync-e2e`, DP validation/collision/restart, D1 persistence):
  blocked because the available `workerd` binary is Windows-only and this runtime is Linux.
- `tools/test-browser-lifecycle.mjs`: Chromium policy blocks `127.0.0.1`, so the app could not boot.
- WGSL compilation, actual WebGPU execution, Iris Xe parity, longer GPU rounds, and CPU/GPU driver
  integration were not performed. GPU remains disabled and is not loaded by `app.js`.
- No production API, remote D1, deployment, live DP submission, claim, signing, or broadcast was used.


## Revision r9 test-harness follow-up (2026-12-26)

The user's Windows Surface execution of r8 exposed three concrete harness defects:

1. `worker/test-d1-full-persistence.mjs` referenced `./migrations/...` from the
   project root, but canonical versioned migrations are under `worker/migrations/`.
   The test now resolves both migration paths relative to `import.meta.url`.
2. `worker/test-dp-collision.mjs` omitted the required `batchId` from its POST body,
   so the real Worker correctly rejected it with `invalid batch ID`. The test now
   sends a deterministic test-only batch ID.
3. `worker/test-dp-worker-restart.mjs` had the same missing `batchId` defect and
   now sends its own deterministic test-only batch ID.

These were test harness defects, not evidence that the production DP endpoint should
accept missing batch IDs. The Worker validation was correct and was not weakened.
The full-persistence test and two collision tests have NOT yet been rerun on Windows
after these fixes. This Linux review environment cannot execute them because the
packaged `workerd` native binary is Windows-only. They remain pending Surface validation.


### 2027-01-01 CI verification update

The Windows validation script completed successfully on a GitHub-hosted Windows
runner using Node 22.24.0. The run covered the isolated Chromium LocalResolver
store test and all eight gates in tools/run-surface-validation.ps1: local
Worker/D1 integration, full D1 persistence, D1 restart, DP collision, DP
validation, Worker collision/restart recovery, full offline-to-manual-sync
E2E, and browser lifecycle recovery.

The first run exposed a test-harness race: the browser tests waited for the
configuration-ready log entry but called the test Worker before asynchronous
LocalResolver initialization had completed. The production guard correctly
blocked that premature start. Both browser tests now wait for an explicit
LocalResolver-ready state (or fail with the initialization diagnostic) before
starting the test Worker. No safety guard was weakened.

The Windows run passed after that correction. The expanded Node regression job
also passed on the same PR commit. The expanded Linux browser suite,
including resolver scale/stress cases, also passed on the same PR commit. It included 100,000-record resolver stress and a 100K collision-scale run. This note was
written. See PR #4 and its Actions runs for final status.

All Windows tests used temporary local D1 and disposable Chromium profiles.
They did not access production API or remote D1, and did not deploy, migrate
production, submit live DPs, claim, sign, or broadcast. GPU remains disabled in
the app and still requires separate real-device validation.


## 2027-01-01 additional Windows Surface confirmation

After the r9 harness corrections, the user reran the complete
`tools/run-surface-validation.ps1` on the Windows Surface with Node.js
22.21.0. All eight suites passed:

- Local Worker + isolated D1 integration.
- Canonical D1 migrations, all five core tables, and restart persistence.
- D1 restart.
- Synthetic tame/wild collision and exact test-key recovery.
- DP validation, batch idempotency, and interrupted-batch recovery.
- Worker collision recovery across Worker restart.
- Actual browser offline-to-manual-sync E2E, including dropped-response retry
  with the identical batch ID and payload.
- Real Chromium lifecycle, IndexedDB persistence, offline restart, snapshot
  recovery, and continuation.

The browser lifecycle run produced 130,554 test-session DP records through
the app-owned CPU Worker and independently verified all six stored DP fields.
This uses the test harness configuration and is not a production-difficulty
throughput benchmark or a solve of Puzzle 140.

The missing `web/favicon.ico` request emitted a server-side ENOENT warning,
but the browser lifecycle test completed successfully. No production API,
remote D1, deployment, live submission, real puzzle key, claim, signing, or
broadcast was accessed or performed. GPU remains disabled in the app.
