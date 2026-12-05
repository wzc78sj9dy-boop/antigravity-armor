param(
    [string]$Config = (Join-Path $PSScriptRoot 'state\armor.config.json'),
    [int[]]$CdpPorts = @(9222, 9223),
    [switch]$Remove
)
$ErrorActionPreference = 'Stop'
$taskName = 'AntigravityArmorHUD'
$entry = Join-Path $PSScriptRoot 'hud.mjs'
if ($Remove) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($entry) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
    exit 0
}
$node = 'F:\demo\DevelopmentEnvironment\runtimes\Node\node.exe'
if (-not (Test-Path -LiteralPath $node)) { $node = (Get-Command node.exe -ErrorAction Stop).Source }
if (-not (Test-Path -LiteralPath $Config)) { throw ('Missing Armor configuration: ' + $Config) }
. (Join-Path $PSScriptRoot 'register-hidden-task.ps1')
Register-ArmorHiddenTask -TaskName $taskName -Service hud -Config $Config -Node $node -CdpPorts ($CdpPorts -join ',') -Description 'Mounts the draggable gear without a console at logon.'
Start-ScheduledTask -TaskName $taskName
