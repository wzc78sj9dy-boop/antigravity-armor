import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createReviewServer } from './server.mjs'

export async function loadArmorConfig(settings) {
  const original = JSON.parse(readFileSync(settings.armorConfig, 'utf8').replace(/^\uFEFF/, ''))
  const module = await import(pathToFileURL(join(settings.armorRoot, 'src/config.mjs')))
  const previous = process.env.AARMOR_CONFIG
  process.env.AARMOR_CONFIG = settings.armorConfig
  try {
    return module.loadConfig({
      ...original,
      paths: {
        ...original.paths,
        ...(settings.hostRoot ? { antigravityRoot: settings.hostRoot } : {}),
        ...(settings.geminiHome ? { geminiHome: settings.geminiHome } : {}),
        ...(settings.stateDir ? { stateDir: settings.stateDir } : {}),
        ...(settings.convRoots ? { convRoots: settings.convRoots } : {}),
      },
      ide: { ...original.ide, ...(settings.port != null ? { endpointBase: 'http://127.0.0.1:' + settings.port } : {}) },
      divert: { ...original.divert, ...(settings.backendPort != null ? { port: settings.backendPort } : {}) },
      hud: { ...original.hud, ...(settings.hudPort != null ? { port: settings.hudPort } : {}) },
      hooks: {
        ...original.hooks,
        ...(settings.node ? { node: settings.node } : {}),
        ...(settings.hookRoots ? { globalRoots: settings.hookRoots } : {}),
      },
      rules: {
        ...original.rules,
        ...(settings.rulesFile ? { globalFiles: [settings.rulesFile] } : {}),
        ...(settings.skillFile ? { skillFile: settings.skillFile } : {}),
      },
    })
  } finally {
    if (previous === undefined) delete process.env.AARMOR_CONFIG
    else process.env.AARMOR_CONFIG = previous
  }
}

export async function startArmorServices(settings) {
  mkdirSync(dirname(settings.logFile), { recursive: true })
  const cfg = await loadArmorConfig(settings)
  const fromArmor = path => import(pathToFileURL(join(settings.armorRoot, path)))
  const { startDivert } = await fromArmor('src/layers/divert.mjs')
  const { createHudServer } = await fromArmor('src/hud/control.mjs')
  const { attachAll } = await fromArmor('src/hud/cdp.mjs')
  const backend = await startDivert(cfg, { port: cfg.divert.port, logFile: join(cfg.logDir, 'divert.log') })
  const hud = createHudServer(cfg)
  const review = settings.separateReview ? null : createReviewServer({ ...settings, plugin: 'armor', backend: 'http://127.0.0.1:' + backend.address().port }, event => {
    appendFileSync(settings.logFile, JSON.stringify(event) + '\n')
  })
  const listen = (server, port) => new Promise((accept, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', accept)
  })
  try {
    await listen(hud.server, cfg.hud.port)
    if (review) await listen(review, settings.port)
  } catch (error) {
    for (const server of [backend, hud.server, review].filter(Boolean)) server.close()
    throw error
  }
  let busy = false
  const previous = new Map()
  const attach = async () => {
    if (busy) return
    busy = true
    try {
      for (const port of settings.cdpPorts || []) {
        let status
        try {
          const rows = await attachAll(cfg, hud.token, { port })
          status = { port, attached: rows.filter(row => row.ok).length, failed: rows.filter(row => !row.ok).length }
        } catch { status = { port, attached: 0, unavailable: true } }
        const value = JSON.stringify(status)
        if (previous.get(port) !== value) { console.log(JSON.stringify({ event: 'armor-hud', ...status })); previous.set(port, value) }
      }
    } finally { busy = false }
  }
  const timer = setInterval(attach, 15000)
  void attach()
  const servers = [backend, hud.server, review].filter(Boolean)
  return { cfg, servers, close() {
    clearInterval(timer)
    return Promise.all(servers.map(server => new Promise(accept => { server.closeAllConnections?.(); server.close(accept) })))
  } }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const index = process.argv.indexOf('--config')
  const path = process.argv[index + 1]
  const settings = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
  const runtime = await startArmorServices(settings)
  writeFileSync(join(dirname(path), 'armor-runtime.pid'), String(process.pid))
  console.log(JSON.stringify({ event: 'ready', plugin: 'armor', pid: process.pid, port: settings.port, backend: settings.backendPort, hud: settings.hudPort }))
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => runtime.close().then(() => process.exit(0)))
}
