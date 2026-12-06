import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')

for (const plugin of ['armor', 'purge']) test(`${plugin} startup matches plugin health and retains the local review task`, { skip: process.platform !== 'win32' }, async () => {
  const folder = mkdtempSync(join(tmpdir(), 'runtime-start-'))
  const backend = http.createServer((req, res) => res.end())
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve))
  try {
    const config = join(folder, 'config.json')
    const task = plugin === 'armor' ? 'AntigravityArmor' : 'AntigravityPurge'
    writeFileSync(config, JSON.stringify({ plugin, port: 50103, backendPort: backend.address().port, hudPort: backend.address().port }))
    const wrapper = join(folder, 'test-start.ps1')
    writeFileSync(wrapper, `$global:fixtureHealthPlugin = $env:INITIAL_PLUGIN
      function Invoke-RestMethod { param($Uri, $TimeoutSec) return @{service='antigravity-local-review';plugin=$global:fixtureHealthPlugin} }
      function Start-ScheduledTask { param($TaskName) Add-Content -LiteralPath $env:TASK_LOG -Value $TaskName; if ($TaskName -eq 'AntigravityLocalReview') { $global:fixtureHealthPlugin = '${plugin}' } }
      & $env:RUNTIME_START -Config $env:RUNTIME_CONFIG
    `)
    for (const initial of [plugin === 'armor' ? 'purge' : 'armor', plugin]) {
      const taskLog = join(folder, initial + '.tasks')
      const code = await new Promise((resolve, reject) => {
        const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', wrapper], { windowsHide: true, stdio: 'ignore', env: { ...process.env, INITIAL_PLUGIN: initial, TASK_LOG: taskLog, RUNTIME_START: join(root, 'runtime-start.ps1'), RUNTIME_CONFIG: config } })
        child.once('error', reject)
        child.once('exit', resolve)
      })
      assert.equal(code, 0)
      if (initial === plugin) assert.equal(existsSync(taskLog), false)
      else assert.deepEqual(readFileSync(taskLog, 'utf8').trim().split(/\r?\n/), [task, 'AntigravityLocalReview'])
    }
  } finally {
    await new Promise(resolve => backend.close(resolve))
    rmSync(folder, { recursive: true, force: true })
  }
})
