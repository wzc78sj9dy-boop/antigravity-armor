import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, copyFileSync, rmSync } from 'node:fs'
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

test('hidden launcher redirects output and returns the child exit code', { skip: process.platform !== 'win32' }, async () => {
  const temp = mkdtempSync(join(tmpdir(), 'armor hidden '))
  try {
    for (const name of ['run-hidden.vbs', 'background.ps1']) copyFileSync(join(root, name), join(temp, name))
    writeFileSync(join(temp, 'supervisor.mjs'), 'console.log(JSON.stringify(process.argv.slice(2))); console.error("fixture stderr"); process.exitCode = 23;\n')
    const config = join(temp, 'config.json')
    writeJson(config, {})
    const code = await new Promise((resolve, reject) => {
      const child = spawn(join(process.env.SystemRoot, 'System32/wscript.exe'), ['//B', '//NoLogo', join(temp, 'run-hidden.vbs'), '-Service', 'supervisor', '-Config', config, '-Node', process.execPath], { windowsHide: true, stdio: 'ignore' })
      child.once('error', reject)
      child.once('exit', resolve)
    })
    assert.equal(code, 23)
    assert.deepEqual(JSON.parse(readFileSync(join(temp, 'supervisor.stdout.log'), 'utf8')), ['--config', config])
    assert.match(readFileSync(join(temp, 'supervisor.stderr.log'), 'utf8'), /fixture stderr/)
  } finally { rmSync(temp, { recursive: true, force: true }) }
})
