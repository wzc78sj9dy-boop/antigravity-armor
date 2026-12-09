[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][ValidateRange(1, 65535)][int]$NodePort,
    [ValidateRange(1, 80000000000)][UInt64]$BitsPerSecond = 20000000,
    [Parameter(Mandatory = $true)][string]$PolicyName,
    [string]$TaskName = 'AntigravityNodeUploadLimit'
)
$ErrorActionPreference = 'Stop'
$scriptPath = Join-Path $PSScriptRoot 'apply-node-upload-limit.ps1'
if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) { throw 'Node upload limit script is missing' }
if ($PolicyName.Contains('"')) { throw 'Policy name cannot contain quotes' }
$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $scriptPath + '" -NodePort ' + $NodePort + ' -BitsPerSecond ' + $BitsPerSecond + ' -PolicyName "' + $PolicyName + '"'
$action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -Argument $arguments -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
$scheduler = New-Object -ComObject 'Schedule.Service'
$scheduler.Connect()
$registered = $scheduler.GetFolder('\').GetTask($TaskName)
$security = $registered.GetSecurityDescriptor(4)
$clientSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$clientAccess = '(A;;GRGX;;;' + $clientSid + ')'
if (-not $security.Contains($clientAccess)) { $registered.SetSecurityDescriptor($security + $clientAccess, 0) }
Start-ScheduledTask -TaskName $TaskName
