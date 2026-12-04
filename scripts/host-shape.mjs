// 采集/校验当前宿主的形状钉值 —— 换版本后跑一次，L1 就不再需要改 armor.config.json
//   node scripts/host-shape.mjs            # 打印，并写入 patches/hosts/<version>/host-shape.json
//   node scripts/host-shape.mjs --check    # 只校验（形状对不上退 1，可进 CI）
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, dirname } from 'node:path'
import { loadConfig, resolveHostShape, PROJECT_ROOT } from '../src/config.mjs'
import { expand } from '../src/util/fs.mjs'

const cfg = loadConfig()
const check = process.argv.includes('--check')
const buf = readFileSync(cfg.binaryPath)
const sha = createHash('sha256').update(buf).digest('hex').toUpperCase()
const cur = resolveHostShape(cfg)

console.log('host      : ' + cfg.antigravityRoot + ' (' + cfg.hostRootSource + ')')
console.log('version   : ' + cfg.hostVersion)
console.log('binary    : ' + cfg.binaryPath)
console.log('size      : ' + buf.length)
console.log('sha256    : ' + sha)
console.log('pinned by : ' + cur.source)

const ok = (!cur.expectedSize || cur.expectedSize === buf.length) && (!cur.expectedSha256 || String(cur.expectedSha256).toUpperCase() === sha)
if (check) {
  console.log(ok ? 'OK shape matches' : 'MISMATCH —— 跑一次不带 --check 重写钉值')
  process.exit(ok ? 0 : 1)
}

const out = join(PROJECT_ROOT, 'patches', 'hosts', cfg.hostVersion, 'host-shape.json')
mkdirSync(dirname(out), { recursive: true })
const body = {
  hostVersion: cfg.hostVersion,
  note: 'language_server.exe 原始形状（未打补丁时的字节身份）。assertHostShape 按宿主版本取本文件，取不到才回落 armor.config.json 的 binary.expected*。换版本时用 scripts/host-shape.mjs 重新采集。',
  expectedSize: buf.length,
  expectedSha256: sha,
  relative: cfg.binary.relative,
}
writeFileSync(out, JSON.stringify(body, null, 2) + '\n')
console.log('written   : ' + out)
