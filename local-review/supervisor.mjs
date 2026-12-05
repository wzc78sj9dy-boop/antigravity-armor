import http from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { readFileSync, openSync, closeSync, existsSync, appendFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const configPath = process.argv[process.argv.indexOf('--config') + 1]
const config = JSON.parse(readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''))
const folder = dirname(configPath)
const root = dirname(fileURLToPath(import.meta.url))
const log = event => appendFileSync(join(folder, 'supervisor.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n')
function alive(port, path) {
  return new Promise(resolve => {
    if (path) {
      const request = http.get({ host: '127.0.0.1', port, path, timeout: 1000 }, response => {
        let body = ''; response.on('data', chunk => { body += chunk })
        response.on('end', () => { try { resolve(JSON.parse(body).service === 'antigravity-local-review') } catch { resolve(false) } })
      })
      request.on('timeout', () => request.destroy())
      request.on('error', () => resolve(false))
    } else {
      const socket = net.connect(port, '127.0.0.1')
      socket.setTimeout(1000)
      socket.once('connect', () => { socket.destroy(); resolve(true) })
      socket.once('timeout', () => { socket.destroy(); resolve(false) })
      socket.once('error', () => resolve(false))
    }
  })
}
function startServices() {
  const out = openSync(join(folder, 'startup.stdout.log'), 'a')
  const err = openSync(join(folder, 'startup.stderr.log'), 'a')
  try {
    const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
    const child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'start.ps1'), '-Config', configPath], { windowsHide: true, stdio: ['ignore', out, err] })
    return new Promise(resolve => {
      child.once('error', error => { log({ event: 'start-error', message: error.message }); resolve() })
      child.once('exit', code => { log({ event: 'startup-complete', code }); resolve() })
    })
  } finally { closeSync(out); closeSync(err) }
}
let busy = false
async function tick() {
  if (busy) return
  busy = true
  try {
    const armorDown = config.armorRoot && existsSync(join(config.armorRoot, 'src/cli.mjs')) && !await alive(config.armorPort)
    if (armorDown || !await alive(config.port, '/_local-review/status')) await startServices()
  } catch (error) { log({ event: 'check-error', message: error.message }) }
  finally { busy = false }
}
log({ event: 'supervising', pid: process.pid })
await tick()
setInterval(tick, 10000)
