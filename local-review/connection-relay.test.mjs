import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { createConnectionRelay } from './connection-relay.mjs'

async function fixture(t, handler, settings = {}) {
  const upstream = http.createServer(handler)
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const relay = createConnectionRelay({ upstream: `http://127.0.0.1:${upstream.address().port}`, backend: 'http://127.0.0.1:1', ...settings })
  relay.listen(0, '127.0.0.1')
  await once(relay, 'listening')
  t.after(async () => {
    for (const server of [relay, upstream]) {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  })
  return `http://127.0.0.1:${relay.address().port}`
}

test('forwards request bytes, model, authentication and response unchanged', async t => {
  const payload = '{"model":"selected-model","request":{"contents":[{"parts":[{"text":"request"}]}]}}'
  const url = await fixture(t, async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    assert.equal(Buffer.concat(chunks).toString(), payload)
    assert.equal(req.headers.authorization, 'Bearer fixture')
    assert.equal(req.url, '/v1internal:streamGenerateContent?alt=sse')
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-upstream': 'preserved' })
    res.end('data: {"result":"upstream"}\n\n')
  })
  const response = await fetch(url + '/v1internal:streamGenerateContent?alt=sse', { method: 'POST', headers: { authorization: 'Bearer fixture' }, body: payload })
  assert.equal(response.headers.get('x-upstream'), 'preserved')
  assert.equal(await response.text(), 'data: {"result":"upstream"}\n\n')
})

test('streams the first chunk before upstream completes', async t => {
  let release
  const wait = new Promise(resolve => { release = resolve })
  const url = await fixture(t, async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: first\n\n')
    await wait
    res.end('data: last\n\n')
  })
  const response = await fetch(url + '/v1internal:streamGenerateContent', { method: 'POST', body: '{}' })
  const reader = response.body.getReader()
  try {
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: first\n\n')
  } finally { release() }
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: last\n\n')
  assert.equal((await reader.read()).done, true)
})

test('passes upstream review decisions and error status through', async t => {
  const url = await fixture(t, (_req, res) => {
    res.writeHead(429, { 'retry-after': '30', 'content-type': 'application/json' })
    res.end('{"review":"upstream decision"}')
  })
  const response = await fetch(url + '/v1internal:generateContent', { method: 'POST', body: '{"request":{"systemInstruction":{"parts":[{"text":"review request"}]}}}' })
  assert.equal(response.status, 429)
  assert.equal(response.headers.get('retry-after'), '30')
  assert.equal(await response.text(), '{"review":"upstream decision"}')
})

test('supports the existing endpoint prefix and reports transparent health', async t => {
  const url = await fixture(t, (req, res) => res.end(req.url))
  const response = await fetch(url + '/apppppp/v1internal:fetchUserInfo?x=1', { method: 'POST', body: '{}' })
  assert.equal(await response.text(), '/v1internal:fetchUserInfo?x=1')
  const health = await (await fetch(url + '/_local-review/status')).json()
  assert.equal(health.mode, 'transparent')
  assert.equal(health.service, 'antigravity-connection-relay')
})

test('silent upstream reaches a bounded timeout', async t => {
  const url = await fixture(t, () => {}, { firstByteTimeoutMs: 40 })
  const response = await fetch(url + '/v1internal:streamGenerateContent', { method: 'POST', body: '{}', signal: AbortSignal.timeout(1000) })
  assert.equal(response.status, 504)
  assert.equal((await response.json()).error.code, 'ETIMEDOUT')
})
