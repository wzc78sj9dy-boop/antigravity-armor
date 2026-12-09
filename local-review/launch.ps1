param([ValidateSet('Primary','Secondary')][string]$Profile = 'Primary')
$ErrorActionPreference = 'Stop'
$proxyArguments = @(& (Join-Path $PSScriptRoot 'start-proxy.ps1'))
if ($Profile -eq 'Secondary') {
    & (Join-Path $PSScriptRoot 'start.ps1')
    if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    $settings = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'state\config.json') -Raw | ConvertFrom-Json
    if ($settings.plugin -eq 'armor') {
        Remove-Item Env:\APURGE_* -ErrorAction SilentlyContinue
        $env:AARMOR_CONFIG = $settings.armorConfig
    } else {
        $env:APURGE_URL = 'http://127.0.0.1:' + $settings.port
    }
    & (Join-Path $env:USERPROFILE '.gemini\dual-launch\launch-antigravity2.ps1')
} else {
    Remove-Item Env:\APURGE_URL -ErrorAction SilentlyContinue
    Start-Process -FilePath (Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe') -ArgumentList (@('--remote-debugging-port=9223') + $proxyArguments) -WindowStyle Normal
}
