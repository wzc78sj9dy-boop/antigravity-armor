function Register-ArmorHiddenTask {
    param(
        [Parameter(Mandatory = $true)][string]$TaskName,
        [Parameter(Mandatory = $true)][ValidateSet('supervisor', 'hud', 'purge-runtime', 'armor-runtime', 'server')][string]$Service,
        [Parameter(Mandatory = $true)][string]$Config,
        [Parameter(Mandatory = $true)][string]$Node,
        [string]$CdpPorts = '9222,9223',
        [string]$Description
    )
    $runner = Join-Path $PSScriptRoot 'run-hidden.vbs'
    $arguments = '//B //NoLogo "' + $runner + '" -Service ' + $Service + ' -Config "' + $Config + '" -Node "' + $Node + '" -CdpPorts "' + $CdpPorts + '"'
    $action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\wscript.exe') -Argument $arguments -WorkingDirectory $PSScriptRoot
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name)
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Description $Description -Force | Out-Null
}
