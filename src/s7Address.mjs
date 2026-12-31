// The S7 addresses a tag may carry, checked before the collector starts. One tag is one value, so
// the array forms the library also takes (a count after the offset) are not accepted. No imports.
//
//   DB1,INT0      a data block: number, then type and byte offset
//   DB1,X14.0     a bit in a data block: byte.bit
//   DB10,S20.30   text at offset 20, up to 30 characters
//   M32.2  I0.1  Q4.7      a bit in the memory, input or output area
//   MW10  MR4  IB0  QD8    a byte, word, double word or real in those areas
//
// Only forms that were read from a simulated controller are accepted (__tests__/local/s7.test.mjs
// reads every one of them and fails when a form here has no reading there). The library takes
// more: peripheral addresses (PIW, PQW) are left out, because on the simulator a value read for
// one of them was handed to the address beside it.

// type letters after "DB<n>," (the short and the long name of each); longest first, for the pattern
export const DB_TYPES = ['BYTE', 'B', 'CHAR', 'C', 'INT', 'I', 'WORD', 'W', 'DINT', 'DI', 'DWORD', 'REAL', 'R', 'LREAL', 'LR', 'DTLZ', 'DTL', 'DTZ', 'DT']
const DB_RE = new RegExp(`^DB([1-9]\\d{0,4}),(?:X(\\d{1,5})\\.([0-7])|(?:STRING|S)(\\d{1,5})\\.([1-9]\\d{0,2})|(?:${[...DB_TYPES].sort((a, b) => b.length - a.length).join('|')})(\\d{1,5}))$`)
// areas: I/E inputs, Q/A outputs, M memory (the letters of both the English and the German names)
export const AREAS = ['I', 'E', 'Q', 'A', 'M']
export const AREA_TYPES = ['B', 'C', 'W', 'I', 'DI', 'D', 'R', 'LR']
const AREA_BIT_RE = new RegExp(`^[${AREAS.join('')}](\\d{1,5})\\.([0-7])$`)
const AREA_RE = new RegExp(`^[${AREAS.join('')}](?:${[...AREA_TYPES].sort((a, b) => b.length - a.length).join('|')})(\\d{1,5})$`)

/** True when the address is one this collector reads. */
export function isS7Address(address) {
  if (typeof address !== 'string') return false
  const a = address.trim().toUpperCase()
  if (a !== address) return false            // as it will be sent: capitals, no spaces around it
  const db = DB_RE.exec(a)
  if (db) return Number(db[1]) <= 65535 && (db[4] === undefined || Number(db[5]) <= 254)
  return AREA_BIT_RE.test(a) || AREA_RE.test(a)
}

/** The address as the collector keeps it: capitals, no spaces. */
export const tidyS7Address = address => String(address ?? '').replace(/\s+/g, '').toUpperCase()

const BAD_RE = /^BAD \d+$/

/**
 * A value as the S7 library gave it, as a plain one; undefined when it is not a reading. The
 * library answers an address it could not read with the text "BAD <code>" in place of a value.
 */
export function plainS7Value(v) {
  if (v === undefined || v === null) return undefined
  if (typeof v === 'string') return BAD_RE.test(v) ? undefined : v.replace(/\0+$/, '')
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? undefined : v.toISOString()
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined
  if (typeof v === 'boolean') return v
  return undefined          // an array or anything else: one tag is one value
}
