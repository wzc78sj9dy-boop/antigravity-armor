param([string]$Config = (Join-Path $PSScriptRoot 'state\config.json'))
$ErrorActionPreference = 'Stop'
$settings = Get-Content -LiteralPath $Config -Raw | ConvertFrom-Json
$plugin = if ($settings.plugin -eq 'armor') { 'armor' } else { 'purge' }
$taskName = if ($plugin -eq 'armor') { 'AntigravityArmor' } else { 'AntigravityPurge' }
function Get-LocalHealth {
    try { return Invoke-RestMethod -Uri ('http://127.0.0.1:' + $settings.port + '/_local-review/status') -TimeoutSec 1 } catch { return $null }
}
function Test-Port([int]$Port) {
    $client = New-Object Net.Sockets.TcpClient
    try { return $client.ConnectAsync('127.0.0.1', $Port).Wait(500) -and $client.Connected } catch { return $false } finally { $client.Dispose() }
}
function Test-LocalReady {
    $health = Get-LocalHealth
    return $health.service -eq 'antigravity-local-review' -and $health.plugin -eq $plugin -and (Test-Port $settings.backendPort) -and (Test-Port $settings.hudPort)
}
if (Test-LocalReady) { exit 0 }
Start-ScheduledTask -TaskName $taskName
Start-ScheduledTask -TaskName 'AntigravityLocalReview'
for ($attempt = 0; $attempt -lt 60; $attempt++) {
    Start-Sleep -Milliseconds 250
    if (Test-LocalReady) { exit 0 }
}
throw ($taskName + ' did not become ready; inspect state\' + $plugin + '-runtime.stderr.log.')
