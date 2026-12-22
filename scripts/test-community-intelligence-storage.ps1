#requires -Version 7.0
# Disconnected Community Intelligence test: owns only a temporary loopback emulator.
param(
    [ValidateSet('Snapshot', 'PackageSelection', 'Lifecycle', 'All')]
    [string]$Suite = 'Snapshot'
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

$root = Split-Path -Parent $PSScriptRoot
$azJs = Join-Path $root 'node_modules/azurite/dist/src/azurite.js'
$nodeModules = Get-Item -LiteralPath (Join-Path $root 'node_modules') -Force
if ($nodeModules.LinkType) { throw 'DEPENDENCY_ISOLATION_FAILED' }
if (-not (Test-Path -LiteralPath $azJs -PathType Leaf)) { throw 'AZURITE_DEPENDENCY_MISSING' }
$node = (Get-Command node -CommandType Application | Select-Object -First 1).Source

# These dedicated ports differ from the existing discipline/security and smoke
# harness ports. Never stop anything already listening on a port.
foreach ($port in @(11200, 11201, 11202)) {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $port)
    try { $listener.Start() }
    catch { throw "DEDICATED_AZURITE_PORT_UNAVAILABLE: $port" }
    finally { $listener.Stop() }
}

$dataDir = Join-Path ([IO.Path]::GetTempPath()) ('hope-community-intelligence-' + [guid]::NewGuid().ToString('N'))
$ownedDir = $false
$azProcess = $null
$previousPort = $env:HOPE_COMMUNITY_INTELLIGENCE_AZURITE_TABLE_PORT
$previousAccounts = $env:AZURITE_ACCOUNTS

Push-Location $root
try {
    New-Item -ItemType Directory -Path $dataDir | Out-Null
    $ownedDir = $true
    $stdout = Join-Path $dataDir 'azurite-stdout.log'
    $stderr = Join-Path $dataDir 'azurite-stderr.log'

    # Use the published emulator-only account, not ambient custom accounts.
    $env:AZURITE_ACCOUNTS = $null
    try {
        $azProcess = Start-Process -FilePath $node -ArgumentList @(
            ('"{0}"' -f $azJs),
            '--silent',
            '--disableTelemetry',
            '--location', ('"{0}"' -f $dataDir),
            '--blobHost', '127.0.0.1',
            '--blobPort', '11200',
            '--queueHost', '127.0.0.1',
            '--queuePort', '11201',
            '--tableHost', '127.0.0.1',
            '--tablePort', '11202'
        ) -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    }
    finally { $env:AZURITE_ACCOUNTS = $previousAccounts }

    $ready = $false
    $deadline = (Get-Date).AddSeconds(30)
    while ((Get-Date) -lt $deadline) {
        if ($azProcess.HasExited) { throw 'DEDICATED_AZURITE_EXITED_BEFORE_READY' }
        $log = Get-Content -LiteralPath $stdout -Raw -ErrorAction SilentlyContinue
        # Require readiness from the owned process's own output (not just a port
        # listening, which might be an unrelated process).
        if ($log -match 'Azurite Table service is successfully listening at http://127\.0\.0\.1:11202(?:\s|$)') {
            $ready = $true
            break
        }
        Start-Sleep -Milliseconds 250
    }
    if (-not $ready -or $azProcess.HasExited) { throw 'DEDICATED_AZURITE_NOT_READY' }
    Write-Host 'HOPE_01S_OWNED_LOOPBACK_AZURITE=READY'

    $env:HOPE_COMMUNITY_INTELLIGENCE_AZURITE_TABLE_PORT = '11202'
    if ($Suite -in @('Snapshot', 'All')) {
        npx --no-install ts-node tests/communityIntelligence/geographicSnapshotStorageAzurite.test.ts
        if ($LASTEXITCODE -ne 0) { throw 'GEOGRAPHIC_SNAPSHOT_AZURITE_TEST_FAILED' }
    }
    if ($Suite -in @('PackageSelection', 'All')) {
        npx --no-install ts-node tests/communityIntelligence/syntheticPackageSelectionAzurite.test.ts
        if ($LASTEXITCODE -ne 0) { throw 'SYNTHETIC_PACKAGE_SELECTION_AZURITE_TEST_FAILED' }
    }
    if ($Suite -in @('Lifecycle', 'All')) {
        npx --no-install ts-node tests/communityIntelligence/sourceManifestDigest.test.ts
        if ($LASTEXITCODE -ne 0) { throw 'SOURCE_MANIFEST_DIGEST_TEST_FAILED' }
        npx --no-install ts-node tests/communityIntelligence/sourcePackageLifecycle.test.ts
        if ($LASTEXITCODE -ne 0) { throw 'SOURCE_PACKAGE_LIFECYCLE_TEST_FAILED' }
        npx --no-install ts-node tests/communityIntelligence/sourcePackageLifecycleFunction.test.ts
        if ($LASTEXITCODE -ne 0) { throw 'SOURCE_PACKAGE_LIFECYCLE_FUNCTION_TEST_FAILED' }
        npx --no-install ts-node tests/communityIntelligence/communityIntelligencePackageLifecycleAzurite.test.ts
        if ($LASTEXITCODE -ne 0) { throw 'COMMUNITY_INTELLIGENCE_PACKAGE_LIFECYCLE_AZURITE_TEST_FAILED' }
        npx --no-install ts-node tests/communityIntelligence/communityIntelligenceActivePackageReadAzurite.test.ts
        if ($LASTEXITCODE -ne 0) { throw 'COMMUNITY_INTELLIGENCE_ACTIVE_PACKAGE_READ_AZURITE_TEST_FAILED' }
    }
}
finally {
    $env:HOPE_COMMUNITY_INTELLIGENCE_AZURITE_TABLE_PORT = $previousPort
    $env:AZURITE_ACCOUNTS = $previousAccounts
    try {
        if ($null -ne $azProcess) {
            if (-not $azProcess.HasExited) { $azProcess.Kill() }
            if (-not $azProcess.WaitForExit(10000)) { throw 'OWNED_AZURITE_STOP_UNCONFIRMED' }
            $azProcess.Dispose()
            Write-Host 'HOPE_01S_OWNED_AZURITE_STOPPED=True'
        }
        if ($ownedDir) {
            Remove-Item -LiteralPath $dataDir -Recurse -Force
            Write-Host 'HOPE_01S_TEMP_STORAGE_REMOVED=True'
        }
    }
    finally { Pop-Location }
}
