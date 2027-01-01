Puzzle140 GPU Worker V1 - Direct Kernel Diagnostic V4

Purpose:
- Keeps the original gpu-worker-test.html unchanged.
- Adds a separate web/gpu-worker-test-diagnostic.html page.
- Reads back GPU input buffers before dispatch (points, distances, jump points, jump sizes, params).
- Logs the host input words and GPU output words to identify whether the direct A-path failure is in upload/binding/dispatch/kernel execution.
- Persists every log line in browser localStorage and provides a manual TXT download button plus automatic TXT download after the suite ends.
- Tracks and terminates all test workers.

Install:
Extract this ZIP into C:\BitcoinLab\puzzle140-r9-test and allow it to add the web\ file.
It does not overwrite gpu-worker.js, cpu-worker.js, app.js, any WGSL shader, or the original test page.

Open after starting the existing local server:
http://localhost:8000/gpu-worker-test-diagnostic.html

Run the suite once. If automatic download is blocked, click Download diagnostic TXT.
This is a diagnostic harness only; it does not mark A tests as passed and does not change production code.
