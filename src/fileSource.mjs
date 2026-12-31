// A file source: a delimited text file (CSV) that another program writes, looked at on a clock.
// A tag is one column, read from the last row or from the row a key column names. The file is
// opened for reading only and never changed, moved or deleted.
//
// The file is asked for its size and time each round (no change watcher: those do not work on a
// network share) and read only when one of them changed. Of a large file only the start (the
// header) and the end are read. A value carries the time the file last changed, not the time it
// was looked at: a file nobody writes to keeps its old time.
// No package (node:fs).
import { open, stat, readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { L } from './lang.mjs'
import { cellValue, columnIndex, readRows, DELIMITERS } from './csvText.mjs'
import { startPollLoop, withDefaults } from './pollLoop.mjs'

export const FILE_DEFAULTS = { pollMs: 5000, header: true, encoding: 'utf-8' }
export const FILE_POLL_MS = [1000, 3600000], FILE_STALE_MS = [10000, 7 * 24 * 3600000]
const HEAD_BYTES = 64 * 1024, TAIL_BYTES = 256 * 1024
// a drive, a share (\\server\folder) or a path from the root: never a path that depends on where the collector was started
export const isFullPath = v => typeof v === 'string' && /^([A-Za-z]:[\\/]|\\\\[^\\/]+[\\/]|\/)/.test(v) && !v.includes('\0')

// a piece of a file name as itself inside a pattern
const literal = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The file to read now: the path itself, or with a "*" in the file name the newest file that fits it. */
export async function newestFile(path) {
  const name = basename(path)
  if (!name.includes('*')) return path
  const dir = dirname(path)
  const fits = new RegExp('^' + name.split('*').map(literal).join('.*') + '$', 'i')
  let best = null
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !fits.test(entry.name)) continue
    const at = (await stat(join(dir, entry.name)).catch(() => null))?.mtimeMs
    if (at !== undefined && (!best || at > best.at)) best = { file: join(dir, entry.name), at }
  }
  if (!best) throw Object.assign(new Error(L(`"${name}" adına uyan dosya yok`, `no file fits the name "${name}"`)), { said: true })
  return best.file
}

/** Why a file could not be read, in words. */
export function fileProblem(e) {
  if (e?.said) return e.message
  const why = {
    ENOENT: L('dosya ya da klasör bulunamadı', 'the file or folder was not found'),
    EACCES: L('dosyayı okuma izni yok; Connect hizmeti kısıtlı bir Windows hesabıyla çalışır', 'no permission to read the file; the Connect service runs under a restricted Windows account'),
    EPERM: L('dosyayı okuma izni yok; Connect hizmeti kısıtlı bir Windows hesabıyla çalışır', 'no permission to read the file; the Connect service runs under a restricted Windows account'),
    EBUSY: L('dosya başka bir programca kilitli', 'the file is locked by another program'),
    EISDIR: L('bu bir klasör, dosya değil', 'this is a folder, not a file'),
  }[e?.code]
  return why ? `${why} (${e.code})` : String(e?.message ?? e)
}

/** The start and the end of a file as text: { head, tail, whole, size, mtimeMs }. */
export async function readEnds(file, encoding = 'utf-8') {
  const fh = await open(file, 'r')
  try {
    const st = await fh.stat()
    if (!st.isFile()) throw Object.assign(new Error('EISDIR'), { code: 'EISDIR' })
    const take = async (from, length) => {
      const buf = Buffer.alloc(length)
      const { bytesRead } = await fh.read(buf, 0, length, from)
      return new TextDecoder(encoding).decode(buf.subarray(0, bytesRead))
    }
    if (st.size <= HEAD_BYTES + TAIL_BYTES) {
      const text = await take(0, st.size)
      return { head: text, tail: text, whole: true, size: st.size, mtimeMs: st.mtimeMs }
    }
    // utf-16 is two bytes a character: the tail must not start between them
    const from = st.size - TAIL_BYTES - ((st.size - TAIL_BYTES) % 2)
    return { head: await take(0, HEAD_BYTES), tail: await take(from, st.size - from), whole: false, size: st.size, mtimeMs: st.mtimeMs }
  } finally { await fh.close() }
}

/**
 * One tag's value out of the rows: { value } or { problem }.
 * With a key column the tag's row is the last one whose key cell is the tag's `row`; without one
 * it is the last row of the file.
 */
export function pickCell({ columns, rows, whole }, cfg, tag) {
  if (!rows.length) return { problem: L('dosyada okunacak satır yok', 'the file holds no row to read') }
  const col = columnIndex(columns, tag.column)
  if (col < 0) return { problem: L(`"${tag.column}" sütunu dosyada yok`, `the file has no column "${tag.column}"`) }
  let row = rows.at(-1)
  if (cfg.keyColumn !== undefined) {
    const key = columnIndex(columns, cfg.keyColumn)
    if (key < 0) return { problem: L(`"${cfg.keyColumn}" sütunu dosyada yok`, `the file has no column "${cfg.keyColumn}"`) }
    const want = String(tag.row ?? '').trim()
    row = rows.findLast(r => (r[key] ?? '') === want)
    if (!row) return { problem: whole ? L(`"${want}" satırı dosyada yok`, `the file has no row "${want}"`) : L(`"${want}" satırı dosyanın son bölümünde yok`, `the last part of the file has no row "${want}"`) }
  }
  const value = cellValue(row[col])
  return value === undefined ? { problem: L(`"${tag.column}" sütununun hücresi boş`, `the cell of column "${tag.column}" is empty`) } : { value }
}

export function startFileSource({ source, tags, onReading, onDrop, onState, log, say, retryMs, refreshMs }) {
  const cfg = withDefaults(FILE_DEFAULTS, source)
  const options = { header: cfg.header !== false, delimiter: cfg.delimiter ? DELIMITERS[cfg.delimiter] : null }
  let seen = null     // the file, its size and its time at the round before
  let table = null    // { key, settled, columns, rows, whole, mtimeMs }

  async function read(_link, io) {
    const all = problem => { for (const t of tags) io.bad(t, problem); return problem }
    let file, st
    try {
      file = await newestFile(cfg.path)
      st = await stat(file)
    } catch (e) { seen = null; return all(fileProblem(e)) }
    const key = `${file}|${st.size}|${st.mtimeMs}`
    const settled = key === seen     // it stood still for a whole round: its last line is finished
    seen = key
    if (!(table && table.key === key && table.settled)) {
      try {
        const ends = await readEnds(file, cfg.encoding)
        table = { key, settled, ...readRows(ends, options, settled), whole: ends.whole, mtimeMs: ends.mtimeMs }
      } catch (e) { table = null; return all(fileProblem(e)) }
    }
    if (cfg.staleMs && Date.now() - table.mtimeMs > cfg.staleMs) {
      const minutes = Math.round((Date.now() - table.mtimeMs) / 60000)
      return all(L(`dosya ${minutes} dakikadır değişmedi`, `the file has not changed for ${minutes} minutes`))
    }
    for (const t of tags) {
      const r = pickCell(table, cfg, t)
      if ('value' in r) io.good(t, r.value, table.mtimeMs)
      else io.bad(t, r.problem)
    }
    return null
  }

  return startPollLoop({
    source, tags, pollMs: cfg.pollMs, read,
    onReading, onDrop, onState, log, say, ...(retryMs ? { retryMs } : {}), ...(refreshMs ? { refreshMs } : {}),
  })
}
