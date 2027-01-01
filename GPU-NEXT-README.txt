Puzzle140 GPU differential diagnostic - r4

Status: diagnostic only. GPU remains disabled in the application and must not be used
for production search until this test passes on the actual Surface Pro 7 Plus Iris Xe.

Files:
  web\engine\kangaroo.wgsl   GPU kernel with explicit status flags for distance overflow,
                              invalid jump denominators, and DP output truncation.
  web\gpu-kernel-e2e.html    One-round CPU/GPU differential test. Compares every point,
                              every 192-bit distance, and every DP record.
  tools\gpu-kernel-e2e.mjs  Local static server and Chrome/Edge launcher.

Run from the project root on the Surface (Chrome or Edge; set CHROME_PATH if needed):
  node .\tools\gpu-kernel-e2e.mjs

The diagnostic uses the project's real params.js, ec.js, kangaroo.js and jumptable.json.
It does not initialize/contact the live Worker, submit DPs, write D1, or modify CPU engine
files. It only uses the local WebGPU adapter and local source files.

Binding contract:
  0 points, 1 192-bit distances, 2 jump points, 3 jump sizes,
  4 packed DP output, 5 atomic DP count, 6 uniform Params, 7 atomic status word.

The host must clear dpCount and status before each dispatch. It must reject the entire
round if status is non-zero OR dpCount > maxDps. Status bits:
  1 = 192-bit distance overflow
  2 = all 32 jump denominators were zero for a kangaroo
  4 = DP output capacity exceeded

A successful diagnostic reports GPU_CPU_MATCH only after exact point, distance, and DP
record parity. Shader compilation, actual adapter execution, larger herds, longer rounds,
resource-pressure tests, and CPU/GPU integration still require Surface hardware validation.
No deployment, live DP submission, claim, signing, or broadcast is performed.
