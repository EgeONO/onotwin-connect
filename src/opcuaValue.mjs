// An OPC UA value as a plain one (number, text, true/false, null, or a list / object of those),
// so both outputs carry it like a value read from MQTT. No dependencies: the source names the type.

// OPC UA's empty date is the year 1601; anything that old is "no time", not a reading of one.
const NO_DATE_BEFORE = Date.UTC(1900, 0, 1)

function one(v, type) {
  if (v === null || v === undefined) return null
  if (v instanceof Date) {
    const ms = v.getTime()
    return Number.isNaN(ms) || ms < NO_DATE_BEFORE ? null : v.toISOString()
  }
  // 64-bit integers come as [high, low] 32-bit halves
  if ((type === 'Int64' || type === 'UInt64') && Array.isArray(v) && v.length === 2) {
    const raw = (BigInt(v[0] >>> 0) << 32n) | BigInt(v[1] >>> 0)
    return Number(type === 'Int64' ? BigInt.asIntN(64, raw) : raw)
  }
  if (typeof v === 'bigint') return Number(v)
  if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') return v
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.from(v).toString('base64')
  if (type === 'LocalizedText') return v.text ?? null
  if (type === 'QualifiedName') return v.name ?? null
  if (type === 'NodeId' || type === 'ExpandedNodeId' || type === 'Guid' || type === 'StatusCode') return String(v)
  // a structure: its fields, so a tag's "field" can pick one
  try { return JSON.parse(JSON.stringify(v)) } catch { return String(v) }
}

/**
 * @param value   the variant's value
 * @param type    the data type's name ("Double", "Int64", "DateTime", …)
 * @param isArray true for an array variant
 */
export function plainValue(value, type, isArray = false) {
  if (value === null || value === undefined) return null
  if (isArray) return Array.from(value, x => one(x, type))
  return one(value, type)
}
