import http from 'node:http'
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRelay } from './relay.mjs'

export function createConnectionRelay(config, onEvent = () => {}) {
  const counters = { forwarded: 0, errors: 0 }
  const startedAt = new Date().toISOString()
  const log = event => onEvent({ at: new Date().toISOString(), ...event })
  // Use the official upstream for every request, including review requests.
  const relay = createRelay({ ...config, backend: null }, counters, log)
  const server = http.createServer(async (req, res) => {
    const path = String(req.url || '/').replace(/^\/ap{3,}(?=\/)/, '')
    if (req.method === 'GET' && path === '/_local-review/status') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ service: 'antigravity-connection-relay', mode: 'transparent', pid: process.pid, startedAt, upstream: config.upstream, counters }))
      return
    }
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      relay.forward(req, res, Buffer.concat(chunks), path)
    } catch {
      res.destroy()
    }
  })
  server.on('close', () => relay.close())
  return server
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const index = process.argv.indexOf('--config')
  if (index < 0 || !process.argv[index + 1]) throw new Error('--config is required')
  const config = JSON.parse(readFileSync(process.argv[index + 1], 'utf8').replace(/^\uFEFF/, ''))
  const upstream = new URL(config.upstream)
  if (!['http:', 'https:'].includes(upstream.protocol)) throw new Error('Expected an HTTP upstream')
  const log = event => {
    if (config.logFile) {
      mkdirSync(dirname(config.logFile), { recursive: true })
      appendFileSync(config.logFile, JSON.stringify(event) + '\n')
    }
  }
  const server = createConnectionRelay(config, log)
  server.on('error', error => { console.error(error.message); process.exitCode = 1 })
  server.listen(config.port, '127.0.0.1', () => log({ event: 'connection-listening', port: config.port, pid: process.pid, mode: 'transparent' }))
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close())
}
