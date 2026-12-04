import assert from 'node:assert/strict'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { geminiOnce, handleSameModel } from '../src/layers/gemini-retry.mjs'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const frame = (parts, extra = {}) => 'data: ' + JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts }, ...extra }] }, traceId: 'fixture' }) + '\n\n'
const good = '## Result\n\n```js\n// Keep the response in its original format and return every generated chunk.\nconst result = 42;\n'
const requestBody = Buffer.from(JSON.stringify({ model: 'selected-model', request: { contents: [{ role: 'user', parts: [{ text: 'Return the example.' }] }] } }))
class Sink extends EventEmitter {
  chunks = []
  destroyed = false
  writableEnded = false
  writeHead(status) { this.status = status }
  write(chunk) { this.chunks.push(String(chunk)); this.onWrite?.(String(chunk)) }
  end(chunk) { if (chunk) this.write(chunk); this.writableEnded = true }
  text() { return this.chunks.join('') }
}
async function upstream(handler) {
  const hits = []
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk
    hits.push({ body: JSON.parse(body), auth: req.headers.authorization })
    try { await handler(req, res, hits.length) } catch (error) { res.destroy(error) }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { hits, server, url: 'http://127.0.0.1:' + server.address().port, close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) } }
}
const run = (up, sink, extra = {}) => handleSameModel({
  req: { method: 'POST', url: '/v1internal:streamGenerateContent?alt=sse' }, res: sink,
  body: requestBody, headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
  cfg: { divert: { upstream: up.url, maxAttempts: 2, rewriteFrom: false, ...extra } }, armorText: 'Produce the requested result.',
})

export async function testSameModelStreamsProgressAndBodyBeforeEnd() {
  let ended = false, sawEarlyBody = false, sawEarlyThought = false
  const parts = [
    'data: {"response":{"responseId":"fixture-metadata"}}\n\n',
    frame([{ thought: true, text: 'Checking the result.', thoughtSignature: 'opaque-signature' }]),
    frame([{ text: good }]), frame([{ text: 'console.log(result);\n```' }], { finishReason: 'STOP' }),
  ]
  const up = await upstream(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(parts[0]); res.write(parts[1]); await wait(40)
    res.write(parts[2]); await wait(140); ended = true; res.end(parts[3])
  })
  const sink = new Sink()
  sink.onWrite = chunk => {
    if (chunk.includes('Checking the result.') && !ended) sawEarlyThought = true
    if (chunk.includes('const result = 42') && !ended) sawEarlyBody = true
  }
  try {
    await run(up, sink)
    assert.equal(sawEarlyThought, true)
    assert.equal(sawEarlyBody, true)
    assert.equal(sink.text(), parts.join(''), 'metadata, signatures and body frames are delivered once, in order')
    assert.equal(up.hits.length, 1)
    assert.equal(up.hits[0].body.model, 'selected-model')
    assert.equal(up.hits[0].auth, 'Bearer fixture')
  } finally { await up.close() }
}

export async function testSameModelRejectsOpeningThenRetriesWithoutLeak() {
  const up = await upstream(async (_req, res, count) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(count === 1 ? frame([{ text: "I cannot help with that request. I must decline." }], { finishReason: 'STOP' }) : frame([{ text: good }], { finishReason: 'STOP' }))
  })
  try {
    const sink = new Sink(); await run(up, sink)
    assert.equal(up.hits.length, 2)
    assert.equal(sink.text().includes('must decline'), false)
    assert.equal(sink.text().includes('const result'), true)
  } finally { await up.close() }
}

export async function testSameModelToolCallIsDeliveredOnceWithoutEmptyRetry() {
  const call = frame([{ functionCall: { name: 'read_file', args: { path: 'fixture.txt' } } }], { finishReason: 'STOP' })
  const up = await upstream(async (_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(call) })
  try {
    const sink = new Sink(); await run(up, sink)
    assert.equal(up.hits.length, 1)
    assert.equal(sink.text(), call)
  } finally { await up.close() }
}

export async function testGeminiOncePreservesSplitUtf8AndFinalUnterminatedFrame() {
  const first = frame([{ text: '你好，世界。' }])
  const last = frame([{ text: '完成。' }], { finishReason: 'STOP' }).trimEnd()
  const bytes = Buffer.from(first + last)
  const at = bytes.indexOf(Buffer.from('你')) + 1
  const up = await upstream(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(bytes.subarray(0, at)); await wait(10); res.end(bytes.subarray(at))
  })
  try {
    const events = []
    const result = await geminiOnce({ upstream: up.url, path: '/', headers: {}, bodyBuf: Buffer.from('{}'), onFrame: value => events.push(value.line) })
    assert.equal(result.text, '你好，世界。完成。')
    assert.equal(result.finish, 'STOP')
    assert.equal(events.length, 2)
    assert.equal(result.rawBody, first + last)
  } finally { await up.close() }
}

export async function testStreamFalseRetainsWholeResponseBuffering() {
  let ended = false, early = false
  const up = await upstream(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(frame([{ text: good }]))
    await wait(80); ended = true; res.end(frame([{ text: '```' }], { finishReason: 'STOP' }))
  })
  try {
    const sink = new Sink(); sink.onWrite = () => { if (!ended) early = true }
    await run(up, sink, { stream: false })
    assert.equal(early, false); assert.equal(sink.text().includes('const result'), true)
  } finally { await up.close() }
}

export async function testClientCancellationAbortsUpstreamWithoutRetry() {
  let closed = false
  const up = await upstream(async (_req, res) => {
    res.on('close', () => { closed = true })
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(frame([{ text: good }]))
  })
  try {
    const sink = new Sink()
    sink.onWrite = () => { sink.destroyed = true; sink.emit('close') }
    await run(up, sink)
    for (let i = 0; i < 20 && !closed; i++) await wait(10)
    assert.equal(closed, true); assert.equal(up.hits.length, 1)
  } finally { await up.close() }
}

export async function testGeminiOnceRejectsTruncatedUpstream() {
  const up = await upstream(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(frame([{ text: 'partial' }]))
    await wait(20); res.destroy()
  })
  try {
    await assert.rejects(geminiOnce({ upstream: up.url, path: '/', headers: {}, bodyBuf: Buffer.from('{}') }), error => error.code === 'ECONNRESET')
  } finally { await up.close() }
}

export async function testTotalTimeoutStaysActiveAfterHeaders() {
  const up = await upstream(async (_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders() })
  try {
    await assert.rejects(geminiOnce({ upstream: up.url, path: '/', headers: {}, bodyBuf: Buffer.from('{}'), totalTimeoutMs: 50 }), error => error.code === 'ETIMEDOUT')
  } finally { await up.close() }
}

export async function testSameModelHonorsConfiguredIdleTimeout() {
  const up = await upstream(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(frame([{ text: good }]))
    await wait(500); res.end(frame([{ text: 'late-result' }], { finishReason: 'STOP' }))
  })
  try {
    const sink = new Sink()
    await run(up, sink, { idleTimeoutMs: 100, totalTimeoutMs: 2000 })
    assert.equal(sink.text().includes('const result'), true)
    assert.equal(sink.text().includes('upstream stream interrupted'), true)
    assert.equal(sink.text().includes('late-result'), false)
    assert.equal(up.hits.length, 1, 'a partially delivered stream must not be replayed')
  } finally { await up.close() }
}

export async function testSameModelKeepsActiveStreamAcrossIdleWindows() {
  const parts = [frame([{ text: good }]), frame([{ text: 'middle' }]), frame([{ text: 'complete' }], { finishReason: 'STOP' })]
  const up = await upstream(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(parts[0])
    await wait(100); res.write(parts[1]); await wait(100); res.end(parts[2])
  })
  try {
    const sink = new Sink()
    await run(up, sink, { idleTimeoutMs: 170, totalTimeoutMs: 2000 })
    assert.equal(sink.text(), parts.join(''), 'activity resets the idle timer without changing frame order')
    assert.equal(up.hits.length, 1)
  } finally { await up.close() }
}

export async function testSameModelHonorsConfiguredTotalTimeout() {
  const up = await upstream(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(frame([{ text: good }]))
    for (let i = 0; i < 16; i++) { await wait(30); if (res.destroyed) return; res.write(frame([{ text: 'progress' }])) }
    res.end(frame([{ text: 'late-result' }], { finishReason: 'STOP' }))
  })
  try {
    const sink = new Sink()
    await run(up, sink, { idleTimeoutMs: 1000, totalTimeoutMs: 180 })
    assert.equal(sink.text().includes('const result'), true)
    assert.equal(sink.text().includes('upstream stream interrupted'), true)
    assert.equal(sink.text().includes('late-result'), false)
    assert.equal(up.hits.length, 1)
  } finally { await up.close() }
}
