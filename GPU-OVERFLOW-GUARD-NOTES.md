# GPU 192-bit overflow guard - working change

## Scope

The project contains 14 WGSL shaders with an `add192` distance accumulator. All
14 now set a sticky overflow flag when the carry exits limb 5 (bit 191). The
existing atomic `dpCount` word reserves bit 31 for this flag; the low 31 bits
remain the DP count. Every shader still bounds DP writes with
`slot < params.maxDps`.

The legacy V6-V12 diagnostic pages treat the raw flagged count as exceeding
`maxDps`, which rejects the result. V13 decodes the flag explicitly and makes
normal CPU/GPU parity fail if it is set. The standalone production-kernel E2E
page also reports `ARITHMETIC_OVERFLOW` explicitly.

## Why this change exists

The original `add192` propagated carry through six 32-bit limbs but discarded
the final carry. A distance that exceeded the 192-bit representation could
therefore wrap silently. The earlier V13 boundary test crossed bit 127 only;
it did not test carry-out beyond bit 191.

## Verification performed in this review environment

- `node tools/test-gpu-overflow-contract.mjs`: PASS (14 shaders, 8 validation
  harnesses, DP bounds and explicit E2E rejection).
- JavaScript syntax: PASS across all `.js` and `.mjs` files.
- Inline JavaScript syntax: PASS (9 scripts across 9 GPU validation pages).
- Field arithmetic: 50,445/50,445 PASS.
- Elliptic-curve layer: 65/65 PASS.
- CPU resource policy: PASS.

## Not verified

- WGSL compilation by Tint/Naga/browser: not completed.
- WebGPU execution and CPU/GPU parity on Intel Iris Xe: not completed.
- The 192-bit overflow probe on the Surface: pending.
- GPU driver integration into `web/app.js`: not implemented; app remains CPU-only.

An attempt to use headless Chromium in this review container did not provide a
secure WebGPU context/adapter. This is an environment limitation, not a shader
pass. The Surface/Iris Xe validation remains required.

## Operational boundary

This is a diagnostic working change, not a production GPU release. Do not
activate GPU execution or submit DPs from it. No live Worker, D1, DP submission,
claim, signing, or broadcast is used.
