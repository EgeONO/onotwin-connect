// A delimited text file (CSV) as rows and cells, and a cell as a value. No imports.
// One line is one row: a cell holds no line break.

export const DELIMITERS = { ',': ',', ';': ';', tab: '\t', '|': '|' }
export const ENCODINGS = ['utf-8', 'windows-1254', 'utf-16le']

/** One line as its cells. A cell in double quotes may hold the delimiter; "" inside it is one quote. */
export function splitLine(line, delimiter) {
  const cells = []
  let cell = '', quoted = false, i = 0
  while (i < line.length) {
    const c = line[i]
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') { cell += '"'; i += 2; continue }
      if (c === '"') { quoted = false; i++; continue }
      cell += c; i++; continue
    }
    if (c === '"' && cell.trim() === '') { quoted = true; cell = ''; i++; continue }
    if (c === delimiter) { cells.push(cell.trim()); cell = ''; i++; continue }
    cell += c; i++
  }
  cells.push(cell.trim())
  return cells
}

/** The delimiter a line is written with: the one that cuts it into the most cells; a comma when none does. */
export function detectDelimiter(line) {
  let best = ',', most = 1
  for (const d of [';', '\t', '|', ',']) {
    const n = splitLine(line, d).length
    if (n > most) { most = n; best = d }
  }
  return best
}

/**
 * A text as its lines. A last line that does not end in a line break may still be being
 * written: it is taken only when `settled` says the file has stopped changing.
 * dropFirst: the text starts in the middle of a line (the tail of a large file).
 */
export function linesOf(text, { settled = false, dropFirst = false } = {}) {
  const parts = text.split(/\r\n|\n|\r/)
  const last = parts.pop()                       // '' when the text ends in a line break
  if (settled && last !== '') parts.push(last)
  if (dropFirst) parts.shift()
  return parts.filter(l => l.trim() !== '')
}

/**
 * A cell as a value: a number when it is written as one (with a dot or a comma before the
 * decimals, as 12.5 or 12,5), else its text. An empty cell is undefined: there is nothing to read.
 */
export function cellValue(cell, max = 1000) {
  const text = String(cell ?? '').trim()
  if (text === '') return undefined
  if (/^[+-]?(\d+([.,]\d+)?|[.,]\d+)([eE][+-]?\d+)?$/.test(text)) {
    const n = Number(text.replace(',', '.'))
    if (Number.isFinite(n)) return n
  }
  return text.length > max ? text.slice(0, max) : text
}

/**
 * The place of a column in a row: a number counts from 1, a name is looked up in the header.
 * -1 when the file has no such column.
 */
export function columnIndex(columns, column) {
  if (typeof column === 'number') return Number.isInteger(column) && column >= 1 ? column - 1 : -1
  return columns ? columns.indexOf(String(column).trim()) : -1
}

/**
 * The rows of a file. `head` is its start and `tail` its end; for a file read whole they are the
 * same text. Returns { columns, rows }: columns is null when the file has no header line.
 */
export function readRows({ head, tail, whole }, { header = true, delimiter = null } = {}, settled = false) {
  const first = linesOf(head, { settled: whole && settled })[0]
  const lines = linesOf(tail, { settled, dropFirst: !whole })
  if (whole && header) lines.shift()
  const d = delimiter ?? detectDelimiter(first ?? lines[0] ?? '')
  return { columns: header && first !== undefined ? splitLine(first, d) : null, rows: lines.map(l => splitLine(l, d)), delimiter: d }
}
