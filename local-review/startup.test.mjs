import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { planStartupRepair, applyStartupRepair, rollbackStartupRepair } from './repair-startup.mjs'

const root = dirname(fileURLToPath(import.meta.url))
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
const close = server => new Promise(resolve => server.close(resolve))
const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
const start = config => new Promise((resolve, reject) => {
  const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'start.ps1'), '-Config', config], { windowsHide: true, stdio: 'ignore' })
  child.once('error', reject)
  child.once('exit', code => resolve(code))
})

test('startup repair preserves archive bytes and user settings, and is idempotent', () => {
  const temp = mkdtempSync(join(tmpdir(), "armor startup '"))
  try {
    const configPath = join(temp, 'config.json')
    const armorConfig = join(temp, 'armor.json')
    const primaryAsar = join(temp, 'primary.asar')
    const secondaryAsar = join(temp, 'secondary.asar')
    const launcherPath = join(temp, 'launcher.ps1')
    const endpoint = 'https://daily-cloudcode-pa.googleapis.com'
    const oldBase = 'http://127.0.0.1:50100'
    const old = oldBase + '/a' + 'p'.repeat(endpoint.length - oldBase.length - 2)
    writeJson(configPath, { port: 50100, armorConfig, armorRoot: temp, backend: 'http://127.0.0.1:50102' })
    writeJson(armorConfig, { ide: { endpointFind: endpoint, endpointBase: 'http://127.0.0.1:50100' }, untouched: { value: '中文', enabled: true } })
    writeFileSync(primaryAsar, Buffer.concat([Buffer.from([0, 255]), Buffer.from(old), Buffer.from([254, 1])]))
    writeFileSync(secondaryAsar, Buffer.from(endpoint))
    writeFileSync(launcherPath, '$savedStamp = "old"\r\n  $text = $enc.GetString($bytes)\r\n' +
      '  # Restore the official endpoint when refreshing the secondary profile.\r\n' +
      "  $text = $text.Replace('old', 'new')\r\n  $bytes = $enc.GetBytes($text)\r\n" +
      "  # Isolate the backend's fixed credential keys without changing its desktop identity.\r\n  Write-Output 'sync backend'\r\n" +
      '  Set-Content -Path $stampFile -Value $currentStamp -NoNewline\r\n$launchArgs = @()\r\n')
    const options = { configPath, primaryAsar, secondaryAsar, launcherPath }
    const plan = planStartupRepair(options)
    assert.equal(plan.files.length, 5)
    const archives = plan.files.filter(file => file.path.endsWith('.asar'))
    assert.ok(archives.every(file => file.before.length === file.after.length))
    assert.equal(archives[0].after[1], 255)
    applyStartupRepair(plan, join(temp, 'rollback'))
    assert.equal(JSON.parse(readFileSync(armorConfig)).untouched.value, '中文')
    assert.equal(planStartupRepair(options).files.length, 0)
    assert.ok(!readFileSync(launcherPath, 'utf8').includes('Restore the official endpoint'))
    assert.ok(readFileSync(launcherPath, 'utf8').includes("''"))
    assert.ok(readFileSync(launcherPath, 'utf8').includes('if ($syncLanguageServer) {'))
    assert.equal(rollbackStartupRepair(join(temp, 'rollback')), 5)
    assert.ok(plan.files.every(file => readFileSync(file.path).equals(file.before)))
  } finally { rmSync(temp, { recursive: true, force: true }) }
})

test('concurrent startup waits for one healthy service', { skip: process.platform !== 'win32' }, async () => {
  const temp = mkdtempSync(join(tmpdir(), 'armor startup '))
  const reservation = http.createServer()
  const port = await listen(reservation)
  await close(reservation)
  const config = join(temp, 'config.json')
  writeJson(config, { port, node: process.execPath, logFile: join(temp, 'events.jsonl') })
  let servicePid
  try {
    assert.deepEqual(await Promise.all([start(config), start(config)]), [0, 0])
    const health = await (await fetch('http://127.0.0.1:' + port + '/_local-review/status')).json()
    servicePid = health.pid
    assert.equal(health.service, 'antigravity-local-review')
    const events = readFileSync(join(temp, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    assert.equal(events.filter(event => event.event === 'listening').length, 1)
  } finally {
    if (servicePid) { process.kill(servicePid); await new Promise(resolve => setTimeout(resolve, 300)) }
    rmSync(temp, { recursive: true, force: true })
  }
})

test('occupied port reports its cause without launching a competing service', { skip: process.platform !== 'win32' }, async () => {
  const temp = mkdtempSync(join(tmpdir(), 'armor startup '))
  const occupied = http.createServer((req, res) => res.end('another service'))
  const port = await listen(occupied)
  const config = join(temp, 'config.json')
  writeJson(config, { port, node: process.execPath })
  try {
    assert.equal(await start(config), 1)
    assert.match(readFileSync(join(temp, 'startup.log'), 'utf8'), /occupied by a different service/)
  } finally {
    await close(occupied)
    rmSync(temp, { recursive: true, force: true })
  }
})

for (const mode of ['default', 'purge', 'armor']) test(`hidden launcher preserves exit codes and routes the ${mode} environment`, { skip: process.platform !== 'win32' }, async () => {
  const temp = mkdtempSync(join(tmpdir(), 'armor hidden '))
  try {
    const isolated = mode !== 'default'
    const service = mode === 'armor' ? 'armor-runtime' : 'supervisor'
    for (const name of ['run-hidden.vbs', 'background.ps1']) copyFileSync(join(root, name), join(temp, name))
    writeFileSync(join(temp, service + '.mjs'), 'console.log(JSON.stringify({args:process.argv.slice(2),home:process.env.HOME,profile:process.env.USERPROFILE,host:process.env.APURGE_HOST_ROOT,exe:process.env.APURGE_HOST_EXE,state:process.env.APURGE_STATE_DIR,armorConfig:process.env.AARMOR_CONFIG,purgeKeys:Object.keys(process.env).filter(key=>key.startsWith("APURGE_")),appData:process.env.APPDATA,localAppData:process.env.LOCALAPPDATA})); console.error("fixture stderr"); process.exitCode = 23;\n')
    const config = join(temp, 'config.json')
    const settings = isolated ? { plugin: mode, profileHome: join(temp, 'profile'), hostRoot: join(temp, 'host'), hostExecutable: 'Antigravity2.exe', stateDir: join(temp, 'state'), armorConfig: join(temp, 'armor.json') } : {}
    writeJson(config, settings)
    const code = await new Promise((resolve, reject) => {
      const child = spawn(join(process.env.SystemRoot, 'System32/wscript.exe'), ['//B', '//NoLogo', join(temp, 'run-hidden.vbs'), '-Service', service, '-Config', config, '-Node', process.execPath], { windowsHide: true, stdio: 'ignore', env: { ...process.env, APURGE_TEST: 'inherited' } })
      child.once('error', reject)
      child.once('exit', resolve)
    })
    assert.equal(code, 23)
    const output = JSON.parse(readFileSync(join(temp, service + '.stdout.log'), 'utf8'))
    assert.deepEqual(output.args, ['--config', config])
    assert.equal(output.profile, isolated ? settings.profileHome : process.env.USERPROFILE)
    assert.equal(output.home, isolated ? settings.profileHome : process.env.HOME)
    assert.equal(output.host, mode === 'armor' ? undefined : isolated ? settings.hostRoot : process.env.APURGE_HOST_ROOT)
    assert.equal(output.exe, mode === 'armor' ? undefined : isolated ? settings.hostExecutable : process.env.APURGE_HOST_EXE)
    assert.equal(output.state, mode === 'armor' ? undefined : isolated ? settings.stateDir : process.env.APURGE_STATE_DIR)
    if (mode === 'armor') {
      assert.equal(output.armorConfig, settings.armorConfig)
      assert.deepEqual(output.purgeKeys, [])
    } else assert.ok(output.purgeKeys.includes('APURGE_TEST'))
    assert.equal(output.appData, process.env.APPDATA)
    assert.equal(output.localAppData, process.env.LOCALAPPDATA)
    assert.match(readFileSync(join(temp, service + '.stderr.log'), 'utf8'), /fixture stderr/)
  } finally { rmSync(temp, { recursive: true, force: true }) }
})

for (const [profile, plugin] of [['Primary', 'purge'], ['Secondary', 'purge'], ['Secondary', 'armor']]) test(`${profile} launcher routes the ${plugin} environment only to Secondary`, { skip: process.platform !== 'win32' }, async () => {
  const temp = mkdtempSync(join(tmpdir(), 'profile launcher '))
  try {
    copyFileSync(join(root, 'launch.ps1'), join(temp, 'launch.ps1'))
    writeFileSync(join(temp, 'start-proxy.ps1'), "'--proxy-server=http://127.0.0.1:17897'\n'--proxy-bypass-list=localhost;127.0.0.1;[::1]'\n")
    mkdirSync(join(temp, 'state'))
    const armorConfig = join(temp, 'armor.json')
    writeJson(join(temp, 'state/config.json'), { port: 50103, plugin, armorConfig })
    writeFileSync(join(temp, 'start.ps1'), "Set-Content -LiteralPath $env:LAUNCH_MARKER -Value 'started'\n")
    const home = join(temp, 'profile')
    const secondary = join(home, '.gemini/dual-launch')
    mkdirSync(secondary, { recursive: true })
    writeFileSync(join(secondary, 'launch-antigravity2.ps1'), "@{profile='Secondary';url=$env:APURGE_URL;armorConfig=$env:AARMOR_CONFIG;purgeKeys=@(Get-ChildItem Env:\\APURGE_* | Select-Object -ExpandProperty Name)} | ConvertTo-Json | Set-Content -LiteralPath $env:LAUNCH_RESULT -Encoding UTF8\n")
    writeFileSync(join(temp, 'test-launch.ps1'), `function Start-Process { param($FilePath,$ArgumentList,$WindowStyle) @{profile='Primary';url=$env:APURGE_URL;exe=$FilePath;arguments=$ArgumentList;style=$WindowStyle} | ConvertTo-Json | Set-Content -LiteralPath $env:LAUNCH_RESULT -Encoding UTF8 }\n& (Join-Path $PSScriptRoot 'launch.ps1') -Profile ${profile}\n`)
    const result = join(temp, 'result.json'), marker = join(temp, 'service-started')
    const code = await new Promise((resolve, reject) => {
      const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(temp, 'test-launch.ps1')], {
        windowsHide: true, stdio: 'ignore',
        env: { ...process.env, USERPROFILE: home, APURGE_URL: 'http://previous-route', APURGE_TEST: 'inherited', LAUNCH_RESULT: result, LAUNCH_MARKER: marker },
      })
      child.once('error', reject)
      child.once('exit', resolve)
    })
    assert.equal(code, 0)
    const output = JSON.parse(readFileSync(result, 'utf8').replace(/^\uFEFF/, ''))
    assert.equal(output.profile, profile)
    assert.equal(existsSync(marker), profile === 'Secondary')
    if (profile === 'Primary') {
      assert.equal(output.url, null)
      assert.match(output.exe, /Programs\\antigravity\\Antigravity\.exe$/)
      assert.deepEqual(output.arguments, ['--remote-debugging-port=9223', '--proxy-server=http://127.0.0.1:17897', '--proxy-bypass-list=localhost;127.0.0.1;[::1]'])
      assert.equal(output.style, 'Normal')
    } else if (plugin === 'armor') {
      assert.equal(output.url, null)
      assert.equal(output.armorConfig, armorConfig)
      assert.deepEqual(output.purgeKeys, [])
    } else assert.equal(output.url, 'http://127.0.0.1:50103')
  } finally { rmSync(temp, { recursive: true, force: true }) }
})

for (const plugin of ['purge', 'armor']) test(`secondary ${plugin} launcher retains existing application and user data while isolating home`, { skip: process.platform !== 'win32' }, async () => {
  const temp = mkdtempSync(join(tmpdir(), 'isolated secondary '))
  try {
    const dual = join(temp, '.gemini/dual-launch')
    const services = join(temp, '.gemini/local-services')
    const app = join(dual, 'app-antigravity2/Antigravity2.exe')
    const home = join(temp, 'private-home')
    const output = join(temp, 'launch-result.json')
    const marker = join(temp, 'service-started')
    mkdirSync(join(services, 'state'), { recursive: true })
    mkdirSync(dirname(app), { recursive: true })
    mkdirSync(home)
    writeFileSync(app, 'existing-secondary-app')
    copyFileSync(join(root, 'launch-antigravity2.ps1'), join(dual, 'launch-antigravity2.ps1'))
    writeFileSync(join(services, 'start-proxy.ps1'), "'--proxy-server=http://127.0.0.1:17897'\n'--proxy-bypass-list=localhost;127.0.0.1;[::1]'\n")
    const armorConfig = join(home, 'armor.json')
    writeJson(join(services, 'state/config.json'), { plugin, armorConfig, profileHome: home, hostRoot: dirname(app), hostExecutable: 'Antigravity2.exe', stateDir: join(home, 'state'), port: 50103 })
    writeFileSync(join(services, 'start.ps1'), "Set-Content -LiteralPath $env:LAUNCH_MARKER -Value 'started'\nexit 0\n")
    writeFileSync(join(temp, 'test-secondary.ps1'), `function Start-Process { param($FilePath,$ArgumentList,$WorkingDirectory,$WindowStyle) @{exe=$FilePath;arguments=$ArgumentList;cwd=$WorkingDirectory;style=$WindowStyle;home=$env:HOME;profile=$env:USERPROFILE;appData=$env:APPDATA;localAppData=$env:LOCALAPPDATA;url=$env:APURGE_URL;hostRoot=$env:APURGE_HOST_ROOT;armorConfig=$env:AARMOR_CONFIG;purgeKeys=@(Get-ChildItem Env:\\APURGE_* | Select-Object -ExpandProperty Name)} | ConvertTo-Json | Set-Content -LiteralPath $env:LAUNCH_RESULT -Encoding UTF8 }\nfunction Get-Process { param($Name,$ErrorAction) [pscustomobject]@{Path=$env:SECONDARY_EXE;MainWindowHandle=[IntPtr]1;Responding=$true;Id=42} }\n& (Join-Path $PSScriptRoot '.gemini/dual-launch/launch-antigravity2.ps1')\n`)
    const code = await new Promise((resolve, reject) => {
      const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(temp, 'test-secondary.ps1')], { windowsHide: true, stdio: 'ignore', env: { ...process.env, APURGE_TEST: 'inherited', APURGE_URL: 'http://previous-route', LAUNCH_MARKER: marker, LAUNCH_RESULT: output, SECONDARY_EXE: app } })
      child.once('error', reject)
      child.once('exit', resolve)
    })
    assert.equal(code, 0)
    const actual = JSON.parse(readFileSync(output, 'utf8').replace(/^\uFEFF/, ''))
    assert.equal(actual.exe, app)
    assert.equal(actual.home, home)
    assert.equal(actual.profile, home)
    assert.equal(actual.cwd, temp)
    assert.equal(actual.appData, process.env.APPDATA)
    assert.equal(actual.localAppData, process.env.LOCALAPPDATA)
    if (plugin === 'armor') {
      assert.equal(actual.url, null)
      assert.equal(actual.hostRoot, null)
      assert.equal(actual.armorConfig, armorConfig)
      assert.deepEqual(actual.purgeKeys, [])
    } else {
      assert.equal(actual.url, 'http://127.0.0.1:50103')
      assert.equal(actual.hostRoot, dirname(app))
    }
    assert.deepEqual(actual.arguments, ['--user-data-dir="' + join(process.env.APPDATA, 'Antigravity2') + '"', '--remote-debugging-port=9222', '--proxy-server=http://127.0.0.1:17897', '--proxy-bypass-list=localhost;127.0.0.1;[::1]'])
    assert.ok(existsSync(marker))
    assert.equal(readFileSync(app, 'utf8'), 'existing-secondary-app')
  } finally { rmSync(temp, { recursive: true, force: true }) }
})
