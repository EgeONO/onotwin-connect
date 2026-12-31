// The database output: Connect writes each value into a table of a database you name, so the
// values are kept after they change. One row a value: the time it was read, the tag, and the
// value as a number or as text.
//
// It only adds rows. Nobody types SQL: Connect writes one INSERT from the table's name in the
// settings, with the name quoted and every value sent beside the statement, never inside it.
// It never changes a row and never deletes one: how long the rows are kept is the owner's to say.
//
// The database may be away when Connect starts and may drop at any time. A reading never waits
// for it: rows wait in memory, up to DB_BUFFER of them, and go in when the database is back.
// Past that the oldest waiting rows are let go, and the page says how many.
//
// A source that drops leaves one row for each of its tags with both value columns empty: the
// table then says that the value ended, instead of its last row standing as if it still held.
//
// This version speaks to PostgreSQL (the `pg` package, loaded only when this output is on).
import { L } from './lang.mjs'
import { openSql, closeSql, quoted, tableParts } from './sqlSource.mjs'

export const DB_DEFAULTS = { driver: 'postgres', port: 5432, table: 'onotwin_values', timeoutMs: 8000 }
export const DB_TIMEOUT_MS = [500, 30000]
export const DB_BUFFER = 20000   // rows that may wait for the database
export const DB_BATCH = 500      // rows in one statement
const COLUMNS = ['time', 'tag', 'value', 'text']
const MAX_TEXT = 1000
const STATEMENT_RETRY_MS = 30000   // a table that refuses the rows is not asked again every few seconds

/** What the database said about a statement, in words the person at the page can act on. */
function tableProblem(e, table, statements) {
  // 42P01: no such table. 42703: a column that is not there, so the table is another one's.
  if (e.code === '42P01') return L(`"${table}" tablosu veritabanında yok (${e.message}). Tabloyu yetkili bir kullanıcı şu komutlarla hazırlar: ${statements.join('; ')}`, `the database has no table "${table}" (${e.message}). A user with the right prepares the table with: ${statements.join('; ')}`)
  if (e.code === '42703') return L(`"${table}" tablosu başka bir biçimde (${e.message}). Tabloda "time", "tag", "value" ve "text" sütunları olmalı; başka bir tablo adı seçin`, `the table "${table}" has another shape (${e.message}). It needs the columns "time", "tag", "value" and "text"; choose another table name`)
  return null
}

const target = table => tableParts(table).map(quoted).join('.')

/** The statements that make the table and its index when they are not there. */
export function createStatements(table) {
  const parts = tableParts(table)
  if (!parts) throw new Error('names')
  return [
    `CREATE TABLE IF NOT EXISTS ${target(table)} ("time" timestamptz NOT NULL, "tag" text NOT NULL, "value" double precision, "text" text)`,
    `CREATE INDEX IF NOT EXISTS ${quoted(`${parts.at(-1)}_tag_time`)} ON ${target(table)} ("tag", "time" DESC)`,
  ]
}

/** One INSERT for `rows` rows of four values each. */
export function insertStatement(table, rows) {
  if (!tableParts(table) || !Number.isInteger(rows) || rows < 1) throw new Error('names')
  const row = i => `($${i * 4 + 1}::timestamptz, $${i * 4 + 2}::text, $${i * 4 + 3}::float8, $${i * 4 + 4}::text)`
  return `INSERT INTO ${target(table)} (${COLUMNS.map(quoted).join(', ')}) VALUES ${Array.from({ length: rows }, (_, i) => row(i)).join(', ')}`
}

/**
 * A reading as a row: [time, tag, number, text]. A number and true/false (1 and 0) go in the
 * number column, anything else in the text column. null when there is nothing to write.
 */
export function rowOf(tagId, value, at) {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return Number.isFinite(value) ? [at, tagId, value, null] : null
  if (typeof value === 'boolean') return [at, tagId, value ? 1 : 0, null]
  if (typeof value === 'bigint') return [at, tagId, Number(value), null]
  // the database takes no zero character in a text
  const text = (typeof value === 'string' ? value : JSON.stringify(value) ?? '').replaceAll('\0', '')
  return [at, tagId, null, text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text]
}

const stamp = () => new Date().toISOString()
// a five-character code is the database answering about the statement, not a lost connection
const aboutTheStatement = e => typeof e?.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code) && !/^(08|57P|53)/.test(e.code)

/**
 * @param {object} o
 * @param {object} o.database  config.database (checked)
 * @param {object} [o.driver]  a stand-in for the `pg` package, for a test
 * @returns {{ write, drop, status: () => object, stop: () => Promise<void> }}
 */
export function startSqlOutput({ database: cfg, log = () => {}, say = () => {}, driver = null, flushMs = 1000, retryMs = 5000, stopMs = 3000 }) {
  const waiting = []            // rows not in the database yet, oldest first
  const lastWritten = new Map() // tag id → what its last row held
  let client = null, lastError = null, since = stamp()
  let written = 0, dropped = 0, refused = 0, nextTry = 0
  let stopping = false, timer = null, inFlight = null

  function queue(row) {
    waiting.push(row)
    if (waiting.length <= DB_BUFFER) return
    // the oldest waiting row is let go; its tag's next value is written whatever it is
    lastWritten.delete(waiting.shift()[1])
    dropped++
  }

  /** Takes a reading. Never waits and never throws. */
  function write(tagId, value, at) {
    const row = rowOf(tagId, value, at)
    if (!row) return
    if (cfg.changesOnly) {
      const key = JSON.stringify([row[2], row[3]])
      if (lastWritten.get(tagId) === key) return
      lastWritten.set(tagId, key)
    }
    queue(row)
  }

  /** A source dropped: each of these tags gets a row with no value, and its next value is written whatever it is. */
  function drop(tagIds, at = stamp()) {
    for (const id of tagIds) { lastWritten.delete(id); queue([at, id, null, null]) }
  }

  async function failed(e, text) {
    const message = text ?? e.message
    if (message !== lastError) { lastError = message; since = stamp(); log('DATABASE', message) }
    nextTry = Date.now() + (e?.retryAfterMs ?? (aboutTheStatement(e) ? STATEMENT_RETRY_MS : retryMs))
    const c = client
    client = null
    await closeSql(c)
  }

  const insert = rows => client.query({ text: insertStatement(cfg.table, rows.length), values: rows.flat() })
  // rows let go from the front while a statement ran were part of what it carried
  const taken = (count, droppedBefore) => waiting.splice(0, Math.max(0, count - (dropped - droppedBefore)))

  async function round() {
    if (!client) {
      if (Date.now() < nextTry) return
      let opened
      try {
        opened = await openSql(cfg, { driver, readOnly: false })
      } catch (e) { return failed(e) }
      if (stopping) return closeSql(opened)   // stopped while it was connecting
      client = opened
      if (cfg.createTable) {
        const statements = createStatements(cfg.table)
        try {
          for (const st of statements) await client.query(st)
        } catch (e) {
          // 42501: this user may not make a table or an index. The table may well be there,
          // made by someone who may: the rows are tried, and a missing table is said then.
          if (e?.code !== '42501') {
            return failed(e, !aboutTheStatement(e) ? undefined : tableProblem(e, cfg.table, statements)
              ?? L(`tablo hazırlanamadı (${e.message})`, `the table could not be prepared (${e.message})`))
          }
        }
      }
      lastError = null
      since = stamp()
      say(L(`Veritabanı çıkışı: Bağlandı (${cfg.host}:${cfg.port}, ${cfg.table})`, `Database output: Connected (${cfg.host}:${cfg.port}, ${cfg.table})`))
    }
    while (waiting.length && client) {
      const batch = waiting.slice(0, DB_BATCH)
      let before = dropped
      try {
        await insert(batch)
        written += batch.length
        taken(batch.length, before)
        continue
      } catch (e) {
        // class 22: the database will not take a value of one row (a character its encoding
        // lacks, a time it cannot read). The rows go in one by one and that row is let go,
        // so one row never keeps the rest waiting.
        if (!/^22/.test(e?.code ?? '')) {
          return failed(e, !aboutTheStatement(e) ? undefined : tableProblem(e, cfg.table, createStatements(cfg.table))
            ?? L(`satırlar yazılamadı (${e.message})`, `the rows could not be written (${e.message})`))
        }
      }
      for (const row of batch) {
        before = dropped
        try {
          await insert([row])
          written++
        } catch (e) {
          if (!/^22/.test(e?.code ?? '')) return failed(e)
          refused++
          log('DATABASE', L(`"${row[1]}" etiketinin bir satırı veritabanınca kabul edilmedi ve bırakıldı (${e.message})`, `a row of tag "${row[1]}" was not accepted by the database and was let go (${e.message})`))
        }
        taken(1, before)
      }
    }
  }

  function schedule() {
    if (stopping) return
    timer = setTimeout(() => { inFlight = round().catch(() => {}).finally(schedule) }, flushMs)
  }
  inFlight = round().catch(() => {}).finally(schedule)

  /** For the page. Nothing in it carries the password. */
  function status() {
    return { connected: !!client && !lastError, error: lastError, since, written, waiting: waiting.length, dropped, refused }
  }

  async function stop() {
    stopping = true
    clearTimeout(timer)
    // Nothing is waited on for long: a database that has stopped answering must not keep the
    // settings from being saved. What is waiting goes in when the database is there.
    let late = null
    const patience = new Promise(resolve => { late = setTimeout(resolve, stopMs) })
    await Promise.race([Promise.resolve(inFlight).then(() => (client && waiting.length ? round().catch(() => {}) : null)), patience])
    clearTimeout(late)
    const c = client
    client = null
    await closeSql(c)
  }

  return { write, drop, status, stop }
}
