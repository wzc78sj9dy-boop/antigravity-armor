[CmdletBinding(DefaultParameterSetName = 'Bits')]
param(
    [Parameter(Mandatory = $true)][ValidateRange(1, 65535)][int]$NodePort,
    [Parameter(Mandatory = $true, ParameterSetName = 'Bits')][ValidateRange(1, 80000000000)][UInt64]$BitsPerSecond,
    [Parameter(Mandatory = $true, ParameterSetName = 'Bytes')][ValidateRange(1, 10000000000)][UInt64]$BytesPerSecond,
    [Parameter(Mandatory = $true)][string]$PolicyName,
    [string]$ProxyProcess = 'verge-mihomo.exe'
)
$ErrorActionPreference = 'Stop'
$rate = if ($PSCmdlet.ParameterSetName -eq 'Bytes') { [UInt64]($BytesPerSecond * 8) } else { $BitsPerSecond }
$parameters = @{
    Name = $PolicyName
    PolicyStore = 'ActiveStore'
    AppPathNameMatchCondition = $ProxyProcess
    IPDstPortMatchCondition = $NodePort
    IPProtocolMatchCondition = 'TCP'
    NetworkProfile = 'All'
    ThrottleRateActionBitsPerSecond = $rate
}
$existing = Get-NetQosPolicy -Name $PolicyName -PolicyStore ActiveStore -ErrorAction SilentlyContinue
if ($existing) {
    Set-NetQosPolicy @parameters -Confirm:$false
} else {
    New-NetQosPolicy @parameters | Out-Null
}
$actual = Get-NetQosPolicy -Name $PolicyName -PolicyStore ActiveStore
if ($actual.AppPathNameMatchCondition -ne $ProxyProcess -or
    $actual.IPDstPortStartMatchCondition -ne $NodePort -or
    $actual.IPDstPortEndMatchCondition -ne $NodePort -or
    $actual.ThrottleRateAction -ne $parameters.ThrottleRateActionBitsPerSecond) {
    throw 'Node upload policy did not retain its requested filters or rate'
}
$stateDirectory = Join-Path $PSScriptRoot 'state'
if (Test-Path -LiteralPath $stateDirectory -PathType Container) {
    [pscustomobject]@{
        policy = $actual.Name
        process = $actual.AppPathNameMatchCondition
        destinationPort = $actual.IPDstPortStartMatchCondition
        bitsPerSecond = $actual.ThrottleRateAction
        bytesPerSecond = $rate / 8
        verifiedAt = (Get-Date).ToString('o')
    } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $stateDirectory 'node-upload-limit.json') -Encoding UTF8
}
