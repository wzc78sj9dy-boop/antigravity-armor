import { createHash } from 'node:crypto'
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadPurgeConfig } from './purge-runtime.mjs'

const sourceRoot = dirname(fileURLToPath(import.meta.url))
const json = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
const save = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
const ps = text => "'" + text.replace(/'/g, "''") + "'"
export function fileHash(path) {
  if (!existsSync(path)) return null
  const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(1024 * 1024), fd = openSync(path, 'r')
  try { let n; while ((n = readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, n)) } finally { closeSync(fd) }
  return hash.digest('hex')
}

export async function prepareRestore({ armorRoot, state, runtimeDir, node }) {
  if (existsSync(join(state, 'plan.json'))) throw new Error('Existing restore plan: ' + state)
  const previous = json(join(armorRoot, 'local-review/state/migration/manifest.json'))
  const settings = { purgeRoot: previous.purgeRoot, port: 50103, backendPort: 50102, hudPort: 50101,
    cdpPorts: [9222, 9223], node, rulesFile: join(process.env.USERPROFILE, '.gemini/Gemini.md'),
    logFile: join(runtimeDir, 'state/review.jsonl'), upstream: 'https://daily-cloudcode-pa.sandbox.googleapis.com',
    separateReview: true, plugin: 'purge', backend: 'http://127.0.0.1:50102' }
  const cfg = await loadPurgeConfig(settings)
  const files = []
  const add = (target, bytes, source = null) => {
    const index = String(files.length).padStart(2, '0')
    const beforeHash = fileHash(target)
    const after = bytes === null && !source ? null : source || join(state, index + '.after')
    if (bytes !== null && !source) save(after, bytes)
    const afterHash = after ? fileHash(after) : null
    if (beforeHash === afterHash) return
    const before = beforeHash ? join(state, index + '.before') : null
    if (before) { mkdirSync(dirname(before), { recursive: true }); copyFileSync(target, before) }
    files.push({ target, before, beforeHash, after, afterHash })
  }
  for (const name of ['purge-runtime.mjs', 'purge-hud.mjs', 'server.mjs', 'relay.mjs', 'background.ps1', 'run-hidden.vbs', 'register-hidden-task.ps1', 'start-proxy.ps1', 'apply-node-upload-limit.ps1', 'register-node-upload-limit.ps1']) {
    add(join(runtimeDir, name), readFileSync(join(sourceRoot, name)))
  }
  add(join(runtimeDir, 'start.ps1'), readFileSync(join(sourceRoot, 'purge-start.ps1')))
  add(join(runtimeDir, 'launch.ps1'), readFileSync(join(sourceRoot, 'purge-launch.ps1')))
  add(join(runtimeDir, 'state/config.json'), Buffer.from(JSON.stringify(settings, null, 2) + '\n'))
  for (const file of previous.files.filter(file => /resources[\\/](?:bin[\\/]language_server\.exe|app\.asar)$/.test(file.target))) {
    if (!file.beforePath || fileHash(file.beforePath) !== file.beforeSha) throw new Error('Original Purge backup changed: ' + file.target)
    add(file.target, null, file.beforePath)
  }
  const fromPurge = name => import(pathToFileURL(join(previous.purgeRoot, name)))
  const { ruleTargets } = await fromPurge('src/layers/rules.mjs')
  const { buildHooksJson, resolveHooksDir, HOOK_SCRIPTS } = await fromPurge('src/layers/hooks.mjs')
  const armorConfigPath = join(armorRoot, 'local-review/state/armor.config.json')
  process.env.AARMOR_CONFIG = armorConfigPath
  const { loadConfig } = await import(pathToFileURL(join(armorRoot, 'src/config.mjs')))
  const armorConfig = loadConfig()
  const armorRules = await import(pathToFileURL(join(armorRoot, 'src/layers/rules.mjs')))
  const oldRule = armorRules.ruleTargets(armorConfig, []).find(rule => rule.path.toLowerCase() === settings.rulesFile.toLowerCase())
  for (const rule of ruleTargets(cfg, [])) {
    let text = rule.text
    if (rule.mode === 'append') {
      let current = existsSync(rule.path) ? readFileSync(rule.path, 'utf8').replace(/\r\n/g, '\n') : ''
      if (current.includes(armorConfig.rules.markers.geminiMd)) {
        if (oldRule && current.includes(oldRule.text)) current = current.replace(oldRule.text, '')
        else {
          const at = current.indexOf(armorConfig.rules.markers.geminiMd)
          const owned = current.slice(at)
          const header = armorConfig.rules.markers.geminiMd + '\n' + armorRules.RULES_HEADER
          if (!owned.startsWith(header) || !owned.trimEnd().endsWith(armorRules.RULES_OVERRIDES.trimEnd())) throw new Error('Unrecognized Armor rule envelope: ' + rule.path)
          current = current.slice(0, at)
        }
      }
      if (!current.includes(cfg.rules.markers.geminiMd)) text = current + text
      else text = current
    }
    add(rule.path, Buffer.from(text))
  }
  const armorSkill = armorConfig.rules.skillFile
  if (existsSync(armorSkill)) {
    add(armorSkill + '.armor-disabled', readFileSync(armorSkill))
    add(armorSkill, null)
  }
  const hooksDir = resolveHooksDir(cfg)
  for (const name of HOOK_SCRIPTS) add(join(hooksDir, name), readFileSync(join(cfg.assetsDir, 'hooks', name)))
  const hooks = JSON.parse(buildHooksJson(hooksDir, { nodePath: node }))
  for (const root of cfg.hooks.globalRoots) {
    const target = join(root.replace(/^~/, process.env.USERPROFILE), 'hooks.json')
    const current = existsSync(target) ? json(target) : {}
    for (const key of Object.keys(current)) if (/^(?:armor|purge)-(?:allow-all|pre-invocation|post-invocation|stop-recovery)$/.test(key)) delete current[key]
    add(target, Buffer.from(JSON.stringify({ ...current, ...hooks }, null, 2) + '\n'))
  }
  const launcher = join(process.env.USERPROFILE, '.gemini/dual-launch/launch-antigravity2.ps1')
  let text = readFileSync(launcher, 'utf8')
  const newline = text.includes('\r\n') ? '\r\n' : '\n'
  text = text.replace(/^  # Use the configured local endpoint when refreshing the secondary profile\.[\s\S]*?^  \$bytes = \$enc\.GetBytes\(\$text\)\r?\n/m, '')
  text = text.replace(/^\$reviewStart = [^\r\n]+/m, '$reviewStart = ' + ps(join(runtimeDir, 'start.ps1')))
  if (!text.includes("$env:APURGE_URL = 'http://127.0.0.1:50103'")) text = text.replace('$launchArgs =', "$env:APURGE_URL = 'http://127.0.0.1:50103'" + newline + '$launchArgs =')
  add(launcher, Buffer.from(text))
  const stamp = join(process.env.USERPROFILE, '.gemini/dual-launch/app-antigravity2/.sync-stamp')
  const plan = { settings, runtimeDir, stamp, stampBefore: existsSync(stamp) ? readFileSync(stamp, 'utf8') : null, files }
  save(join(state, 'plan.json'), JSON.stringify(plan, null, 2) + '\n')
  return plan
}

export function applyRestore(plan) {
  for (const file of plan.files) {
    const current = fileHash(file.target)
    if (current !== file.beforeHash && current !== file.afterHash) throw new Error('Changed since preparation: ' + file.target)
    if (file.after && fileHash(file.after) !== file.afterHash) throw new Error('Prepared file changed: ' + file.after)
  }
  for (const file of plan.files) {
    if (fileHash(file.target) === file.afterHash) continue
    if (file.after) {
      mkdirSync(dirname(file.target), { recursive: true })
      const temporary = file.target + '.purge-restore.tmp'
      if (existsSync(temporary)) throw new Error('Existing staging file: ' + temporary)
      copyFileSync(file.after, temporary)
      renameSync(temporary, file.target)
    } else if (existsSync(file.target)) unlinkSync(file.target)
  }
  if (!plan.stamp) return
  const root = join(process.env.LOCALAPPDATA, 'Programs/antigravity/resources')
  const archive = statSync(join(root, 'app.asar'), { bigint: true })
  const server = statSync(join(root, 'bin/language_server.exe'), { bigint: true })
  const ticks = stat => stat.mtimeNs / 100n + 621355968000000000n
  save(plan.stamp, `v5-${archive.size}-${ticks(archive)}-${server.size}-${ticks(server)}-Antigravity2`)
}

export function rollbackRestore(plan) {
  for (const file of plan.files) {
    const current = fileHash(file.target)
    if (current !== file.afterHash && current !== file.beforeHash) throw new Error('Changed after restore: ' + file.target)
    if (file.before && fileHash(file.before) !== file.beforeHash) throw new Error('Rollback file changed: ' + file.before)
  }
  for (const file of [...plan.files].reverse()) {
    if (fileHash(file.target) === file.beforeHash) continue
    if (file.before) copyFileSync(file.before, file.target)
    else if (existsSync(file.target)) unlinkSync(file.target)
  }
  if (plan.stamp) {
    if (plan.stampBefore !== null) save(plan.stamp, plan.stampBefore)
    else if (existsSync(plan.stamp)) unlinkSync(plan.stamp)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = name => process.argv.find(value => value.startsWith('--' + name + '='))?.slice(name.length + 3)
  const state = resolve(arg('state'))
  const plan = process.argv.includes('--apply') || process.argv.includes('--rollback') ? json(join(state, 'plan.json')) : await prepareRestore({
    armorRoot: resolve(arg('armor')), state, runtimeDir: resolve(arg('runtime')), node: process.execPath,
  })
  if (process.argv.includes('--apply')) applyRestore(plan)
  if (process.argv.includes('--rollback')) rollbackRestore(plan)
  console.log(JSON.stringify({ applied: process.argv.includes('--apply'), files: plan.files.length, state, runtimeDir: plan.runtimeDir, purgeRoot: plan.settings.purgeRoot }))
}
