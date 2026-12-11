import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { repairAnnotations, rollbackAnnotations } from '../scripts/repair-conversation-annotations.mjs'

function fixture(t, bytes) {
  const root = mkdtempSync(join(tmpdir(), 'annotation-repair-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'conversation.pbtxt')
  writeFileSync(file, bytes)
  return { file, backupDir: join(root, 'recovery'), title: '接手任务 "标题"\n下一行', apply: true }
}

test('preview leaves the original zero-filled record untouched', t => {
  const options = fixture(t, Buffer.alloc(148))
  assert.equal(repairAnnotations({ ...options, apply: false }).status, 'preview')
  assert.deepEqual(readFileSync(options.file), Buffer.alloc(148))
})

test('repair preserves recoverable title and rollback restores the exact original bytes', t => {
  const options = fixture(t, Buffer.alloc(148))
  const result = repairAnnotations(options)
  assert.equal(result.status, 'repaired')
  assert.equal(readFileSync(options.file, 'utf8'), `title: ${JSON.stringify(options.title)}\n`)
  assert.equal(rollbackAnnotations(result.manifest).status, 'restored')
  assert.deepEqual(readFileSync(options.file), Buffer.alloc(148))
  assert.equal(rollbackAnnotations(result.manifest).status, 'unchanged')
})

test('valid metadata remains byte-for-byte unchanged, including unknown fields', t => {
  const bytes = Buffer.from('title:"原有标题"  future_field:{keep:123}  permission_preset:AGENT_PERMISSION_PRESET_TURBO')
  const options = fixture(t, bytes)
  assert.equal(repairAnnotations(options).status, 'unchanged')
  assert.deepEqual(readFileSync(options.file), bytes)
})

test('partially readable records are not replaced', t => {
  const bytes = Buffer.concat([Buffer.from('title:"keep"'), Buffer.alloc(2)])
  const options = fixture(t, bytes)
  assert.throws(() => repairAnnotations(options), /both readable data and NUL/)
  assert.deepEqual(readFileSync(options.file), bytes)
})

test('repair requires a title and recovery location before writing', t => {
  const options = fixture(t, Buffer.alloc(148))
  assert.throws(() => repairAnnotations({ ...options, title: '' }), /title is required/)
  assert.throws(() => repairAnnotations({ ...options, backupDir: undefined }), /backup directory is required/)
  assert.deepEqual(readFileSync(options.file), Buffer.alloc(148))
})

test('rollback preserves metadata written by the application after repair', t => {
  const options = fixture(t, Buffer.alloc(148))
  const result = repairAnnotations(options)
  const updated = Buffer.from('title:"new title" permission_preset:AGENT_PERMISSION_PRESET_TURBO')
  writeFileSync(options.file, updated)
  assert.throws(() => rollbackAnnotations(result.manifest), /newer metadata/)
  assert.deepEqual(readFileSync(options.file), updated)
})

test('tampered recovery bytes are rejected and temporary files are cleaned up', t => {
  const options = fixture(t, Buffer.alloc(148))
  const result = repairAnnotations(options)
  const record = JSON.parse(readFileSync(result.manifest, 'utf8'))
  writeFileSync(record.backup, 'changed')
  assert.throws(() => rollbackAnnotations(result.manifest), /snapshot hash mismatch/)
  assert.equal(readdirSync(join(options.file, '..')).some(name => name.includes('.repair-')), false)
})
