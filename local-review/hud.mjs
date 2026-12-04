import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig } from '../src/config.mjs'
import { createHudServer } from '../src/hud/control.mjs'
import { attachAll } from '../src/hud/cdp.mjs'

const value = name => process.argv.find(arg => arg.startsWith('--' + name + '='))?.slice(name.length + 3)
if (value('config')) process.env.AARMOR_CONFIG = value('config')
const cfg = loadConfig()
const ports = (value('ports') || '9222,9223').split(',').map(Number)
const { server, token } = createHudServer(cfg)
await new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(cfg.hud.port || 50101, '127.0.0.1', resolve)
})
mkdirSync(cfg.hudDir, { recursive: true })
writeFileSync(join(cfg.hudDir, 'control.pid'), String(process.pid))
console.log(JSON.stringify({ event: 'hud-listening', pid: process.pid, port: server.address().port, cdpPorts: ports }))

let busy = false
const previous = new Map()
async function attach() {
  if (busy) return
  busy = true
  try {
    for (const port of ports) {
      let status
      try {
        const rows = await attachAll(cfg, token, { port })
        status = { port, attached: rows.filter(row => row.ok).length, failed: rows.filter(row => !row.ok).length }
      } catch { status = { port, attached: 0, unavailable: true } }
      const key = JSON.stringify(status)
      if (previous.get(port) !== key) {
        console.log(JSON.stringify({ event: 'hud-attach', ...status }))
        previous.set(port, key)
      }
    }
  } finally { busy = false }
}
await attach()
const timer = setInterval(attach, 15000)
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  clearInterval(timer)
  server.close(() => process.exit(0))
})
