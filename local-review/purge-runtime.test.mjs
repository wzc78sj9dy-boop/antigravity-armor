import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadPurgeConfig, startPurgeServices } from './purge-runtime.mjs'
import { fileHash, applyRestore, rollbackRestore } from './restore-purge.mjs'

test('Purge configuration routes optional profile paths without losing defaults', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'purge-profile-'))
  const defaults = {
    paths: { antigravityRoot: 'host', geminiHome: 'shared', convRoots: ['shared-conversations'] },
    stateDir: 'shared-state',
    hooks: { globalRoots: ['shared-hooks'], includeWorkspaces: false },
    rules: { globalFiles: ['shared-rules'], skillFile: 'shared-skill', workspaceRule: '.agents/rules/purge.md' },
  }
  try {
    mkdirSync(join(folder, 'src'))
    writeFileSync(join(folder, 'src/config.mjs'), `const defaults=${JSON.stringify(defaults)}; export function loadConfig(o={}) { return { ...defaults, ...o } }`)
    const settings = { purgeRoot: folder, port: 50103, backendPort: 50102, hudPort: 50101, node: process.execPath, rulesFile: 'rules.md' }
    const shared = await loadPurgeConfig(settings)
    assert.deepEqual(shared.paths, { ...defaults.paths, stateDir: defaults.stateDir })
    assert.deepEqual(shared.hooks.globalRoots, defaults.hooks.globalRoots)
    assert.equal(shared.rules.skillFile, defaults.rules.skillFile)
    const isolated = await loadPurgeConfig({ ...settings, stateDir: 'private-state', geminiHome: 'private-home', convRoots: ['profile-2-conversations'], hookRoots: ['private-hooks'], skillFile: 'private-skill' })
    assert.deepEqual(isolated.paths, { antigravityRoot: 'host', stateDir: 'private-state', geminiHome: 'private-home', convRoots: ['profile-2-conversations'] })
    assert.deepEqual(isolated.hooks, { ...defaults.hooks, node: process.execPath, globalRoots: ['private-hooks'] })
    assert.deepEqual(isolated.rules, { ...defaults.rules, globalFiles: ['rules.md'], skillFile: 'private-skill' })
    const empty = await loadPurgeConfig({ ...settings, convRoots: [], hookRoots: [] })
    assert.deepEqual(empty.paths.convRoots, [])
    assert.deepEqual(empty.hooks.globalRoots, [])
  } finally { rmSync(folder, { recursive: true, force: true }) }
})

test('Purge runtime keeps the standalone route and forwards streaming bytes', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'purge-runtime-'))
  const save = (name, text) => { const path = join(folder, name); mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text) }
  save('src/config.mjs', 'export function loadConfig(o={}) { return { paths:{}, stateDir:"unused", logDir:"unused", ...o } }')
  save('src/layers/divert.mjs', 'import http from "node:http"; export function startDivert(c,o) { const s=http.createServer((q,r)=>{r.writeHead(200,{"content-type":"text/event-stream"});r.write("first\\n");setTimeout(()=>r.end("second\\n"),20)});return new Promise(a=>s.listen(o.port,"127.0.0.1",()=>a(s))) }')
  save('src/hud/control.mjs', 'import http from "node:http"; export function createHudServer(){ return {server:http.createServer((q,r)=>{if(q.url==="/slow") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1000);r.end("hud")}),token:"fixture"} }')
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
    const started = Date.now()
    const slowHud = fetch(`http://127.0.0.1:${hudPort}/slow`).then(response => response.text())
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/echo`)).text(), 'first\nsecond\n')
    assert.ok(Date.now() - started < 700, 'HUD diagnostics must not block request forwarding')
    assert.equal(await slowHud, 'hud')
    const previousWorker = runtime.hudWorker
    await previousWorker.terminate()
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/echo`)).text(), 'first\nsecond\n')
    const deadline = Date.now() + 5000
    while ((!runtime.hudWorker || runtime.hudWorker === previousWorker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20))
    assert.ok(runtime.hudWorker && runtime.hudWorker !== previousWorker, 'HUD worker should recover independently')
    await runtime.close()
    runtime = await startPurgeServices({ purgeRoot: folder, port, backendPort, hudPort, cdpPorts: [], rulesFile: join(folder, 'rules.md'), logFile: join(folder, 'logs/review.jsonl'), node: process.execPath, separateReview: true })
    assert.equal(runtime.servers.length, 1)
    assert.ok(runtime.hudWorker.threadId > 0)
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
