param(
    [Parameter(Mandatory = $true)][string]$Node,
    [Parameter(Mandatory = $true)][string]$Server,
    [Parameter(Mandatory = $true)][string]$Config
)
$ErrorActionPreference = 'Stop'
try {
    $state = Split-Path -Parent $Config
    $process = Start-Process -FilePath $Node -ArgumentList @(('"' + $Server + '"'), '--config', ('"' + $Config + '"')) -WindowStyle Hidden -Wait -PassThru -RedirectStandardOutput (Join-Path $state 'connection.stdout.log') -RedirectStandardError (Join-Path $state 'connection.stderr.log')
    # Keep the scheduled task alive and propagate failure so its restart policy applies.
    exit $process.ExitCode
} catch {
    Write-Error $_
    exit 1
}
