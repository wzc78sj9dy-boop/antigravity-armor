import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { createReviewServer } from './server.mjs'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}
async function close(server) {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
}
async function fixture(handler, config, run) {
  const upstream = http.createServer(handler)
  const events = []
  const base = await listen(upstream)
  const proxy = createReviewServer({ upstream: base, ...config }, event => events.push(event))
  const url = await listen(proxy)
  try { await run(url, events) }
  finally { await close(proxy); await close(upstream) }
}
const request = (url, path, body = '{}', auth = 'Bearer fixture', options = {}) => fetch(url + path, {
  method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body, ...options,
})

test('identical simultaneous metadata reads share one upstream request', async () => {
  let hits = 0
  await fixture(async (_req, res) => {
    hits++
    await wait(80)
    res.writeHead(200, { 'content-type': 'application/json', 'x-fixture': 'preserved' })
    res.end('{"models":["selected-model"]}')
  }, {}, async url => {
    const responses = await Promise.all(Array.from({ length: 16 }, () => request(url, '/v1internal:fetchAvailableModels')))
    assert.deepEqual(await Promise.all(responses.map(response => response.text())), Array(16).fill('{"models":["selected-model"]}'))
    assert.equal(responses[0].headers.get('x-fixture'), 'preserved')
    assert.equal(hits, 1)
  })
})

test('metadata sharing isolates authorization, body and route without caching completed reads', async () => {
  let hits = 0
  await fixture(async (req, res) => {
    hits++
    let body = ''; for await (const chunk of req) body += chunk
    await wait(60)
    res.end(JSON.stringify({ auth: req.headers.authorization, body, route: req.url }))
  }, {}, async url => {
    const requests = [
      ['/v1internal:fetchUserInfo', '{}', 'Bearer a'],
      ['/v1internal:fetchUserInfo', '{}', 'Bearer a'],
      ['/v1internal:fetchUserInfo', '{}', 'Bearer b'],
      ['/v1internal:fetchUserInfo', '{"project":"other"}', 'Bearer a'],
      ['/v1internal:fetchAvailableModels', '{}', 'Bearer a'],
    ]
    const values = await Promise.all(requests.map(async args => (await request(url, ...args)).json()))
    assert.deepEqual(values, requests.map(([route, body, auth]) => ({ route, body, auth })))
    assert.equal(hits, 4)
    await (await request(url, ...requests[0])).text()
    assert.equal(hits, 5, 'completed metadata responses must not become stale cache entries')
  })
})

test('silent metadata upstream returns a bounded timeout', async () => {
  await fixture((_req, _res) => {}, { metadataTimeoutMs: 40 }, async url => {
    const response = await request(url, '/v1internal:fetchUserInfo', '{}', 'Bearer fixture', { signal: AbortSignal.timeout(350) })
    assert.equal(response.status, 504)
    assert.equal((await response.json()).error.code, 'ETIMEDOUT')
  })
})

test('cancelling one metadata waiter preserves the other request', async () => {
  let hits = 0
  await fixture(async (_req, res) => { hits++; await wait(100); res.end('account') }, {}, async url => {
    const abort = new AbortController()
    const cancelled = request(url, '/v1internal:fetchUserInfo', '{}', 'Bearer fixture', { signal: abort.signal })
    const remaining = request(url, '/v1internal:fetchUserInfo')
    await wait(30); abort.abort()
    await assert.rejects(cancelled, error => error.name === 'AbortError')
    assert.equal(await (await remaining).text(), 'account')
    assert.equal(hits, 1)
  })
})

test('generation requests remain separate and stream before completion', async () => {
  let hits = 0, complete = 0
  await fixture(async (req, res) => {
    hits++
    let body = ''; for await (const chunk of req) body += chunk
    assert.equal(body, '{"model":"selected-model"}')
    assert.equal(req.headers.authorization, 'Bearer fixture')
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: first\n\n')
    await wait(120)
    complete++
    res.end('data: last\n\n')
  }, {}, async url => {
    const responses = await Promise.all([1, 2].map(() => request(url, '/v1internal:streamGenerateContent?alt=sse', '{"model":"selected-model"}')))
    const readers = responses.map(response => response.body.getReader())
    for (const reader of readers) assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: first\n\n')
    assert.equal(complete, 0)
    for (const reader of readers) {
      let rest = ''; for (;;) { const chunk = await reader.read(); if (chunk.done) break; rest += new TextDecoder().decode(chunk.value) }
      assert.equal(rest, 'data: last\n\n')
    }
    assert.equal(hits, 2)
  })
})

test('a truncated response closes downstream instead of leaving Working pending', async () => {
  await fixture(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: first\n\n')
    await wait(30)
    res.destroy()
  }, {}, async (url, events) => {
    const response = await request(url, '/v1internal:streamGenerateContent?alt=sse', '{}', 'Bearer fixture', { signal: AbortSignal.timeout(500) })
    await assert.rejects(response.text(), error => error.name !== 'TimeoutError')
    assert.equal(events.filter(event => event.event === 'forward-error').length, 1)
    const status = await (await fetch(url + '/_local-review/status')).json()
    assert.equal(status.counters.active, 0)
    assert.equal(status.counters.errors, 1)
  })
})

test('active long streams refresh their idle deadline without a total-duration cutoff', async () => {
  await fixture(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (let i = 0; i < 7; i++) { res.write('data: ' + i + '\n\n'); await wait(20) }
    res.end('data: complete\n\n')
  }, { streamIdleTimeoutMs: 70, firstByteTimeoutMs: 70 }, async url => {
    const response = await request(url, '/v1internal:streamGenerateContent?alt=sse')
    const text = await response.text()
    assert.equal(text, Array.from({ length: 7 }, (_, i) => 'data: ' + i + '\n\n').join('') + 'data: complete\n\n')
  })
})

test('idle response streams terminate and report one timeout', async () => {
  let upstreamClosed = false
  await fixture((_req, res) => {
    res.on('close', () => { upstreamClosed = true })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: first\n\n')
  }, { streamIdleTimeoutMs: 40 }, async (url, events) => {
    const response = await request(url, '/v1internal:streamGenerateContent?alt=sse', '{}', 'Bearer fixture', { signal: AbortSignal.timeout(500) })
    await assert.rejects(response.text(), error => error.name !== 'TimeoutError')
    await wait(20)
    assert.equal(upstreamClosed, true)
    assert.equal(events.filter(event => event.event === 'forward-error' && event.code === 'ETIMEDOUT').length, 1)
  })
})

test('last metadata waiter cancellation aborts the upstream request', async () => {
  let upstreamClosed = false
  await fixture((_req, res) => { res.on('close', () => { upstreamClosed = true }) }, {}, async (url, events) => {
    const abort = new AbortController()
    const pending = request(url, '/v1internal:fetchUserInfo', '{}', 'Bearer fixture', { signal: abort.signal })
    await wait(30); abort.abort()
    await assert.rejects(pending, error => error.name === 'AbortError')
    await wait(30)
    assert.equal(upstreamClosed, true)
    assert.equal(events.filter(event => event.event === 'forward-cancelled').length, 1)
  })
})

test('oversized metadata responses keep every byte when switching to streaming', async () => {
  const payload = '前缀:' + 'x'.repeat(8192) + ':末尾'
  await fixture(async (_req, res) => {
    const bytes = Buffer.from(payload)
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-length': bytes.length })
    await wait(30)
    res.write(bytes.subarray(0, 1024))
    await wait(20)
    res.end(bytes.subarray(1024))
  }, { metadataBufferBytes: 64 }, async url => {
    const responses = await Promise.all(Array.from({ length: 4 }, () => request(url, '/v1internal:fetchAvailableModels')))
    assert.deepEqual(await Promise.all(responses.map(response => response.text())), Array(4).fill(payload))
  })
})

test('upstream HTTP errors and retry headers pass through unchanged', async () => {
  await fixture((_req, res) => {
    res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '3' })
    res.end('{"error":"model unavailable"}')
  }, {}, async url => {
    const response = await request(url, '/v1internal:streamGenerateContent?alt=sse')
    assert.equal(response.status, 503)
    assert.equal(response.headers.get('retry-after'), '3')
    assert.equal(await response.text(), '{"error":"model unavailable"}')
  })
})
