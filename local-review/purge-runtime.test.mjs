import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startPurgeServices } from './purge-runtime.mjs'
import { fileHash, applyRestore, rollbackRestore } from './restore-purge.mjs'

test('Purge runtime keeps the standalone route and forwards streaming bytes', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'purge-runtime-'))
  const save = (name, text) => { const path = join(folder, name); mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text) }
  save('src/config.mjs', 'export function loadConfig(o={}) { return { paths:{}, stateDir:"unused", logDir:"unused", ...o } }')
  save('src/layers/divert.mjs', 'import http from "node:http"; export function startDivert(c,o) { const s=http.createServer((q,r)=>{r.writeHead(200,{"content-type":"text/event-stream"});r.write("first\\n");setTimeout(()=>r.end("second\\n"),20)});return new Promise(a=>s.listen(o.port,"127.0.0.1",()=>a(s))) }')
  save('src/hud/control.mjs', 'import http from "node:http"; export function createHudServer(){ return {server:http.createServer((q,r)=>r.end("hud")),token:"fixture"} }')
  save('src/hud/cdp.mjs', 'export async function attachAll(){return []}')
  save('src/purge/reapply.mjs', 'export async function ensurePurge(){return {ok:true}}')
  const reservations = await Promise.all([0, 1, 2].map(() => new Promise(accept => { const server = http.createServer(); server.listen(0, '127.0.0.1', () => accept(server)) })))
  const [port, backendPort, hudPort] = reservations.map(server => server.address().port)
  await Promise.all(reservations.map(server => new Promise(accept => server.close(accept))))
  let runtime
  try {
    runtime = await startPurgeServices({ purgeRoot: folder, port, backendPort, hudPort, cdpPorts: [], rulesFile: join(folder, 'rules.md'), logFile: join(folder, 'logs/review.jsonl'), node: process.execPath })
    const status = await (await fetch(`http://127.0.0.1:${port}/_local-review/status`)).json()
    assert.equal(status.plugin, 'purge')
    assert.equal(status.backend, `http://127.0.0.1:${backendPort}`)
    const response = await fetch(`http://127.0.0.1:${port}/echo`, { method: 'POST', body: 'fixture' })
    assert.equal(await response.text(), 'first\nsecond\n')
    assert.equal(await (await fetch(`http://127.0.0.1:${hudPort}`)).text(), 'hud')
    await runtime.close()
    runtime = await startPurgeServices({ purgeRoot: folder, port, backendPort, hudPort, cdpPorts: [], rulesFile: join(folder, 'rules.md'), logFile: join(folder, 'logs/review.jsonl'), node: process.execPath, separateReview: true })
    assert.equal(runtime.servers.length, 2)
  } finally {
    await runtime?.close()
    rmSync(folder, { recursive: true, force: true })
  }
})

test('restore refuses intervening edits and rollback recovers original files', () => {
  const folder = mkdtempSync(join(tmpdir(), 'purge-restore-'))
  try {
    const target = join(folder, 'target'), before = join(folder, 'before'), after = join(folder, 'after')
    writeFileSync(target, 'old'); writeFileSync(before, 'old'); writeFileSync(after, 'new')
    const plan = { files: [{ target, before, beforeHash: fileHash(before), after, afterHash: fileHash(after) }] }
    writeFileSync(target, 'intervening')
    assert.throws(() => applyRestore(plan), /Changed since preparation/)
    writeFileSync(target, 'old')
    applyRestore(plan)
    applyRestore(plan)
    assert.equal(readFileSync(target, 'utf8'), 'new')
    rollbackRestore(plan)
    rollbackRestore(plan)
    assert.equal(readFileSync(target, 'utf8'), 'old')
    const created = join(folder, 'created')
    const newPlan = { files: [{ target: created, before: null, beforeHash: null, after, afterHash: fileHash(after) }] }
    applyRestore(newPlan)
    rollbackRestore(newPlan)
    assert.equal(existsSync(created), false)
  } finally { rmSync(folder, { recursive: true, force: true }) }
})
