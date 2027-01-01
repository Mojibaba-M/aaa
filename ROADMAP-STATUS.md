# Puzzle140 Roadmap Status

| Area | Status | Evidence / next boundary |
|---|---|---|
| Field and elliptic-curve arithmetic | Verified | Surface and CI regression suites pass; exact arithmetic tests are included in the expanded suite. |
| Kangaroo CPU engine | Verified for bounded test intervals | 22/26/30-bit toy intervals have passed with exact key matches in prior Surface validation. This does not prove a 140-bit solve. |
| Local DP persistence | Verified | IndexedDB persistence, in-flight batch recovery, restart, and real-browser resolver tests pass. |
| Snapshot and recovery | Verified | Offline restart, snapshot restoration, deterministic continuation, and Worker recovery pass. |
| Offline app shell and Worker startup | Verified | Chromium lifecycle and offline-to-manual-sync E2E pass on Windows and CI browser runners. |
| Manual DP synchronization client | Implemented and locally E2E-tested | Reconnect does not auto-submit; actual manual Sync and idempotent retry after a dropped response pass. Production deployment remains separate. |
| Worker DP idempotency | Verified in isolated local D1 | Versioned migrations, valid-DP ingestion, duplicate retry, collision recovery, persistence, and Worker restart suites pass. No remote D1 was used. |
| Claim transaction construction | Test-only safety coverage | Claim builder/input tests exist, but no live UTXO build, claim, signing, or broadcast was performed. Scheduled recovery does not invoke claim processing. |
| GPU / WebGPU | Disabled; not production-ready | GPU experiments showed exact parity in bounded paired tests but were slower than CPU on the Surface and encountered device-loss issues at larger batches. The app remains CPU-only. |
| Production deployment | Not performed | Production schema reconciliation, security review, deployment, live DP submission, and any claim/sign/broadcast require separate explicit authorization. |

## Current release-gate status (2027-01-01)

### Completed and verified

- The complete Windows Surface validation runner passed all eight suites on Node.js 22.21.0.
- GitHub Actions passed on the merged `main` commit `234835447023284a0a4f6281bb06e7e8f5fdcd515b0fdf07ad64f1d393c8385f`:
  - Dependency audit
  - Persistence regression
  - Windows Surface regression
  - Expanded Node regressions
  - Expanded real-browser Chromium regressions
- The browser E2E verified offline boot/continuation, IndexedDB persistence, restart recovery, reconnect without automatic submission, manual Sync, and idempotent retry after a dropped response.
- Isolated local Worker/D1 tests verified versioned migrations, persistence across restart, valid DP ingestion, idempotency, collision recovery, and Worker restart. No remote D1 was accessed.

### Still open / intentionally not authorized

1. **Branch protection:** no repository rulesets were returned by the available GitHub API. The branch-protection endpoint could not be re-read with the connected integration's permissions. The four workflows retain path filters, so they do not all run on every possible PR. Do not configure all four as required checks until an always-present required-check strategy is designed and enabled by a repository administrator.
2. **GPU:** remains disabled in the application. Surface paired tests showed GPU slower than CPU, and larger-batch device-loss behavior remains unresolved. No GPU production driver is approved.
3. **Production:** reconcile the production D1 schema/history and complete a separate security review before any deployment.
4. **Live operations:** live DP submission, claim processing, private-key signing, and broadcast remain outside this validation and require separate explicit authorization.

The historical revision notes below record what was pending at each earlier checkpoint. The current status above supersedes older pending-test statements where newer Surface and GitHub Actions evidence is available.

## Added in 2026-12-25 continuation

- Added two versioned D1 migrations: the baseline schema and a forward DP-batch idempotency migration, preserving the earlier project schema shape.
- Added `worker/migrations/README.md` with isolated-local usage and a production migration warning.
- Added `tools/test-worker-d1.mjs` and `npm run test:d1`; it creates a temporary local D1 store, applies migrations, starts the Worker locally, and exercises DB-backed routes.
- The D1 integration script was syntax-checked here but could not be executed in this review container because the locked Wrangler/Miniflare install requires Node >=22.19 and this container runs Node 22.16. It must not be reported as passed until run on the Surface.
- The current source ZIP contains the active WGSL shader and the versioned validation candidates; the active shader is present but still uncompiled and unvalidated.
- Re-ran six dependency-free test programs and syntax-checked all JavaScript/MJS sources after the D1 additions; all passed. SQLite migration smoke test also passed.

## Revision r4 continuation (2026-12-25)

- Recovered the exact active `puzzle140/` source tree from `BitcoinLab-source-review.zip` by pairing each ZIP entry by ordinal with `file-inventory.csv`. This matters because the ZIP contains duplicate flattened basenames; reading by basename alone can return the wrong archived copy.
- Compared the active project against all supplied backups. The `puzzle140-backup-20261225` copy is not newer in behavior: its Worker config enables public transaction fallback, its app disables DP sync, and its Worker/claim validation is weaker. The active `puzzle140/` copy remains the safer source of truth.
- Fixed `tools/test-worker-d1.mjs` to invoke the installed `worker/node_modules/wrangler/bin/wrangler.js` directly through `process.execPath`, rather than `npx.cmd` with `shell:true`. This avoids the Windows command-shell process tree that can leave Wrangler/Miniflare alive and lock the temporary SQLite directory.
- Added bounded shutdown, a Windows-only `taskkill /T` fallback scoped to the spawned Wrangler PID, and cleanup reporting. If the process cannot be stopped, the temporary directory is preserved rather than forcibly removed while in use.
- Strengthened the D1 test to assert that both versioned migrations are reported as applied.
- Updated `worker/schema.sql` to match the consolidated result of migrations 0001 and 0002. Verified all six tables and every column against the two migrations using in-memory SQLite.
- Updated README claims and operational instructions. It no longer claims an unverified 11/11 D1 collision test, and it no longer gives production deployment/migration commands as routine setup steps.
- The recovered archive contains the exact `web/engine/kangaroo.wgsl` source. The shader remains uncompiled/unvalidated and is not connected to the app; it must not be used for production computation yet.
- Re-ran JavaScript syntax checks across `web/`, `worker/src/`, and `tools/`: passed.
- Re-ran `test-session`, `test-snapshot`, `test-recovery`, `test-app-persistence`, `test-boot-resume`, and `test-sync`: all passed.
- Re-ran `test-kangaroo.mjs` in this review container: 22-bit and 26-bit cases passed; the 30-bit case exceeded the 120-second review timeout. The user's earlier Surface run had already passed 22/26/30-bit cases. No 140-bit solve is claimed.
- `test-worker-inputs.mjs` could not run in this review container because the uploaded source archive intentionally excludes `worker/node_modules`; the import failed on missing `@noble/secp256k1`. Do not interpret that environment limitation as a test failure in the source logic.
- The new r4 D1 process-shutdown change has not yet been executed on the user's Surface. The prior Surface D1 run passed all seven functional assertions, then stalled during cleanup. Re-run `npm run test:d1` on Node 22.21 to verify the new shutdown behavior.
- No production API request, remote D1 migration, deployment, claim, or broadcast was performed.

## Revision r5 continuation (2026-12-25)

- Fixed a critical DP identity bug in `worker/src/index.js`: the D1 key previously used only the last 16 bytes of the 32-byte X coordinate. It now stores all 32 bytes. This prevents unrelated points with matching 128-bit suffixes from being treated as the same distinguished point.
- Updated the interrupted-batch recovery fixture to use the same full-width X key and added explicit D1 assertions that both tame and wild DP rows store 32-byte keys.
- Exposed the existing valid-DP integration suite as `npm run test:dp-validation`. The suite builds a test-only Worker bundle with DP_BITS=0, generates mathematically valid tame/wild points, and exercises successful ingestion, idempotent retry, conflicting batch IDs, and expired-lease recovery in isolated Miniflare D1. Production params.js is not modified by the test.
- Reduced hot-loop allocation churn: Kangaroo instances now reuse their per-herd denominator/inverse buffers and jump-index array; EC batch inversion reuses a worker-local prefix buffer and scratch fields. These buffers are synchronous and worker-local.
- Verification in this review container: all JS/MJS syntax checks passed; field arithmetic 50,445/50,445; EC 65/65; session 14/14; snapshot, recovery, app-persistence, boot-resume, and sync suites passed. Kangaroo 22-bit and 26-bit end-to-end cases passed; the 30-bit case exceeded the 120-second limit in this container. The user's earlier Surface run had passed all three intervals. The new Miniflare DP-validation suite could not be executed here because this review container has no installed Worker dependencies (`esbuild` was unavailable); run it on the Surface after `npm ci`.
- No production API, remote D1, deployment, live DP submission, claim, or broadcast was performed.

## Remaining release gates

1. Run `npm run test:d1` on the Surface and confirm both migrations, seven functional checks, process shutdown, and temporary directory cleanup.
2. Run `npm run test:worker-inputs` and `npm run test:claim` with the already-installed locked dependencies.
3. Run `npm run test:dp-validation` on the Surface to verify valid DP ingestion, idempotent retry, conflicting batch IDs, and lease recovery against isolated Miniflare D1.
4. Exercise a real browser session end-to-end: offline boot, calculation, local DP/checkpoint persistence, restart, exact recovery, reconnect, and manual Sync. Do not claim a live Herd unless the user explicitly authorizes it.
5. Validate WGSL with a real validator and Surface WebGPU adapter, build a driver, and pass known-answer CPU/GPU parity tests before enabling GPU.
6. Reconcile production D1 schema/history and perform a separate security review before any deployment. No deployment is authorized by this revision.


## Revision r6 review (2026-12-26)

- Corrected isolated test harnesses without changing production logic.
- Reverified syntax, field/EC, session, snapshot, recovery, local persistence, boot/resume, manual sync, flush, offline-local-session, Worker/App handler, resource policy, and background lifecycle checks.
- Verified migrations 0001 + 0002 match consolidated `worker/schema.sql` across all six tables and their columns.
- 22-bit and 26-bit Kangaroo tests passed in this review environment. The 30-bit run exceeded the five-minute review limit; prior Surface evidence in the supplied project records a successful 30-bit test.
- Wrangler/D1, Worker dependency-backed tests, and browser lifecycle remain environment-gated. GPU remains disabled pending real WGSL validation and CPU/GPU known-answer parity.


## Revision r7 source verification (2026-12-26)

- Confirmed the r7 in-flight DP persistence fix is present in `web/app.js`: both snapshot and progress persistence copy the current in-memory `inflightBatch`, rather than a potentially stale `session.inflightBatch`. The regression test exercises the Worker-progress race, subsequent snapshot save, and stale-copy resurrection case.
- Reconciled the stale revision metadata: `REVISION.txt`, `README.md`, and this roadmap now identify the delivered source as r7.
- Re-ran JavaScript/MJS syntax checks across `web/`, `worker/src/`, and `tools/`: passed. JSON files parsed successfully.
- Passed in this review runtime: field arithmetic (50,445/50,445), EC (65/65), session (14/14), snapshot, recovery, app persistence, boot/resume, mock manual sync, claim safety (no network), Worker input validation, resource policy, background lifecycle, flush (6/6), offline local session, and actual Worker/App handler integration.
- Kangaroo end-to-end: 22-bit and 26-bit cases passed with exact key matches. The 30-bit case exceeded the review runtime limit; the prior Surface result recorded in project history reports 22/26/30-bit success. No 140-bit solve is claimed.
- Local Worker/D1 test was blocked before migration assertions because Wrangler 4.126 requires Node >=22.19 and this review runtime is Node 22.16. The project Surface uses Node 22.21, so this is an environment gate, not a reported code pass or failure.
- DP validation was blocked because the ZIP contains the Windows `workerd` native binary while this review runtime is Linux. The full browser lifecycle test reached a Chromium error page in this container and did not pass; full offline-sync E2E was not certified here.
- The SHA-256 manifest was regenerated for the actual active source tree. Historical backup paths absent from this ZIP are no longer listed; `worker/node_modules` is excluded from the source manifest as installed dependencies.
- No production API, remote D1, deployment, live DP submission, claim, signing, or broadcast was performed. GPU remains disabled and unvalidated.


## Revision r8 review (2026-12-26)

- Corrected the revision history: r7 changed documentation/manifest only; executable files
  including `web/app.js` and `tools/test-app-persistence.mjs` were byte-identical to the uploaded
  source baseline. The persistence protection was already present in the baseline.
- Reworked stale Worker recovery tests to enforce the current safety boundary: scheduled execution
  verifies persisted collisions only and never builds or broadcasts a transaction. The claim
  processor remains dormant, with no route or scheduled caller.
- Corrected three D1 test harnesses to apply versioned migrations 0001 and 0002 exactly once.
  Legacy one-time ALTER scripts are now marked legacy-only and are no longer used by current tests.
- Added a SQLite migration parity test and a static GPU contract test; migrations 0001 + 0002
  produce the exact same six tables and columns as `worker/schema.sql`. The GPU contract test
  checks the shader/diagnostic error signaling but does not compile WGSL. Added a one-command Windows Surface runner for the remaining
  Node/Miniflare/browser-gated checks.
- Reduced the engine/Worker DP differential test to a bounded test-only DP difficulty (12 bits);
  production DP_BITS remains 26. Verified 1,048,576 jumps and 263 valid DPs with no mismatches.
- Added GPU shader status reporting for 192-bit distance overflow, invalid all-zero denominators,
  and DP output-buffer overflow. The diagnostic now checks exact DP record parity. This is static
  preparation only; no WGSL compiler or Iris Xe adapter was available here.
- CPU toy intervals 22/26/30-bit all solved with exact keys. Field, EC, persistence, recovery,
  session, sync, flush, Worker input, claim safety, and Worker/App integration tests passed.

### Remaining hardware/environment gates

1. On the Windows Surface with Node >=22.19, run the local Wrangler/D1 migration test and all
   Miniflare DP validation/collision/restart tests.
2. Run the real-browser offline lifecycle and full offline-sync E2E on the Surface.
3. Compile the updated WGSL on the actual Iris Xe adapter, run the CPU/GPU differential test, then
   test larger herds and longer rounds. Reject any GPU round if status flags are non-zero or
   `dpCount > maxDps`.
4. Only after exact CPU/GPU parity should a separate driver/integration design be attempted.
5. Production schema reconciliation, deployment, live DP submission, and any claim/broadcast remain
   separate explicit approvals.


## 2027-01-01 Surface revalidation update

The user reran the complete Windows Surface validation after the r9 test
harness corrections, using Node.js 22.21.0. All eight suites passed:
isolated Worker/D1 integration, full D1 persistence, D1 restart, synthetic
collision recovery, DP validation/idempotency, Worker restart recovery,
offline-to-manual-sync browser E2E, and Chromium lifecycle/recovery.

The browser lifecycle test produced 130,554 test-session DP records using
the actual app-owned CPU Worker, verified all six DP fields in IndexedDB,
restarted offline, restored the saved snapshot, and continued computation.
Reconnection generated zero automatic DP submissions. The separate E2E
verified actual manual Sync and exact idempotent retry after a dropped response.

The only warning was a non-fatal missing `web/favicon.ico` request. It did
not affect any test result.

**Completed on Surface:** the previously pending r9 D1 migration-path and
test-only batch-ID checks, plus all eight gates in the Surface runner.

**Still open:** real WebGPU/WGSL compilation and validation on Iris Xe;
production schema reconciliation and any deployment; live DP submission;
and any claim, signing, or broadcast. These remain separate approval gates.
