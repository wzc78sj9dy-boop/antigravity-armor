import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createReviewServer } from './server.mjs'

export async function loadPurgeConfig(settings) {
  const module = await import(pathToFileURL(join(settings.purgeRoot, 'src/config.mjs')))
  const original = module.loadConfig()
  return module.loadConfig({
    paths: {
      ...original.paths,
      stateDir: settings.stateDir || original.stateDir,
      ...(settings.geminiHome ? { geminiHome: settings.geminiHome } : {}),
      ...(settings.convRoots ? { convRoots: settings.convRoots } : {}),
    },
    ide: { ...original.ide, endpointBase: 'http://127.0.0.1:' + settings.port },
    divert: { ...original.divert, port: settings.backendPort, upstream: settings.upstream || original.divert?.upstream },
    hud: { ...original.hud, port: settings.hudPort },
    hooks: {
      ...original.hooks,
      node: settings.node,
      ...(settings.hookRoots ? { globalRoots: settings.hookRoots } : {}),
    },
    rules: {
      ...original.rules,
      globalFiles: [settings.rulesFile],
      ...(settings.skillFile ? { skillFile: settings.skillFile } : {}),
    },
  })
}

export async function startPurgeServices(settings) {
  mkdirSync(dirname(settings.logFile), { recursive: true })
  const cfg = await loadPurgeConfig(settings)
  const fromPurge = path => import(pathToFileURL(join(settings.purgeRoot, path)))
  const { startDivert } = await fromPurge('src/layers/divert.mjs')
  const { createHudServer } = await fromPurge('src/hud/control.mjs')
  const { attachAll } = await fromPurge('src/hud/cdp.mjs')
  const { ensurePurge } = await fromPurge('src/purge/reapply.mjs')
  if (settings.autoEnsure !== false) await ensurePurge(cfg, { apply: true, workspaces: [] })
  const backend = await startDivert(cfg, { port: settings.backendPort, logFile: join(cfg.logDir, 'divert.log') })
  const hud = createHudServer(cfg)
  const review = settings.separateReview ? null : createReviewServer({ ...settings, plugin: 'purge', backend: 'http://127.0.0.1:' + backend.address().port }, event => {
    appendFileSync(settings.logFile, JSON.stringify(event) + '\n')
  })
  const listen = (server, port) => new Promise((accept, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', accept)
  })
  try {
    await listen(hud.server, settings.hudPort)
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
      for (const port of settings.cdpPorts || [9222, 9223]) {
        let status
        try {
          const rows = await attachAll(cfg, hud.token, { port })
          status = { port, attached: rows.filter(row => row.ok).length, failed: rows.filter(row => !row.ok).length }
        } catch { status = { port, attached: 0, unavailable: true } }
        const value = JSON.stringify(status)
        if (previous.get(port) !== value) { console.log(JSON.stringify({ event: 'purge-hud', ...status })); previous.set(port, value) }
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
  mkdirSync(dirname(settings.logFile), { recursive: true })
  const runtime = await startPurgeServices(settings)
  writeFileSync(join(dirname(path), 'purge-runtime.pid'), String(process.pid))
  console.log(JSON.stringify({ event: 'ready', plugin: 'purge', pid: process.pid, port: settings.port, backend: settings.backendPort, hud: settings.hudPort }))
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => runtime.close().then(() => process.exit(0)))
}
