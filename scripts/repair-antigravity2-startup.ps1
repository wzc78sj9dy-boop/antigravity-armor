param(
    [string]$LauncherRoot = (Join-Path $env:USERPROFILE '.gemini\dual-launch'),
    [switch]$Apply
)

$ErrorActionPreference = 'Stop'
$launcherPath = Join-Path $LauncherRoot 'launch-antigravity2.ps1'
$asarPath = Join-Path $LauncherRoot 'app-antigravity2\resources\app.asar'
$utf8 = New-Object Text.UTF8Encoding($false, $true)
$latin1 = [Text.Encoding]::GetEncoding(28591)
$launcherBytes = [IO.File]::ReadAllBytes($launcherPath)
$launcherText = $utf8.GetString($launcherBytes)
$asarBytes = [IO.File]::ReadAllBytes($asarPath)
$asarText = $latin1.GetString($asarBytes)
$officialEndpoint = 'https://daily-cloudcode-pa.googleapis.com'
$localBase = 'http://127.0.0.1:50100'
$localEndpoint = $localBase + '/a' + ('p' * ($officialEndpoint.Length - $localBase.Length - 2))

# Remove the failed sidecar dependency without changing profile or login setup.
$dependency = '(?m)^\$reviewStart = [^\r\n]*\r?\n& powershell\.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File \$reviewStart\r?\nif \(\$LASTEXITCODE -ne 0\) \{ throw ''Local review startup failed'' \}\r?\n'
$fixedLauncher = [regex]::Replace($launcherText, $dependency, '')

# Normalize every future mirror refresh as well as the currently installed copy.
$marker = '# Restore the official endpoint when refreshing the secondary profile.'
if (-not $fixedLauncher.Contains($marker)) {
    $anchor = '  $text = $enc.GetString($bytes)'
    if (-not $fixedLauncher.Contains($anchor)) { throw 'Launcher mirror refresh anchor was not found.' }
    $newline = if ($fixedLauncher.Contains("`r`n")) { "`r`n" } else { "`n" }
    $normalization = @(
        $anchor,
        ('  ' + $marker),
        ('  $text = $text.Replace(''' + $localEndpoint + ''', ''' + $officialEndpoint + ''')'),
        '  $bytes = $enc.GetBytes($text)'
    ) -join $newline
    $fixedLauncher = $fixedLauncher.Replace($anchor, $normalization)
}
if ($fixedLauncher.Contains('$reviewStart')) { throw 'An unrecognized local review dependency remains in the launcher.' }
$fixedAsar = $asarText.Replace($localEndpoint, $officialEndpoint)
if (-not $fixedAsar.Contains($officialEndpoint)) { throw 'The expected application service endpoint was not found.' }

$tokens = $null
$parseErrors = $null
[Management.Automation.Language.Parser]::ParseInput($fixedLauncher, [ref]$tokens, [ref]$parseErrors) | Out-Null
if ($parseErrors.Count) { throw ($parseErrors.Message -join '; ') }
$fixedLauncherBytes = $utf8.GetBytes($fixedLauncher)
$fixedAsarBytes = $latin1.GetBytes($fixedAsar)
if ($fixedAsarBytes.Length -ne $asarBytes.Length) { throw 'Application archive length changed.' }
$launcherChanged = $fixedLauncher -cne $launcherText
$asarChanged = $fixedAsar -cne $asarText

if ($Apply) {
    if ($asarChanged) { [IO.File]::WriteAllBytes($asarPath, $fixedAsarBytes) }
    if ($launcherChanged) { [IO.File]::WriteAllBytes($launcherPath, $fixedLauncherBytes) }
}
[pscustomobject]@{
    applied = [bool]$Apply
    launcher = $launcherPath
    archive = $asarPath
    launcherChanged = $launcherChanged
    archiveChanged = $asarChanged
    archiveSizePreserved = $fixedAsarBytes.Length -eq $asarBytes.Length
    officialEndpoint = $officialEndpoint
} | ConvertTo-Json -Compress
