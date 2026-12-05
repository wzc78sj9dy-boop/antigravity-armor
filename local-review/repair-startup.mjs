import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const json = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
const ps = value => "'" + value.replace(/'/g, "''") + "'"

export function planStartupRepair({ configPath, primaryAsar, secondaryAsar, launcherPath, port = 50103 }) {
  if (!Number.isInteger(port) || port < 10000 || port > 65535) throw new Error('Use a five-digit local port.')
  const config = json(configPath)
  const armor = json(config.armorConfig)
  const endpoint = armor.ide.endpointFind
  const base = 'http://127.0.0.1:' + port
  const padded = base + '/a' + 'p'.repeat(endpoint.length - base.length - 2)
  const oldBase = armor.ide.endpointBase
  const oldPadded = oldBase + '/a' + 'p'.repeat(endpoint.length - oldBase.length - 2)
  const files = []
  const add = (path, after) => {
    const before = readFileSync(path)
    if (!before.equals(after)) files.push({ path, before, after, beforeSha: sha(before), afterSha: sha(after) })
  }
  for (const path of [primaryAsar, secondaryAsar]) {
    const before = readFileSync(path)
    let text = before.toString('latin1')
    if (![endpoint, oldPadded, padded].some(anchor => text.includes(anchor))) throw new Error('Endpoint anchor missing: ' + path)
    text = text.replaceAll(oldPadded, padded).replaceAll(endpoint, padded)
    const after = Buffer.from(text, 'latin1')
    if (after.length !== before.length) throw new Error('Archive size changed: ' + path)
    add(path, after)
  }
  config.port = port
  armor.ide.endpointBase = base
  add(configPath, Buffer.from(JSON.stringify(config, null, 2) + '\n'))
  add(config.armorConfig, Buffer.from(JSON.stringify(armor, null, 2) + '\n'))

  let launcher = readFileSync(launcherPath, 'utf8').replace(/^\uFEFF/, '')
  const newline = launcher.includes('\r\n') ? '\r\n' : '\n'
  launcher = launcher.replace(/  # Restore the official endpoint when refreshing the secondary profile\.\r?\n  \$text = \$text\.Replace\([^\r\n]+\)\r?\n  \$bytes = \$enc\.GetBytes\(\$text\)\r?\n/, '')
  const marker = '# Use the configured local endpoint when refreshing the secondary profile.'
  if (!launcher.includes(marker)) {
    const anchor = '  $text = $enc.GetString($bytes)'
    if (!launcher.includes(anchor)) throw new Error('Launcher mirror anchor missing.')
    const block = [anchor, '  ' + marker,
      '  $endpointSettings = Get-Content -LiteralPath ' + ps(config.armorConfig) + ' -Raw | ConvertFrom-Json',
      '  $endpointFind = [string]$endpointSettings.ide.endpointFind',
      '  $endpointBase = [string]$endpointSettings.ide.endpointBase',
      '  $endpointLocal = $endpointBase + "/a" + ("p" * ($endpointFind.Length - $endpointBase.Length - 2))',
      '  $text = [regex]::Replace($text, \'http://127\\.0\\.0\\.1:[0-9]{5}/ap+\', $endpointLocal)',
      '  $text = $text.Replace($endpointFind, $endpointLocal)',
      '  $bytes = $enc.GetBytes($text)'].join(newline)
    launcher = launcher.replace(anchor, block)
  }
  if (!launcher.includes('$syncLanguageServer =')) {
    const stampLine = launcher.match(/^\$savedStamp = [^\r\n]+/m)?.[0]
    const binaryStart = "  # Isolate the backend's fixed credential keys without changing its desktop identity."
    const binaryEnd = '  Set-Content -Path $stampFile -Value $currentStamp -NoNewline'
    if (!stampLine || !launcher.includes(binaryStart) || !launcher.includes(binaryEnd)) throw new Error('Launcher backend sync anchors missing.')
    const syncCheck = [stampLine,
      '$serverStamp = "-$($srcServerInfo.Length)-$($srcServerInfo.LastWriteTimeUtc.Ticks)-$ProfileName"',
      '$syncLanguageServer = -not (Test-Path (Join-Path $mirrorRes "bin\\language_server.exe")) -or -not $savedStamp.EndsWith($serverStamp)'].join(newline)
    launcher = launcher.replace(stampLine, syncCheck)
    const start = launcher.indexOf(binaryStart)
    const end = launcher.indexOf(binaryEnd, start)
    const body = launcher.slice(start, end).split(/\r?\n/).map(line => line ? '  ' + line : line).join(newline)
    launcher = launcher.slice(0, start) + '  if ($syncLanguageServer) {' + newline + body + '  }' + newline + launcher.slice(end)
  }
  if (!launcher.includes('$reviewStart =')) {
    const anchor = '$launchArgs ='
    if (!launcher.includes(anchor)) throw new Error('Launcher startup anchor missing.')
    const block = [
      '$reviewStart = ' + ps(join(config.armorRoot, 'local-review/start.ps1')),
      '& powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File $reviewStart',
      "if ($LASTEXITCODE -ne 0) { throw 'Local service startup failed' }", ''].join(newline)
    launcher = launcher.replace(anchor, block + anchor)
  }
  add(launcherPath, Buffer.from(launcher))
  return { port, files }
}

export function applyStartupRepair(plan, stateDir) {
  for (const file of plan.files) {
    if (sha(readFileSync(file.path)) !== file.beforeSha) throw new Error('Changed since preparation: ' + file.path)
  }
  mkdirSync(stateDir, { recursive: true })
  const manifest = plan.files.map((file, index) => {
    const backup = join(stateDir, index + '.before')
    if (existsSync(backup)) throw new Error('Existing rollback files: ' + stateDir)
    writeFileSync(backup, file.before)
    return { path: file.path, backup, beforeSha: file.beforeSha, afterSha: file.afterSha }
  })
  writeFileSync(join(stateDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  for (const file of plan.files) writeFileSync(file.path, file.after)
  return manifest
}

export function rollbackStartupRepair(stateDir) {
  const manifest = json(join(stateDir, 'manifest.json'))
  for (const file of manifest) {
    if (sha(readFileSync(file.path)) !== file.afterSha) throw new Error('Changed since repair: ' + file.path)
    if (sha(readFileSync(file.backup)) !== file.beforeSha) throw new Error('Rollback file changed: ' + file.backup)
  }
  for (const file of manifest) writeFileSync(file.path, readFileSync(file.backup))
  return manifest.length
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = name => process.argv.find(value => value.startsWith('--' + name + '='))?.slice(name.length + 3)
  if (arg('rollback')) {
    console.log(JSON.stringify({ restored: rollbackStartupRepair(resolve(arg('rollback'))) }))
  } else {
  const root = dirname(fileURLToPath(import.meta.url))
  const configPath = resolve(arg('config') || join(root, 'state/config.json'))
  const config = json(configPath)
  const armor = json(config.armorConfig)
  const launcherRoot = join(process.env.USERPROFILE, '.gemini/dual-launch')
  const plan = planStartupRepair({ configPath,
    primaryAsar: arg('primary') || join(armor.paths.antigravityRoot, 'resources/app.asar'),
    secondaryAsar: arg('secondary') || join(launcherRoot, 'app-antigravity2/resources/app.asar'),
    launcherPath: arg('launcher') || join(launcherRoot, 'launch-antigravity2.ps1'),
    port: Number(arg('port') || 50103) })
  const stateDir = resolve(arg('state') || join(dirname(configPath), 'startup-repair-' + Date.now()))
  if (process.argv.includes('--apply')) applyStartupRepair(plan, stateDir)
  console.log(JSON.stringify({ applied: process.argv.includes('--apply'), port: plan.port,
    files: plan.files.map(({ path, beforeSha, afterSha }) => ({ path, beforeSha, afterSha })),
    rollback: process.argv.includes('--apply') ? join(stateDir, 'manifest.json') : null }))
  }
}
