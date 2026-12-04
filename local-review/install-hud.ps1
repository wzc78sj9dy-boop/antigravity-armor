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
$arguments = '"' + $entry + '" "--config=' + $Config + '" --ports=' + ($CdpPorts -join ',')
$action = New-ScheduledTaskAction -Execute $node -Argument $arguments -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description 'Mounts the draggable Armor gear in both Antigravity profiles after logon and page refreshes.' -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
