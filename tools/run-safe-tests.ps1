$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
Push-Location $Root
try {
    Write-Host '=== JavaScript syntax checks ==='
    $Sources = Get-ChildItem -Path .\web, .\worker\src, .\tools -Recurse -File | Where-Object { $_.Extension -in '.js', '.mjs' }
    foreach ($Source in $Sources) {
        node --check $Source.FullName
        if ($LASTEXITCODE -ne 0) { throw "Syntax check failed: $($Source.FullName)" }
    }

    Write-Host '=== GPU diagnostic contract (static only) ==='
    node .\tools\test-gpu-contract.mjs
    if ($LASTEXITCODE -ne 0) { throw 'test-gpu-contract failed' }

    Write-Host '=== D1 migration parity ==='
    node .\tools\test-migration-parity.mjs
    if ($LASTEXITCODE -ne 0) { throw 'test-migration-parity failed' }

    Write-Host '=== Session validation ==='
    node .\tools\test-session.mjs
    if ($LASTEXITCODE -ne 0) { throw 'test-session failed' }

    Write-Host '=== Snapshot validation ==='
    node .\tools\test-snapshot.mjs
    if ($LASTEXITCODE -ne 0) { throw 'test-snapshot failed' }

    Write-Host '=== Recovery ==='
    node .\tools\test-recovery.mjs
    if ($LASTEXITCODE -ne 0) { throw 'test-recovery failed' }

    Write-Host '=== App persistence ==='
    node .\tools\test-app-persistence.mjs
    if ($LASTEXITCODE -ne 0) { throw 'test-app-persistence failed' }

    Write-Host '=== Boot / Resume ==='
    node .\tools\test-boot-resume.mjs
    if ($LASTEXITCODE -ne 0) { throw 'test-boot-resume failed' }

    Write-Host '=== Manual DP sync (mock transport) ==='
    node .\tools\test-sync.mjs
    if ($LASTEXITCODE -ne 0) { throw 'test-sync failed' }

    Write-Host '=== Claim safety (no real network) ==='
    node .\tools\test-claim.mjs
    if ($LASTEXITCODE -ne 0) { throw 'test-claim failed' }

    Write-Host '=== Worker input validation (no D1 writes) ==='
    node .\tools\test-worker-inputs.mjs
    if ($LASTEXITCODE -ne 0) { throw 'test-worker-inputs failed' }

    Write-Host ''
    Write-Host 'ALL SAFE TESTS PASSED'
    Write-Host 'Kangaroo end-to-end is intentionally separate because the 30-bit case can take several minutes.'
}
finally {
    Pop-Location
}
