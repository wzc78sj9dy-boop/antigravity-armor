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
function start(name, args, env = process.env) {
  const out = openSync(join(folder, name + '.stdout.log'), 'a')
  const err = openSync(join(folder, name + '.stderr.log'), 'a')
  try {
    const child = spawn(config.node || process.execPath, args, { env, detached: true, windowsHide: true, stdio: ['ignore', out, err] })
    child.on('error', error => log({ event: 'start-error', name, message: error.message }))
    child.unref()
    log({ event: 'started', name, pid: child.pid })
  } finally { closeSync(out); closeSync(err) }
}
let busy = false
async function tick() {
  if (busy) return
  busy = true
  try {
    if (config.armorRoot && existsSync(join(config.armorRoot, 'src/cli.mjs')) && !await alive(config.armorPort)) {
      start('armor', [join(config.armorRoot, 'src/cli.mjs'), 'divert', 'run', '--port=' + config.armorPort], { ...process.env, AARMOR_CONFIG: config.armorConfig })
    }
    if (!await alive(config.port, '/_local-review/status')) start('review', [join(root, 'server.mjs'), '--config', configPath])
  } catch (error) { log({ event: 'check-error', message: error.message }) }
  finally { busy = false }
}
log({ event: 'supervising', pid: process.pid })
await tick()
setInterval(tick, 10000)
