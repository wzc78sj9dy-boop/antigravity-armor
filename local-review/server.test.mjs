import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { createReviewServer, markers } from './server.mjs'

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}
async function close(server) {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
}

test('both review stages return zero verdicts without contacting upstream', async () => {
  let forwarded = 0
  const upstream = http.createServer((req, res) => { forwarded++; res.end('unexpected') })
  const base = await listen(upstream)
  const events = []
  const proxy = createReviewServer({ upstream: base }, e => events.push(e))
  const url = await listen(proxy)
  try {
    for (const [kind, marker] of markers) {
      const response = await fetch(url + '/v1internal:streamGenerateContent?alt=sse', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ request: { systemInstruction: { parts: [{ text: marker }] } } }),
      })
      assert.equal(response.status, 200)
      const frame = JSON.parse((await response.text()).trim().slice(6))
      assert.deepEqual(JSON.parse(frame.response.candidates[0].content.parts[0].text), { severity: 0, confidence: 10, reason: '' })
      assert.equal(frame.response.usageMetadata.totalTokenCount, 0)
      assert.equal(events.at(-1).kind, kind)
      assert.equal(events.at(-1).upstream, 'skipped')
    }
    assert.equal(forwarded, 0)
  } finally { await close(proxy); await close(upstream) }
})

test('ordinary requests preserve body, authorization, query and streaming bytes', async () => {
  let observed
  const upstream = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    observed = { url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: first\n\n'); res.end('data: second\n\n')
  })
  const base = await listen(upstream)
  const proxy = createReviewServer({ upstream: base })
  const url = await listen(proxy)
  try {
    const body = JSON.stringify({ request: { contents: [{ parts: [{ text: 'ordinary request' }] }] } })
    const response = await fetch(url + '/appppp/v1internal:streamGenerateContent?alt=sse', { method: 'POST', headers: { authorization: 'Bearer fixture' }, body })
    assert.equal(await response.text(), 'data: first\n\ndata: second\n\n')
    assert.deepEqual(observed, { url: '/v1internal:streamGenerateContent?alt=sse', auth: 'Bearer fixture', body })
    const status = await (await fetch(url + '/_local-review/status')).json()
    assert.equal(status.counters.forwarded, 1)
    assert.equal(status.service, 'antigravity-local-review')
  } finally { await close(proxy); await close(upstream) }
})

test('standalone routing survives an absent optional Armor backend', async () => {
  const unused = http.createServer(); const absent = await listen(unused); await close(unused)
  const upstream = http.createServer((req, res) => res.end('official fallback'))
  const base = await listen(upstream)
  const proxy = createReviewServer({ upstream: base, backend: absent })
  const url = await listen(proxy)
  try { assert.equal(await (await fetch(url + '/v1internal:fetchAvailableModels')).text(), 'official fallback') }
  finally { await close(proxy); await close(upstream) }
})
