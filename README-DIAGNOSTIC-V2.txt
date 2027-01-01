Puzzle140 GPU Diagnostic V2

Contains: diagnostic-only gpu-worker.js and gpu-worker-test.html plus the unchanged V1 WGSL shader from the supplied merged ZIP.

Purpose:
- Reports the backend that actually completed each progress batch (GPU or CPU).
- Counts successful GPU and CPU batches and exposes fallback reason.
- Makes direct A1-A3 point mismatch diagnostics show expected/actual limb values, raw DP count, and worker status.
- Makes B1 fail if its three batches silently fell back to CPU.

This does not connect app.js, does not call any API, and does not change cpu-worker.js. Keep it in the isolated r9-test folder only.
