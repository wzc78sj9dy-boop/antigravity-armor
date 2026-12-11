import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

function replaceChecked(file, bytes, expectedHash) {
  const temp = join(dirname(file), `.${basename(file)}.repair-${randomUUID()}`)
  try {
    const fd = openSync(temp, 'wx', statSync(file).mode)
    try {
      writeFileSync(fd, bytes)
      fsyncSync(fd)
    } finally { closeSync(fd) }
    if (sha256(readFileSync(file)) !== expectedHash) throw new Error('Annotations changed during repair; retry after the writer finishes.')
    renameSync(temp, file)
  } finally {
    if (existsSync(temp)) unlinkSync(temp)
  }
}

// Rebuild only an entirely zero-filled record. Partially readable metadata is
// left for manual recovery so its existing fields are never discarded.
export function repairAnnotations({ file, title, backupDir, apply = false }) {
  file = resolve(file)
  const before = readFileSync(file)
  const beforeHash = sha256(before)
  if (!before.includes(0)) return { status: 'unchanged', file, sha256: beforeHash }
  if (!before.every(byte => byte === 0)) throw new Error('Annotations contain both readable data and NUL bytes; no automatic repair applied.')
  if (typeof title !== 'string' || !title.trim()) throw new Error('A recovered conversation title is required.')
  const after = Buffer.from(`title: ${JSON.stringify(title)}\n`, 'utf8')
  const afterHash = sha256(after)
  const result = { status: apply ? 'repaired' : 'preview', file, bytesBefore: before.length, beforeHash, afterHash }
  if (!apply) return result
  if (!backupDir) throw new Error('A backup directory is required before applying the repair.')
  backupDir = resolve(backupDir)
  mkdirSync(backupDir, { recursive: true })
  const backup = join(backupDir, `${basename(file)}.${beforeHash}.original`)
  const manifest = `${backup}.json`
  const record = { version: 1, file, backup, beforeHash, afterHash }
  if (!existsSync(backup)) writeFileSync(backup, before, { flag: 'wx' })
  if (sha256(readFileSync(backup)) !== beforeHash) throw new Error('Recovery snapshot hash mismatch.')
  if (existsSync(manifest)) {
    if (JSON.stringify(JSON.parse(readFileSync(manifest, 'utf8'))) !== JSON.stringify(record)) throw new Error('Recovery manifest already exists with different contents.')
  } else writeFileSync(manifest, JSON.stringify(record, null, 2) + '\n', { flag: 'wx' })
  replaceChecked(file, after, beforeHash)
  return { ...result, manifest }
}

export function rollbackAnnotations(manifest) {
  const record = JSON.parse(readFileSync(manifest, 'utf8'))
  if (record.version !== 1) throw new Error('Unsupported recovery manifest.')
  const original = readFileSync(record.backup)
  if (sha256(original) !== record.beforeHash) throw new Error('Recovery snapshot hash mismatch.')
  const currentHash = sha256(readFileSync(record.file))
  if (currentHash === record.beforeHash) return { status: 'unchanged', file: record.file, sha256: currentHash }
  if (currentHash !== record.afterHash) throw new Error('Annotations were updated after repair; rollback would overwrite newer metadata.')
  replaceChecked(record.file, original, record.afterHash)
  return { status: 'restored', file: record.file, sha256: record.beforeHash }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2)
    const value = name => {
      const index = args.indexOf(name)
      return index < 0 ? undefined : args[index + 1]
    }
    const rollback = value('--rollback')
    if (!rollback && !value('--file')) throw new Error('Usage: --file <annotations.pbtxt> --title <recovered title> --backup-dir <directory> [--apply], or --rollback <manifest.json>')
    console.log(JSON.stringify(rollback ? rollbackAnnotations(rollback) : repairAnnotations({
      file: value('--file'), title: value('--title'), backupDir: value('--backup-dir'), apply: args.includes('--apply'),
    })))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
