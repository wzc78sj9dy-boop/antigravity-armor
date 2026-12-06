import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadArmorConfig, startArmorServices } from './armor-runtime.mjs'

function fixture() {
  const folder = mkdtempSync(join(tmpdir(), 'armor-runtime-'))
  const save = (name, value) => {
    const path = join(folder, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, value)
    return path
  }
  const baseline = {
    paths: { antigravityRoot: 'previous-host', geminiHome: 'previous-home', dshHome: 'kept-dsh', convRoots: ['previous-conversations'], stateDir: join(folder, 'state') },
    binary: { relative: 'resources/bin/language_server.exe' },
    ide: { relative: 'resources/app.asar', endpointBase: 'previous-endpoint' },
    divert: { port: 50102, model: 'kept-model', target: '', keyRef: '', stream: true, streamMinChars: 64, maxAttempts: 2, modelRemap: {}, idleTimeoutMs: 120000, totalTimeoutMs: 600000 },
    hud: { port: 50101, enabled: true },
    hooks: { globalRoots: ['previous-hooks'], workspaces: [], node: 'previous-node' },
    rules: { globalFiles: ['previous-rules'], skillFile: 'previous-skill', workspaceRule: '.agents/rules/00-armor.md' },
    controller: { maxInjectionsPerTurn: 2 },
    inject: { enabled: true, lane: 'neutral' },
    purge: { autoEnsure: true },
  }
  const armorConfig = save('private-armor.json', '\uFEFF' + JSON.stringify(baseline))
  save('src/config.mjs', `import { readFileSync } from 'node:fs'; import { join } from 'node:path';
    export function loadConfig(overrides = {}) {
      const raw = { ...JSON.parse(readFileSync(process.env.AARMOR_CONFIG, 'utf8').replace(/^\\uFEFF/, '')), ...overrides }
      return { ...raw, raw, stateDir: raw.paths.stateDir, logDir: join(raw.paths.stateDir, 'logs') }
    }`)
  return { folder, save, baseline, settings: { armorRoot: folder, armorConfig, logFile: join(folder, 'review.jsonl') } }
}

test('Armor configuration preserves its selected baseline while routing private paths', async () => {
  const { folder, baseline, settings } = fixture()
  const previous = process.env.AARMOR_CONFIG
  process.env.AARMOR_CONFIG = join(folder, 'unrelated-missing-config.json')
  try {
    const before = readFileSync(settings.armorConfig)
    const defaults = await loadArmorConfig(settings)
    assert.deepEqual(defaults.raw, baseline)
    assert.equal(process.env.AARMOR_CONFIG, join(folder, 'unrelated-missing-config.json'))
    const options = { ...settings, hostRoot: 'private-host', geminiHome: 'private-home', stateDir: 'private-state', convRoots: ['private-conversations'], hookRoots: [], skillFile: 'private-skill', rulesFile: 'private-rules', node: process.execPath, port: 50103, backendPort: 50104, hudPort: 50105 }
    const cfg = await loadArmorConfig(options)
    assert.deepEqual(cfg.paths, { ...baseline.paths, antigravityRoot: options.hostRoot, geminiHome: options.geminiHome, stateDir: options.stateDir, convRoots: options.convRoots })
    assert.deepEqual(cfg.divert, { ...baseline.divert, port: options.backendPort })
    assert.deepEqual(cfg.ide, { ...baseline.ide, endpointBase: 'http://127.0.0.1:50103' })
    assert.deepEqual(cfg.hud, { ...baseline.hud, port: options.hudPort })
    assert.deepEqual(cfg.hooks, { ...baseline.hooks, node: process.execPath, globalRoots: [] })
    assert.deepEqual(cfg.rules, { ...baseline.rules, globalFiles: ['private-rules'], skillFile: 'private-skill' })
    assert.deepEqual(cfg.controller, baseline.controller)
    assert.deepEqual(cfg.inject, baseline.inject)
    assert.deepEqual((await loadArmorConfig({ ...settings, convRoots: [] })).paths.convRoots, [])
    assert.ok(readFileSync(settings.armorConfig).equals(before))
  } finally {
    if (previous === undefined) delete process.env.AARMOR_CONFIG
    else process.env.AARMOR_CONFIG = previous
    rmSync(folder, { recursive: true, force: true })
  }
})

test('Armor runtime streams through its backend without ensure and only attaches configured CDP ports', async () => {
  const { folder, save, settings } = fixture()
  save('src/layers/divert.mjs', 'import http from "node:http"; export function startDivert(c,o) { const server=http.createServer((q,r)=>{r.writeHead(200,{"content-type":"text/event-stream"});r.write("first\\n");setTimeout(()=>r.end("second\\n"),20)});return new Promise(resolve=>server.listen(o.port,"127.0.0.1",()=>resolve(server))) }')
  save('src/hud/control.mjs', 'import http from "node:http"; export function createHudServer(){return {server:http.createServer((q,r)=>r.end("hud")),token:"fixture"}}')
  save('src/hud/cdp.mjs', 'export const ports=[]; export async function attachAll(cfg,token,{port}){ports.push(port);return []}')
  save('src/purge/reapply.mjs', 'throw new Error("ensure module must not be imported")')
  save('src/cli.mjs', 'throw new Error("installer must not be imported")')
  let runtime
  try {
    runtime = await startArmorServices({ ...settings, port: 0, backendPort: 0, hudPort: 0, cdpPorts: [9222], autoEnsure: true })
    const [backend, hud, review] = runtime.servers
    const status = await (await fetch(`http://127.0.0.1:${review.address().port}/_local-review/status`)).json()
    assert.equal(status.plugin, 'armor')
    assert.equal(status.backend, `http://127.0.0.1:${backend.address().port}`)
    const response = await fetch(`http://127.0.0.1:${review.address().port}/echo`, { method: 'POST', body: 'fixture' })
    assert.equal(await response.text(), 'first\nsecond\n')
    assert.equal(await (await fetch(`http://127.0.0.1:${hud.address().port}`)).text(), 'hud')
    const cdp = await import(pathToFileURL(join(folder, 'src/hud/cdp.mjs')))
    assert.deepEqual(cdp.ports, [9222])
    await runtime.close()
    cdp.ports.length = 0
    runtime = await startArmorServices({ ...settings, port: 0, backendPort: 0, hudPort: 0, separateReview: true })
    assert.equal(runtime.servers.length, 2)
    assert.deepEqual(cdp.ports, [])
  } finally {
    await runtime?.close()
    rmSync(folder, { recursive: true, force: true })
  }
})
