param(
    [string]$ProxyExecutable = 'F:\demo\DevelopmentEnvironment\apps\ClashVerge\clash-verge.exe',
    [int]$TimeoutSeconds = 20
)
$ErrorActionPreference = 'Stop'
$configPath = Join-Path $env:APPDATA 'io.github.clash-verge-rev.clash-verge-rev\config.yaml'
$configText = [IO.File]::ReadAllText($configPath)
$portMatch = [regex]::Match($configText, '(?m)^mixed-port:\s*(\d+)\s*$')
if (-not $portMatch.Success) { throw 'Proxy mixed-port is missing' }
$proxyPort = [int]$portMatch.Groups[1].Value
if ($proxyPort -lt 1 -or $proxyPort -gt 65535) { throw 'Invalid proxy port' }
if (-not (Test-Path -LiteralPath $ProxyExecutable -PathType Leaf)) { throw 'Proxy executable is missing' }
$limitTaskName = 'AntigravityNodeUploadLimit'
if (Get-ScheduledTask -TaskName $limitTaskName -ErrorAction SilentlyContinue) {
    Start-ScheduledTask -TaskName $limitTaskName
    $limitDeadline = (Get-Date).AddSeconds(10)
    do {
        Start-Sleep -Milliseconds 100
        $limitState = (Get-ScheduledTask -TaskName $limitTaskName).State
    } while ($limitState -in @('Running', 'Queued') -and (Get-Date) -lt $limitDeadline)
    if ($limitState -in @('Running', 'Queued') -or
        (Get-ScheduledTaskInfo -TaskName $limitTaskName).LastTaskResult -ne 0) {
        throw 'Node upload limit did not become ready'
    }
}
$proxyProcess = Get-Process -Name 'clash-verge' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $ProxyExecutable }
if (-not $proxyProcess) {
    Start-Process -FilePath $ProxyExecutable -WorkingDirectory (Split-Path -Parent $ProxyExecutable) -WindowStyle Hidden
}
$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
$ready = $false
do {
    $client = New-Object Net.Sockets.TcpClient
    try { $ready = $client.ConnectAsync('127.0.0.1', $proxyPort).Wait(500) -and $client.Connected } catch { $ready = $false } finally { $client.Dispose() }
    if (-not $ready) { Start-Sleep -Milliseconds 250 }
} while (-not $ready -and (Get-Date) -lt $deadline)
if (-not $ready) { throw "Proxy did not become ready on port $proxyPort" }
$proxyUrl = 'http://127.0.0.1:' + $proxyPort
$env:HTTP_PROXY = $proxyUrl
$env:HTTPS_PROXY = $proxyUrl
$env:ALL_PROXY = $proxyUrl
$env:NO_PROXY = 'localhost,127.0.0.1,::1'
'--proxy-server=' + $proxyUrl
'--proxy-bypass-list=localhost;127.0.0.1;[::1]'
