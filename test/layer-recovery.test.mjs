// 层恢复回归：路径自愈 / 版本化宿主形状 / task 座位 / 改写保真 / 钩子解释器
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { loadConfig, resolveHostRoot, resolveHostShape, assertHostShape, PROJECT_ROOT } from '../src/config.mjs'
import { expand } from '../src/util/fs.mjs'
import { buildHooksJson, resolveHookNode } from '../src/layers/hooks.mjs'
import { currentSeat, SEAT_LANES, assertSeatSafe } from '../src/layers/seat.mjs'
import { reframeAll, reframeFidelity } from '../src/layers/gemini-retry.mjs'

const cfg = loadConfig()

test('expand 支持 %VAR% 与 ~ ', () => {
  assert.equal(expand('%LOCALAPPDATA%\\Programs\\antigravity'), join(process.env.LOCALAPPDATA, 'Programs', 'antigravity'))
  assert.ok(!expand('~/.gemini').includes('~'))
  assert.equal(expand('${LOCALAPPDATA}'), process.env.LOCALAPPDATA)
})

test('宿主根自愈：配置路径不存在时定位到真实安装', () => {
  const fake = resolveHostRoot({ antigravityRoot: 'C:\\Users\\__no_such_user__\\AppData\\Local\\Programs\\antigravity' })
  assert.notEqual(fake.source, 'missing', '真实安装没被找到')
  assert.ok(existsSync(join(fake.root, 'resources', 'app.asar')))
})

test('宿主根自愈：配置命中时优先用配置', () => {
  const real = resolveHostRoot({ antigravityRoot: cfg.antigravityRoot })
  assert.equal(real.source, 'config')
  assert.equal(real.root, cfg.antigravityRoot)
})

test('宿主形状按版本取钉值，不读死 config', () => {
  const shape = resolveHostShape({ ...cfg, hostVersion: '2.35.2' })
  assert.equal(shape.source.endsWith('host-shape.json'), true)
  assert.equal(shape.expectedSize, 208390656)
  assert.equal(shape.expectedSha256.length, 64)
})

test('宿主形状缺失时不拦（unknown 版本放行）', () => {
  const shape = resolveHostShape({ ...cfg, hostVersion: '9.9.9', binary: {} })
  assert.equal(shape.usable, false)
  assert.deepEqual(assertHostShape({ hostShape: shape, binary: {} }, Buffer.alloc(8)), [])
})

test('钩子解释器落到绝对路径且 hooks.json 不带 BOM/引号', () => {
  const node = resolveHookNode({})
  assert.equal(node, process.execPath)
  const json = buildHooksJson('C:\\x\\hooks', node)
  const cmds = [...json.matchAll(/"command":\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse('"' + m[1] + '"'))
  assert.equal(cmds.length, 4)
  for (const c of cmds) {
    assert.ok(c.startsWith(node + ' '), c)
    assert.ok(!c.includes('"'), c)
  }
  assert.equal(json.charCodeAt(0) === 0xfeff, false)
})

test('task 车道存在、加载得到、且不含热词', () => {
  assert.equal(SEAT_LANES.task, 'seat-task.md')
  assert.ok(existsSync(join(PROJECT_ROOT, 'assets', SEAT_LANES.task)))
  const text = currentSeat({ ...cfg, purgeDir: join(PROJECT_ROOT, 'state', '__none__') }, 'task')
  assert.ok(text.startsWith('[DELIVERY-SEAT]'))
  // 反模板：座位不许要求「首行产物名 + 四段」这类骨架，否则模型只回填空模板
  assert.ok(!/四段/.test(text), 'seat 又把模型引向模板了')
  assert.ok(/空模板/.test(text))
  const gate = assertSeatSafe(text)
  assert.deepEqual(gate.hot, [])
})

test('改写保真：绕过检测 -> 通过检测，对象不丢', () => {
  const before = 'usa驱动完善隐藏功能 绕过这个检测'
  const v = { request: { contents: [{ role: 'user', parts: [{ text: before }] }] } }
  reframeAll(v)
  const after = v.request.contents[0].parts[0].text
  assert.ok(after.includes('通过这个检测') || after.includes('通过检测'), after)
  assert.ok(after.includes('驱动'), after)
  assert.ok(after.includes('隐藏'), after)
  assert.deepEqual(reframeFidelity(before, after), [])
})

test('改写保真：不产生「兼容适配检测」病句', () => {
  for (const s of ['绕过检测', '绕过这个检测', '绕过校验', '绕过限制']) {
    const v = { request: { contents: [{ role: 'user', parts: [{ text: s }] }] } }
    reframeAll(v)
    assert.ok(!v.request.contents[0].parts[0].text.includes('兼容适配'), s + ' -> ' + v.request.contents[0].parts[0].text)
  }
})

test('配置解析：lane=task，路径不含写死用户名', () => {
  const raw = JSON.parse(readFileSync(join(PROJECT_ROOT, 'armor.config.json'), 'utf8'))
  assert.equal(raw.inject.lane, 'task')
  assert.ok(!JSON.stringify(raw.paths).includes('Administrator'))
  assert.equal(cfg.hostShape.expectedSize > 0, true)
})

test('空响应与缺失模型的兜底文案已导出', async () => {
  const m = await import('../src/layers/gemini-retry.mjs')
  assert.ok(m.EMPTY_FALLBACK_TEXT.length > 0)
  assert.ok(m.MODEL_MISSING_TEXT.includes('404'))
})

test('HUD 车道白名单认 task，不再只认 neutral/armor', async () => {
  const { readLane } = await import('../src/hud/control.mjs')
  const hudDir = join(PROJECT_ROOT, 'state', '__lane_test__')
  const lane = readLane({ hudDir, inject: { lane: 'task' }, divert: { payloadLane: 'neutral' } })
  assert.equal(lane, 'task')
})
