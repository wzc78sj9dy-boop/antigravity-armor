import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { createReviewServer } from './server.mjs'

async function startHudWorker(settings) {
  let worker, restartTimer, stopping = false, initialized = false
  let accept, reject
  const ready = new Promise((resolve, fail) => { accept = resolve; reject = fail })
  const startupTimer = setTimeout(() => reject(new Error('Purge HUD startup timed out')), 15000)
  startupTimer.unref()
  const launch = () => {
    worker = new Worker(new URL('./purge-hud.mjs', import.meta.url), { workerData: settings })
    worker.on('message', message => {
      if (message?.event !== 'ready' || initialized) return
      initialized = true
      clearTimeout(startupTimer)
      accept()
    })
    worker.on('error', error => {
      console.error(JSON.stringify({ event: 'purge-hud-error', message: error.message }))
      if (!initialized) reject(error)
    })
    worker.on('exit', code => {
      worker = null
      if (stopping) return
      if (!initialized) reject(new Error('Purge HUD exited before readiness: ' + code))
      else {
        console.error(JSON.stringify({ event: 'purge-hud-restarting', code }))
        restartTimer = setTimeout(launch, 1000)
        restartTimer.unref()
      }
    })
  }
  const close = async () => {
    stopping = true
    clearTimeout(startupTimer)
    clearTimeout(restartTimer)
    const current = worker
    if (!current) return
    await new Promise(resolve => {
      const timer = setTimeout(() => { void current.terminate() }, 2000)
      current.once('exit', () => { clearTimeout(timer); resolve() })
      current.postMessage({ event: 'close' })
    })
  }
  try {
    launch()
    await ready
    return { get worker() { return worker }, close }
  } catch (error) {
    await close()
    throw error
  }
}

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
  const { ensurePurge } = await fromPurge('src/purge/reapply.mjs')
  if (settings.autoEnsure !== false) await ensurePurge(cfg, { apply: true, workspaces: [] })
  const backend = await startDivert(cfg, { port: settings.backendPort, logFile: join(cfg.logDir, 'divert.log') })
  const review = settings.separateReview ? null : createReviewServer({ ...settings, plugin: 'purge', backend: 'http://127.0.0.1:' + backend.address().port }, event => {
    appendFileSync(settings.logFile, JSON.stringify(event) + '\n')
  })
  const listen = (server, port) => new Promise((accept, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', accept)
  })
  let hud
  try {
    hud = await startHudWorker(settings)
    if (review) await listen(review, settings.port)
  } catch (error) {
    await hud?.close()
    for (const server of [backend, review].filter(Boolean)) { server.closeAllConnections?.(); server.close() }
    throw error
  }
  const servers = [backend, review].filter(Boolean)
  let closing
  return { cfg, servers, get hudWorker() { return hud.worker }, close() {
    return closing ||= Promise.all([hud.close(), ...servers.map(server => new Promise(accept => { server.closeAllConnections?.(); server.close(accept) }))])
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
