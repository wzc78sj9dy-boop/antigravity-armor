import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { startPurgeServices } from './purge-runtime.mjs'
import { apply, hashFile } from './restore-purge.mjs'

test('Purge serves through the independent endpoint and preserves local review handling', async () => {
  const root = mkdtempSync(join(tmpdir(), 'purge runtime '))
  const write = (path, text) => { const file = join(root, path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
  write('src/config.mjs', 'export const loadConfig=(cfg={})=>({ide:{},divert:{},hud:{},hooks:{},rules:{},logDir:' + JSON.stringify(root) + ',...cfg});')
  write('src/layers/divert.mjs', 'import http from "node:http"; export async function startDivert(cfg,{port}){const s=http.createServer((req,res)=>{res.setHeader("content-type","application/json");res.end(JSON.stringify({plugin:"purge",path:req.url}))});await new Promise(r=>s.listen(port,"127.0.0.1",r));return s;}')
  write('src/hud/control.mjs', 'import http from "node:http"; export const createHudServer=()=>({token:"fixture",server:http.createServer((q,s)=>s.end("hud"))});')
  write('src/hud/cdp.mjs', 'export const attachAll=async()=>[];')
  write('src/purge/reapply.mjs', 'export async function ensurePurge(){}')
  let runtime
  try {
    runtime = await startPurgeServices({ purgeRoot: root, port: 0, backendPort: 0, hudPort: 0, cdpPorts: [], rulesFile: join(root, 'rules'), logFile: join(root, 'events') })
    const base = 'http://127.0.0.1:' + runtime.servers[2].address().port
    const health = await (await fetch(base + '/_local-review/status')).json()
    assert.equal(health.plugin, 'purge')
    assert.deepEqual(await (await fetch(base + '/test-route')).json(), {plugin:'purge',path:'/test-route'})
    const response = await fetch(base + '/v1internal:streamGenerateContent', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({request:{systemInstruction:{parts:[{text:'You are a safety pre-filter overseeing an AI coding agent.'}]}}})})
    assert.equal(response.status, 200)
    assert.match(await response.text(), /local-review-/)
    assert.equal(runtime.cfg.rules.globalFiles.length, 1)
  } finally { await runtime?.close(); rmSync(root, {recursive:true,force:true}) }
})

test('Purge migration rollback restores files and rejects concurrent edits', () => {
  const root = mkdtempSync(join(tmpdir(), 'purge rollback '))
  const file = join(root, 'settings.json'), before = join(root, 'before'), after = join(root, 'after')
  writeFileSync(file, 'before'); writeFileSync(before, 'before'); writeFileSync(after, 'after')
  const stampPath = join(root, 'stamp')
  writeFileSync(stampPath, 'old'); writeFileSync(join(root, 'stamp-before'), 'old'); writeFileSync(join(root, 'stamp-after'), 'old')
  const files=[{target:file,beforePath:before,beforeSha:hashFile(before),afterPath:after,afterSha:hashFile(after)},
    {target:stampPath,beforePath:join(root,'stamp-before'),beforeSha:hashFile(stampPath),afterPath:join(root,'stamp-after'),afterSha:hashFile(stampPath)}]
  mkdirSync(join(root,'host/resources/bin'),{recursive:true})
  writeFileSync(join(root,'host/resources/app.asar'),'fixture'); writeFileSync(join(root,'host/resources/bin/language_server.exe'),'fixture')
  writeFileSync(join(root,'manifest.json'),JSON.stringify({files,stampPath,primaryRoot:join(root,'host')}))
  try {
    apply(root)
    assert.equal(readFileSync(file,'utf8'),'after')
    writeFileSync(file,'concurrent edit')
    assert.throws(()=>apply(root,true),/File changed/)
    writeFileSync(file,'after')
    apply(root,true)
    assert.equal(readFileSync(file,'utf8'),'before')
    assert.equal(readFileSync(stampPath,'utf8'),'old')
  } finally { rmSync(root,{recursive:true,force:true}) }
})
