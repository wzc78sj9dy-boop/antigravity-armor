import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parentPort, workerData as settings } from 'node:worker_threads'
import { loadPurgeConfig } from './purge-runtime.mjs'

// Keep synchronous HUD diagnostics off the request-forwarding event loop.
const cfg = await loadPurgeConfig(settings)
const fromPurge = path => import(pathToFileURL(join(settings.purgeRoot, path)))
const { createHudServer } = await fromPurge('src/hud/control.mjs')
const { attachAll } = await fromPurge('src/hud/cdp.mjs')
const hud = createHudServer(cfg)
await new Promise((resolve, reject) => {
  hud.server.once('error', reject)
  hud.server.listen(settings.hudPort, '127.0.0.1', resolve)
})
parentPort.postMessage({ event: 'ready' })

let busy = false, stopping = false
const previous = new Map()
const attach = async () => {
  if (busy || stopping) return
  busy = true
  try {
    for (const port of settings.cdpPorts || [9222, 9223]) {
      if (stopping) break
      let status
      try {
        const rows = await attachAll(cfg, hud.token, { port })
        status = { port, attached: rows.filter(row => row.ok).length, failed: rows.filter(row => !row.ok).length }
      } catch { status = { port, attached: 0, unavailable: true } }
      const value = JSON.stringify(status)
      if (previous.get(port) !== value) {
        console.log(JSON.stringify({ event: 'purge-hud', ...status }))
        previous.set(port, value)
      }
    }
  } finally { busy = false }
}
const timer = setInterval(attach, 15000)
void attach()
parentPort.on('message', message => {
  if (message?.event !== 'close' || stopping) return
  stopping = true
  clearInterval(timer)
  hud.server.closeAllConnections?.()
  hud.server.close(() => parentPort.close())
})
