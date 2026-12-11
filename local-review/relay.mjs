import http from 'node:http'
import https from 'node:https'
import { createHash, randomUUID } from 'node:crypto'

const metadataPaths = new Set(['/v1internal:fetchUserInfo', '/v1internal:fetchAvailableModels'])
const duration = (value, fallback) => Number.isFinite(value) && value > 0 ? value : fallback
const hopHeaders = new Set(['connection', 'proxy-connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer'])
function headersFor(headers) {
  const result = { ...headers }
  for (const name of String(headers.connection || '').split(',')) delete result[name.trim().toLowerCase()]
  for (const name of hopHeaders) delete result[name]
  return result
}

export function createRelay(config, counters, log) {
  const agents = { 'http:': new http.Agent({ keepAlive: true }), 'https:': new https.Agent({ keepAlive: true }) }
  const metadata = new Map()
  const active = new Set()
  Object.assign(counters, { active: 0, coalesced: 0, completed: 0, cancelled: 0 })

  function finish(entry, outcome) {
    if (entry.done) return false
    entry.done = true
    clearTimeout(entry.timer)
    if (entry.key && metadata.get(entry.key) === entry) metadata.delete(entry.key)
    active.delete(entry)
    counters.active = active.size
    if (outcome) counters[outcome]++
    return true
  }

  function fail(entry, error) {
    if (!finish(entry, 'errors')) return
    entry.outgoing?.destroy()
    entry.incoming?.destroy()
    log({ event: 'forward-error', id: entry.id, path: entry.route, code: error.code || 'ERROR', elapsedMs: Date.now() - entry.startedAt })
    for (const res of entry.clients) {
      if (res.destroyed || res.writableEnded) continue
      if (res.headersSent) res.destroy(error)
      else {
        res.writeHead(error.code === 'ETIMEDOUT' ? 504 : 502, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ error: { code: error.code || 'ERROR', message: 'upstream connection failed' } }))
      }
    }
  }

  function subscribe(entry, res) {
    entry.clients.add(res)
    const closed = () => {
      res.off('close', closed)
      res.off('error', closed)
      entry.clients.delete(res)
      entry.incoming?.unpipe(res)
      if (!entry.done && entry.clients.size === 0) {
        finish(entry, 'cancelled')
        entry.outgoing?.destroy()
        entry.incoming?.destroy()
        log({ event: 'forward-cancelled', id: entry.id, path: entry.route, elapsedMs: Date.now() - entry.startedAt })
      }
    }
    res.once('close', closed)
    res.once('error', closed)
  }

  function stream(entry, prefix) {
    entry.streaming = true
    if (entry.key && metadata.get(entry.key) === entry) metadata.delete(entry.key)
    for (const res of entry.clients) {
      res.writeHead(entry.incoming.statusCode, headersFor(entry.incoming.headers))
      res.flushHeaders()
      if (prefix?.length) res.write(prefix)
      entry.incoming.pipe(res)
    }
  }

  function send(entry, base, fallback = false) {
    const target = new URL(entry.path, base)
    const transport = target.protocol === 'https:' ? https : http
    const headers = { ...headersFor(entry.headers), host: target.host, 'content-length': entry.body.length }
    const outgoing = transport.request(target, { method: entry.method, headers, agent: agents[target.protocol] }, incoming => {
      if (entry.done) { incoming.destroy(); return }
      entry.incoming = incoming
      counters.forwarded++
      if (!entry.isMetadata) clearTimeout(entry.timer)
      log({ event: 'forward-headers', id: entry.id, path: entry.route, status: incoming.statusCode, elapsedMs: Date.now() - entry.startedAt })
      if (!entry.isMetadata) stream(entry)
      incoming.on('data', chunk => {
        if (entry.done) return
        entry.bytes += chunk.length
        if (!entry.firstByte) {
          entry.firstByte = true
          log({ event: 'forward-first-byte', id: entry.id, path: entry.route, elapsedMs: Date.now() - entry.startedAt })
        }
        if (!entry.streaming) {
          entry.chunks.push(chunk)
          if (entry.bytes > duration(config.metadataBufferBytes, 1024 * 1024)) {
            stream(entry, Buffer.concat(entry.chunks))
            entry.chunks = []
          }
        }
      })
      incoming.once('aborted', () => fail(entry, Object.assign(new Error('upstream response aborted'), { code: 'ECONNRESET' })))
      incoming.once('error', error => fail(entry, error))
      incoming.once('close', () => {
        if (!incoming.complete) fail(entry, Object.assign(new Error('upstream response truncated'), { code: 'ECONNRESET' }))
      })
      incoming.once('end', () => {
        if (!finish(entry, 'completed')) return
        if (!entry.streaming) {
          const body = Buffer.concat(entry.chunks)
          for (const res of entry.clients) {
            if (res.destroyed || res.writableEnded) continue
            res.writeHead(incoming.statusCode, headersFor(incoming.headers))
            res.end(body)
          }
        }
        log({ event: 'forward-end', id: entry.id, path: entry.route, status: incoming.statusCode, bytes: entry.bytes, elapsedMs: Date.now() - entry.startedAt })
      })
    })
    entry.outgoing = outgoing
    outgoing.setTimeout(duration(config.streamIdleTimeoutMs, 120000), () => fail(entry, Object.assign(new Error('upstream idle timeout'), { code: 'ETIMEDOUT' })))
    outgoing.once('error', error => {
      if (entry.done) return
      if (!fallback && config.backend && error.code === 'ECONNREFUSED' && !entry.incoming) {
        log({ event: 'backend-unavailable', fallback: config.upstream })
        send(entry, config.upstream, true)
      } else fail(entry, error)
    })
    outgoing.end(entry.body)
  }

  return {
    forward(req, res, body, path) {
      if (res.destroyed || res.writableEnded) return
      const base = config.backend || config.upstream
      const route = new URL(path, base).pathname
      const isMetadata = ['GET', 'POST'].includes(req.method) && metadataPaths.has(route) && body.length <= 65536
      // Include every end-to-end header in the digest; credentials never enter logs.
      const signature = isMetadata ? createHash('sha256')
        .update(JSON.stringify([req.method, path, Object.entries(headersFor(req.headers)).sort(([a], [b]) => a.localeCompare(b))]))
        .update(body).digest('hex') : null
      const existing = signature && metadata.get(signature)
      if (existing) { subscribe(existing, res); counters.coalesced++; return }
      const key = isMetadata && metadata.size < 128 ? signature : null
      const entry = { id: randomUUID(), route, path, method: req.method, headers: req.headers, body, key, isMetadata,
        clients: new Set(), startedAt: Date.now(), bytes: 0, chunks: [], done: false, streaming: false }
      subscribe(entry, res)
      active.add(entry)
      counters.active = active.size
      if (key) metadata.set(key, entry)
      const timeoutMs = isMetadata ? duration(config.metadataTimeoutMs, 20000) : duration(config.firstByteTimeoutMs, 120000)
      entry.timer = setTimeout(() => fail(entry, Object.assign(new Error('upstream response timeout'), { code: 'ETIMEDOUT' })), timeoutMs)
      entry.timer.unref?.()
      log({ event: 'forward-start', id: entry.id, path: route, metadata: isMetadata })
      try { send(entry, base) } catch (error) { fail(entry, error) }
    },
    close() {
      for (const entry of active) {
        finish(entry, 'cancelled')
        entry.outgoing?.destroy()
        entry.incoming?.destroy()
      }
      for (const agent of Object.values(agents)) agent.destroy()
    },
  }
}
