param([ValidateSet('Antigravity2')][string]$ProfileName = 'Antigravity2')
$ErrorActionPreference = 'Stop'
$launchLog = Join-Path $PSScriptRoot 'launch-antigravity2.log'
function Write-LaunchLog([string]$Message) {
    Add-Content -LiteralPath $launchLog -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $Message) -Encoding UTF8
}
try {
    $realHome = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
    $services = Join-Path $realHome '.gemini\local-services'
    $proxyArguments = @(& (Join-Path $services 'start-proxy.ps1'))
    $settings = Get-Content -LiteralPath (Join-Path $services 'state\config.json') -Raw | ConvertFrom-Json
    $mirrorExe = Join-Path $PSScriptRoot 'app-antigravity2\Antigravity2.exe'
    $userData = Join-Path $env:APPDATA 'Antigravity2'
    if (-not (Test-Path -LiteralPath $mirrorExe -PathType Leaf)) { throw "Missing profile 2 executable: $mirrorExe" }
    if (-not (Test-Path -LiteralPath $settings.profileHome -PathType Container)) { throw 'Missing isolated profile home' }
    & (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File (Join-Path $services 'start.ps1')
    if ($LASTEXITCODE -ne 0) { throw 'Local service startup failed' }
    $env:USERPROFILE = $settings.profileHome
    $env:HOME = $settings.profileHome
    if ($settings.plugin -eq 'armor') {
        Remove-Item Env:\APURGE_* -ErrorAction SilentlyContinue
        $env:AARMOR_CONFIG = $settings.armorConfig
    } else {
        $env:APURGE_URL = 'http://127.0.0.1:' + $settings.port
        $env:APURGE_HOST_ROOT = $settings.hostRoot
        $env:APURGE_HOST_EXE = $settings.hostExecutable
        $env:APURGE_STATE_DIR = $settings.stateDir
    }
    $launchArgs = @(('--user-data-dir="' + $userData + '"'), '--remote-debugging-port=9222') + $proxyArguments
    Start-Process -FilePath $mirrorExe -ArgumentList $launchArgs -WorkingDirectory $realHome -WindowStyle Normal
    $deadline = (Get-Date).AddSeconds(20)
    do {
        $window = Get-Process -Name $ProfileName -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $mirrorExe -and $_.MainWindowHandle -ne [IntPtr]::Zero -and $_.Responding } | Select-Object -First 1
        if ($window) {
            Write-LaunchLog ("Ready: PID " + $window.Id + '; profileHome=' + $settings.profileHome + '; cdp=9222')
            exit 0
        }
        Start-Sleep -Milliseconds 250
    } while ((Get-Date) -lt $deadline)
    throw 'Profile 2 has no responding window; inspect its logs'
} catch {
    Write-LaunchLog ('Failed: ' + $_.Exception.Message)
    exit 1
}
