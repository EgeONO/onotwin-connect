// Sparkplug B: a way of writing machine data on MQTT. Its topics are
//   spBv1.0/<group>/<message type>/<edge node>[/<device>]
// and a message is a protobuf payload holding metrics (a name, a data type, a value). A node says
// every metric with its name in its birth message (NBIRTH, DBIRTH); a data message (NDATA, DDATA)
// holds only what changed and may name a metric by the alias number its birth gave it. NDEATH and
// DDEATH say the node or the device is gone.
//
// This file reads such a payload and such a topic. The field numbers are those of the Eclipse
// Tahu sparkplug_b.proto. It only decodes: the collector never builds a Sparkplug message.
// No imports.

export const NAMESPACE = 'spBv1.0'
const TYPES = ['NBIRTH', 'NDATA', 'NDEATH', 'DBIRTH', 'DDATA', 'DDEATH']
// data type number → how its value is read
const SIGNED = { 1: 8, 2: 16, 3: 32, 4: 64 }                    // Int8, Int16, Int32, Int64: bits
const UNSIGNED = new Set([5, 6, 7, 8, 13])                      // UInt8…UInt64, DateTime (ms since 1970)
const TEXT = new Set([12, 14, 15])                              // String, Text, UUID
export const TYPE_NAMES = { 1: 'Int8', 2: 'Int16', 3: 'Int32', 4: 'Int64', 5: 'UInt8', 6: 'UInt16', 7: 'UInt32', 8: 'UInt64', 9: 'Float', 10: 'Double', 11: 'Boolean', 12: 'String', 13: 'DateTime', 14: 'Text', 15: 'UUID', 16: 'DataSet', 17: 'Bytes', 18: 'File', 19: 'Template' }

/**
 * A Sparkplug topic as its parts: { group, type, node, device } (device null for a node's own
 * message). Null for anything else, the host's STATE topics among them.
 */
export function parseTopic(topic) {
  const p = String(topic ?? '').split('/')
  if (p[0] !== NAMESPACE || (p.length !== 4 && p.length !== 5) || p.slice(1).some(x => x === '')) return null
  const [, group, type, node, device = null] = p
  if (!TYPES.includes(type)) return null
  // a node's messages have no device part; a device's have one
  if ((type[0] === 'N') !== (device === null)) return null
  return { group, type, node, device }
}

/**
 * Where a tag's metric lives: { group, node, device, key }, key being "group/node" or
 * "group/node/device". The tag's topic may be any message of that node or device (its data
 * topic, as a look at the broker shows it, is the usual one).
 */
export function placeOf(topic) {
  if (/[+#]/.test(String(topic ?? ''))) return null
  const p = parseTopic(topic)
  return p && { group: p.group, node: p.node, device: p.device, key: p.device === null ? `${p.group}/${p.node}` : `${p.group}/${p.node}/${p.device}` }
}
export const isSparkplugTopic = topic => String(topic ?? '').startsWith(`${NAMESPACE}/`)

/** The topics to listen on for one place: its birth, its data and its death, and its node's when it is a device. */
export function topicsOf({ group, node, device }) {
  const of = (type, tail) => `${NAMESPACE}/${group}/${type}/${tail}`
  const own = ['NBIRTH', 'NDATA', 'NDEATH'].map(t => of(t, node))
  return device === null ? own : [...['DBIRTH', 'DDATA', 'DDEATH'].map(t => of(t, `${node}/${device}`)), own[0], own[2]]
}

// ── protobuf, as much of it as a payload uses ──
function reader(buf, from = 0, to = buf.length) {
  let pos = from
  const need = n => { if (pos + n > to) throw new Error('cut short') }
  return {
    more: () => pos < to,
    varint() {
      let value = 0n, shift = 0n
      for (;;) {
        need(1)
        const b = buf[pos++]
        value |= BigInt(b & 0x7f) << shift
        if (!(b & 0x80)) return value
        shift += 7n
        if (shift > 63n) throw new Error('number too long')
      }
    },
    fixed32() { need(4); pos += 4; return pos - 4 },
    fixed64() { need(8); pos += 8; return pos - 8 },
    bytes() { const n = Number(this.varint()); need(n); pos += n; return [pos - n, pos] },
    skip(wire) {
      if (wire === 0) this.varint()
      else if (wire === 1) this.fixed64()
      else if (wire === 2) this.bytes()
      else if (wire === 5) this.fixed32()
      else throw new Error(`wire type ${wire}`)
    },
  }
}

function readMetric(buf, from, to) {
  const r = reader(buf, from, to)
  const m = { name: null, alias: null, datatype: 0, historical: false, isNull: false, kind: null, raw: null }
  while (r.more()) {
    const tag = Number(r.varint()), field = tag >>> 3, wire = tag & 7
    if (field === 1 && wire === 2) { const [a, b] = r.bytes(); m.name = buf.toString('utf8', a, b) }
    else if (field === 2 && wire === 0) m.alias = r.varint().toString()
    else if (field === 4 && wire === 0) m.datatype = Number(r.varint())
    else if (field === 5 && wire === 0) m.historical = r.varint() !== 0n
    else if (field === 7 && wire === 0) m.isNull = r.varint() !== 0n
    else if ((field === 10 || field === 11) && wire === 0) { m.kind = 'int'; m.raw = r.varint() }
    else if (field === 12 && wire === 5) { m.kind = 'float'; m.raw = buf.readFloatLE(r.fixed32()) }
    else if (field === 13 && wire === 1) { m.kind = 'double'; m.raw = buf.readDoubleLE(r.fixed64()) }
    else if (field === 14 && wire === 0) { m.kind = 'bool'; m.raw = r.varint() !== 0n }
    else if (field === 15 && wire === 2) { const [a, b] = r.bytes(); m.kind = 'text'; m.raw = buf.toString('utf8', a, b) }
    else if (field >= 16 && field <= 19 && wire === 2) { r.bytes(); m.kind = 'other' }   // bytes, data set, template, extension
    else r.skip(wire)
  }
  return m
}

/**
 * A payload as its metrics: [{ name, alias, datatype, historical, isNull, kind, raw }].
 * name is null when the metric is named by its alias alone. Throws when the bytes are not a
 * Sparkplug B payload.
 */
export function decodePayload(body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body ?? [])
  const r = reader(buf)
  const metrics = []
  while (r.more()) {
    const tag = Number(r.varint()), field = tag >>> 3, wire = tag & 7
    if (field === 0) throw new Error('not a payload')
    if (field === 2 && wire === 2) { const [a, b] = r.bytes(); metrics.push(readMetric(buf, a, b)) }
    else r.skip(wire)
  }
  return metrics
}

const asNumber = big => Number(big)   // past 2^53 a 64-bit number loses its last digits, as any number here does

/**
 * A metric's value as a plain value. datatype is the metric's own, or the one its birth gave
 * when the message leaves it out. Returns undefined when it is not one value a tag can carry
 * (a data set, a template, bytes, a null, a number that is not finite).
 */
export function metricValue(m, datatype = m.datatype) {
  if (m.isNull || m.kind === null || m.kind === 'other') return undefined
  if (m.kind === 'int') {
    if (SIGNED[datatype]) return asNumber(BigInt.asIntN(SIGNED[datatype], m.raw))
    if (datatype === 11) return m.raw !== 0n
    if (UNSIGNED.has(datatype) || !datatype) return asNumber(m.raw)
    return undefined
  }
  if (m.kind === 'float') return Number.isFinite(m.raw) ? Number(m.raw.toPrecision(7)) : undefined   // 32 bits hold about seven digits
  if (m.kind === 'double') return Number.isFinite(m.raw) ? m.raw : undefined
  if (m.kind === 'bool') return m.raw
  if (m.kind === 'text') return datatype && !TEXT.has(datatype) ? undefined : m.raw
  return undefined
}
