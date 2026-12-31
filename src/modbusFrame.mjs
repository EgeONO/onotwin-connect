// Modbus TCP, the reading half only: the four read requests, their answers, and what the registers
// hold. No imports, so the rules are tested without any package.
//
// The collector never writes: this file has no function code but 1, 2, 3 and 4.

/** The four tables a device has. bits: one true/false a place; else one 16-bit register a place. */
export const TABLES = {
  coil: { fn: 1, bits: true, max: 2000 },
  discrete: { fn: 2, bits: true, max: 2000 },
  holding: { fn: 3, bits: false, max: 125 },
  input: { fn: 4, bits: false, max: 125 },
}
/** How many registers each data type takes. */
export const DATA_TYPES = { uint16: 1, int16: 1, bit: 1, uint32: 2, int32: 2, float32: 2, uint64: 4, int64: 4, float64: 4 }
export const WORD_ORDERS = ['big', 'little']

/** What a device says when it refuses a request. */
export const EXCEPTIONS = {
  1: 'illegal function', 2: 'illegal data address', 3: 'illegal data value', 4: 'device failure',
  5: 'acknowledge', 6: 'device busy', 8: 'memory parity error', 10: 'gateway path unavailable', 11: 'gateway target did not respond',
}

/** The places a tag takes in its table: registers for a register table, one for a bit table. */
export function placesOf(tag) {
  return TABLES[tag.table]?.bits ? 1 : (DATA_TYPES[tag.dataType ?? 'uint16'] ?? 1)
}

/** A read request: the 7-byte header, then function, first address and count. */
export function buildRequest(tid, unitId, fn, address, count) {
  if (![1, 2, 3, 4].includes(fn)) throw new Error(`not a read function: ${fn}`)
  const b = Buffer.alloc(12)
  b.writeUInt16BE(tid & 0xffff, 0)
  b.writeUInt16BE(0, 2)          // protocol id: always 0
  b.writeUInt16BE(6, 4)          // bytes that follow
  b.writeUInt8(unitId & 0xff, 6)
  b.writeUInt8(fn, 7)
  b.writeUInt16BE(address, 8)
  b.writeUInt16BE(count, 10)
  return b
}

/**
 * One whole answer off the front of what has arrived.
 * Returns null while it is not all there, { bad } when it is not Modbus, else
 * { frame: { tid, unitId, fn, exception, data }, rest }.
 */
export function takeFrame(buffer) {
  if (buffer.length < 7) return null
  const length = buffer.readUInt16BE(4)
  if (buffer.readUInt16BE(2) !== 0 || length < 2 || length > 254) return { bad: true }
  if (buffer.length < 6 + length) return null
  const fn = buffer.readUInt8(7)
  const body = buffer.subarray(8, 6 + length)
  const frame = { tid: buffer.readUInt16BE(0), unitId: buffer.readUInt8(6), fn: fn & 0x7f, exception: fn & 0x80 ? (body[0] ?? 0) : null, data: body }
  return { frame, rest: buffer.subarray(6 + length) }
}

/** The values in a read answer: true/false for a bit table, 16-bit numbers for a register table. */
export function readValues(frame, fn, count) {
  if (frame.fn !== fn) throw new Error(`answer to function ${frame.fn}, asked ${fn}`)
  const bytes = frame.data[0], body = frame.data.subarray(1)
  if (bytes === undefined || body.length !== bytes) throw Object.assign(new Error('answer is cut short'), { got: body.length, expected: bytes ?? 0 })
  if (fn <= 2) {
    if (bytes !== Math.ceil(count / 8)) throw Object.assign(new Error(`answer holds ${bytes} bytes, ${Math.ceil(count / 8)} expected`), { got: bytes, expected: Math.ceil(count / 8) })
    return Array.from({ length: count }, (_, i) => ((body[i >> 3] >> (i & 7)) & 1) === 1)   // lowest bit first
  }
  if (bytes !== count * 2) throw Object.assign(new Error(`answer holds ${bytes} bytes, ${count * 2} expected`), { got: bytes, expected: count * 2 })
  return Array.from({ length: count }, (_, i) => body.readUInt16BE(i * 2))
}

/**
 * What a tag's registers hold. words: its registers in the order the device sent them.
 * wordOrder 'big': the first register is the high half (the usual order); 'little': the low half.
 * A whole number past 2^53 loses its last digits, as any number does in JSON.
 */
export function decode(words, dataType = 'uint16', { wordOrder = 'big', bit = 0, scale } = {}) {
  const n = DATA_TYPES[dataType]
  if (!n || words.length < n) throw new Error(`"${dataType}" needs ${n ?? '?'} registers`)
  if (dataType === 'bit') return ((words[0] >> bit) & 1) === 1
  const ordered = wordOrder === 'little' ? words.slice(0, n).reverse() : words.slice(0, n)
  const b = Buffer.alloc(n * 2)
  ordered.forEach((w, i) => b.writeUInt16BE(w, i * 2))
  const value = {
    uint16: () => b.readUInt16BE(0), int16: () => b.readInt16BE(0),
    uint32: () => b.readUInt32BE(0), int32: () => b.readInt32BE(0), float32: () => b.readFloatBE(0),
    uint64: () => Number(b.readBigUInt64BE(0)), int64: () => Number(b.readBigInt64BE(0)), float64: () => b.readDoubleBE(0),
  }[dataType]()
  if (!Number.isFinite(value)) return null        // a float the device left as NaN or infinity: no reading
  if (dataType === 'float32') return scaled(Number(value.toPrecision(7)), scale)   // 32 bits hold about seven digits
  return scaled(value, scale)
}
const scaled = (value, scale) => (scale === undefined || scale === null || scale === 1 ? value : Number((value * scale).toPrecision(12)))

/**
 * The requests one round makes: tags of the same device and table that sit side by side (or on
 * the same registers) are read together, up to what one request may carry. A register no tag asks
 * for is never read: a device with gaps in its map refuses a request that touches one.
 * @returns {{ unitId, table, address, count, tags: object[] }[]}
 */
export function planReads(tags, defaultUnitId = 1) {
  const byTable = new Map()
  for (const tag of tags) {
    const unitId = tag.unitId ?? defaultUnitId
    const key = `${unitId}|${tag.table}`
    if (!byTable.has(key)) byTable.set(key, { unitId, table: tag.table, tags: [] })
    byTable.get(key).tags.push(tag)
  }
  const out = []
  for (const { unitId, table, tags: list } of byTable.values()) {
    const max = TABLES[table].max
    let group = null
    for (const tag of [...list].sort((a, b) => a.address - b.address)) {
      const end = tag.address + placesOf(tag)
      if (group && tag.address <= group.address + group.count && end - group.address <= max) {
        group.count = Math.max(group.count, end - group.address)
        group.tags.push(tag)
      } else {
        group = { unitId, table, address: tag.address, count: end - tag.address, tags: [tag] }
        out.push(group)
      }
    }
  }
  return out
}

/** A group as one request a tag: used after a device refused the group, to find which address it was. */
export function splitGroup(group) {
  return group.tags.map(tag => ({ unitId: group.unitId, table: group.table, address: tag.address, count: placesOf(tag), tags: [tag], alone: true }))
}

/** A tag's value out of its group's answer. */
export function tagValue(group, values, tag, sourceWordOrder = 'big') {
  const at = tag.address - group.address
  if (TABLES[group.table].bits) return values[at]
  return decode(values.slice(at, at + placesOf(tag)), tag.dataType ?? 'uint16', { wordOrder: tag.wordOrder ?? sourceWordOrder, bit: tag.bit ?? 0, scale: tag.scale })
}
