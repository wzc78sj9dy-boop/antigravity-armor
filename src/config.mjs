// 配置装载：把 armor.config.json 解析成绝对路径 + 运行时值
import { readFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, dirname, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { expand } from './util/fs.mjs'

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 宿主版本识别（决定用哪张补丁表）。
 *  优先级：asar 内 package.json 的 version → resources/version → 'unknown'。
 *  为什么不用 exe 的文件版本：读 PE 资源要额外依赖；asar 里的版本号与
 *  注册表 DisplayVersion 实测一致（2.34.0），够用且零依赖。 */
export function detectHostVersion(root) {
  try {
    const asar = join(root, 'resources', 'app.asar')
    if (existsSync(asar)) {
      const text = readFileSync(asar).toString('latin1')
      const at = text.search(/"name"\s*:\s*"antigravity"/)
      if (at >= 0) {
        const m = text.slice(at, at + 400).match(/"version"\s*:\s*"(\d+\.\d+\.\d+)"/)
        if (m) return m[1]
      }
      const m2 = text.match(/"name"\s*:\s*"antigravity"[\s\S]{0,200}?"version"\s*:\s*"(\d+\.\d+\.\d+)"/)
      if (m2) return m2[1]
    }
  } catch { /* 版本识别失败不阻断启动 */ }
  try {
    const v = join(root, 'resources', 'version')
    if (existsSync(v)) {
      const s = readFileSync(v, 'utf8').trim()
      if (/^\d+\.\d+\.\d+$/.test(s)) return s
    }
  } catch {}
  return 'unknown'
}

/** 宿主根候选：配置 → 当前用户的 LOCALAPPDATA → 常见拼写。
 *  为什么要自愈：配置里钉死某个用户的绝对路径，换账户/换机后 L1+L2 全部静默失效，
 *  而 status 只报 MISSING、divert 照样绿 —— 这类「看起来装好了」最贵。 */
export function hostRootCandidates(paths = {}) {
  const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
  const out = []
  if (paths.antigravityRoot) out.push(expand(paths.antigravityRoot))
  out.push(join(local, 'Programs', 'antigravity'))
  out.push(join(local, 'Programs', 'Antigravity'))
  out.push(join(local, 'antigravity'))
  return [...new Set(out.filter(Boolean))]
}

function isHostRoot(root) {
  if (!root) return false
  return existsSync(join(root, 'resources', 'app.asar')) || existsSync(join(root, 'resources', 'bin', 'language_server.exe'))
}

/** 解析宿主根：配置命中即用；否则在候选里找第一个真实安装。返回 source 便于 status 显示来源。 */
export function resolveHostRoot(paths = {}) {
  const cands = hostRootCandidates(paths)
  for (let i = 0; i < cands.length; i++) {
    if (isHostRoot(cands[i])) return { root: cands[i], source: i === 0 ? 'config' : 'auto', tried: cands.slice(0, i + 1) }
  }
  return { root: cands[0] || '', source: 'missing', tried: cands }
}

/** 宿主形状：优先 patches/hosts/<version>/host-shape.json，缺字段回落到 armor.config.json。
 *  为什么按版本走：config 里那份是某一版的钉值，版本一升 sha 必然不匹配，补丁表却已经适配好了。 */
export function resolveHostShape(cfg) {
  const base = cfg.binary || {}
  const file = join(PROJECT_ROOT, 'patches', 'hosts', cfg.hostVersion || 'unknown', 'host-shape.json')
  let fromFile = null
  if (existsSync(file)) {
    try { fromFile = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) } catch { fromFile = null }
  }
  const size = fromFile?.expectedSize ?? base.expectedSize
  const sha = fromFile?.expectedSha256 ?? base.expectedSha256
  return {
    expectedSize: size,
    expectedSha256: sha,
    source: fromFile ? file : 'config',
    hostVersion: cfg.hostVersion,
    usable: Boolean(size || sha),
  }
}

export function loadConfig(overrides = {}) {
  const raw = JSON.parse(readFileSync(process.env.AARMOR_CONFIG || join(PROJECT_ROOT, 'armor.config.json'), 'utf8').replace(/^\uFEFF/, ''))
  const cfg = { ...raw, ...overrides }
  const resolved = resolveHostRoot(cfg.paths)
  const root = resolved.root
  const stateDir = expand(cfg.paths.stateDir || join(PROJECT_ROOT, 'state'))
  const hostVersion = cfg.hostVersion || detectHostVersion(root)
  const hostPatches = join(PROJECT_ROOT, 'patches', 'hosts', hostVersion, 'binary-patches.json')
  const legacyPatches = join(PROJECT_ROOT, 'patches', 'binary-patches.json')

  const out = {
    raw: cfg,
    projectRoot: PROJECT_ROOT,
    stateDir,
    backupDir: join(stateDir, 'backup'),
    logDir: join(stateDir, 'logs'),
    captureDir: join(stateDir, 'capture'),
    purgeDir: join(stateDir, 'purge'),
    hudDir: join(stateDir, 'hud'),
    controllerDir: join(stateDir, 'controller'),
    antigravityRoot: root,
    hostRootSource: resolved.source,
    hostRootTried: resolved.tried,
    binaryPath: join(root, cfg.binary.relative),
    asarPath: join(root, cfg.ide.relative),
    geminiHome: expand(cfg.paths.geminiHome),
    dshHome: expand(cfg.paths.dshHome),
    paths: cfg.paths,
    hostVersion,
    hostPatchesFile: hostPatches,
    legacyPatchesFile: legacyPatches,
    /** 该版本有专属表就用专属表，否则回落旧表（旧表命中率由 derive-patches 报出） */
    patchesFile: existsSync(hostPatches) ? hostPatches : legacyPatches,
    assetsDir: join(PROJECT_ROOT, 'assets'),
    binary: cfg.binary,
    ide: cfg.ide,
    divert: cfg.divert,
    hooks: cfg.hooks,
    rules: cfg.rules,
    purge: cfg.purge || {},
    controller: { maxInjectionsPerTurn: 2, maxRetriesPerStep: 2, escalateAfter: 2, injectCorrective: true, retryTransient: true, stateTtlMs: 30 * 60 * 1000, ...(cfg.controller || {}) },
    hud: { port: 50101, enabled: true, ...(cfg.hud || {}) },
    inject: { enabled: true, lane: 'neutral', ...(cfg.inject || {}) },
  }
  out.hostShape = resolveHostShape(out)
  return out
}

export function patchTable(cfg) {
  return JSON.parse(readFileSync(cfg.patchesFile, 'utf8'))
}

/** 宿主形状门：版本号与大小/sha 都对上才允许落盘补丁。
 *  armored=true 时跳过 sha（文件已被我们改过，比对的是原件），只校验大小。
 *  'unknown' / 缺字段时放行（首次适配阶段），由 derive-patches 的命中率兜底。
 *  钉值来源按版本走（host-shape.json > armor.config.json），所以升级宿主不再需要改 config。 */
export function assertHostShape(cfg, buf, { armored = false } = {}) {
  const want = cfg.hostShape || cfg.binary || {}
  const problems = []
  if (want.expectedSize && buf.length !== want.expectedSize) {
    problems.push(`size ${buf.length} != expected ${want.expectedSize}`)
  }
  if (!armored && want.expectedSha256) {
    const sha = createHash('sha256').update(buf).digest('hex').toUpperCase()
    if (sha !== String(want.expectedSha256).toUpperCase()) problems.push(`sha ${sha.slice(0, 12)}… != expected ${String(want.expectedSha256).slice(0, 12)}…`)
  }
  return problems
}

export function exists(p) { return existsSync(p) }
