$ErrorActionPreference = 'Continue'
$Root = Split-Path -Parent $PSScriptRoot
Push-Location $Root
$Failed = @()
try {
    $NodeVersionText = node -p "process.versions.node"
    if ($LASTEXITCODE -ne 0) { throw 'Node.js could not be started.' }
    $NodeVersion = [version]$NodeVersionText
    Write-Host "Node.js: $NodeVersionText"
    if ($NodeVersion -lt [version]'22.19.0') {
        throw "Node.js 22.19.0 or newer is required for Wrangler. Current: $NodeVersionText"
    }

    $Tests = @(
        'tools/test-worker-d1.mjs',
        'worker/test-d1-full-persistence.mjs',
        'worker/test-d1-restart.mjs',
        'worker/test-dp-collision.mjs',
        'worker/test-dp-validation.mjs',
        'worker/test-dp-worker-restart.mjs',
        'tools/test-full-offline-sync-e2e.mjs',
        'tools/test-browser-lifecycle.mjs'
    )

    foreach ($Test in $Tests) {
        Write-Host "`n========== $Test ==========" -ForegroundColor Cyan
        & node $Test
        $Code = $LASTEXITCODE
        if ($Code -eq 0) {
            Write-Host "PASS: $Test" -ForegroundColor Green
        } else {
            Write-Host "FAIL ($Code): $Test" -ForegroundColor Red
            $Failed += $Test
        }
    }

    Write-Host "`n========== SURFACE VALIDATION SUMMARY =========="
    if ($Failed.Count -eq 0) {
        Write-Host 'ALL SURFACE VALIDATION TESTS PASSED' -ForegroundColor Green
    } else {
        Write-Host "$($Failed.Count) TEST(S) NEED ATTENTION:" -ForegroundColor Red
        $Failed | ForEach-Object { Write-Host " - $_" -ForegroundColor Red }
        exit 1
    }
} finally {
    Pop-Location
}
