// The HTTP, file, database and Sparkplug B sources: the rules of their settings, where their
// secrets may go, and what each does when its source answers, refuses, falls silent and comes
// back. No package needed: the HTTP server is node:http, the files are written here, the database
// client is a stand-in, and the Sparkplug bytes were written by the Eclipse Tahu encoder
// (sparkplugFixtures.json; __tests__/local has the script that builds it and a real database).
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, utimesSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkConfig, checkSourceAndTag, TAG_SOURCES } from '../src/config.mjs'
import { redact, restore, withoutSecrets } from '../src/pageSecrets.mjs'
import { createEmitter } from '../src/pollEmit.mjs'
import { tagUrl, requestHeaders, startHttpSource } from '../src/httpSource.mjs'
import { splitLine, detectDelimiter, linesOf, cellValue, readRows } from '../src/csvText.mjs'
import { startFileSource, isFullPath } from '../src/fileSource.mjs'
import { parseTopic, placeOf, topicsOf, decodePayload, metricValue } from '../src/sparkplugB.mjs'
import { createSparkplugTags } from '../src/sparkplugTags.mjs'
import { buildQuery, plainSqlValue, startSqlSource, tableParts } from '../src/sqlSource.mjs'
import { sparkplugEntry, readSqlOnce } from '../src/pageDiscover.mjs'
import { startPage } from '../src/pageServer.mjs'
import { machineRow } from '../src/onoRow.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const wait = ms => new Promise(r => setTimeout(r, ms))
async function until(check, ms = 8000, what = 'condition') {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) { if (check()) return; await wait(20) }
  throw new Error(`timed out waiting for ${what}`)
}
const local = { enabled: true }
const tmp = () => mkdtempSync(join(tmpdir(), 'onotwin-src-'))
/** What a source hands on, as a test reads it. */
function sink() {
  const s = { readings: [], drops: [], states: [], logs: [], said: [], latest: new Map() }
  s.onReading = (id, value, at) => { s.readings.push({ id, value, at }); s.latest.set(id, { value, at }) }
  s.onDrop = ids => { s.drops.push(ids); for (const id of ids) s.latest.delete(id) }
  s.onState = st => s.states.push(st)
  s.log = (ctx, msg) => s.logs.push(`${ctx} ${msg}`)
  s.say = msg => s.said.push(msg)
  s.connected = () => s.states.at(-1)?.connected === true
  return s
}

// ── settings ──
test('an HTTP, a file and a database source are tag sources, and a Sparkplug B metric is an MQTT tag', () => {
  assert.deepEqual(TAG_SOURCES, ['mqtt', 'opcua', 'modbus', 's7', 'http', 'file', 'sql'])
  const r = checkConfig({
    local,
    sources: [
      { id: 'api', type: 'http', url: 'https://10.0.0.5/api/v1', token: 'k', tokenHeader: 'X-API-Key', pollMs: 2000 },
      { id: 'csv', type: 'file', path: 'C:\\Veri\\hat1.csv', delimiter: ';', keyColumn: 'Makine', encoding: 'windows-1254' },
      { id: 'gunluk', type: 'file', path: '\\\\sunucu\\paylasim\\log_*.csv', header: false, staleMs: 600000 },
      { id: 'db', type: 'sql', host: '10.0.0.6', database: 'mes', username: 'okuyucu', password: 'p', table: 'uretim.durum', keyColumn: 'makine' },
      { id: 'mq', type: 'mqtt', url: 'mqtt://10.0.0.7:1883' },
    ],
    tags: [
      { id: 'hiz', source: 'api', path: '/makineler/1', field: 'data.speed' },
      { id: 'tum', source: 'api' },
      { id: 'isi', source: 'csv', column: 'Sıcaklık', row: 'PRES-1' },
      { id: 'son', source: 'gunluk', column: 3 },
      { id: 'durum', source: 'db', column: 'durum', row: 7 },
      { id: 'devir', source: 'mq', topic: 'spBv1.0/Fabrika/DDATA/Hat1/Pres7', field: 'Motor/RPM' },
      { id: 'hat', source: 'mq', topic: 'spBv1.0/Fabrika/NDATA/Hat1', field: 'Hat/Hiz' },
    ],
  })
  assert.deepEqual([r.errors, r.warnings], [[], []])
  assert.deepEqual(r.config.tagSources.map(s => s.type), ['http', 'file', 'file', 'sql', 'mqtt'])
})

test('what is wrong in an HTTP, file, database or Sparkplug setting is said by name', () => {
  const errs = (sources, tags) => checkConfig({ local, sources, tags }).errors.join('\n')
  const api = { id: 'a', type: 'http', url: 'http://10.0.0.5/api' }, tag = { id: 't', source: 'a' }
  assert.match(errs([{ ...api, url: 'ftp://10.0.0.5' }], [tag]), /sources\[0\]\.url/)
  assert.match(errs([{ ...api, url: 'http://kim:gizli@10.0.0.5/api' }], [tag]), /sources\[0\]\.url/)
  assert.match(errs([{ ...api, pollMs: 100 }], [tag]), /sources\[0\]\.pollMs/)
  assert.match(errs([{ ...api, timeoutMs: 99999 }], [tag]), /sources\[0\]\.timeoutMs/)
  assert.match(errs([{ ...api, password: 'p' }], [tag]), /sources\[0\]\.username/)
  assert.match(errs([{ ...api, token: 'k', tokenHeader: 'Host' }], [tag]), /sources\[0\]\.tokenHeader/)
  assert.match(errs([{ ...api, token: 'k', tokenHeader: 'X Key' }], [tag]), /sources\[0\]\.tokenHeader/)
  assert.match(errs([{ ...api, tokenHeader: 'X-Key' }], [tag]), /sources\[0\]\.token/)
  assert.match(errs([{ ...api, username: 'u', password: 'p', token: 'k' }], [tag]), /sources\[0\]/)
  assert.match(errs([{ ...api, allowSelfSigned: 'yes' }], [tag]), /sources\[0\]\.allowSelfSigned/)
  assert.match(errs([api], [{ ...tag, path: '/a b' }]), /tags\[0\]\.path/)
  assert.match(errs([{ ...api, url: 'http://10.0.0.5/api?x=1' }], [{ ...tag, path: '/y' }]), /tags\[0\]\.path/)
  assert.match(errs([api], [{ ...tag, topic: 'a/b' }]), /tags\[0\]\.topic/)
  assert.match(errs([api], [{ ...tag, column: 'x' }]), /tags\[0\]\.column/)
  // what travels in the clear, and a certificate nobody checks, are warned of
  const warns = s => checkConfig({ local, sources: [s], tags: [tag] }).warnings.join('\n')
  assert.match(warns({ ...api, username: 'u', password: 'p' }), /http:\/\//)
  assert.equal(warns({ ...api, url: 'http://127.0.0.1:8080/api', token: 'k' }), '')
  assert.match(warns({ ...api, url: 'https://10.0.0.5/api', allowSelfSigned: true }), /sertifika|certificate/)

  const file = { id: 'f', type: 'file', path: 'C:\\Veri\\a.csv' }, cell = { id: 't', source: 'f', column: 'A' }
  assert.equal(errs([file], [cell]), '')
  assert.match(errs([{ ...file, path: 'veri\\a.csv' }], [cell]), /sources\[0\]\.path/)
  assert.match(errs([{ ...file, path: 'C:\\Ve*ri\\a.csv' }], [cell]), /sources\[0\]\.path/)
  assert.match(errs([{ ...file, url: 'file:///c:/a.csv' }], [cell]), /sources\[0\]\.url/)
  assert.match(errs([{ ...file, delimiter: ':' }], [cell]), /sources\[0\]\.delimiter/)
  assert.match(errs([{ ...file, encoding: 'latin5' }], [cell]), /sources\[0\]\.encoding/)
  assert.match(errs([{ ...file, header: 'no' }], [cell]), /sources\[0\]\.header/)
  assert.match(errs([{ ...file, header: false, keyColumn: 'Makine' }], [{ ...cell, column: 2, row: 'x' }]), /sources\[0\]\.keyColumn/)
  assert.match(errs([{ ...file, pollMs: 10 }], [cell]), /sources\[0\]\.pollMs/)
  assert.match(errs([{ ...file, staleMs: 5 }], [cell]), /sources\[0\]\.staleMs/)
  assert.match(errs([file], [{ ...cell, column: '' }]), /tags\[0\]\.column/)
  assert.match(errs([{ ...file, header: false }], [cell]), /tags\[0\]\.column/)
  assert.match(errs([{ ...file, keyColumn: 'Makine' }], [cell]), /tags\[0\]\.row/)
  assert.match(errs([file], [{ ...cell, row: 'PRES-1' }]), /tags\[0\]\.row/)
  assert.match(errs([file], [{ ...cell, field: 'x' }]), /tags\[0\]\.field/)

  const db = { id: 'd', type: 'sql', host: '10.0.0.6', database: 'mes', username: 'u', table: 'durum', orderColumn: 'zaman' }, col = { id: 't', source: 'd', column: 'durum' }
  assert.equal(errs([db], [col]), '')
  assert.match(errs([{ ...db, driver: 'mssql' }], [col]), /sources\[0\]\.driver/)
  assert.match(errs([{ ...db, host: 'postgres://10.0.0.6' }], [col]), /sources\[0\]\.host/)
  assert.match(errs([{ ...db, database: '' }], [col]), /sources\[0\]\.database/)
  assert.match(errs([{ ...db, username: undefined }], [col]), /sources\[0\]\.username/)
  assert.match(errs([{ ...db, table: 'a.b.c' }], [col]), /sources\[0\]\.table/)
  assert.match(errs([{ ...db, table: '' }], [col]), /sources\[0\]\.table/)
  assert.match(errs([{ ...db, orderColumn: undefined }], [col]), /keyColumn/)
  assert.match(errs([{ ...db, ssl: 'yes' }], [col]), /sources\[0\]\.ssl/)
  assert.match(errs([{ ...db, pollMs: 100 }], [col]), /sources\[0\]\.pollMs/)
  assert.match(errs([db], [{ ...col, column: '' }]), /tags\[0\]\.column/)
  assert.match(errs([{ ...db, keyColumn: 'makine' }], [col]), /tags\[0\]\.row/)

  const mq = { id: 'm', type: 'mqtt', url: 'mqtt://10.0.0.7:1883' }, sp = { id: 't', source: 'm', topic: 'spBv1.0/G/DDATA/N/D', field: 'x' }
  assert.equal(errs([mq], [sp]), '')
  assert.match(errs([mq], [{ ...sp, field: undefined }]), /tags\[0\]\.field/)
  assert.match(errs([mq], [{ ...sp, topic: 'spBv1.0/STATE/host1' }]), /tags\[0\]\.topic/)
  assert.match(errs([mq], [{ ...sp, topic: 'spBv1.0/G/DDATA/N' }]), /tags\[0\]\.topic/)       // a device message with no device
  assert.match(errs([mq], [{ ...sp, topic: 'spBv1.0/G/NDATA/N/D' }]), /tags\[0\]\.topic/)     // a node message with one
  assert.match(errs([mq], [{ ...sp, topic: 'spBv1.0/G/+/N/D' }]), /tags\[0\]\.topic/)
  // the trial read of the page uses the same rules, said without their place in the file
  assert.deepEqual(checkSourceAndTag(file, { column: 'A' }), [])
  assert.match(checkSourceAndTag(db, { column: '' }).join(' '), /^column/)
})

test('a key or a password of the new sources never reaches the page, and is kept only for the place it was typed for', () => {
  const raw = {
    sources: [
      { id: 'api', type: 'http', url: 'https://10.0.0.5/api', token: 'gizli-anahtar', tokenHeader: 'X-API-Key' },
      { id: 'web', type: 'http', url: 'https://10.0.0.8/api', username: 'u', password: 'http-sifre' },
      { id: 'db', type: 'sql', host: '10.0.0.6', port: 5432, database: 'mes', username: 'okuyucu', password: 'db-sifre', table: 't', orderColumn: 'z' },
    ],
    tags: [], local: { enabled: true },
  }
  const shown = JSON.stringify(redact(raw))
  for (const secret of ['gizli-anahtar', 'http-sifre', 'db-sifre']) assert.ok(!shown.includes(secret), secret)
  assert.ok(!JSON.stringify(withoutSecrets(raw)).includes('gizli-anahtar'))
  // sent back untouched, each is filled in again
  assert.deepEqual(restore(redact(raw), raw), { config: raw, errors: [] })
  const changed = edit => { const page = redact(raw); edit(page.sources); return restore(page, raw) }
  // a key follows neither another address nor another header
  let r = changed(s => { s[0].url = 'https://baska-yer.example/api' })
  assert.equal(r.errors.length, 1); assert.equal(r.config.sources[0].token, undefined)
  r = changed(s => { s[0].tokenHeader = 'X-Other' })
  assert.equal(r.errors.length, 1); assert.equal(r.config.sources[0].token, undefined)
  r = changed(s => { s[1].url = 'https://baska-yer.example/api' })
  assert.equal(r.errors.length, 1); assert.equal(r.config.sources[1].password, undefined)
  // a database password follows neither another server, port, database nor user
  for (const edit of [s => { s[2].host = '10.9.9.9' }, s => { s[2].port = 6432 }, s => { s[2].database = 'baska' }, s => { s[2].username = 'yonetici' }]) {
    r = changed(edit)
    assert.equal(r.errors.length, 1)
    assert.equal(r.config.sources[2].password, undefined)
  }
  // what does not say where it goes changes nothing
  r = changed(s => { s[2].table = 'baska_tablo'; s[2].pollMs = 5000 })
  assert.deepEqual(r.errors, []); assert.equal(r.config.sources[2].password, 'db-sifre')
})

// ── the loop they share ──
test('a value that carries its own time is handed on again when that time changes', () => {
  const got = []
  const e = createEmitter((id, value, at) => got.push([id, value, at]), 30000)
  assert.equal(e.emit('a', 5, 1000, 500), true)
  assert.equal(e.emit('a', 5, 2000, 500), false)        // the same value of the same moment
  assert.equal(e.emit('a', 5, 3000, 900), true)         // written again: the same value, a new time
  assert.equal(e.emit('a', 5, 40000, 900), true)        // and once in a while unchanged
  assert.deepEqual(got.map(g => g[2]), [500, 900, 900].map(ms => new Date(ms).toISOString()))
})

// ── HTTP ──
test('a tag\'s path joins the address of its source and never leaves its server', () => {
  const s = { url: 'http://10.0.0.5:8080/api/' }
  assert.equal(tagUrl(s, {}), 'http://10.0.0.5:8080/api/')
  assert.equal(tagUrl(s, { path: '/machines/1' }), 'http://10.0.0.5:8080/api/machines/1')
  assert.equal(tagUrl(s, { path: 'machines/1?x=2' }), 'http://10.0.0.5:8080/api/machines/1?x=2')
  assert.equal(tagUrl(s, { path: '?line=2' }), 'http://10.0.0.5:8080/api?line=2')
  assert.equal(tagUrl({ url: 'http://10.0.0.5' }, { path: '@evil.example/x' }), 'http://10.0.0.5/@evil.example/x')
  assert.equal(tagUrl({ url: 'http://10.0.0.5' }, { path: '//evil.example/x' }), 'http://10.0.0.5//evil.example/x')
  assert.equal(tagUrl({ url: 'http://10.0.0.5/api?key=1' }, { path: '/x' }), null)
  assert.equal(tagUrl({ url: 'http://u:p@10.0.0.5/api' }, {}), null)
  assert.equal(tagUrl({ url: 'file:///c:/x' }, {}), null)
  assert.equal(tagUrl({ url: '' }, {}), null)
  assert.deepEqual(Object.keys(requestHeaders({})).sort(), ['Accept', 'User-Agent'])
  assert.equal(requestHeaders({ username: 'u', password: 'p' }).Authorization, `Basic ${Buffer.from('u:p').toString('base64')}`)
  assert.equal(requestHeaders({ token: 'k' }).Authorization, 'Bearer k')
  assert.deepEqual([requestHeaders({ token: 'k', tokenHeader: 'X-API-Key' })['X-API-Key'], requestHeaders({ token: 'k', tokenHeader: 'X-API-Key' }).Authorization], ['k', undefined])
})

/** A small HTTP server: routes is { path: (req) => [status, body, headers?] }. */
async function httpServer(routes) {
  const requests = []
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers })
    const route = routes[req.url] ?? routes[req.url.split('?')[0]]
    const [status, body, headers = {}] = route ? route(req) : [404, 'yok']
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
    res.end(typeof body === 'string' ? body : JSON.stringify(body))
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  return { port: server.address().port, requests, routes, stop: () => new Promise(r => { server.closeAllConnections?.(); server.close(() => r()) }) }
}

test('an HTTP source asks each address once a round with GET, and takes the fields out of the answer', async () => {
  let speed = 120
  const srv = await httpServer({
    '/api/m/1': () => [200, { status: 'run', data: { speed, list: [5, 6] } }],
    '/api/sayi': () => [200, '41,5', { 'Content-Type': 'text/plain' }],
    '/api/bozuk': () => [500, 'hata'],
  })
  const s = sink()
  const tags = [
    { id: 'durum', path: '/m/1', field: 'status' }, { id: 'hiz', path: '/m/1', field: 'data.speed' }, { id: 'ikinci', path: '/m/1', field: 'data.list.1' },
    { id: 'sayi', path: 'sayi' }, { id: 'yok', path: '/m/1', field: 'data.torque' }, { id: 'bozuk', path: '/bozuk' }, { id: 'hic', path: '/olmayan' },
  ]
  const src = startHttpSource({ source: { id: 'api', type: 'http', url: `http://127.0.0.1:${srv.port}/api`, pollMs: 60, username: 'u', password: 'p' }, tags, ...s })
  try {
    await until(() => s.latest.size === 4, 4000, 'the four readable tags')
    assert.deepEqual([...s.latest].map(([id, v]) => [id, v.value]).sort(), [['durum', 'run'], ['hiz', 120], ['ikinci', 6], ['sayi', 41.5]])
    // the values come during the round, the state at its end
    await until(() => s.connected(), 2000, 'the source to be connected')
    await until(() => s.logs.length >= 3, 2000, 'the three problems')
    assert.match(s.logs.find(l => l.startsWith('TAG:yok')), /data\.torque/)
    assert.match(s.logs.find(l => l.startsWith('TAG:bozuk')), /HTTP 500/)
    assert.match(s.logs.find(l => l.startsWith('TAG:hic')), /HTTP 404/)
    // only GET, with no body, and who asks each time
    assert.ok(srv.requests.every(r => r.method === 'GET' && r.headers['content-length'] === undefined))
    assert.ok(srv.requests.every(r => r.headers.authorization === `Basic ${Buffer.from('u:p').toString('base64')}`))
    // one request an address a round: three tags of /m/1 are one request
    await wait(200)
    const per = path => srv.requests.filter(r => r.url === path).length
    assert.ok(Math.abs(per('/api/m/1') - per('/api/sayi')) <= 1, `${per('/api/m/1')} and ${per('/api/sayi')}`)
    // a value that does not change is not handed on every round; a changed one is
    const before = s.readings.filter(r => r.id === 'hiz').length
    assert.equal(before, 1)
    speed = 150
    await until(() => s.latest.get('hiz')?.value === 150, 2000, 'the new speed')
    // each problem was said once, however many rounds passed
    assert.equal(s.logs.filter(l => l.startsWith('TAG:yok')).length, 1)
    // the field comes back: said, and read again
    srv.routes['/api/bozuk'] = () => [200, 7]
    await until(() => s.latest.get('bozuk')?.value === 7, 2000, 'the mended address')
    assert.ok(s.said.some(m => m.startsWith('bozuk:')))
  } finally { await src.stop(); await srv.stop() }
})

test('an HTTP source whose server is gone is not connected, drops its tags, and comes back', async () => {
  const srv = await httpServer({ '/v': () => [200, { n: 1 }] })
  const s = sink()
  const source = { id: 'api', type: 'http', url: `http://127.0.0.1:${srv.port}/v`, pollMs: 50, timeoutMs: 500 }
  const src = startHttpSource({ source, tags: [{ id: 'n', field: 'n' }], retryMs: 80, ...s })
  try {
    await until(() => s.connected(), 3000, 'the first value')
    await srv.stop()
    await until(() => s.states.at(-1)?.connected === false, 3000, 'the source to be seen gone')
    assert.equal(s.latest.size, 0)
    assert.ok(s.drops.flat().includes('n'))
    const again = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"n":2}') })
    await new Promise(r => again.listen(srv.port, '127.0.0.1', r))
    try {
      await until(() => s.latest.get('n')?.value === 2, 4000, 'the value after the server came back')
      assert.ok(s.connected())
      assert.equal(s.logs.filter(l => l.startsWith('SRC:api')).length, 1)     // gone was said once
    } finally { again.closeAllConnections?.(); await new Promise(r => again.close(() => r())) }
  } finally { await src.stop() }
})

test('an HTTP source does not follow a redirect, sends its key in the header asked for, and slows down when refused', async () => {
  const other = await httpServer({ '/x': () => [200, { n: 1 }] })
  const srv = await httpServer({
    '/go': () => [302, '', { Location: `http://127.0.0.1:${other.port}/x` }],
    '/kapali': () => [401, 'no'],
  })
  const s = sink()
  const source = { id: 'api', type: 'http', url: `http://127.0.0.1:${srv.port}`, pollMs: 40, token: 'anahtar', tokenHeader: 'X-API-Key' }
  const src = startHttpSource({ source, tags: [{ id: 'a', path: '/go', field: 'n' }], retryMs: 40, ...s })
  try {
    await until(() => s.logs.some(l => l.startsWith('TAG:a')), 3000, 'the redirect to be refused')
    assert.match(s.logs.find(l => l.startsWith('TAG:a')), /302/)
    assert.equal(other.requests.length, 0)                       // the key went nowhere else
    assert.ok(srv.requests.every(r => r.headers['x-api-key'] === 'anahtar' && r.headers.authorization === undefined))
    assert.equal(s.connected(), false)
  } finally { await src.stop() }
  // a refused key is not sent again every round
  const s2 = sink()
  const src2 = startHttpSource({ source, tags: [{ id: 'k', path: '/kapali' }], retryMs: 40, ...s2 })
  try {
    await until(() => s2.logs.some(l => l.startsWith('TAG:k')), 3000, 'the refusal')
    const asked = srv.requests.filter(r => r.url === '/kapali').length
    await wait(400)
    assert.equal(srv.requests.filter(r => r.url === '/kapali').length, asked)
  } finally { const t0 = Date.now(); await src2.stop(); assert.ok(Date.now() - t0 < 1000, 'stopping does not wait the minute out'); await srv.stop(); await other.stop() }
})

// ── files ──
test('a line is cut into cells by its delimiter, and a cell is a number when written as one', () => {
  assert.deepEqual(splitLine('a;b;;d', ';'), ['a', 'b', '', 'd'])
  assert.deepEqual(splitLine('"Pres; 1","12,5", "de ""ki"" " ,x', ','), ['Pres; 1', '12,5', 'de "ki"', 'x'])
  assert.deepEqual(splitLine('tek', ','), ['tek'])
  assert.equal(detectDelimiter('Makine;Sicaklik;Durum'), ';')
  assert.equal(detectDelimiter('a\tb\tc'), '\t')
  assert.equal(detectDelimiter('a,b|c,d'), ',')
  assert.equal(detectDelimiter('tek'), ',')
  assert.deepEqual([cellValue('12,5'), cellValue(' 12.5 '), cellValue('-3'), cellValue('1e3'), cellValue(',5')], [12.5, 12.5, -3, 1000, 0.5])
  assert.deepEqual([cellValue('Üretimde'), cellValue('1.234,56'), cellValue('2026-12-19 08:30'), cellValue('007A')], ['Üretimde', '1.234,56', '2026-12-19 08:30', '007A'])
  assert.deepEqual([cellValue(''), cellValue('   '), cellValue(null)], [undefined, undefined, undefined])
  assert.equal(cellValue('x'.repeat(5000)).length, 1000)
  // a last line still being written is not a row yet
  assert.deepEqual(linesOf('a\r\nb\n\nc'), ['a', 'b'])
  assert.deepEqual(linesOf('a\r\nb\n\nc', { settled: true }), ['a', 'b', 'c'])
  assert.deepEqual(linesOf('yarim satir\nb\nc\n', { dropFirst: true }), ['b', 'c'])
  const text = 'Makine;Isi\nP1;10,5\nP2;20\n'
  assert.deepEqual(readRows({ head: text, tail: text, whole: true }), { columns: ['Makine', 'Isi'], rows: [['P1', '10,5'], ['P2', '20']], delimiter: ';' })
  assert.deepEqual(readRows({ head: text, tail: text, whole: true }, { header: false }).rows.length, 3)
  // of a large file the header comes from its start and the rows from its end
  assert.deepEqual(readRows({ head: 'Makine;Isi\nP1;1\nP2', tail: ';99\nP8;8\nP9;9\n', whole: false }), { columns: ['Makine', 'Isi'], rows: [['P8', '8'], ['P9', '9']], delimiter: ';' })
  assert.ok(isFullPath('C:\\a\\b.csv') && isFullPath('\\\\sunucu\\p\\b.csv') && isFullPath('/var/b.csv'))
  assert.ok(!isFullPath('b.csv') && !isFullPath('..\\b.csv') && !isFullPath('') && !isFullPath(5))
})

test('a file source reads the last row, follows the file as it grows, and stamps a value with the time of the file', async () => {
  const dir = tmp(), file = join(dir, 'hat1.csv')
  writeFileSync(file, '\uFEFFZaman;Sıcaklık;Durum;Adet\r\n08:00;180,5;Üretimde;10\r\n')
  const s = sink()
  const tags = [{ id: 'isi', column: 'Sıcaklık' }, { id: 'durum', column: 'Durum' }, { id: 'adet', column: 4 }, { id: 'yok', column: 'Basınç' }]
  const src = startFileSource({ source: { id: 'csv', type: 'file', path: file, pollMs: 40 }, tags, retryMs: 40, ...s })
  try {
    await until(() => s.latest.size === 3, 3000, 'the three cells')
    assert.deepEqual([s.latest.get('isi').value, s.latest.get('durum').value, s.latest.get('adet').value], [180.5, 'Üretimde', 10])
    assert.ok(s.connected())
    assert.match(s.logs.find(l => l.startsWith('TAG:yok')), /Basınç/)
    // the value's time is the file's, not the moment it was looked at
    const stamp = new Date('2026-12-19T05:30:00Z')
    utimesSync(file, stamp, stamp)
    await until(() => s.latest.get('isi').at === stamp.toISOString(), 3000, 'the time of the file')
    // a row being written is not read until its line ends
    appendFileSync(file, '08:01;181;Duruşta')
    await wait(60)
    appendFileSync(file, ';11\r\n08:02;182;Boş')
    await until(() => s.latest.get('adet').value === 11, 3000, 'the finished row')
    assert.equal(s.latest.get('durum').value, 'Duruşta')
    // …unless the file then stands still: its last line is all there is
    await until(() => s.latest.get('isi').value === 182, 3000, 'the last line of a file that stopped changing')
    assert.equal(s.latest.get('durum').value, 'Boş')
    // the row has no fourth cell: that tag drops alone and says so
    await until(() => !s.latest.has('adet'), 2000, 'the tag with no cell to drop')
    assert.match(s.logs.find(l => l.startsWith('TAG:adet')), /4/)
    assert.ok(s.connected())
    // the file is still as it was written: nothing was added, moved or locked
    assert.equal(readFileSync(file, 'utf8').split('\r\n').length, 4)
  } finally { await src.stop(); rmSync(dir, { recursive: true, force: true }) }
})

test('a file source reads the row a key column names, in the file\'s own encoding, and the newest file of a pattern', async () => {
  const dir = tmp()
  // Windows-1254: Ş is 0xDE, ı is 0xFD
  writeFileSync(join(dir, 'durum_1.csv'), Buffer.concat([Buffer.from('Makine,Durum,Is\r\nP1,'), Buffer.from([0xDE, 0x69, 0x6D, 0x64, 0x69]), Buffer.from(',"1,5"\r\nP2,Bekliyor,2\r\nP1,'), Buffer.from([0xC7, 0x61, 0x6C, 0xFD, 0xFE, 0xFD, 0x79, 0x6F, 0x72]), Buffer.from(',"3,25"\r\n')]))
  const old = new Date(Date.now() - 60000)
  utimesSync(join(dir, 'durum_1.csv'), old, old)
  const s = sink()
  const tags = [{ id: 'p1', column: 'Durum', row: 'P1' }, { id: 'p1is', column: 'Is', row: 'P1' }, { id: 'p2', column: 'Durum', row: 'P2' }, { id: 'p9', column: 'Durum', row: 'P9' }]
  const src = startFileSource({ source: { id: 'csv', type: 'file', path: join(dir, 'durum_*.csv'), keyColumn: 'Makine', encoding: 'windows-1254', pollMs: 40 }, tags, retryMs: 40, ...s })
  try {
    await until(() => s.latest.size === 3, 3000, 'the rows of P1 and P2')
    // of two rows of the same key the later one is the state now
    assert.deepEqual([s.latest.get('p1').value, s.latest.get('p1is').value, s.latest.get('p2').value], ['Çalışıyor', 3.25, 'Bekliyor'])
    assert.match(s.logs.find(l => l.startsWith('TAG:p9')), /P9/)
    // a newer file that fits the name takes over
    writeFileSync(join(dir, 'durum_2.csv'), 'Makine,Durum,Is\r\nP1,Durdu,9\r\n')
    writeFileSync(join(dir, 'baska.csv'), 'Makine,Durum,Is\r\nP1,Yanlis,0\r\n')
    await until(() => s.latest.get('p1')?.value === 'Durdu', 3000, 'the newer file')
    await until(() => !s.latest.has('p2'), 2000, 'the row the newer file lacks to drop')
  } finally { await src.stop(); rmSync(dir, { recursive: true, force: true }) }
})

test('a file that is missing, or that nobody writes to any more, is not a connected source', async () => {
  const dir = tmp(), file = join(dir, 'a.csv')
  const s = sink()
  const src = startFileSource({ source: { id: 'csv', type: 'file', path: file, pollMs: 40, staleMs: 10000 }, tags: [{ id: 'a', column: 'A' }], retryMs: 40, ...s })
  try {
    await until(() => s.logs.some(l => l.startsWith('SRC:csv')), 3000, 'the missing file to be said')
    assert.match(s.logs.find(l => l.startsWith('SRC:csv')), /ENOENT/)
    assert.equal(s.connected(), false)
    writeFileSync(file, 'A\n5\n')
    await until(() => s.latest.get('a')?.value === 5, 3000, 'the file once it is there')
    assert.ok(s.connected())
    // an hour without a change, with a limit of ten seconds: silent
    const hourAgo = new Date(Date.now() - 3600000)
    utimesSync(file, hourAgo, hourAgo)
    await until(() => !s.latest.has('a'), 3000, 'the stale file to drop its tag')
    await until(() => s.states.at(-1)?.connected === false, 2000, 'the source to be seen silent')
    assert.match(s.logs.at(-1), /60/)
    // without a limit the same file is read, with its own old time
    const s2 = sink()
    const src2 = startFileSource({ source: { id: 'csv', type: 'file', path: file, pollMs: 40 }, tags: [{ id: 'a', column: 'A' }], ...s2 })
    try {
      await until(() => s2.latest.has('a'), 3000, 'the old file read as it is')
      assert.equal(s2.latest.get('a').at, hourAgo.toISOString())
    } finally { await src2.stop() }
  } finally { await src.stop(); rmSync(dir, { recursive: true, force: true }) }
})

test('of a large file only the header and the end are read', async () => {
  const dir = tmp(), file = join(dir, 'buyuk.csv')
  const rows = ['Sira;Deger']
  for (let i = 1; i <= 40000; i++) rows.push(`${i};${i * 2}`)
  writeFileSync(file, `${rows.join('\n')}\n`)       // about half a megabyte
  const s = sink()
  const src = startFileSource({ source: { id: 'csv', type: 'file', path: file, pollMs: 40, keyColumn: 'Sira' }, tags: [{ id: 'son', column: 'Deger', row: '40000' }, { id: 'bas', column: 'Deger', row: '1' }], ...s })
  try {
    await until(() => s.latest.has('son') && s.logs.length, 4000, 'the end of the file')
    assert.equal(s.latest.get('son').value, 80000)
    assert.match(s.logs.find(l => l.startsWith('TAG:bas')), /son bölümünde|last part/)
  } finally { await src.stop(); rmSync(dir, { recursive: true, force: true }) }
})

// ── Sparkplug B ──
const SPB = JSON.parse(readFileSync(join(here, 'sparkplugFixtures.json'), 'utf8')).messages
const bytes = name => Buffer.from(SPB[name], 'hex')

test('a Sparkplug B topic names a node or a device, and a place is listened to on its births, data and deaths', () => {
  assert.deepEqual(parseTopic('spBv1.0/Fabrika/DDATA/Hat1/Pres7'), { group: 'Fabrika', type: 'DDATA', node: 'Hat1', device: 'Pres7' })
  assert.deepEqual(parseTopic('spBv1.0/Fabrika/NBIRTH/Hat1'), { group: 'Fabrika', type: 'NBIRTH', node: 'Hat1', device: null })
  for (const bad of ['spBv1.0/STATE/host', 'spBv1.0/G/NCMD/N', 'spBv1.0/G/DDATA/N', 'spBv1.0/G/NDATA/N/D', 'spBv1.0/G/DDATA/N/D/x', 'spBv1.0//DDATA/N/D', 'spAv1.0/G/DDATA/N/D', 'fabrika/pres1']) assert.equal(parseTopic(bad), null, bad)
  assert.equal(placeOf('spBv1.0/G/DBIRTH/N/D').key, 'G/N/D')
  assert.equal(placeOf('spBv1.0/G/NDATA/N').key, 'G/N')
  assert.equal(placeOf('spBv1.0/G/DDATA/+/D'), null)
  assert.deepEqual(topicsOf(placeOf('spBv1.0/G/DDATA/N/D')), ['spBv1.0/G/DBIRTH/N/D', 'spBv1.0/G/DDATA/N/D', 'spBv1.0/G/DDEATH/N/D', 'spBv1.0/G/NBIRTH/N', 'spBv1.0/G/NDEATH/N'])
  assert.deepEqual(topicsOf(placeOf('spBv1.0/G/NDATA/N')), ['spBv1.0/G/NBIRTH/N', 'spBv1.0/G/NDATA/N', 'spBv1.0/G/NDEATH/N'])
  // nothing the collector listens on is a command topic, and it builds no message at all
  const src = readFileSync(join(here, '..', 'src', 'sparkplugTags.mjs'), 'utf8') + readFileSync(join(here, '..', 'src', 'sparkplugB.mjs'), 'utf8') + readFileSync(join(here, '..', 'src', 'mqttSource.mjs'), 'utf8')
  assert.ok(!/\.publish\(|NCMD'|DCMD'/.test(src))
})

test('every Sparkplug B data type the Tahu encoder writes is read as the value that went in', () => {
  const birth = decodePayload(bytes('birth'))
  const got = Object.fromEntries(birth.map(m => [m.name, metricValue(m)]))
  assert.deepEqual(got, {
    'Motor/RPM': -70000, Sicaklik: 180.5, Sayac: 123456, Calisiyor: true, Kalip: 'PRES-1', Kucuk: -5, Orta: -1234, Bayt: 200, Sozcuk: 65000,
    Buyuk: 4000000000, CokBuyuk: 9000000000000, Basinc: 45.125, Baslangic: Date.UTC(2026, 11, 19, 5, 30, 0), Not: 'tamam', Eksi64: -5000000000,
    Bos: undefined, Eski: 9, Tablo: undefined, Sifir: 0,
  })
  assert.deepEqual(birth.filter(m => m.historical).map(m => m.name), ['Eski'])
  assert.deepEqual(birth.filter(m => m.isNull).map(m => m.name), ['Bos'])
  assert.deepEqual(birth.slice(0, 3).map(m => m.alias), ['1', '2', '3'])
  // a data message may name a metric by its alias number alone
  assert.deepEqual(decodePayload(bytes('dataByAlias')).map(m => [m.name, m.alias, metricValue(m)]), [[null, '1', 1500], [null, '2', 181.25], [null, '4', false]])
  // bytes that are not a payload are refused, not read as something
  assert.throws(() => decodePayload(Buffer.from('{"status":"run"}')))
  assert.throws(() => decodePayload(bytes('birth').subarray(0, 40)))
  assert.deepEqual(decodePayload(Buffer.alloc(0)), [])
  // a signed number written sign-extended, as some encoders do, is the same number
  assert.equal(metricValue({ kind: 'int', raw: 0xFFFFFFFFFFFFFFFBn, isNull: false }, 1), -5)
  assert.equal(metricValue({ kind: 'int', raw: 251n, isNull: false }, 1), -5)
  assert.equal(metricValue({ kind: 'float', raw: NaN, isNull: false }, 9), undefined)
})

test('Sparkplug B tags get their values from births and data, by name and by alias, and lose them at a death', () => {
  const s = sink()
  const D = 'spBv1.0/Fabrika/DDATA/Hat1/Pres7'
  const tags = [
    { id: 'devir', topic: D, field: 'Motor/RPM' }, { id: 'isi', topic: D, field: 'Sicaklik' }, { id: 'calisiyor', topic: 'spBv1.0/Fabrika/DBIRTH/Hat1/Pres7', field: 'Calisiyor' },
    { id: 'bos', topic: D, field: 'Bos' }, { id: 'eski', topic: D, field: 'Eski' }, { id: 'tablo', topic: D, field: 'Tablo' }, { id: 'yanlis', topic: D, field: 'Motor/Rpm' },
    { id: 'hat', topic: 'spBv1.0/Fabrika/NDATA/Hat1', field: 'Hat/Hiz' },
  ]
  const sp = createSparkplugTags({ sourceId: 'mq', tags, ...s })
  assert.deepEqual(sp.topics.slice().sort(), ['DBIRTH/Hat1/Pres7', 'DDATA/Hat1/Pres7', 'DDEATH/Hat1/Pres7', 'NBIRTH/Hat1', 'NDATA/Hat1', 'NDEATH/Hat1'].map(t => `spBv1.0/Fabrika/${t}`).sort())
  const val = id => s.latest.get(id)?.value

  // data before any birth, by alias alone: nothing can be named, and that is said once
  sp.message(D, bytes('dataByAlias'))
  sp.message(D, bytes('dataByAlias'))
  assert.equal(s.latest.size, 0)
  assert.equal(s.logs.filter(l => l.startsWith('SRC:mq')).length, 1)
  // data that names its metrics is read with no birth at all
  sp.message(D, bytes('dataByName'))
  assert.equal(val('isi'), 182.5)

  // the birth: every metric by name
  sp.message('spBv1.0/Fabrika/DBIRTH/Hat1/Pres7', bytes('birth'))
  assert.deepEqual([val('devir'), val('isi'), val('calisiyor')], [-70000, 180.5, true])
  assert.equal(s.latest.has('bos'), false)                       // came empty
  assert.equal(s.latest.has('eski'), false)                      // a stored old value
  assert.equal(s.latest.has('tablo'), false)                     // a table is not one value
  assert.match(s.logs.find(l => l.startsWith('TAG:tablo')), /DataSet/)
  assert.match(s.logs.find(l => l.startsWith('TAG:yanlis')), /Motor\/Rpm/)   // a name the birth does not hold, letter for letter
  assert.match(s.logs.find(l => l.startsWith('TAG:bos')), /Bos/)
  // now the alias numbers mean something
  sp.message(D, bytes('dataByAlias'))
  assert.deepEqual([val('devir'), val('isi'), val('calisiyor')], [1500, 181.25, false])
  // another device, another node: not ours
  sp.message('spBv1.0/Fabrika/DDATA/Hat1/Pres8', bytes('dataByAlias'))
  sp.message('spBv1.0/Fabrika/DDATA/Hat2/Pres7', bytes('dataByAlias'))
  assert.equal(val('devir'), 1500)

  // the node's own metric, and the node's death takes its devices with it
  sp.message('spBv1.0/Fabrika/NBIRTH/Hat1', bytes('nodeBirth'))
  assert.equal(val('hat'), 12.5)
  // a node born again voids what its devices said: the old alias numbers are not trusted
  sp.message(D, bytes('dataByAlias'))
  assert.equal(val('devir'), 1500)                                // unchanged: alias 1 is unknown again
  sp.message('spBv1.0/Fabrika/DBIRTH/Hat1/Pres7', bytes('rebirth'))
  assert.deepEqual([val('isi'), val('devir')], [20.5, 900])
  // the same bytes now mean the other metrics: alias 1 is the temperature
  sp.message(D, Buffer.from(SPB.dataByAlias, 'hex'))
  assert.equal(s.latest.get('isi').value, 1500)
  sp.message('spBv1.0/Fabrika/NDEATH/Hat1', bytes('death'))
  assert.equal(s.latest.size, 0)
  assert.ok(s.logs.some(l => /NDEATH/.test(l)))
  // after a death, alias data is unreadable again until the next birth
  sp.message(D, bytes('dataByAlias'))
  assert.equal(s.latest.size, 0)
  sp.message('spBv1.0/Fabrika/DBIRTH/Hat1/Pres7', bytes('birth'))
  assert.equal(val('devir'), -70000)
  assert.ok(s.said.some(m => m.startsWith('bos:')) === false)
  // a device's own death leaves the node's tags alone
  sp.message('spBv1.0/Fabrika/NBIRTH/Hat1', bytes('nodeBirth'))
  sp.message('spBv1.0/Fabrika/DBIRTH/Hat1/Pres7', bytes('birth'))
  sp.message('spBv1.0/Fabrika/DDEATH/Hat1/Pres7', Buffer.alloc(0))
  assert.deepEqual([...s.latest.keys()], ['hat'])
  // the broker connection was away: what the births said is forgotten
  sp.message('spBv1.0/Fabrika/DBIRTH/Hat1/Pres7', bytes('birth'))
  sp.forgetAll()
  sp.message(D, bytes('dataByAlias'))
  assert.equal(val('devir'), -70000)
  // bytes that are not Sparkplug on a Sparkplug topic: said once, nothing read
  const before = s.logs.length
  sp.message(D, Buffer.from('{"devir":5}'))
  sp.message(D, Buffer.from('{"devir":5}'))
  assert.equal(s.logs.length, before + 1)
})

test('Sparkplug B values make a machine row, and a look at the broker shows a message as its metrics', () => {
  const s = sink()
  const D = 'spBv1.0/Fabrika/DDATA/Hat1/Pres7'
  const sp = createSparkplugTags({ sourceId: 'mq', tags: [{ id: 'calisiyor', topic: D, field: 'Calisiyor' }, { id: 'sayac', topic: D, field: 'Sayac' }, { id: 'basla', topic: D, field: 'Baslangic' }], ...s })
  sp.message('spBv1.0/Fabrika/DBIRTH/Hat1/Pres7', bytes('birth'))
  const machine = { id: 'P7', fields: { status: { tag: 'calisiyor', map: { true: 'Üretimde', false: 'Boşta' } }, cycleCount: { tag: 'sayac' }, cycleTime: { value: 5 }, productionStart: { tag: 'basla' } } }
  const { row, problem } = machineRow(machine, s.latest, { factoryId: 'f' })
  assert.equal(problem, undefined)
  assert.deepEqual([row.status, row.cycleCount, row.productionStart], ['Üretimde', 123456, '2026-12-19T05:30:00.000Z'])

  const entry = sparkplugEntry('spBv1.0/Fabrika/DBIRTH/Hat1/Pres7', bytes('birth'))
  assert.equal(entry.sparkplug, true)
  assert.deepEqual(entry.fields.slice(0, 3), [{ field: 'Motor/RPM', value: -70000 }, { field: 'Sicaklik', value: 180.5 }, { field: 'Sayac', value: 123456 }])
  assert.ok(!entry.fields.some(f => f.field === 'Tablo' || f.field === 'Bos'))
  // a data message adds to what the messages before it named; alias-only metrics are counted
  const later = sparkplugEntry(D, bytes('dataByAlias'), sparkplugEntry(D, bytes('dataByName')))
  assert.deepEqual([later.fields.map(f => f.field), later.nameless, later.count], [['Sicaklik', 'Sayac'], 3, 2])
  assert.ok(!sparkplugEntry('spBv1.0/Fabrika/NBIRTH/Hat1', bytes('nodeBirth')).fields.some(f => /Node Control|bdSeq/.test(f.field)))
  assert.equal(sparkplugEntry('spBv1.0/Fabrika/NDEATH/Hat1', bytes('death')), null)
  assert.equal(sparkplugEntry(D, Buffer.from('not sparkplug')), null)
})

// ── databases ──
test('the one statement a database source sends is a SELECT built from quoted names', () => {
  assert.equal(buildQuery({ table: 'durum', orderColumn: 'zaman' }, ['durum', 'adet']), 'SELECT "durum", "adet" FROM "durum" ORDER BY "zaman" DESC NULLS LAST LIMIT 1')
  assert.equal(buildQuery({ table: 'uretim.durum', keyColumn: 'makine' }, ['durum']), 'SELECT "durum" FROM "uretim"."durum" WHERE "makine" = $1 LIMIT 2')
  assert.equal(buildQuery({ table: 't', keyColumn: 'k', orderColumn: 'z' }, ['a']), 'SELECT "a" FROM "t" WHERE "k" = $1 ORDER BY "z" DESC NULLS LAST LIMIT 1')
  // a name is only ever a name, whatever is typed into it
  assert.equal(buildQuery({ table: 't"; DROP TABLE x; --', orderColumn: 'z' }, ['a" FROM pg_shadow; --']), 'SELECT "a"" FROM pg_shadow; --" FROM "t""; DROP TABLE x; --" ORDER BY "z" DESC NULLS LAST LIMIT 1')
  assert.throws(() => buildQuery({ table: 'a.b.c', orderColumn: 'z' }, ['a']))
  assert.throws(() => buildQuery({ table: 't', orderColumn: 'z' }, []))
  assert.deepEqual([tableParts('t'), tableParts(' s . t '), tableParts('a.b.c'), tableParts(''), tableParts(5)], [['t'], ['s', 't'], null, null, null])
  assert.deepEqual([plainSqlValue('42', 20), plainSqlValue('12.50', 1700), plainSqlValue('42', 25), plainSqlValue(7), plainSqlValue(true)], [42, 12.5, '42', 7, true])
  assert.deepEqual([plainSqlValue(null), plainSqlValue(Buffer.from('x')), plainSqlValue(NaN), plainSqlValue('NaN', 1700)], [undefined, undefined, undefined, 'NaN'])
  assert.equal(plainSqlValue(new Date('2026-12-19T05:30:00Z')), '2026-12-19T05:30:00.000Z')
  assert.equal(plainSqlValue('x'.repeat(3000)).length, 1000)
})

/** A stand-in for the pg package: rows is { table key: [row objects] }; every statement is kept. */
function fakePg({ rows = {}, failConnect = null } = {}) {
  const db = { statements: [], clients: [], rows, failConnect, down: false, ended: 0 }
  db.driver = {
    Client: class {
      constructor(options) { this.options = options; db.clients.push(this) }
      on() {}
      async connect() { if (db.failConnect) throw db.failConnect }
      async end() { db.ended++ }
      async query(q) {
        if (db.down) throw new Error('Connection terminated unexpectedly')
        const text = typeof q === 'string' ? q : q.text
        db.statements.push({ text, values: q.values ?? [] })
        if (/^SET /.test(text)) return { rows: [] }
        const cols = [...text.matchAll(/"((?:[^"]|"")*)"/g)].map(m => m[1])
        const wanted = cols.slice(0, cols.indexOf(/FROM "([^"]*)"/.exec(text)[1]))
        const bad = wanted.find(c => !db.columns.includes(c))
        if (bad) throw Object.assign(new Error(`column "${bad}" does not exist`), { code: '42703' })
        const found = (db.rows[q.values?.[0] ?? ''] ?? [])
        return { rows: found.map(r => wanted.map(c => r[c])), fields: wanted.map(c => ({ dataTypeID: db.types?.[c] ?? 25 })) }
      }
    },
  }
  db.columns = ['durum', 'adet', 'zaman']
  return db
}

test('a database source reads each row with one read-only statement, names a wrong column, and reconnects', async () => {
  const db = fakePg({ rows: { 'PRES-1': [{ durum: 'Üretimde', adet: '1500', zaman: new Date('2026-12-19T05:30:00Z') }], 'PRES-2': [{ durum: null, adet: '7', zaman: null }] } })
  db.types = { adet: 20 }
  const s = sink()
  const source = { id: 'db', type: 'sql', host: '10.0.0.6', database: 'mes', username: 'okuyucu', password: 'gizli', table: 'uretim.durum', keyColumn: 'makine', pollMs: 40 }
  const tags = [
    { id: 'd1', column: 'durum', row: 'PRES-1' }, { id: 'a1', column: 'adet', row: 'PRES-1' }, { id: 'z1', column: 'zaman', row: 'PRES-1' },
    { id: 'd2', column: 'durum', row: 'PRES-2' }, { id: 'a2', column: 'adet', row: 'PRES-2' }, { id: 'yok', column: 'basinc', row: 'PRES-1' }, { id: 'd9', column: 'durum', row: 'PRES-9' },
  ]
  const src = startSqlSource({ source, tags, driver: db.driver, retryMs: 60, ...s })
  try {
    await until(() => s.latest.size === 4 && s.logs.length >= 3, 3000, 'the readable cells and the three problems')
    assert.deepEqual([s.latest.get('d1').value, s.latest.get('a1').value, s.latest.get('z1').value, s.latest.get('a2').value], ['Üretimde', 1500, '2026-12-19T05:30:00.000Z', 7])
    assert.ok(s.connected())
    assert.match(s.logs.find(l => l.startsWith('TAG:yok')), /basinc/)        // the wrong column, by name, alone
    assert.match(s.logs.find(l => l.startsWith('TAG:d2')), /durum/)          // an empty cell
    assert.match(s.logs.find(l => l.startsWith('TAG:d9')), /PRES-9/)         // a row that is not there
    // the session was made read-only first, and nothing but SELECT followed; values go beside the statement
    assert.equal(db.statements[0].text, 'SET default_transaction_read_only = on')
    assert.ok(db.statements.slice(1).every(q => /^SELECT "/.test(q.text) && !q.text.includes('PRES')))
    assert.ok(db.statements.some(q => q.values[0] === 'PRES-1'))
    assert.deepEqual([db.clients[0].options.host, db.clients[0].options.user, db.clients[0].options.ssl], ['10.0.0.6', 'okuyucu', false])
    // the connection goes: everything drops, one line says so, and it opens again
    db.down = true
    await until(() => s.latest.size === 0 && s.states.at(-1)?.connected === false, 3000, 'the lost connection')
    db.down = false
    await until(() => s.latest.size === 4, 3000, 'the values after reconnecting')
    assert.ok(db.clients.length >= 2)
    assert.equal(s.logs.filter(l => l.startsWith('SRC:db')).length, 1)
  } finally { await src.stop() }
  assert.equal(db.ended, db.clients.length)                                   // no connection left open
})

test('a database that refuses the password is not asked again every few seconds, and a trial read is one connection', async () => {
  const db = fakePg({ failConnect: Object.assign(new Error('password authentication failed for user "okuyucu"'), { code: '28P01' }) })
  const s = sink()
  const source = { id: 'db', type: 'sql', host: '10.0.0.6', database: 'mes', username: 'okuyucu', password: 'yanlis', table: 'makineler', orderColumn: 'zaman', pollMs: 40 }
  const src = startSqlSource({ source, tags: [{ id: 'd', column: 'durum' }], driver: db.driver, retryMs: 30, ...s })
  try {
    await until(() => s.logs.length === 1, 3000, 'the refusal to be said')
    assert.match(s.logs[0], /okuyucu/)
    await wait(300)
    assert.equal(db.clients.length, 1)
    assert.equal(s.connected(), false)
  } finally { const t0 = Date.now(); await src.stop(); assert.ok(Date.now() - t0 < 1000) }

  const ok = fakePg({ rows: { '': [{ durum: 'x'.repeat(600), adet: '3', zaman: null }] } })
  assert.deepEqual(await readSqlOnce({ ...source, password: 'p' }, { column: 'adet' }, { driver: ok.driver }), { value: '3' })
  assert.equal((await readSqlOnce(source, { column: 'durum' }, { driver: ok.driver })).value.length, 241)      // cut short for the page
  await assert.rejects(readSqlOnce(source, { column: 'zaman' }, { driver: ok.driver }), /zaman/)
  await assert.rejects(readSqlOnce(source, { column: 'basinc' }, { driver: ok.driver }), /basinc/)
  assert.deepEqual([ok.clients.length, ok.ended], [4, 4])
})

// ── the page ──
function post(port, token, path, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path, headers: { Host: `127.0.0.1:${port}`, 'X-Collector-Token': token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
    })
    req.on('error', reject)
    req.end(data)
  })
}

test('the page reads one HTTP field and one cell of a file once, cut short, with what was typed', async () => {
  const srv = await httpServer({ '/api/m/1': () => [200, { status: 'run', data: { speed: 120 }, uzun: 'y'.repeat(900) }] })
  const dir = tmp(), file = join(dir, 'a.csv')
  writeFileSync(file, `Makine;Not\nP1;${'z'.repeat(900)}\nP2;kısa`)        // no line break at the end: a trial takes it as it stands
  const controller = { sourceForDiscovery: source => ({ source, errors: [] }), language: () => ({ chosen: false }) }
  const page = await startPage({ controller, port: 0, staticDir: join(here, '..', 'page') })
  const tryRead = (s, tag) => post(page.port, page.token, '/api/try-read', { source: s, tag }).then(r => r.json)
  try {
    const api = { id: 'yeni', type: 'http', url: `http://127.0.0.1:${srv.port}/api`, timeoutMs: 800 }
    assert.deepEqual(await tryRead(api, { path: '/m/1', field: 'data.speed' }), { value: 120 })
    assert.equal((await tryRead(api, { path: '/m/1', field: 'uzun' })).value.length, 241)
    assert.equal(typeof (await tryRead(api, { path: '/m/1' })).value, 'string')                       // a whole large answer is not handed to the page
    assert.match((await tryRead(api, { path: '/m/1', field: 'hiz' })).error, /status, data\.speed/)   // the names in the answer help find the right one
    assert.match((await tryRead(api, { path: '/yok' })).error, /404/)
    assert.equal(srv.requests.length, 5)                                                              // one request a click
    assert.ok(srv.requests.every(r => r.method === 'GET'))
    const asked = srv.requests.length
    assert.ok((await tryRead({ ...api, url: 'http://u:p@127.0.0.1/api' }, {})).error)                 // refused by the settings check, never sent
    assert.ok((await tryRead(api, { path: '/a b' })).error)
    assert.equal(srv.requests.length, asked)

    const csv = { id: 'dosya', type: 'file', path: file, keyColumn: 'Makine' }
    assert.deepEqual(await tryRead(csv, { column: 'Not', row: 'P2' }), { value: 'kısa' })
    assert.equal((await tryRead(csv, { column: 'Not', row: 'P1' })).value.length, 241)
    // a column that is not there is said without showing what the file holds
    const miss = (await tryRead(csv, { column: 'Sifre', row: 'P1' })).error
    assert.match(miss, /Sifre/)
    assert.ok(!/Makine|zzz/.test(miss))
    assert.match((await tryRead({ ...csv, path: join(dir, 'yok.csv') }, { column: 'Not', row: 'P1' })).error, /ENOENT/)
    assert.match((await tryRead({ ...csv, path: 'a.csv' }, { column: 'Not', row: 'P1' })).error, /path/)
    assert.equal((await post(page.port, 'wrong', '/api/try-read', { source: csv, tag: { column: 'Not', row: 'P2' } })).status, 401)
  } finally { await page.stop(); await srv.stop(); rmSync(dir, { recursive: true, force: true }) }
})

test('the page offers the new sources, tries their tags, and its tag table names no input before it is made', () => {
  const app = readFileSync(join(here, '..', 'page', 'app.js'), 'utf8')
  assert.match(app, /const TAG_TYPES = \['mqtt', 'opcua', 'modbus', 's7', 'http', 'file', 'sql'\]/)
  assert.match(app, /const TRYABLE = \['modbus', 's7', 'http', 'file', 'sql'\]/)
  assert.match(app, /http: \['path', 'field'\], file: \['column', 'row'\], sql: \['column', 'row'\]/)
  // a Sparkplug message is added metric by metric, never as a whole
  assert.match(app, /t\.sparkplug \? null : h\('button'/)
  // the two tables of the tag row hold inputs by name: each must be declared above the table
  // (a name used before its const line stops the whole tab from drawing)
  const body = app.slice(app.indexOf('function renderTags()'))
  for (const table of ['WHERE', 'WHAT']) {
    const at = body.indexOf(`const ${table} = {`)
    assert.ok(at > 0, table)
    const text = body.slice(at, body.indexOf('\n  }\n', at))
    const named = [...text.matchAll(/^\s+\w+: (\w+),$/gm)].map(m => m[1])
    assert.ok(named.length >= 2, `${table} names its inputs`)
    for (const name of named) {
      const made = body.indexOf(`const ${name} = `)
      assert.ok(made >= 0 && made < at, `${name} is made before ${table}`)
    }
  }
})
