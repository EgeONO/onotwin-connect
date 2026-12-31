// A machine's latest tag values as the row the OnoTwin server takes (POST /collect).
// No dependencies.

// field → how its value is read
import { L } from './lang.mjs'
export const ROW_FIELDS = {
  status: 'status', operator: 'text', operation: 'text',
  oee: 'number', performance: 'number', quality: 'number', availability: 'number',
  cycleCount: 'integer', cycleTime: 'number', avgCycleTime: 'number',
  downtime: 'number', netDuration: 'number', downtimeDuration: 'number',
  workOrderAmount: 'integer', counterMultiplier: 'text',
  materialCode: 'text', material: 'text', toolCode: 'text', toolName: 'text', machineName: 'text',
  productionStart: 'time', downtimeStart: 'time',
}
// Without these the server's engine speaks wrongly, so a machine that lacks one is not sent.
export const REQUIRED_FIELDS = ['status', 'cycleCount', 'cycleTime', 'productionStart']
// These must be read, never fixed in the config.
export const NO_CONSTANT = new Set(['status', 'cycleCount', 'productionStart', 'downtimeStart'])
// A change in one of these sends a row (the same rule as the first collector).
export const CHANGE_FIELDS = ['status', 'operator', 'cycleCount', 'oee', 'downtime', 'operation']

const blank = v => v === null || v === undefined || (typeof v === 'string' && v.trim() === '')

function asNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined
  if (typeof v === 'boolean') return undefined
  const n = Number(String(v).trim().replace(',', '.'))
  return Number.isFinite(n) ? n : undefined
}

/** ISO text, or a number of seconds or milliseconds since 1970, as an ISO time. */
function asTime(v) {
  let d
  if (typeof v === 'number') d = new Date(v >= 1e12 ? v : v * 1000)
  else if (typeof v === 'string') d = new Date(v.trim())
  else return undefined
  return Number.isNaN(d.getTime()) || d.getUTCFullYear() < 2000 ? undefined : d.toISOString()
}

function convert(kind, v, spec) {
  if (kind === 'status') {
    if (blank(v) || typeof v === 'object') return undefined
    // No map: the source's own value goes as it is. The plant's status words, set in the app,
    // say what it means; nothing is trimmed or folded here, so the server reads what the floor shows.
    if (!spec.map) return String(v)
    const text = spec.map[String(v)]
    return typeof text === 'string' && text.trim() ? text : undefined
  }
  if (blank(v)) return null
  if (typeof v === 'object') return undefined
  if (kind === 'text') return String(v)
  if (kind === 'number') return asNumber(v)
  if (kind === 'integer') { const n = asNumber(v); return n === undefined ? undefined : Math.trunc(n) }
  if (kind === 'time') return asTime(v)
  return undefined
}

/**
 * The row for one machine from the latest readings (a Map of tag id → { value, at }).
 * Returns { row } or { problem }: a row is never built on a missing or unreadable value.
 *  - a mapped tag with no reading yet: wait
 *  - a status value the map does not know: said by name, no row (a status without a map goes as it came)
 *  - a value that is not the field's kind (text in a counter): said, no row
 * An empty value is a real reading and goes as null (no order on the machine = no run start),
 * except status, cycleCount and cycleTime, which the server cannot do without.
 */
export function machineRow(machine, latest, { factoryId, now = new Date() }) {
  const row = { factoryId, machineId: machine.id, collectedAt: now.toISOString(), sectionId: machine.sectionId ?? null, sectionLabel: machine.sectionLabel ?? null }
  for (const [name, spec] of Object.entries(machine.fields)) {
    let raw
    if ('tag' in spec) {
      const reading = latest.get(spec.tag)
      if (!reading) return { problem: L(`"${spec.tag}" etiketinden henüz değer gelmedi`, `no value yet from tag "${spec.tag}"`) }
      raw = reading.value
    } else raw = spec.value
    const value = convert(ROW_FIELDS[name], raw, spec)
    if (value === undefined) {
      if (name === 'status' && !spec.map) return { problem: blank(raw) ? L('durum değeri boş geldi', 'the status value arrived empty') : L(`durum değeri "${JSON.stringify(raw)}" okunamadı`, `status value "${JSON.stringify(raw)}" could not be read`) }
      if (name === 'status') return { problem: L(`durum değeri "${blank(raw) ? '' : typeof raw === 'object' ? JSON.stringify(raw) : raw}" eşlemede yok`, `status value "${blank(raw) ? '' : typeof raw === 'object' ? JSON.stringify(raw) : raw}" is not in the map`) }
      return { problem: L(`${name}: "${typeof raw === 'object' ? JSON.stringify(raw) : raw}" okunamadı`, `${name}: "${typeof raw === 'object' ? JSON.stringify(raw) : raw}" could not be read`) }
    }
    if (value === null && (name === 'cycleCount' || name === 'cycleTime')) return { problem: L(`${name} boş geldi`, `${name} arrived empty`) }
    row[name] = value
  }
  return { row }
}

/** Whether a row must be sent: the first one, a changed field, or a new hour (the hourly beat). */
export function rowChanged(prev, row, now = new Date()) {
  if (!prev) return true
  if (prev.hour !== now.getUTCHours()) return true
  return CHANGE_FIELDS.some(f => (prev.row[f] ?? null) !== (row[f] ?? null))
}
