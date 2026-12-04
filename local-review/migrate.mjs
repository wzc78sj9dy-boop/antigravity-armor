import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, copyFileSync, renameSync, rmSync } from 'node:fs'
import { resolve, join, dirname, basename } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { runPasses } from '../src/layers/binary.mjs'
import { buildReplacement } from '../src/layers/ide.mjs'
import { installRules } from '../src/layers/rules.mjs'
import { installHooks } from '../src/layers/hooks.mjs'
import { loadConfig } from '../src/config.mjs'

const args = Object.fromEntries(process.argv.slice(3).map(x => x.replace(/^--/, '').split(/=(.*)/s).slice(0, 2)))
const state = resolve(args.state || join(dirname(fileURLToPath(import.meta.url)), 'state'))
const record = join(state, 'migration', 'manifest.json')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const save = (p, bytes) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, bytes) }
const writeJson = (p, value) => save(p, JSON.stringify(value, null, 2) + '\n')

function originals(purgeRoot) {
  const found = []
  for (const sub of ['state/purge/host-backups', 'state/antigravity2/purge/host-backups']) {
    const dir = join(purgeRoot, sub)
    if (!existsSync(dir)) continue
    for (const file of readdirSync(dir).filter(x => x.endsWith('.json'))) {
      const meta = JSON.parse(readFileSync(join(dir, file), 'utf8'))
      const path = join(dir, file.replace(/\.json$/, '.bak'))
      if (existsSync(path)) found.push({ ...meta, path })
    }
  }
  return found
}

if (process.argv[2] === 'prepare') {
  if (existsSync(record)) throw new Error('Existing migration manifest; inspect or roll it back first: ' + record)
  const purgeRoot = resolve(args.purge)
  const installRoot = resolve(args.install)
  const old = await import(pathToFileURL(join(purgeRoot, 'src/config.mjs')))
  const oldRules = await import(pathToFileURL(join(purgeRoot, 'src/layers/rules.mjs')))
  const oldCfg = old.loadConfig()
  const stock = originals(purgeRoot)
  const plan = { createdAt: new Date().toISOString(), purgeRoot, installRoot, state, files: [], renames: [] }
  const add = (target, bytes) => {
    const id = String(plan.files.length).padStart(2, '0') + '-' + basename(target)
    const before = existsSync(target) ? readFileSync(target) : null
    const beforePath = before === null ? null : join(state, 'migration/before', id)
    const afterPath = join(state, 'migration/after', id)
    if (beforePath) save(beforePath, before)
    save(afterPath, bytes)
    plan.files.push({ target, beforePath, beforeSha: before === null ? null : sha(before), afterPath, afterSha: sha(bytes) })
  }
  const mainRoot = oldCfg.antigravityRoot
  const secondRoot = join(process.env.USERPROFILE, '.gemini/dual-launch/app-antigravity2')
  for (const root of [mainRoot, secondRoot]) {
    for (const relative of ['resources/bin/language_server.exe', 'resources/app.asar']) {
      const target = join(root, relative)
      const source = stock.find(x => x.paths.some(p => resolve(p).toLowerCase() === resolve(target).toLowerCase()))
      if (!source) throw new Error('Missing original for ' + target)
      const input = readFileSync(source.path)
      if (sha(input) !== source.sha) throw new Error('Original hash mismatch: ' + source.path)
      let output
      if (relative.endsWith('.exe')) {
        const result = runPasses({ patchesFile: join(installRoot, 'patches/hosts/2.35.2/binary-patches.json'), binary: { maxLine: 1400 } }, input)
        if (!result.out.includes(Buffer.from('**[ARMOR v3]')) || result.report.edits === 0) throw new Error('Armor binary patch did not apply')
        output = result.out
      } else {
        output = Buffer.from(input)
        const find = Buffer.from(oldCfg.ide.endpointFind)
        const replacement = Buffer.from(buildReplacement(oldCfg))
        let start = 0, count = 0, at
        while ((at = output.indexOf(find, start)) >= 0) { replacement.copy(output, at); start = at + find.length; count++ }
        if (!count) throw new Error('Missing IDE endpoint anchor: ' + target)
      }
      if (output.length !== input.length) throw new Error('Host size changed: ' + target)
      add(target, output)
    }
  }
  for (const root of oldCfg.hooks.globalRoots) {
    const target = join(root.replace(/^~/, process.env.USERPROFILE), 'hooks.json')
    if (!existsSync(target)) continue
    const hooks = JSON.parse(readFileSync(target, 'utf8').replace(/^\uFEFF/, ''))
    for (const key of Object.keys(hooks)) if (key.startsWith('purge-')) delete hooks[key]
    add(target, Buffer.from(JSON.stringify(hooks, null, 2) + '\n'))
  }
  const agents = join(process.env.USERPROFILE, '.gemini/config/AGENTS.md')
  const backupDir = join(purgeRoot, 'state/backup')
  const candidates = readdirSync(backupDir).filter(x => x.endsWith('pre-rules-AGENTS.md')).sort().reverse()
  const originalRules = candidates.map(x => readFileSync(join(backupDir, x))).find(x => !x.includes(Buffer.from('# Global Rules — Antigravity-Purge')))
  if (!originalRules) throw new Error('No pre-Purge user rules backup')
  add(agents, originalRules)
  const gemini = join(process.env.USERPROFILE, '.gemini/Gemini.md')
  const current = readFileSync(gemini, 'utf8')
  const block = '\n\n' + oldCfg.rules.markers.geminiMd + '\n' + oldRules.RULES_HEADER + oldRules.purgeBody(oldCfg) + oldRules.RULES_OVERRIDES
  let cleanRules = current.replace(block, '')
  if (cleanRules.includes(oldCfg.rules.markers.geminiMd)) {
    const markerAt = current.indexOf(oldCfg.rules.markers.geminiMd)
    const suffix = current.slice(markerAt)
    const knownEnvelope = suffix.startsWith(oldCfg.rules.markers.geminiMd + '\n' + oldRules.RULES_HEADER)
      && suffix.endsWith(oldRules.RULES_OVERRIDES)
    if (!knownEnvelope) throw new Error('Purge rule envelope changed; inspect before removing it')
    cleanRules = current.slice(0, markerAt).replace(/\s+$/, '') + '\n'
  }
  add(gemini, Buffer.from(cleanRules))
  const skill = oldCfg.rules.skillFile.replace(/^~/, process.env.USERPROFILE)
  if (existsSync(skill)) plan.renames.push({ from: skill, to: skill + '.purge-disabled' })
  const launcher = join(process.env.USERPROFILE, '.gemini/dual-launch/launch-antigravity2.ps1')
  const launchText = readFileSync(launcher, 'utf8')
  const begin = launchText.indexOf('# Reuse the shared forwarding service;')
  const endMarker = "$env:APURGE_URL = 'http://127.0.0.1:50100'"
  const end = launchText.indexOf(endMarker, begin)
  if (begin < 0 || end < 0) throw new Error('Launcher migration anchor not found')
  const startup = join(installRoot, 'local-review/start.ps1').replace(/'/g, "''")
  const replacement = "$reviewStart = '" + startup + "'\r\n& powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File $reviewStart\r\nif ($LASTEXITCODE -ne 0) { throw 'Local review startup failed' }"
  add(launcher, Buffer.from(launchText.slice(0, begin) + replacement + launchText.slice(end + endMarker.length)))
  const config = JSON.parse(readFileSync(join(installRoot, 'armor.config.json'), 'utf8'))
  config.paths.antigravityRoot = mainRoot
  config.paths.geminiHome = oldCfg.geminiHome
  config.paths.dshHome = join(process.env.USERPROFILE, '.dsh')
  config.paths.stateDir = join(state, 'armor')
  config.hostVersion = '2.35.2'
  config.binary.expectedSize = oldCfg.binary.expectedSize
  config.binary.expectedSha256 = oldCfg.binary.expectedSha256
  config.divert.port = 50102
  config.divert.upstream = oldCfg.divert.upstream
  config.divert.model = ''; config.divert.target = ''; config.divert.keyRef = ''
  config.divert.modelRemap = {}
  config.divert.escalateModels = []; config.divert.escalateModel = ''; config.divert.forceModel = ''
  config.divert.rewriteFrom = false
  config.hooks.node = args.node || process.execPath
  config.hooks.workspaces = []
  config.rules.globalFiles = [gemini]
  config.rules.skillFile = join(process.env.USERPROFILE, '.gemini/config/skills/antigravity-armor/SKILL.md')
  plan.armorConfig = join(state, 'armor.config.json')
  add(plan.armorConfig, Buffer.from(JSON.stringify(config, null, 2) + '\n'))
  const newSkill = config.rules.skillFile
  add(newSkill, existsSync(newSkill) ? readFileSync(newSkill) : Buffer.alloc(0))
  writeJson(record, plan)
  console.log(JSON.stringify({ phase: 'prepared', manifest: record, files: plan.files.length, renames: plan.renames.length }))
} else if (process.argv[2] === 'apply') {
  const plan = JSON.parse(readFileSync(record, 'utf8'))
  for (const item of plan.files) {
    const current = existsSync(item.target) ? sha(readFileSync(item.target)) : null
    if (current !== item.beforeSha) throw new Error('Changed since preparation: ' + item.target)
  }
  for (const item of plan.files) save(item.target, readFileSync(item.afterPath))
  for (const item of plan.renames) renameSync(item.from, item.to)
  process.env.AARMOR_CONFIG = plan.armorConfig
  const cfg = loadConfig()
  installRules(cfg, { apply: true, workspaces: [] })
  installHooks(cfg, { apply: true, workspaces: [] })
  plan.appliedAt = new Date().toISOString()
  writeJson(record, plan)
  console.log(JSON.stringify({ phase: 'applied', files: plan.files.length, purgeFilesRetained: true }))
} else if (process.argv[2] === 'rollback') {
  const plan = JSON.parse(readFileSync(record, 'utf8'))
  for (const item of plan.files) {
    if (item.beforePath) copyFileSync(item.beforePath, item.target)
    else if (existsSync(item.target)) rmSync(item.target)
  }
  for (const item of plan.renames) if (existsSync(item.to)) renameSync(item.to, item.from)
  console.log(JSON.stringify({ phase: 'rolled-back', files: plan.files.length }))
} else throw new Error('Use prepare, apply or rollback')
