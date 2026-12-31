// A database source: one table (or view) of a database, asked on a clock. A tag is one column,
// read from the newest row or from the row a key column names.
//
// It only reads. Nobody types SQL: the collector writes one SELECT from the names in the
// settings, with every name quoted and every value sent beside the statement, never inside it.
// The session is set read-only as well, so the database itself refuses anything else.
//
// This version speaks to PostgreSQL (the `pg` package, loaded only when such a source exists).
import { L } from './lang.mjs'
import { startPollLoop, withDefaults } from './pollLoop.mjs'

export const SQL_DRIVERS = ['postgres']
export const SQL_DEFAULTS = { driver: 'postgres', port: 5432, pollMs: 10000, timeoutMs: 8000 }
export const SQL_POLL_MS = [1000, 3600000], SQL_TIMEOUT_MS = [500, 30000]
const AUTH_RETRY_MS = 60000   // a refused password is not tried again every few seconds
const MAX_TEXT = 1000

/** A table's or column's name as the database takes it, whatever characters it holds. */
export const quoted = name => `"${String(name).replace(/"/g, '""')}"`
/** "table" or "schema.table" as its parts; null when it is neither. */
export function tableParts(table) {
  const parts = typeof table === 'string' ? table.split('.').map(p => p.trim()) : []
  return (parts.length === 1 || parts.length === 2) && parts.every(isName) ? parts : null
}
export const isName = v => typeof v === 'string' && v.trim() !== '' && v.length <= 128 && !v.includes('\0')

/**
 * The one statement the collector sends: the columns of the newest row, or of the row whose key
 * column holds $1. Without an order column two rows are asked for, so that a key naming more than
 * one row can be said instead of one of them being picked.
 */
export function buildQuery({ table, keyColumn, orderColumn }, columns) {
  const from = tableParts(table)
  if (!from || !columns.length || !columns.every(isName)) throw new Error('names')
  return `SELECT ${columns.map(quoted).join(', ')} FROM ${from.map(quoted).join('.')}`
    + (keyColumn ? ` WHERE ${quoted(keyColumn)} = $1` : '')
    + (orderColumn ? ` ORDER BY ${quoted(orderColumn)} DESC NULLS LAST LIMIT 1` : ' LIMIT 2')
}

// PostgreSQL's type numbers for the whole numbers and decimals its client hands over as text
const TEXT_NUMBERS = new Set([20, 1700])
/** A cell as a plain value; undefined when it is empty or not one value (bytes). */
export function plainSqlValue(v, typeId) {
  if (v === null || v === undefined) return undefined
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? undefined : v.toISOString()
  if (Buffer.isBuffer(v)) return undefined
  if (typeof v === 'bigint') return Number(v)
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined
  if (typeof v === 'string') {
    if (TEXT_NUMBERS.has(typeId) && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v)
    return v.length > MAX_TEXT ? v.slice(0, MAX_TEXT) : v
  }
  return v   // true/false, or JSON as it is
}

// A five-character code is the database answering about the statement; anything else, and the
// codes that say the session is over, mean the connection is gone.
const aboutTheQuery = e => typeof e?.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code) && !/^(08|57P|53)/.test(e.code) && e.code !== '25P03'
const AUTH_CODES = new Set(['28P01', '28000'])

/**
 * Closes a connection and does not wait on it for long: a connection that never opened, or
 * whose server is gone, may never say it has ended. Never throws.
 */
export async function closeSql(client) {
  if (!client) return
  let timer = null
  const gaveUp = new Promise(resolve => { timer = setTimeout(() => resolve(true), 2000) })
  try {
    if (await Promise.race([Promise.resolve().then(() => client.end()).then(() => false, () => false), gaveUp])) client.connection?.stream?.destroy?.()
  } finally { clearTimeout(timer) }
}

/**
 * Opens one connection. driver: a stand-in for the `pg` package, for a test. readOnly: the
 * session refuses anything but reading (a source); the database output alone opens one that writes.
 */
export async function openSql(cfg, { driver = null, readOnly = true } = {}) {
  const pg = driver ?? (await import('pg')).default
  const client = new pg.Client({
    host: cfg.host, port: cfg.port, database: cfg.database, user: cfg.username, password: cfg.password ?? '',
    ssl: cfg.ssl === true ? { rejectUnauthorized: cfg.allowSelfSigned !== true } : false,
    connectionTimeoutMillis: cfg.timeoutMs, statement_timeout: cfg.timeoutMs, query_timeout: cfg.timeoutMs + 2000,
    application_name: 'OnoTwin Collector',
  })
  client.on('error', () => {})   // a connection that drops is found by the next statement failing
  try {
    await client.connect()
    if (readOnly) await client.query('SET default_transaction_read_only = on')
  } catch (e) {
    await closeSql(client)
    if (AUTH_CODES.has(e?.code)) throw Object.assign(new Error(L(`veritabanı kullanıcı adını ya da şifreyi kabul etmedi (${e.message})`, `the database did not accept the user name or password (${e.message})`)), { retryAfterMs: AUTH_RETRY_MS })
    throw e
  }
  return client
}

/**
 * The columns of one row: { values: column → value, problem }. Throws when the connection is gone.
 * key is the value of the key column (unused without one).
 */
export async function readRow(client, cfg, columns, key) {
  let res
  try {
    res = await client.query({ text: buildQuery(cfg, columns), values: cfg.keyColumn ? [String(key ?? '')] : [], rowMode: 'array' })
  } catch (e) {
    if (!aboutTheQuery(e)) throw e
    return { problem: e.message, code: e.code }
  }
  if (!res.rows.length) return { problem: cfg.keyColumn ? L(`"${key}" satırı tabloda yok`, `the table has no row "${key}"`) : L('tabloda satır yok', 'the table holds no row') }
  if (res.rows.length > 1) return { problem: L(`"${key}" birden çok satırı gösteriyor; hangisinin okunacağını sıralama sütunu belirler`, `"${key}" names more than one row; an order column decides which is read`) }
  const values = new Map()
  columns.forEach((c, i) => values.set(c, plainSqlValue(res.rows[0][i], res.fields?.[i]?.dataTypeID)))
  return { values }
}

export function startSqlSource({ source, tags, onReading, onDrop, onState, log, say, retryMs, refreshMs, driver = null }) {
  const cfg = withDefaults(SQL_DEFAULTS, source)
  // one statement a row a round: the tags of a row are read together
  const byRow = new Map()
  for (const t of tags) {
    const key = cfg.keyColumn ? String(t.row ?? '') : ''
    if (!byRow.has(key)) byRow.set(key, [])
    byRow.get(key).push(t)
  }
  let single = false   // a column the table does not have was met: each column is asked alone

  async function read(client, io) {
    let first = null
    for (const [key, list] of byRow) {
      if (io.stopping()) return null
      const columns = [...new Set(list.map(t => t.column))]
      const asks = single ? columns.map(c => [c]) : [columns]
      for (let i = 0; i < asks.length; i++) {
        if (io.stopping()) return null
        const r = await readRow(client, cfg, asks[i], key)
        // 42703: a column that is not there. Asked one by one, the wrong one is named and the rest read.
        if (r.code === '42703' && asks[i].length > 1) { single = true; asks.splice(i, 1, ...asks[i].map(c => [c])); i--; continue }
        for (const t of list.filter(x => asks[i].includes(x.column))) {
          if (r.problem) { io.bad(t, L(`"${t.column}" okunamadı (${r.problem})`, `"${t.column}" could not be read (${r.problem})`)); first ??= r.problem; continue }
          const value = r.values.get(t.column)
          if (value === undefined) io.bad(t, L(`"${t.column}" sütununun değeri boş`, `the value of column "${t.column}" is empty`))
          else io.good(t, value)
        }
      }
    }
    return first
  }

  return startPollLoop({
    source, tags, pollMs: cfg.pollMs, read,
    open: () => { single = false; return openSql(cfg, { driver }) },
    close: closeSql,
    onReading, onDrop, onState, log, say, ...(retryMs ? { retryMs } : {}), ...(refreshMs ? { refreshMs } : {}),
  })
}
