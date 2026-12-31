// The database output: its settings, the statements it writes, and how it behaves when the
// database is there, away or refusing. Needs no package: the database is a stand-in here; the
// output against a real PostgreSQL is in local/moreSources.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkConfig } from '../src/config.mjs'
import { redact, restore, isKeep } from '../src/pageSecrets.mjs'
import { startSqlOutput, createStatements, insertStatement, rowOf, DB_BUFFER, DB_BATCH } from '../src/sqlOutput.mjs'

const kit = join(dirname(fileURLToPath(import.meta.url)), '..')
const example = () => JSON.parse(readFileSync(join(kit, 'config.example.json'), 'utf8'))
const withDatabase = (database = {}) => ({ ...example(), database: { enabled: true, host: '127.0.0.1', database: 'plant', username: 'writer', password: 'secret-word', ...database } })
const until = async (ok, what, ms = 3000) => { const end = Date.now() + ms; while (!ok()) { if (Date.now() > end) throw new Error(`waited for ${what}`); await new Promise(r => setTimeout(r, 10)) } }

/** A database that keeps what it is sent. away: connecting fails; refuse: a statement → an error. */
function standIn({ away = false, refuse = () => null } = {}) {
  const db = { away, refuse, statements: [], rows: [], opened: 0, closed: 0, options: null }
  db.driver = {
    Client: class {
      constructor(options) { db.options = options }
      on() {}
      async connect() { if (db.away) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); db.opened++ }
      async query(q) {
        const text = typeof q === 'string' ? q : q.text
        const e = db.refuse(text)
        if (e) throw e
        db.statements.push(text)
        if (text.startsWith('INSERT')) for (let i = 0; i < q.values.length; i += 4) db.rows.push(q.values.slice(i, i + 4))
        return { rows: [] }
      }
      async end() { db.closed++ }
    },
  }
  return db
}
const settings = (more = {}) => checkConfig(withDatabase(more)).config.database
const T = '2027-01-04T08:00:00.000Z'

test('the output is off unless a settings file asks for it', () => {
  const c = example()
  assert.equal(checkConfig(c).config.database.enabled, false, 'the example names a database and leaves it off')
  delete c.database
  const r = checkConfig(c)
  assert.deepEqual(r.errors, [])
  assert.equal(r.config.database.enabled, false)
})

test('what is left out takes its default; what is needed is asked for by name', () => {
  const r = checkConfig(withDatabase())
  assert.deepEqual(r.errors, [])
  assert.deepEqual({ ...r.config.database, password: null }, { enabled: true, driver: 'postgres', host: '127.0.0.1', port: 5432, database: 'plant', username: 'writer', password: null, table: 'onotwin_values', ssl: false, allowSelfSigned: false, createTable: true, changesOnly: true, timeoutMs: 8000 })
  const errs = d => checkConfig(withDatabase(d)).errors.join('\n')
  assert.match(errs({ host: '' }), /database\.host/)
  assert.match(errs({ host: 'postgres://10.0.0.6' }), /database\.host/)
  assert.match(errs({ port: 0 }), /database\.port/)
  assert.match(errs({ database: '' }), /database\.database/)
  assert.match(errs({ username: undefined }), /database\.username/)
  assert.match(errs({ table: 'a.b.c' }), /database\.table/)
  assert.match(errs({ driver: 'mysql' }), /database\.driver/)
  assert.match(errs({ changesOnly: 'yes' }), /database\.changesOnly/)
  assert.match(errs({ timeoutMs: 10 }), /database\.timeoutMs/)
  assert.equal(errs({ table: '' }), '', 'an emptied table box is the default table')
  assert.equal(checkConfig(withDatabase({ table: '' })).config.database.table, 'onotwin_values')
  assert.equal(errs({ table: 'production.values', ssl: true, port: 6432 }), '')
})

test('the database alone is an output', () => {
  const c = withDatabase(); c.local.enabled = false; c.api.enabled = false
  assert.deepEqual(checkConfig(c).errors, [])
  c.database.enabled = false
  assert.match(checkConfig(c).errors.join('\n'), /beşi de kapalı/)
})

test('a connection that is not encrypted is warned about, off this computer only', () => {
  const warns = d => checkConfig(withDatabase(d)).warnings.join('\n')
  assert.doesNotMatch(warns(), /Veritabanı çıkışı/)
  assert.match(warns({ host: '10.0.0.6' }), /Veritabanı çıkışı: Bağlantı şifreli değil/)
  assert.doesNotMatch(warns({ host: '10.0.0.6', ssl: true }), /Veritabanı çıkışı/)
  assert.match(warns({ host: '10.0.0.6', ssl: true, allowSelfSigned: true }), /sertifikası denetlenmiyor/)
})

test('a source may not read the table the output writes', () => {
  const source = (more = {}) => ({ id: 'db', type: 'sql', host: 'localhost', database: 'plant', username: 'reader', password: 'x', table: 'onotwin_values', orderColumn: 'time', ...more })
  const errs = (s, d = {}) => { const c = withDatabase(d); c.sources.push(s); c.tags.push({ id: 'from_db', source: 'db', column: 'value' }); return checkConfig(c).errors.join('\n') }
  assert.match(errs(source()), /sources\[\d+\]\.table: Bu tablo/, 'localhost and 127.0.0.1 are one place')
  assert.match(errs(source({ table: 'public.onotwin_values' })), /sources\[\d+\]\.table/, 'a table named without its schema is taken to be the same')
  assert.equal(errs(source({ table: 'machine_state' })), '')
  assert.equal(errs(source({ database: 'other' })), '')
  assert.equal(errs(source({ port: 6432 })), '')
  assert.equal(errs(source({ table: 'archive.onotwin_values' }), { table: 'public.onotwin_values' }), '')
})

test('the password never reaches the page and comes back on save', () => {
  const raw = withDatabase()
  const shown = redact(raw)
  assert.ok(isKeep(shown.database.password))
  assert.doesNotMatch(JSON.stringify(shown), /secret-word/)
  assert.equal(restore(shown, raw).config.database.password, 'secret-word')
  // sent somewhere else, the saved password does not go along
  const moved = redact(raw); moved.database.host = '10.9.9.9'
  assert.notEqual(restore(moved, raw).config?.database?.password, 'secret-word')
})

test('a value becomes one row: a number or true/false in "value", anything else in "text"', () => {
  assert.deepEqual(rowOf('t', 12.5, T), [T, 't', 12.5, null])
  assert.deepEqual(rowOf('t', 0, T), [T, 't', 0, null])
  assert.deepEqual(rowOf('t', true, T), [T, 't', 1, null])
  assert.deepEqual(rowOf('t', false, T), [T, 't', 0, null])
  assert.deepEqual(rowOf('t', 'RUN', T), [T, 't', null, 'RUN'])
  assert.deepEqual(rowOf('t', '', T), [T, 't', null, ''])
  assert.deepEqual(rowOf('t', { a: 1 }, T), [T, 't', null, '{"a":1}'])
  assert.deepEqual(rowOf('t', 'a\0b', T), [T, 't', null, 'ab'])
  assert.equal(rowOf('t', 'x'.repeat(5000), T)[3].length, 1000)
  for (const nothing of [null, undefined, NaN, Infinity]) assert.equal(rowOf('t', nothing, T), null)
})

test('the statements carry the table name quoted and no value', () => {
  assert.equal(insertStatement('onotwin_values', 2), 'INSERT INTO "onotwin_values" ("time", "tag", "value", "text") VALUES ($1::timestamptz, $2::text, $3::float8, $4::text), ($5::timestamptz, $6::text, $7::float8, $8::text)')
  assert.match(insertStatement('uretim.değer"ler', 1), /^INSERT INTO "uretim"\."değer""ler" \(/)
  const [table, index] = createStatements('uretim.değer"ler')
  assert.match(table, /^CREATE TABLE IF NOT EXISTS "uretim"\."değer""ler" \("time" timestamptz NOT NULL, "tag" text NOT NULL, "value" double precision, "text" text\)$/)
  assert.match(index, /^CREATE INDEX IF NOT EXISTS "değer""ler_tag_time" ON "uretim"\."değer""ler" \("tag", "time" DESC\)$/)
  assert.throws(() => insertStatement('a.b.c', 1))
  assert.throws(() => createStatements(''))
})

test('values are written as they change, in a session that may write', async () => {
  const db = standIn()
  const out = startSqlOutput({ database: settings(), driver: db.driver, flushMs: 5 })
  try {
    out.write('speed', 10, T); out.write('speed', 10, T); out.write('speed', 11, T); out.write('state', 'RUN', T); out.write('state', 'RUN', T); out.write('empty', null, T)
    await until(() => db.rows.length === 3, 'three rows')
    assert.deepEqual(db.rows, [[T, 'speed', 10, null], [T, 'speed', 11, null], [T, 'state', null, 'RUN']])
    assert.ok(!db.statements.some(s => /read_only/.test(s)), 'the session is not set read-only')
    assert.match(db.statements[0], /^CREATE TABLE IF NOT EXISTS "onotwin_values"/)
    assert.equal(db.options.application_name, 'OnoTwin Collector')
    // a source that dropped and came back: a row with no value, then the same value once more
    out.drop(['speed'], T); out.write('speed', 11, T)
    await until(() => db.rows.length === 5, 'the rows after a drop')
    assert.deepEqual(db.rows.slice(3), [[T, 'speed', null, null], [T, 'speed', 11, null]])
    assert.deepEqual(out.status(), { connected: true, error: null, since: out.status().since, written: 5, waiting: 0, dropped: 0, refused: 0 })
  } finally { await out.stop() }
  assert.equal(db.closed, 1)
})

test('with "changes only" off every reading is a row, and the table is left alone when asked', async () => {
  const db = standIn()
  const out = startSqlOutput({ database: settings({ changesOnly: false, createTable: false, table: 'production.readings' }), driver: db.driver, flushMs: 5 })
  try {
    out.write('speed', 10, T); out.write('speed', 10, T)
    await until(() => db.rows.length === 2, 'two rows')
    assert.ok(db.statements.every(s => s.startsWith('INSERT INTO "production"."readings"')))
  } finally { await out.stop() }
})

test('many rows go in statements of a bounded size', async () => {
  const db = standIn()
  const out = startSqlOutput({ database: settings({ changesOnly: false }), driver: db.driver, flushMs: 5 })
  try {
    for (let i = 0; i < DB_BATCH * 2 + 7; i++) out.write('n', i, T)
    await until(() => db.rows.length === DB_BATCH * 2 + 7, 'every row')
    assert.equal(db.statements.filter(s => s.startsWith('INSERT')).length, 3)
    assert.deepEqual(db.rows.map(r => r[2]), Array.from({ length: DB_BATCH * 2 + 7 }, (_, i) => i), 'in the order they were read')
  } finally { await out.stop() }
})

test('a database that is away keeps nothing waiting: rows wait, go in when it is back, and the oldest are let go past the limit', async () => {
  const db = standIn({ away: true })
  const said = []
  const out = startSqlOutput({ database: settings({ changesOnly: false }), driver: db.driver, flushMs: 5, retryMs: 20, log: (ctx, msg) => said.push(`${ctx}: ${msg}`) })
  try {
    for (let i = 0; i < DB_BUFFER + 5; i++) out.write('n', i, T)
    await until(() => out.status().error, 'the error')
    assert.deepEqual({ ...out.status(), since: null }, { connected: false, error: 'connect ECONNREFUSED', since: null, written: 0, waiting: DB_BUFFER, dropped: 5, refused: 0 })
    await new Promise(r => setTimeout(r, 80))
    assert.deepEqual(said, ['DATABASE: connect ECONNREFUSED'], 'said once, not at every try')
    db.away = false
    await until(() => db.rows.length === DB_BUFFER, 'the waiting rows', 10000)
    assert.equal(db.rows[0][2], 5, 'the five oldest were let go')
    assert.deepEqual({ ...out.status(), since: null }, { connected: true, error: null, since: null, written: DB_BUFFER, waiting: 0, dropped: 5, refused: 0 })
  } finally { await out.stop() }
})

test('a user that may only add rows writes into a table that is there; a table that is not there is said with the statements that make it', async () => {
  const denied = () => Object.assign(new Error('permission denied for schema public'), { code: '42501' })
  const db = standIn({ refuse: text => (text.startsWith('CREATE') ? denied() : null) })
  let out = startSqlOutput({ database: settings(), driver: db.driver, flushMs: 5 })
  try {
    out.write('speed', 10, T)
    await until(() => db.rows.length === 1, 'the row')
    assert.equal(out.status().error, null)
    assert.equal(db.statements.filter(s => s.startsWith('CREATE')).length, 0)
  } finally { await out.stop() }
  db.refuse = text => (text.startsWith('CREATE') ? denied() : Object.assign(new Error('relation "onotwin_values" does not exist'), { code: '42P01' }))
  out = startSqlOutput({ database: settings(), driver: db.driver, flushMs: 5 })
  try {
    out.write('speed', 10, T)
    await until(() => out.status().error, 'the error')
    assert.match(out.status().error, /"onotwin_values" tablosu veritabanında yok .*CREATE TABLE IF NOT EXISTS "onotwin_values" .*; CREATE INDEX IF NOT EXISTS/)
    assert.equal(out.status().connected, false)
    assert.equal(out.status().waiting, 1, 'the row still waits')
    assert.equal(db.closed, 2, 'the connection is not left open')
  } finally { await out.stop() }
})

test('a row the database will not take is let go and counted; the rows around it are written', async () => {
  const db = standIn({ refuse: () => null })
  db.refuse = () => null
  const real = db.driver.Client.prototype.query
  db.driver.Client.prototype.query = async function (q) {
    if (typeof q !== 'string' && q.values.includes('bad')) throw Object.assign(new Error('invalid byte sequence for encoding "LATIN1"'), { code: '22021' })
    return real.call(this, q)
  }
  const said = []
  const out = startSqlOutput({ database: settings(), driver: db.driver, flushMs: 5, log: (ctx, msg) => said.push(msg) })
  try {
    out.write('a', 1, T); out.write('b', 'bad', T); out.write('c', 3, T)
    await until(() => out.status().written === 2 && out.status().waiting === 0, 'the two good rows')
    assert.deepEqual(db.rows, [[T, 'a', 1, null], [T, 'c', 3, null]])
    assert.deepEqual({ ...out.status(), since: null }, { connected: true, error: null, since: null, written: 2, waiting: 0, dropped: 0, refused: 1 })
    assert.match(said.join('\n'), /"b" etiketinin bir satırı veritabanınca kabul edilmedi ve bırakıldı \(invalid byte sequence/)
  } finally { await out.stop() }
})

test('a value whose row was let go is written again when it comes', async () => {
  const db = standIn({ away: true })
  const out = startSqlOutput({ database: settings(), driver: db.driver, flushMs: 5, retryMs: 20 })
  try {
    out.write('first', 1, T)
    for (let i = 0; i < DB_BUFFER; i++) out.write('n', i, T)   // pushes the row of "first" out
    assert.equal(out.status().dropped, 1)
    out.write('first', 1, T)   // the same value: the table never had it
    db.away = false
    await until(() => out.status().waiting === 0 && out.status().written > 0, 'the rows', 10000)
    assert.equal(db.rows.filter(r => r[1] === 'first').length, 1)
  } finally { await out.stop() }
})

test('stopping does not wait on a database that has stopped answering', async () => {
  const db = standIn()
  db.driver.Client.prototype.connect = () => new Promise(() => {})   // connects and says nothing, ever
  const out = startSqlOutput({ database: settings(), driver: db.driver, flushMs: 5, stopMs: 100 })
  out.write('speed', 10, T)
  const began = Date.now()
  await out.stop()
  assert.ok(Date.now() - began < 2000, `stopped in ${Date.now() - began} ms`)
})

test('a table of another shape is said by the columns it needs; a lost connection is tried again', async () => {
  let lost = 1
  const db = standIn({ refuse: text => {
    if (!text.startsWith('INSERT')) return null
    if (lost-- > 0) return Object.assign(new Error('Connection terminated unexpectedly'), {})
    return db.wrong ? Object.assign(new Error('column "text" of relation "onotwin_values" does not exist'), { code: '42703' }) : null
  } })
  const out = startSqlOutput({ database: settings(), driver: db.driver, flushMs: 5, retryMs: 10 })
  try {
    out.write('speed', 10, T)
    await until(() => db.rows.length === 1, 'the row after the connection came back')
    assert.equal(db.opened, 2)
    assert.equal(out.status().error, null)
    db.wrong = true
    out.write('speed', 11, T)
    await until(() => out.status().error, 'the error')
    assert.match(out.status().error, /"onotwin_values" tablosu başka bir biçimde \(column "text" .*\)\. Tabloda "time", "tag", "value" ve "text" sütunları olmalı/)
  } finally { await out.stop() }
})

test('stopping writes what is waiting and closes the connection', async () => {
  const db = standIn()
  const out = startSqlOutput({ database: settings(), driver: db.driver, flushMs: 60000 })
  await until(() => db.opened === 1 && db.statements.length === 2, 'the first connection')
  out.write('speed', 10, T)
  await out.stop()
  assert.deepEqual(db.rows, [[T, 'speed', 10, null]])
  assert.equal(db.closed, 1)
})
