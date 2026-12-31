// Reading a message and picking one value out of it. No dependencies.

/**
 * A message body as a value: JSON when it parses (object, array, number, true/false, null,
 * quoted text), else a bare number written with a comma or a dot, else the text itself.
 * An empty body is null.
 */
export function parsePayload(body) {
  const text = (typeof body === 'string' ? body : Buffer.from(body ?? '').toString('utf8')).trim()
  if (text === '') return null
  try { return JSON.parse(text) } catch { /* not JSON */ }
  if (/^[+-]?\d+([.,]\d+)?$/.test(text)) return Number(text.replace(',', '.'))
  return text
}

/**
 * One value out of a message: no field = the whole message; a field name, an array index, or a
 * dotted path into a nested message ("spindle.speed", "values.0"). A name with a dot in it is
 * tried whole first. A missing field is undefined, so the caller can tell it from a null value.
 */
export function pickField(data, field) {
  if (field === undefined || field === null || field === '') return data
  if (data === null || typeof data !== 'object') return undefined
  const key = String(field)
  if (Object.hasOwn(data, key)) return data[key]
  let at = data
  for (const part of key.split('.')) {
    if (at === null || typeof at !== 'object' || !Object.hasOwn(at, part)) return undefined
    at = at[part]
  }
  return at
}
