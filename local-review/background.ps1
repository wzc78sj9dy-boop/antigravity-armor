param(
    [Parameter(Mandatory = $true)][ValidateSet('supervisor', 'hud', 'purge-runtime', 'armor-runtime', 'server')][string]$Service,
    [Parameter(Mandatory = $true)][string]$Config,
    [Parameter(Mandatory = $true)][string]$Node,
    [string]$CdpPorts = '9222,9223'
)
$ErrorActionPreference = 'Stop'
$logDir = Split-Path -Parent $Config
try {
    if (-not (Test-Path -LiteralPath $Config -PathType Leaf)) { throw "Missing configuration: $Config" }
    $settings = Get-Content -LiteralPath $Config -Raw | ConvertFrom-Json
    if ($settings.profileHome) {
        $env:USERPROFILE = $settings.profileHome
        $env:HOME = $settings.profileHome
    }
    if ($settings.plugin -eq 'armor') {
        Remove-Item Env:\APURGE_* -ErrorAction SilentlyContinue
        $env:AARMOR_CONFIG = $settings.armorConfig
    } else {
        if ($settings.hostRoot) { $env:APURGE_HOST_ROOT = $settings.hostRoot }
        if ($settings.hostExecutable) { $env:APURGE_HOST_EXE = $settings.hostExecutable }
        if ($settings.stateDir) { $env:APURGE_STATE_DIR = $settings.stateDir }
    }
    $entry = Join-Path $PSScriptRoot ($Service + '.mjs')
    $arguments = @(('"' + $entry + '"'))
    if ($Service -eq 'hud') {
        $arguments += @(('"--config=' + $Config + '"'), ('--ports=' + $CdpPorts))
    } else {
        $arguments += @('--config', ('"' + $Config + '"'))
    }
    $child = Start-Process -FilePath $Node -ArgumentList $arguments -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logDir ($Service + '.stdout.log')) -RedirectStandardError (Join-Path $logDir ($Service + '.stderr.log')) -PassThru
    $null = $child.Handle
    $child.WaitForExit()
    exit $child.ExitCode
} catch {
    Add-Content -LiteralPath (Join-Path $logDir 'startup.log') -Value ((Get-Date -Format o) + ' ' + $Service + ': ' + $_.Exception.Message)
    exit 1
}
