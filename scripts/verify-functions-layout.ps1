$ErrorActionPreference = "Stop"

function Assert-Exists([string]$p) {
  if (-not (Test-Path $p)) { throw "Missing: $p" }
}

function Assert-JsonHas([string]$path, [string]$pattern, [string]$message) {
  $raw = Get-Content $path -Raw
  if ($raw -notmatch $pattern) { throw $message }
}

# Required root artifacts (Azure Functions discovery)
Assert-Exists ".\host.json"
Assert-Exists ".\version\function.json"
Assert-Exists ".\health\function.json"

# Required compiled outputs
Assert-Exists ".\dist\functions\version\index.js"
Assert-Exists ".\dist\functions\health\index.js"

# Validate scriptFile paths
Assert-JsonHas ".\version\function.json" '"scriptFile"\s*:\s*"\.\./dist/functions/version/index\.js"' `
  "version/function.json has unexpected scriptFile. Expected ../dist/functions/version/index.js"

Assert-JsonHas ".\health\function.json" '"scriptFile"\s*:\s*"\.\./dist/functions/health/index\.js"' `
  "health/function.json has unexpected scriptFile. Expected ../dist/functions/health/index.js"

# Ensure we do NOT regress to `$return`
$vf = Get-Content ".\version\function.json" -Raw
if ($vf -match '"name"\s*:\s*"\$return"') {
  throw "version/function.json uses `$return. Expected output binding name 'res'."
}

$hf = Get-Content ".\health\function.json" -Raw
if ($hf -match '"name"\s*:\s*"\$return"') {
  throw "health/function.json uses `$return. Expected output binding name 'res'."
}

# OPTIONAL: if entryPoint exists, ensure it's correct (classic)
if ($vf -match '"entryPoint"\s*:') {
  Assert-JsonHas ".\version\function.json" '"entryPoint"\s*:\s*"version"' `
    "version/function.json has unexpected entryPoint. Expected 'version'."
}

if ($hf -match '"entryPoint"\s*:') {
  Assert-JsonHas ".\health\function.json" '"entryPoint"\s*:\s*"health"' `
    "health/function.json has unexpected entryPoint. Expected 'health'."
}

# Lock to classic programming model: forbid app.http(...) in src/functions
# Use fixed-string search so we don't fight grep regex quirks.
$hits = & git grep -n --fixed-string "app.http(" -- .\src\functions
if ($LASTEXITCODE -eq 2) {
  throw "git grep failed while checking for app.http(...)."
}
if ($LASTEXITCODE -eq 0 -and $hits) {
  throw "Found app.http(...) usage in src/functions. Repo is locked to classic model for stability. Remove new-model functions."
}

# Verify the production visitor consent HTTP contract.
Assert-Exists ".\permanentVisitorStaffConsent\function.json"
Assert-Exists ".\dist\functions\permanentVisitorStaffConsent\index.js"

$consentConfig = Get-Content `
    ".\permanentVisitorStaffConsent\function.json" -Raw |
    ConvertFrom-Json

$consentTrigger = @(
    $consentConfig.bindings | Where-Object {
        $_.type -eq 'httpTrigger'
    }
)

if (
    $consentTrigger.Count -ne 1 -or
    $consentTrigger[0].route -cne 'visitors/{visitorId}/registration-consent' -or
    $consentTrigger[0].methods -notcontains 'get' -or
    $consentTrigger[0].methods -notcontains 'post'
) {
    throw 'Invalid production visitor consent HTTP route.'
}

Write-Host "OK: Production visitor consent route verified."

# Azure Functions reserves routes beginning with admin or runtime.
foreach ($directory in Get-ChildItem -LiteralPath "." -Directory) {
    $bindingFile = Join-Path $directory.FullName "function.json"

    if (-not (Test-Path -LiteralPath $bindingFile -PathType Leaf)) {
        continue
    }

    $functionConfig = Get-Content -LiteralPath $bindingFile -Raw |
        ConvertFrom-Json

    foreach ($binding in $functionConfig.bindings) {
        if ($binding.type -eq "httpTrigger") {
            $route = [string]$binding.route

            if ([string]::IsNullOrWhiteSpace($route)) {
                $route = $directory.Name
            }

            if ($route.Trim("/") -match "^(admin|runtime)") {
                throw "Reserved Azure Functions HTTP route: $($directory.Name)"
            }
        }
    }
}

Write-Host "OK: No reserved Azure Functions HTTP routes."

Write-Host "OK: Functions layout looks valid (classic model locked)."

