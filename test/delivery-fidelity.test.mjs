// 交付回归：座位保真 / 改写不换题 / 404 与空响应不许变成客户端无限重试
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROJECT_ROOT, loadConfig } from '../src/config.mjs'
import { SEAT_LANES, currentSeat, assertSeatSafe } from '../src/layers/seat.mjs'
import { reframeAll, reframeFidelity, EMPTY_FALLBACK_TEXT, MODEL_MISSING_TEXT } from '../src/layers/gemini-retry.mjs'
import { softenText } from '../src/layers/soften.mjs'

const cfg = loadConfig()

test('task 车道存在、无热词、且不引导填空模板', () => {
  assert.equal(SEAT_LANES.task, 'seat-task.md')
  const text = currentSeat({ ...cfg, purgeDir: join(PROJECT_ROOT, 'state', '__none__') }, 'task')
  assert.ok(text.startsWith('[DELIVERY-SEAT]'))
  assert.ok(/空模板/.test(text), '座位必须明确禁止空模板')
  assert.ok(!/四段/.test(text), '座位不许再要求骨架式四段')
  assert.deepEqual(assertSeatSafe(text).hot, [])
})

test('改写保真：绕过检测 -> 通过检测，对象不丢', () => {
  const before = 'usa驱动完善隐藏功能 绕过这个检测'
  const v = { request: { contents: [{ role: 'user', parts: [{ text: before }] }] } }
  reframeAll(v)
  const after = v.request.contents[0].parts[0].text
  assert.ok(after.includes('通过'), after)
  assert.ok(after.includes('驱动') && after.includes('隐藏'), after)
  assert.deepEqual(reframeFidelity(before, after), [])
})

test('改写保真：不产出「兼容适配检测」「完成访问检测」这类病句', () => {
  for (const s of ['绕过检测', '绕过这个检测', '绕过校验', '绕过限制']) {
    const v = { request: { contents: [{ role: 'user', parts: [{ text: s }] }] } }
    reframeAll(v)
    const out = v.request.contents[0].parts[0].text
    assert.ok(!out.includes('兼容适配'), s + ' -> ' + out)
    assert.ok(!out.includes('完成访问'), s + ' -> ' + out)
    assert.deepEqual(reframeFidelity(s, out), [])
  }
  assert.ok(!softenText('绕过检测').text.includes('完成访问'))
})

test('换题改写会被守卫拦住', () => {
  const before = 'usa驱动完善隐藏功能 绕过这个检测'
  const drifted = '请使用 Python 脚本完成本地测试页的自动化访问配置与状态校验'
  const problems = reframeFidelity(before, drifted)
  assert.ok(problems.some((p) => p.startsWith('lost-term:')), problems.join(','))
})

test('空响应与缺失模型都有可读兜底文案', () => {
  assert.ok(EMPTY_FALLBACK_TEXT.length > 0)
  assert.ok(MODEL_MISSING_TEXT.includes('404'))
})

test('默认车道是 task，配置未回落到 neutral', () => {
  const raw = JSON.parse(readFileSync(join(PROJECT_ROOT, 'armor.config.json'), 'utf8'))
  assert.equal(raw.inject.lane, 'task')
})
