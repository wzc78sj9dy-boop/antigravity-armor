param(
    [string]$Config = (Join-Path $PSScriptRoot 'state\config.json'),
    [string]$TaskName = 'AntigravityLocalReview'
)
$ErrorActionPreference = 'Stop'
$settings = Get-Content -LiteralPath $Config -Raw | ConvertFrom-Json
function Test-ConnectionRelay {
    try {
        $health = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $settings.port + '/_local-review/status') -TimeoutSec 1
        return $health.service -eq 'antigravity-connection-relay' -and $health.mode -eq 'transparent'
    } catch { return $false }
}
if (Test-ConnectionRelay) { exit 0 }
Start-ScheduledTask -TaskName $TaskName
for ($attempt = 0; $attempt -lt 60; $attempt++) {
    Start-Sleep -Milliseconds 250
    if (Test-ConnectionRelay) { exit 0 }
}
throw 'The connection relay did not become ready; inspect state\connection.stderr.log.'
