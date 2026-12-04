$ErrorActionPreference = 'Stop'
Unregister-ScheduledTask -TaskName 'AntigravityLocalReview' -Confirm:$false -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName 'AntigravityArmorHUD' -Confirm:$false -ErrorAction SilentlyContinue
$entry = $PSScriptRoot
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($entry) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Write-Output 'Local review startup removed; source and configuration files retained.'
