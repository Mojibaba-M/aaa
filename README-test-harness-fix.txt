Puzzle140 test harness notes (2026-12-26)

1. tools/test-app-worker-sync-integration.mjs has been archived under
   backup-superseded-sync-harness-20261226 because its isolated direct
   Miniflare/D1 assertion was inconsistent with the stronger browser E2E.
2. The canonical integration test is tools/test-full-offline-sync-e2e.mjs.
   It covers real app boot, CPU Worker output, IndexedDB, offline restart,
   manual Sync, actual Worker, isolated D1, dropped acknowledgment, exact retry,
   idempotency, and local queue clearing only after durable acknowledgment.
3. A separate application persistence defect was fixed in web/app.js:
   persistPendingQueue() now serializes the current in-flight batch explicitly.
   This prevents a Worker progress save from overwriting a newer retry batch
   with stale session.inflightBatch data.
4. tools/test-app-persistence.mjs now exercises this exact race and confirms
   the same batch ID, DP payload, jump count, and timestamp survive subsequent
   progress saves and snapshots.

No production Worker behavior, puzzle parameters, server configuration,
D1 schema, deployed service, or live API was changed.
