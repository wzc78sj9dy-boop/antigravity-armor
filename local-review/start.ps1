param([string]$Config = "$env:LOCALAPPDATA\AntigravityLocalReview\config.json")
$ErrorActionPreference = 'Stop'
trap {
    Add-Content -LiteralPath (Join-Path (Split-Path -Parent $Config) 'startup.log') -Value ((Get-Date -Format o) + ' ' + $_.Exception.Message)
    exit 1
}
$settings = Get-Content -LiteralPath $Config -Raw | ConvertFrom-Json
$root = $PSScriptRoot
$logDir = Split-Path -Parent $Config
$mutex = New-Object System.Threading.Mutex($false, 'Local\AntigravityLocalReviewStart')
try { $acquired = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $acquired = $true }
if (-not $acquired) { $mutex.Dispose(); exit 0 }
try {
    if ($settings.armorRoot -and (Test-Path -LiteralPath (Join-Path $settings.armorRoot 'src\cli.mjs'))) {
        $tcp = New-Object Net.Sockets.TcpClient
        try { $armorUp = $tcp.ConnectAsync('127.0.0.1', $settings.armorPort).Wait(500) -and $tcp.Connected } catch { $armorUp = $false } finally { $tcp.Dispose() }
        if (-not $armorUp) {
            $env:AARMOR_CONFIG = $settings.armorConfig
            Start-Process -FilePath $settings.node -ArgumentList @('"' + (Join-Path $settings.armorRoot 'src\cli.mjs') + '"', 'divert', 'run', ('--port=' + $settings.armorPort)) -WorkingDirectory $settings.armorRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logDir 'armor.stdout.log') -RedirectStandardError (Join-Path $logDir 'armor.stderr.log') | Out-Null
        }
    }
    try { $health = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $settings.port + '/_local-review/status') -TimeoutSec 2 } catch { $health = $null }
    if ($health.service -eq 'antigravity-local-review') { exit 0 }
    Start-Process -FilePath $settings.node -ArgumentList @('"' + (Join-Path $root 'server.mjs') + '"', '--config', ('"' + $Config + '"')) -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logDir 'review.stdout.log') -RedirectStandardError (Join-Path $logDir 'review.stderr.log') | Out-Null
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 250
        try { $health = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $settings.port + '/_local-review/status') -TimeoutSec 1 } catch { continue }
        if ($health.service -eq 'antigravity-local-review') { exit 0 }
    }
    throw 'Local review service did not start; inspect review.stderr.log.'
} finally { $mutex.ReleaseMutex(); $mutex.Dispose() }
