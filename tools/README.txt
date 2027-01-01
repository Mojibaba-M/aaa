PUZZLE140 APP WORKER + LOCAL RESOLVER SCALE E2E
================================================

WHAT THIS TEST DOES
- Starts an isolated Chromium profile (does not use your normal browser profile).
- Serves the real project web/ files from the local project folder.
- Uses a local mock API only. /api/dp is explicitly rejected and counted.
- Applies response-only test transforms to app.js; your project source is NOT edited.
- Runs the actual app-owned CPU Worker and counts real DP messages handled by onWorker.
- Waits for the requested DP count, then uses the app's normal safe stop/save path.
- Checks the session queue in IndexedDB and LocalResolver status.
- Restarts Chromium with the same isolated profile, offline, and verifies Resolver + queue persistence.
- Confirms no automatic DP submission and no production session key use.

IMPORTANT SCOPE
- The test response-transform sets dpBits=8 to create a practical, repeatable DP volume.
  This is a persistence/pipeline scale test, not a production dpBits=26 performance benchmark.
- It does not solve Puzzle 140 or demonstrate a cryptographic collision at scale.
- Start with 10,000 DPs. Run 100,000 only after the first run passes.
- The isolated browser profile is deleted when the test exits.

INSTALL
1. Extract this ZIP into:
   C:\BitcoinLab\puzzle140-r9-test\tools
   Allow overwrite of the previous E2E test file.

RUN 10K (PowerShell, from project root):
   node .\tools\test-browser-app-resolver-pipeline-e2e.mjs

RUN 100K (only after 10K passes):
   $env:P140_TARGET_DP=100000; node .\tools\test-browser-app-resolver-pipeline-e2e.mjs; Remove-Item Env:P140_TARGET_DP

OPTIONAL LONGER TIMEOUT (milliseconds):
   $env:P140_TARGET_DP=100000; $env:P140_SCALE_TIMEOUT_MS=1800000; node .\tools\test-browser-app-resolver-pipeline-e2e.mjs; Remove-Item Env:P140_TARGET_DP; Remove-Item Env:P140_SCALE_TIMEOUT_MS

CHROMIUM
The script searches common Chrome/Edge/Chromium locations. If not found, set:
   $env:CHROME_PATH='C:\Program Files\Google\Chrome\Application\chrome.exe'

EXPECTED SAFETY
- Real session key: untouched.
- Live API: not used.
- DP submission: blocked by local mock API; expected request count is 0.
- Project source files: unchanged.
