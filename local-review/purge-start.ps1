param([string]$Config = (Join-Path $PSScriptRoot 'state\config.json'))
$ErrorActionPreference = 'Stop'
$settings = Get-Content -LiteralPath $Config -Raw | ConvertFrom-Json
function Get-LocalHealth {
    try { return Invoke-RestMethod -Uri ('http://127.0.0.1:' + $settings.port + '/_local-review/status') -TimeoutSec 1 } catch { return $null }
}
$health = Get-LocalHealth
if ($health.plugin -eq 'purge') { exit 0 }
Start-ScheduledTask -TaskName 'AntigravityPurge'
for ($attempt = 0; $attempt -lt 60; $attempt++) {
    Start-Sleep -Milliseconds 250
    $health = Get-LocalHealth
    if ($health.plugin -eq 'purge') { exit 0 }
}
throw 'Purge did not become ready; inspect state\purge-runtime.stderr.log.'
