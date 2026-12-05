param([string]$Config = (Join-Path $PSScriptRoot 'state\config.json'))
$ErrorActionPreference = 'Stop'
trap {
    Add-Content -LiteralPath (Join-Path (Split-Path -Parent $Config) 'startup.log') -Value ((Get-Date -Format o) + ' ' + $_.Exception.Message)
    exit 1
}
$settings = Get-Content -LiteralPath $Config -Raw | ConvertFrom-Json
$root = $PSScriptRoot
$logDir = Split-Path -Parent $Config
$mutex = New-Object System.Threading.Mutex($false, 'Local\AntigravityLocalReviewStart')
try { $acquired = $mutex.WaitOne(60000) } catch [System.Threading.AbandonedMutexException] { $acquired = $true }
if (-not $acquired) { $mutex.Dispose(); throw 'Timed out waiting for the local service startup lock.' }
function Test-Port([int]$Port) {
    $tcp = New-Object Net.Sockets.TcpClient
    try { return $tcp.ConnectAsync('127.0.0.1', $Port).Wait(500) -and $tcp.Connected } catch { return $false } finally { $tcp.Dispose() }
}
function Get-ReviewHealth {
    try { return Invoke-RestMethod -Uri ('http://127.0.0.1:' + $settings.port + '/_local-review/status') -TimeoutSec 1 } catch { return $null }
}
try {
    if ($settings.armorRoot -and (Test-Path -LiteralPath (Join-Path $settings.armorRoot 'src\cli.mjs'))) {
        $armorUp = Test-Port $settings.armorPort
        if (-not $armorUp) {
            $env:AARMOR_CONFIG = $settings.armorConfig
            Start-Process -FilePath $settings.node -ArgumentList @('"' + (Join-Path $settings.armorRoot 'src\cli.mjs') + '"', 'divert', 'run', ('--port=' + $settings.armorPort)) -WorkingDirectory $settings.armorRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logDir 'armor.stdout.log') -RedirectStandardError (Join-Path $logDir 'armor.stderr.log') | Out-Null
        }
        for ($i = 0; $i -lt 60 -and -not (Test-Port $settings.armorPort); $i++) { Start-Sleep -Milliseconds 250 }
        if (-not (Test-Port $settings.armorPort)) { throw 'Armor backend did not start; inspect armor.stderr.log.' }
    }
    $health = Get-ReviewHealth
    if ($health.service -eq 'antigravity-local-review') { exit 0 }
    if (Test-Port $settings.port) { throw ('Local review port ' + $settings.port + ' is occupied by a different service.') }
    Start-Process -FilePath $settings.node -ArgumentList @('"' + (Join-Path $root 'server.mjs') + '"', '--config', ('"' + $Config + '"')) -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logDir 'review.stdout.log') -RedirectStandardError (Join-Path $logDir 'review.stderr.log') | Out-Null
    for ($i = 0; $i -lt 60; $i++) {
        Start-Sleep -Milliseconds 250
        $health = Get-ReviewHealth
        if ($health.service -eq 'antigravity-local-review') { exit 0 }
    }
    throw 'Local review service did not start; inspect review.stderr.log.'
} finally { $mutex.ReleaseMutex(); $mutex.Dispose() }
