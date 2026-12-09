param([ValidateSet('Primary','Secondary')][string]$Profile = 'Primary')
$ErrorActionPreference = 'Stop'
$proxyArguments = @(& (Join-Path $PSScriptRoot 'start-proxy.ps1'))
& (Join-Path $PSScriptRoot 'start.ps1')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$settings = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'state\config.json') -Raw | ConvertFrom-Json
$env:APURGE_URL = 'http://127.0.0.1:' + $settings.port
if ($Profile -eq 'Secondary') {
    & (Join-Path $env:USERPROFILE '.gemini\dual-launch\launch-antigravity2.ps1')
} else {
    Start-Process -FilePath (Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe') -ArgumentList (@('--remote-debugging-port=9223') + $proxyArguments) -WindowStyle Normal
}
