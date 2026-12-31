// The log file that cannot fill the disk (src/logFile.mjs). No package needed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, existsSync, statSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createLogFile } from '../src/logFile.mjs'

test('lines are appended; past the limit the file becomes .1 and a new one starts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kit-log-'))
  try {
    const file = join(dir, 'collector.log')
    const write = createLogFile(file, { maxBytes: 100 })
    write('a'.repeat(59))            // 60 bytes with its newline
    write('b'.repeat(29) + '\n')     // 30 more: 90, still one file
    assert.equal(readFileSync(file, 'utf8'), `${'a'.repeat(59)}\n${'b'.repeat(29)}\n`)
    assert.equal(existsSync(`${file}.1`), false)
    write('c'.repeat(19))            // would pass 100: the old lines move aside
    assert.equal(readFileSync(file, 'utf8'), `${'c'.repeat(19)}\n`)
    assert.equal(readFileSync(`${file}.1`, 'utf8').length, 90)
    for (let i = 0; i < 50; i++) write('d'.repeat(39))
    assert.ok(statSync(file).size <= 100 && statSync(`${file}.1`).size <= 100, 'never more than twice the limit')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a file left by an earlier run counts toward the limit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kit-log-'))
  try {
    const file = join(dir, 'collector.log')
    createLogFile(file, { maxBytes: 100 })('x'.repeat(89))
    createLogFile(file, { maxBytes: 100 })('y'.repeat(19))   // a new start of the collector
    assert.equal(readFileSync(file, 'utf8'), `${'y'.repeat(19)}\n`)
    assert.equal(readFileSync(`${file}.1`, 'utf8'), `${'x'.repeat(89)}\n`)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a log that cannot be written never throws', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kit-log-'))
  try {
    mkdirSync(join(dir, 'collector.log'))        // a folder where the file should be
    const write = createLogFile(join(dir, 'collector.log'))
    assert.doesNotThrow(() => { write('one'); write('two') })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
