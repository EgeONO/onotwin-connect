// The Sparkplug B, database and HTTPS sources against programs written by others (needs npm
// install here):
//  - Sparkplug B through a real MQTT broker, with the bytes the Eclipse Tahu encoder wrote;
//  - a database source and the database output against a real PostgreSQL server. Give the folder of its programs
//    (initdb, postgres, pg_ctl) in PG_BIN; without it that test is skipped. The server is made
//    in a temporary folder on a free port and removed afterwards;
//  - an HTTPS server with a certificate it signed itself, made with openssl when it is installed.
import test from 'node:test'
import assert from 'node:assert/strict'
import net, { createServer } from 'node:net'
import https from 'node:https'
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Aedes } from 'aedes'
import mqtt from 'mqtt'
import { startMqttSource } from '../../src/mqttSource.mjs'
import { listenMqtt, readSqlOnce } from '../../src/pageDiscover.mjs'
import { startSqlSource, openSql, closeSql } from '../../src/sqlSource.mjs'
import { startHttpSource } from '../../src/httpSource.mjs'
import { startSqlOutput } from '../../src/sqlOutput.mjs'
import { checkConfig } from '../../src/config.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const wait = ms => new Promise(r => setTimeout(r, ms))
async function until(check, ms = 8000, what = 'condition') {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) { if (await check()) return; await wait(25) }
  throw new Error(`timed out waiting for ${what}`)
}
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })
function sink() {
  const s = { drops: [], states: [], logs: [], said: [], latest: new Map() }
  s.onReading = (id, value, at) => s.latest.set(id, { value, at })
  s.onDrop = ids => { s.drops.push(ids); for (const id of ids) s.latest.delete(id) }
  s.onState = st => s.states.push(st)
  s.log = (ctx, msg) => s.logs.push(`${ctx} ${msg}`)
  s.say = msg => s.said.push(msg)
  s.connected = () => s.states.at(-1)?.connected === true
  return s
}

// ── Sparkplug B ──
const SPB = JSON.parse(readFileSync(join(here, '..', 'sparkplugFixtures.json'), 'utf8')).messages
const bytes = name => Buffer.from(SPB[name], 'hex')

test('Sparkplug B through a real broker: births, alias data and a node\'s last will; the collector publishes nothing', async () => {
  const plant = await Aedes.createBroker()
  const server = createServer(plant.handle)
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const fromCollector = []
  plant.on('publish', (packet, client) => { if (client?.id?.startsWith('onotwin-collector')) fromCollector.push(packet.topic) })

  // the edge node: its death is the last will it leaves with the broker
  const node = mqtt.connect(`mqtt://127.0.0.1:${port}`, { reconnectPeriod: 0, will: { topic: 'spBv1.0/Fabrika/NDEATH/Hat1', payload: bytes('death'), qos: 0, retain: false } })
  await new Promise(r => node.once('connect', r))
  const send = (topic, body) => new Promise(r => node.publish(topic, body, { qos: 0 }, r))

  const s = sink()
  const D = 'spBv1.0/Fabrika/DDATA/Hat1/Pres7'
  const tags = [
    { id: 'devir', source: 'mq', topic: D, field: 'Motor/RPM' }, { id: 'isi', source: 'mq', topic: D, field: 'Sicaklik' },
    { id: 'hat', source: 'mq', topic: 'spBv1.0/Fabrika/NDATA/Hat1', field: 'Hat/Hiz' },
    { id: 'duz', source: 'mq', topic: 'fabrika/pres1/durum', field: 'status' },
  ]
  const src = startMqttSource({ source: { id: 'mq', type: 'mqtt', url: `mqtt://127.0.0.1:${port}` }, tags, ...s })
  try {
    await until(() => s.connected(), 5000, 'the source to connect')
    await wait(200)                                             // its subscriptions reach the broker
    await send('spBv1.0/Fabrika/NBIRTH/Hat1', bytes('nodeBirth'))
    await send('spBv1.0/Fabrika/DBIRTH/Hat1/Pres7', bytes('birth'))
    await send('fabrika/pres1/durum', '{"status":"run"}')
    await until(() => s.latest.size === 4, 4000, 'the four tags')
    assert.deepEqual([s.latest.get('devir').value, s.latest.get('isi').value, s.latest.get('hat').value, s.latest.get('duz').value], [-70000, 180.5, 12.5, 'run'])
    await send(D, bytes('dataByAlias'))
    await until(() => s.latest.get('devir').value === 1500, 3000, 'the data named by alias')
    assert.equal(s.latest.get('isi').value, 181.25)

    // a look at the broker shows the Sparkplug messages by the names of their metrics
    const looking = listenMqtt({ url: `mqtt://127.0.0.1:${port}` }, { seconds: 2 })
    await wait(500)
    await send('spBv1.0/Fabrika/DBIRTH/Hat1/Pres7', bytes('birth'))
    await send('fabrika/pres1/durum', '{"status":"run"}')
    const found = await looking
    const spb = found.topics.find(t => t.topic === 'spBv1.0/Fabrika/DBIRTH/Hat1/Pres7')
    assert.equal(spb.sparkplug, true)
    assert.ok(spb.fields.some(f => f.field === 'Motor/RPM' && f.value === -70000))
    assert.ok(found.topics.some(t => t.topic === 'fabrika/pres1/durum' && !t.sparkplug))

    // the node falls off the network: the broker sends its will, and its tags go empty
    node.stream.destroy()
    await until(() => !s.latest.has('devir') && !s.latest.has('hat'), 4000, 'the tags of the dead node to drop')
    assert.deepEqual([...s.latest.keys()], ['duz'])               // the plain topic is not the node's
    assert.ok(s.logs.some(l => /NDEATH/.test(l)))
    assert.deepEqual(fromCollector, [])                           // nothing was ever published to the plant's broker
  } finally {
    await src.stop()
    node.end(true)
    await new Promise(r => server.close(r))
    await new Promise(r => plant.close(r))
  }
})

// ── PostgreSQL ──
const PG_BIN = process.env.PG_BIN
const exe = name => join(PG_BIN ?? '', process.platform === 'win32' ? `${name}.exe` : name)

/** A PostgreSQL server of its own in a temporary folder: { port, user, password, stop, start }. */
async function postgres() {
  const dir = mkdtempSync(join(tmpdir(), 'onotwin-pg-'))
  const user = 'onotest', password = `p-${Math.random().toString(36).slice(2)}`
  writeFileSync(join(dir, 'pw'), password)
  execFileSync(exe('initdb'), ['-D', join(dir, 'data'), '-U', user, `--pwfile=${join(dir, 'pw')}`, '-A', 'scram-sha-256', '-E', 'UTF8', '--locale=C', '--no-sync'], { stdio: 'ignore' })
  const port = await freePort()
  let child = null
  const start = async () => {
    child = spawn(exe('postgres'), ['-D', join(dir, 'data'), '-p', String(port), '-c', 'listen_addresses=127.0.0.1', '-c', 'fsync=off'], { stdio: 'ignore' })
    // listening is not yet answering: it is ready when a statement comes back
    const pg = (await import('pg')).default
    await until(async () => {
      const c = new pg.Client({ host: '127.0.0.1', port, user, password, database: 'postgres', connectionTimeoutMillis: 2000 })
      c.on('error', () => {})
      try { await c.connect(); await c.query('SELECT 1'); return true } catch { return false } finally { await closeSql(c) }
    }, 30000, 'PostgreSQL to answer')
  }
  const halt = async () => {
    if (!child) return
    const gone = new Promise(r => child.once('exit', r))
    try { execFileSync(exe('pg_ctl'), ['stop', '-D', join(dir, 'data'), '-m', 'fast', '-w'], { stdio: 'ignore' }) } catch { child.kill() }
    await gone
    child = null
  }
  await start()
  return { port, user, password, start, halt, stop: async () => { await halt(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } }
}

test('a database source against a real PostgreSQL: values of each type, a read-only session, names with anything in them', { skip: !PG_BIN || !existsSync(exe('postgres')) ? 'PG_BIN does not point at PostgreSQL programs' : false, timeout: 120000 }, async () => {
  const pg = (await import('pg')).default
  const server = await postgres()
  const admin = new pg.Client({ host: '127.0.0.1', port: server.port, user: server.user, password: server.password, database: 'postgres' })
  admin.on('error', () => {})
  const s = sink()
  let src = null
  const base = { id: 'db', type: 'sql', host: '127.0.0.1', port: server.port, database: 'postgres', username: server.user, password: server.password, pollMs: 80, timeoutMs: 3000 }
  try {
    await admin.connect()
    await admin.query(`CREATE SCHEMA uretim`)
    // a table whose names need quoting: capitals, a space, Turkish letters, a quote
    await admin.query(`CREATE TABLE uretim."Makine Durumu" (makine text, "Sıcaklık" numeric(8,2), adet bigint, kucuk int, oran float8, calisiyor boolean, durum text, basla timestamptz, yerel timestamp, ek jsonb, ham bytea, "tır""nak" int, zaman timestamptz)`)
    await admin.query(`INSERT INTO uretim."Makine Durumu" VALUES
      ('PRES-1', 180.50, 9000000000, -7, 0.25, true, 'Üretimde', '2026-12-19T05:30:00Z', '2026-12-19 08:30:00', '{"a":1}', '\\x00ff', 3, '2026-12-19T05:00:00Z'),
      ('PRES-1', 181.25, 9000000001, -8, 0.5, false, 'Duruşta', '2026-12-19T05:31:00Z', '2026-12-19 08:31:00', '{"a":2}', NULL, 4, '2026-12-19T05:01:00Z'),
      ('PRES-2', NULL, 5, 1, 1.5, true, 'Boşta', NULL, NULL, NULL, NULL, 5, '2026-12-19T05:02:00Z')`)
    const source = { ...base, table: 'uretim.Makine Durumu', keyColumn: 'makine', orderColumn: 'zaman' }
    const cols = ['Sıcaklık', 'adet', 'kucuk', 'oran', 'calisiyor', 'durum', 'basla', 'yerel', 'ek', 'ham', 'tır"nak']
    const tags = [
      ...cols.map(c => ({ id: `p1.${c}`, source: 'db', column: c, row: 'PRES-1' })),
      { id: 'p2.isi', source: 'db', column: 'Sıcaklık', row: 'PRES-2' }, { id: 'p2.durum', source: 'db', column: 'durum', row: 'PRES-2' },
      { id: 'yok', source: 'db', column: 'basinc', row: 'PRES-1' },
      { id: 'kimse', source: 'db', column: 'durum', row: 'PRES-9' },
      { id: 'kurnaz', source: 'db', column: 'durum', row: "x' OR '1'='1" },
    ]
    src = startSqlSource({ source, tags, retryMs: 300, ...s })
    await until(() => s.connected() && s.latest.size === 11, 10000, 'the readable cells')
    const val = id => s.latest.get(id)?.value
    // the newer of the two PRES-1 rows, each type as a plain value
    assert.deepEqual([val('p1.Sıcaklık'), val('p1.adet'), val('p1.kucuk'), val('p1.oran'), val('p1.calisiyor'), val('p1.durum'), val('p1.basla'), val('p1.ek'), val('p1.tır"nak')],
      [181.25, 9000000001, -8, 0.5, false, 'Duruşta', '2026-12-19T05:31:00.000Z', { a: 2 }, 4])
    // a time without a zone is read in this computer's zone
    assert.equal(val('p1.yerel'), new Date(2026, 11, 19, 8, 31, 0).toISOString())
    assert.equal(val('p2.durum'), 'Boşta')
    await until(() => s.logs.length >= 5, 4000, 'the five problems')
    assert.match(s.logs.find(l => l.startsWith('TAG:yok')), /basinc/)
    assert.ok(s.logs.some(l => l.startsWith('TAG:p1.ham')))          // empty in the newer row
    assert.ok(s.logs.some(l => l.startsWith('TAG:p2.isi')))          // NULL is no value
    assert.match(s.logs.find(l => l.startsWith('TAG:kimse')), /PRES-9/)
    assert.match(s.logs.find(l => l.startsWith('TAG:kurnaz')), /OR/)  // a value is only ever a value: no row has that name
    // a new row is the state at the next round
    await admin.query(`INSERT INTO uretim."Makine Durumu" (makine, durum, adet, zaman) VALUES ('PRES-1', 'Boşta', 9000000002, now())`)
    await until(() => val('p1.durum') === 'Boşta', 4000, 'the new row')
    assert.equal(val('p1.adet'), 9000000002)

    // the collector's own session refuses to write, whatever it is asked
    const client = await openSql({ ...source, timeoutMs: 3000 })
    try {
      await assert.rejects(client.query(`INSERT INTO uretim."Makine Durumu" (makine) VALUES ('x')`), e => e.code === '25006')
      await assert.rejects(client.query('CREATE TABLE sahte (a int)'), e => e.code === '25006')
    } finally { await closeSql(client) }

    // one trial read: a value, a wrong password in words, a table that is not there
    assert.deepEqual(await readSqlOnce(source, { column: 'kucuk', row: 'PRES-2' }), { value: 1 })
    await assert.rejects(readSqlOnce({ ...source, password: 'yanlis' }, { column: 'kucuk', row: 'PRES-2' }), /onotest/)
    await assert.rejects(readSqlOnce({ ...source, table: 'uretim.yok' }, { column: 'kucuk', row: 'PRES-2' }), /yok/)
    // a key that names two rows, with no order column to choose: said, not guessed
    await assert.rejects(readSqlOnce({ ...source, orderColumn: undefined }, { column: 'durum', row: 'PRES-1' }), /PRES-1/)
    // without a key column the newest row of the table is read
    assert.deepEqual(await readSqlOnce({ ...source, keyColumn: undefined }, { column: 'durum' }), { value: 'Boşta' })

    // the server goes away and comes back
    await server.halt()
    await until(() => s.latest.size === 0 && !s.connected(), 15000, 'the lost server')
    await server.start()
    await until(() => s.connected() && val('p1.durum') === 'Boşta', 20000, 'the values after the server came back')
  } finally {
    // whatever failed above, the server made for this test does not stay behind
    try { await src?.stop(); await closeSql(admin) } finally { await server.stop() }
  }
})

// ── HTTPS ──
function selfSigned() {
  const dir = mkdtempSync(join(tmpdir(), 'onotwin-tls-'))
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', '2', '-subj', '/CN=127.0.0.1'], { stdio: 'ignore' })
    return { key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')) }
  } catch { return null } finally { rmSync(dir, { recursive: true, force: true }) }
}
const tls = selfSigned()

test('an HTTPS server that signs its own certificate is read only when the source allows it', { skip: tls ? false : 'openssl is not installed' }, async () => {
  const server = https.createServer(tls, (req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"n":7}') })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const url = `https://127.0.0.1:${server.address().port}/v`
  const strict = sink(), allowed = sink()
  const a = startHttpSource({ source: { id: 'a', type: 'http', url, pollMs: 100 }, tags: [{ id: 'n', field: 'n' }], retryMs: 100, ...strict })
  const b = startHttpSource({ source: { id: 'b', type: 'http', url, pollMs: 100, allowSelfSigned: true }, tags: [{ id: 'n', field: 'n' }], retryMs: 100, ...allowed })
  try {
    await until(() => allowed.latest.get('n')?.value === 7 && strict.logs.length > 0, 5000, 'one read and one refusal')
    assert.match(strict.logs.join('\n'), /sertifika|certificate/)
    assert.equal(strict.latest.size, 0)
    assert.equal(strict.connected(), false)
  } finally { await a.stop(); await b.stop(); server.closeAllConnections?.(); await new Promise(r => server.close(r)) }
})

test('the database output against a real PostgreSQL: the table is made, rows go in, and rows wait while the server is away', { skip: !PG_BIN || !existsSync(exe('postgres')) ? 'PG_BIN does not point at PostgreSQL programs' : false, timeout: 120000 }, async () => {
  const pg = (await import('pg')).default
  const server = await postgres()
  const ask = async sql => {
    const c = new pg.Client({ host: '127.0.0.1', port: server.port, user: server.user, password: server.password, database: 'postgres' })
    c.on('error', () => {})
    try { await c.connect(); return (await c.query(sql)).rows } finally { await closeSql(c) }
  }
  const { config, errors } = checkConfig({
    sources: [{ id: 'm', type: 'mqtt', url: 'mqtt://127.0.0.1:1883' }], tags: [{ id: 'hız', source: 'm', topic: 'a/b' }],
    database: { enabled: true, host: '127.0.0.1', port: server.port, database: 'postgres', username: server.user, password: server.password, table: 'public.Değerler', timeoutMs: 3000 },
  })
  assert.deepEqual(errors, [])
  const logs = []
  const out = startSqlOutput({ database: config.database, flushMs: 50, retryMs: 200, log: (ctx, msg) => logs.push(msg) })
  try {
    out.write('hız', 12.5, '2027-01-04T08:00:00.000Z'); out.write('hız', 12.5, '2027-01-04T08:00:01.000Z'); out.write('durum', 'ÇALIŞIYOR', '2027-01-04T08:00:00.000Z'); out.write('kapı', true, '2027-01-04T08:00:00.000Z')
    await until(() => out.status().written === 3, 10000, 'three rows')
    assert.deepEqual(await ask('SELECT "time", tag, value, text FROM public."Değerler" ORDER BY tag'), [
      { time: new Date('2027-01-04T08:00:00.000Z'), tag: 'durum', value: null, text: 'ÇALIŞIYOR' },
      { time: new Date('2027-01-04T08:00:00.000Z'), tag: 'hız', value: 12.5, text: null },
      { time: new Date('2027-01-04T08:00:00.000Z'), tag: 'kapı', value: 1, text: null },
    ])
    // the server goes away: the row waits, and goes in when the server is back
    await server.halt()
    out.write('hız', 13, '2027-01-04T08:00:02.000Z')
    await until(() => out.status().error, 15000, 'the lost connection to be noticed')
    assert.equal(out.status().waiting, 1)
    await server.start()
    await until(() => out.status().written === 4 && !out.status().error, 30000, 'the waiting row')
    assert.equal((await ask(`SELECT count(*)::int AS n FROM public."Değerler" WHERE tag = 'hız'`))[0].n, 2)
  } finally { await out.stop(); await server.stop() }
})
