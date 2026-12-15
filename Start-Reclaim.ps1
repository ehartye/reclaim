param([switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
$project = $PSScriptRoot
$port = if ($env:PORT) { [int]$env:PORT } else { 4318 }
$url = "http://127.0.0.1:$port"
function Get-StartupFailureDiagnostic([string]$nodeExe, [string]$dataPath) {
  $leasePath = Join-Path $dataPath 'owner.lease'
  if (Test-Path -LiteralPath $leasePath) {
    try {
      $fs = [IO.File]::Open($leasePath, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
      $fs.Dispose()
    } catch {
      return 'Reclaim could not start because the data directory is already in use by another active writer (DATA_DIRECTORY_IN_USE).'
    }
  }
  $recoveryScript = Join-Path $project 'server/state-recovery.mjs'
  if ((Test-Path -LiteralPath $recoveryScript) -and (Test-Path -LiteralPath $dataPath)) {
    try {
      $inspectOut = & $nodeExe $recoveryScript 'inspect' '--data-dir' $dataPath 2>$null
      if ($inspectOut) {
        $parsed = ($inspectOut -join "`n") | ConvertFrom-Json
        if ($parsed.recoveryRequired -eq $true) {
          return "Reclaim could not start because saved state requires explicit recovery (RECOVERY_REQUIRED: $($parsed.classification)). Run node server/state-recovery.mjs inspect --data-dir `"$dataPath`"."
        }
      }
    } catch {}
  }
  $errLog = Join-Path $dataPath 'server-error.log'
  if (Test-Path -LiteralPath $errLog) {
    $lines = Get-Content -LiteralPath $errLog -TotalCount 3 -ErrorAction SilentlyContinue
    if ($lines -and ($lines -join ' ') -match 'DATA_DIRECTORY_IN_USE') {
      return 'Reclaim could not start because the data directory is already in use (DATA_DIRECTORY_IN_USE).'
    }
    if ($lines -and ($lines -join ' ') -match 'RECOVERY_REQUIRED') {
      return 'Reclaim could not start because saved state requires explicit recovery (RECOVERY_REQUIRED).'
    }
  }
  return 'Reclaim did not start. Check .reclaim/server-error.log.'
}

try {
  $existing = Invoke-RestMethod "$url/api/state" -TimeoutSec 2
  if ($existing.product -ne 'reclaim') { throw 'Another service is using this port.' }
} catch {
  if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) { throw "Port $port is already in use by another service. Set PORT to a different number." }
  $node = (Get-Command node -ErrorAction Stop).Source
  if ([int]((& $node --version) -replace '^v(\d+).*','$1') -lt 24) { throw 'Reclaim requires Node.js 24 or newer.' }
  if (!(Test-Path -LiteralPath (Join-Path $project 'dist/index.html'))) { throw 'Run npm ci and npm run build in the project folder first.' }
  $data = if ($env:RECLAIM_DATA_DIR) { $env:RECLAIM_DATA_DIR } else { Join-Path $project '.reclaim' }
  New-Item -ItemType Directory -Force -Path $data | Out-Null
  $process = Start-Process -FilePath $node -ArgumentList @('server/index.mjs') -WorkingDirectory $project -WindowStyle Hidden -RedirectStandardOutput (Join-Path $data 'server.log') -RedirectStandardError (Join-Path $data 'server-error.log') -PassThru
  $ready = $false
  for ($attempt=0; $attempt -lt 30; $attempt++) {
    Start-Sleep -Milliseconds 200
    try { $response = Invoke-RestMethod "$url/api/state" -TimeoutSec 1; if ($response.product -eq 'reclaim') { $ready=$true; break } } catch {}
    if ($process.HasExited) { throw (Get-StartupFailureDiagnostic -nodeExe $node -dataPath $data) }
  }
  if (!$ready) { throw (Get-StartupFailureDiagnostic -nodeExe $node -dataPath $data) }
  Write-Host "Reclaim started (PID $($process.Id))."
}
if (!$NoBrowser) { Start-Process $url }
Write-Host "Reclaim is ready at $url"
