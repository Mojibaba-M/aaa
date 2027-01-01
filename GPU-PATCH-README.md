# Puzzle140 GPU overflow guard patch

This patch updates all 14 WGSL shaders that implement `add192`, plus the
canonical V13 validation page, standalone GPU E2E page, source-contract test,
and supporting notes. It is an overlay patch for the matching project tree; it
is not a full project archive and does not replace r9.

## Apply to the r9 working tree

Extract this ZIP into the root of the r9 project and allow files to merge/replace.
Then run from that project root:

```powershell
node .\tools\test-gpu-overflow-contract.mjs
```

For the full GPU validation, run `node .\tools\gpu-v13-launcher.mjs` from the project root. It starts a localhost-only server and opens the V13 page in an isolated Chrome/Edge profile (never `file://`). Run the test and preserve the complete result log. All three cooperative variants (B16/B32/B64) must pass CPU/GPU parity,
128-bit boundary crossing, explicit 192-bit overflow detection, and fallback
checks.

## Status

- Source-level overflow contract: PASS in the review container.
- JavaScript syntax: PASS.
- WGSL compilation: NOT YET VERIFIED.
- Intel Iris Xe WebGPU execution: NOT YET VERIFIED.
- Production GPU integration: NOT IMPLEMENTED. The app remains CPU-only.

Do not enable GPU or submit DPs based on this patch alone.
