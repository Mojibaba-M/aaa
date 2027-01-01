# D1 migrations

`0001_initial_schema.sql` establishes the original project tables and the claim/pending
lease fields used by the current Worker. `0002_dp_batch_idempotency.sql` adds the
`dps.batch_id` field and the durable `dp_batches` lease/idempotency table. Together they
create the six tables used by the current Worker and seed both counters.

## Local test database

From `worker/`, run:

```powershell
npm run test:d1
```

The automated `test:d1` script uses a separate temporary persistence directory and
applies both migrations there. It exercises stats, herd allocation, the monotonic herd
counter, invalid-DP accounting, and the ban threshold against a real local Worker/D1
binding. It never uses the production database ID or production API.

The test launches the installed `wrangler.js` entry point directly with the current Node
executable. It intentionally does not use `npx.cmd` or `shell:true`: on Windows, killing
that wrapper can leave its Wrangler/Miniflare child alive and keep SQLite files locked.
Shutdown uses the direct child PID, with a narrowly scoped `taskkill /T` fallback, before
removing the temporary persistence directory.

## Production warning

Do not apply these migrations to the configured production D1 database until its
existing schema and migration history have been inspected. `CREATE TABLE IF NOT EXISTS`
does not add missing columns, and `0002` will fail if `dps.batch_id` already exists.
Reconcile the remote schema first and create a forward-only migration tailored to it. Never
run `wrangler d1 migrations apply puzzle140 --remote` as part of routine local tests.


## Legacy one-time ALTER scripts

`worker/pending-lock-migration.sql` and `worker/claim-lock-migration.sql` are retained only
for historical databases that predate the versioned migration set. They are **not** part
of the current migration chain and must not be applied after `0001_initial_schema.sql` or
`worker/schema.sql`, because those schemas already contain the lease columns. Current tests
initialize databases using only `0001_initial_schema.sql` and `0002_dp_batch_idempotency.sql`.
