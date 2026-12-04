param([ValidateSet('Primary','Secondary')][string]$Profile = 'Primary')
$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'start.ps1')
if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if ($Profile -eq 'Secondary') {
    & (Join-Path $env:USERPROFILE '.gemini\dual-launch\launch-antigravity2.ps1')
} else {
    Start-Process -FilePath (Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe') -ArgumentList '--remote-debugging-port=9223' -WindowStyle Normal
}
