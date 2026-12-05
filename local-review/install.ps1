param(
    [int]$Port = 50100,
    [string]$Upstream = 'https://daily-cloudcode-pa.sandbox.googleapis.com',
    [string]$ArmorRoot = '',
    [string]$ArmorConfig = '',
    [int]$ArmorPort = 50102,
    [string]$StateDir = (Join-Path $PSScriptRoot 'state')
)
$ErrorActionPreference = 'Stop'
$state = $StateDir
New-Item -ItemType Directory -Path $state -Force | Out-Null
$node = 'F:\demo\DevelopmentEnvironment\runtimes\Node\node.exe'
if (-not (Test-Path -LiteralPath $node)) { $node = (Get-Command node.exe -ErrorAction Stop).Source }
$config = [ordered]@{ port = $Port; upstream = $Upstream; node = $node; logFile = (Join-Path $state 'review.jsonl') }
if ($ArmorRoot) {
    $config.backend = 'http://127.0.0.1:' + $ArmorPort
    $config.armorRoot = $ArmorRoot
    $config.armorConfig = $ArmorConfig
    $config.armorPort = $ArmorPort
}
$path = Join-Path $state 'config.json'
[IO.File]::WriteAllText($path, ($config | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))
$start = Join-Path $PSScriptRoot 'start.ps1'
. (Join-Path $PSScriptRoot 'register-hidden-task.ps1')
Register-ArmorHiddenTask -TaskName 'AntigravityLocalReview' -Service supervisor -Config $path -Node $node -Description 'Starts local services without a console at logon.'
Start-ScheduledTask -TaskName 'AntigravityLocalReview'
& $start -Config $path
if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
