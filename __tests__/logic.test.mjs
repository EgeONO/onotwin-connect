// Dependency-free rules of the collector kit: messages, the config check, the server row.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parsePayload, pickField } from '../src/pick.mjs'
import { checkConfig, localTopic, DEFAULT_LOCAL_PORT } from '../src/config.mjs'
import { machineRow, rowChanged, REQUIRED_FIELDS } from '../src/onoRow.mjs'
import { createOnoOutput } from '../src/onoOutput.mjs'
import { plainValue } from '../src/opcuaValue.mjs'

const example = () => JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'))
const withOno = () => { const c = example(); Object.assign(c.ono, { enabled: true, url: 'https://box.example/', token: 't', factoryId: 'f1' }); c.ono.machines.length = 1; return c }

test('a message is JSON, a bare number or text', () => {
  assert.deepEqual(parsePayload(Buffer.from('{"a":1}')), { a: 1 })
  assert.equal(parsePayload('23.4'), 23.4)
  assert.equal(parsePayload('23,4'), 23.4)
  assert.equal(parsePayload('CALISIYOR'), 'CALISIYOR')
  assert.equal(parsePayload(''), null)
})

test('a field is a key, an index or a dotted path; a missing one is undefined, not null', () => {
  const m = { status: 'running', spindle: { speed: 1180 }, values: [4, 5], 'a.b': 7, empty: null }
  assert.equal(pickField(m, 'status'), 'running')
  assert.equal(pickField(m, 'spindle.speed'), 1180)
  assert.equal(pickField(m, 'values.1'), 5)
  assert.equal(pickField(m, 'a.b'), 7)
  assert.equal(pickField(m, 'empty'), null)
  assert.equal(pickField(m, 'nope'), undefined)
  assert.equal(pickField(12, 'x'), undefined)
  assert.equal(pickField(12, ''), 12)
})

test('the example config is valid and stays on this computer', () => {
  const { config, errors, warnings } = checkConfig(example())
  assert.deepEqual(errors, [])
  assert.deepEqual(warnings, [])
  assert.equal(config.local.host, '127.0.0.1')
  assert.equal(config.local.port, DEFAULT_LOCAL_PORT)
  assert.notEqual(DEFAULT_LOCAL_PORT, 1883)
  assert.equal(localTopic(config.local.prefix, 'pres1.sayac'), 'onotwin/pres1.sayac')
})

test('the broker opens past this computer only with a user name and password', () => {
  const c = example(); c.local.host = '0.0.0.0'
  assert.match(checkConfig(c).errors.join('\n'), /local\.host/)
  c.local.username = 'u'; c.local.password = 'p'
  assert.deepEqual(checkConfig(c).errors, [])
})

test('a source that is the collector\'s own broker is refused', () => {
  const c = example(); c.sources[0].url = 'mqtt://localhost:18883'
  assert.match(checkConfig(c).errors.join('\n'), /kendi yerleşik sunucusunu/)
  c.local.port = 18885   // not 18884: the HTTP API of the example sits there
  assert.deepEqual(checkConfig(c).errors, [])
})

test('wildcard topics, double ids and unknown sources are errors', () => {
  const c = example()
  c.tags[0].topic = 'fabrika/+/durum'
  c.tags[1].id = c.tags[2].id
  c.tags[3].source = 'yok'
  const e = checkConfig(c).errors.join('\n')
  assert.match(e, /tags\[0\]\.topic/)
  assert.match(e, /tags\[2\]\.id/)
  assert.match(e, /tags\[3\]\.source/)
})

// the example already has an OPC UA source (plc1) whose tags come last
const opcua = () => example()

test('an OPC UA source takes an opc.tcp address and tags with a node id', () => {
  assert.deepEqual(checkConfig(opcua()).errors, [])
  for (const nodeId of ['ns=3;i=1001', 'i=2258', 'ns=2;g=09087e75-8e5e-499b-954f-f2a9603db28a', 'ns=2;s=Kanal 1.Cihaz.Etiket']) {
    const c = opcua(); c.tags.at(-1).nodeId = nodeId
    assert.deepEqual(checkConfig(c).errors, [], nodeId)
  }
  for (const nodeId of ['Pres2.Sayac', 'ns=2', 'ns=x;s=A', 'nsu=http://example.org/UA/;s=A.B', '', undefined]) {
    const c = opcua(); c.tags.at(-1).nodeId = nodeId
    assert.match(checkConfig(c).errors.join('\n'), /nodeId/, String(nodeId))
  }
})

test('a topic on an OPC UA tag, a node id on an MQTT tag and a wrong address are errors', () => {
  const c = opcua()
  c.tags.at(-1).topic = 'x/y'
  c.tags[0].nodeId = 'ns=2;s=A'
  c.sources.at(-1).url = 'mqtt://192.168.1.30:4840'
  const e = checkConfig(c).errors.join('\n')
  assert.match(e, /tags\[6\]\.topic/)
  assert.match(e, /tags\[0\]\.nodeId/)
  assert.match(e, /sources\[1\]\.url: opc\.tcp/)
  const d = example(); d.sources[0].type = 'serial'
  assert.match(checkConfig(d).errors.join('\n'), /sources\[0\]\.type/)
})

test('OPC UA security is both off or both chosen; a password with security off is warned about', () => {
  const c = opcua(); c.sources.at(-1).securityMode = 'SignAndEncrypt'
  assert.match(checkConfig(c).errors.join('\n'), /securityMode ve securityPolicy/)
  c.sources.at(-1).securityPolicy = 'Basic256Sha256'
  assert.deepEqual(checkConfig(c).errors, [])
  c.sources.at(-1).securityPolicy = 'Basic128Rsa15'   // retired policies are not offered
  assert.match(checkConfig(c).errors.join('\n'), /securityPolicy/)

  const d = opcua(); Object.assign(d.sources.at(-1), { username: 'u', password: 'p' })
  const r = checkConfig(d)
  assert.deepEqual(r.errors, [])
  assert.match(r.warnings.join('\n'), /plc1.*açık gider/)
  Object.assign(d.sources.at(-1), { securityMode: 'SignAndEncrypt', securityPolicy: 'Basic256Sha256' })
  assert.deepEqual(checkConfig(d).warnings, [])
})

test('an OPC UA source on the broker\'s own port number is not mistaken for the broker', () => {
  const c = opcua(); c.sources.at(-1).url = 'opc.tcp://127.0.0.1:18883'
  assert.deepEqual(checkConfig(c).errors, [])
})

test('OPC UA values become plain ones', () => {
  assert.equal(plainValue(new Date('2026-12-08T03:00:00Z'), 'DateTime'), '2026-12-08T03:00:00.000Z')
  assert.equal(plainValue(new Date(Date.UTC(1601, 0, 1)), 'DateTime'), null)   // the empty date: no order
  assert.equal(plainValue([1, 705032704], 'Int64'), 5000000000)
  assert.equal(plainValue([0xFFFFFFFF, 0xFFFFFFFF], 'Int64'), -1)
  assert.equal(plainValue([0, 7], 'UInt64'), 7)
  assert.equal(plainValue(true, 'Boolean'), true)
  assert.equal(plainValue(12.5, 'Double'), 12.5)
  assert.equal(plainValue({ text: 'Çalışıyor', locale: 'tr' }, 'LocalizedText'), 'Çalışıyor')
  assert.deepEqual(plainValue(new Float32Array([1, 2]), 'Float', true), [1, 2])
  assert.deepEqual(plainValue({ speed: 5, at: new Date('2026-12-08T03:00:00Z') }, 'ExtensionObject'), { speed: 5, at: '2026-12-08T03:00:00.000Z' })
  assert.equal(plainValue(null, 'Null'), null)
})

test('an OPC UA true/false reaches the status map as text, and an empty date sends a row with no run start', () => {
  const m = machine(); m.fields.status.map = { true: 'Üretimde', false: 'Duruşta' }
  const r = readings({ 'pres1.durum': { value: plainValue(false, 'Boolean') }, 'pres1.is-baslangici': { value: plainValue(new Date(Date.UTC(1601, 0, 1)), 'DateTime') } })
  const { row } = machineRow(m, r, { factoryId: 'f1', now: NOW })
  assert.equal(row.status, 'Duruşta')
  assert.equal(row.productionStart, null)
})

test('every output off is an error', () => {
  const c = example(); c.local.enabled = false
  assert.deepEqual(checkConfig(c).errors, [], 'the HTTP API alone is an output')
  c.api.enabled = false
  assert.match(checkConfig(c).errors.join('\n'), /dördü de kapalı/)
  c.publish = { enabled: true, url: 'mqtts://mqtt.example.com:8883' }
  assert.deepEqual(checkConfig(c).errors, [], 'the outside MQTT server alone is an output')
})

test('a machine without a required field is left out and named, the rest still runs', () => {
  const c = withOno()
  delete c.ono.machines[0].fields.productionStart
  const { config, errors, warnings } = checkConfig(c)
  assert.deepEqual(errors, [])
  assert.match(warnings[0], /PRES1.*productionStart/)
  assert.deepEqual(config.ono.machines[0].missing, ['productionStart'])
  assert.deepEqual(REQUIRED_FIELDS, ['status', 'cycleCount', 'cycleTime', 'productionStart'])
})

test('status, counter and run start can never be fixed values; a status map that is there holds something', () => {
  const c = withOno(), f = c.ono.machines[0].fields
  f.productionStart = { value: '2026-12-08T06:00:00Z' }
  f.cycleCount = { value: 5 }
  f.status.map = {}
  const e = checkConfig(c).errors.join('\n')
  assert.match(e, /productionStart: Bu alan sabit değer alamaz/)
  assert.match(e, /cycleCount: Bu alan sabit değer alamaz/)
  assert.match(e, /status\.map: Eşleme boş/)
  for (const bad of [null, [], 'x']) { const d = withOno(); d.ono.machines[0].fields.status.map = bad; assert.match(checkConfig(d).errors.join('\n'), /status\.map/) }
})

test('a status without a map is sent as the source gave it', () => {
  const c = withOno(); delete c.ono.machines[0].fields.status.map
  const checked = checkConfig(c)
  assert.deepEqual(checked.errors, [])
  const m = checked.config.ono.machines[0]
  const send = value => machineRow(m, readings({ 'pres1.durum': { value } }), { factoryId: 'f1', now: NOW })
  // as it came: no trimming, no folding, a number or a true/false as its text
  for (const [value, status] of [['Running', 'Running'], ['  Stopped (Jam) ', '  Stopped (Jam) '], ['ÜRETİMDE', 'ÜRETİMDE'], [3, '3'], [0, '0'], [true, 'true'], [false, 'false']]) {
    assert.equal(send(value).row.status, status)
  }
  // nothing to send is never a status
  assert.equal(send('').problem, 'durum değeri boş geldi')
  assert.equal(send(null).problem, 'durum değeri boş geldi')
  assert.match(send({ a: 1 }).problem, /okunamadı/)
  assert.equal(send('').row, undefined)
})

const machine = () => checkConfig(withOno()).config.ono.machines[0]
const readings = (o = {}) => new Map(Object.entries({
  'pres1.durum': { value: 'running' }, 'pres1.sayac': { value: '41' }, 'pres1.is-baslangici': { value: '2026-12-08T06:00:00+03:00' }, ...o,
}))
const NOW = new Date('2026-12-08T10:15:00Z')

test('a row carries mapped status, a whole counter and a UTC run start', () => {
  const { row } = machineRow(machine(), readings(), { factoryId: 'f1', now: NOW })
  assert.deepEqual(row, {
    factoryId: 'f1', machineId: 'PRES1', collectedAt: '2026-12-08T10:15:00.000Z', sectionId: null, sectionLabel: null,
    status: 'Üretimde', cycleCount: 41, cycleTime: 12, productionStart: '2026-12-08T03:00:00.000Z',
  })
})

test('no row before every mapped tag has a reading', () => {
  const r = readings(); r.delete('pres1.sayac')
  assert.match(machineRow(machine(), r, { factoryId: 'f1', now: NOW }).problem, /pres1\.sayac.*henüz/)
})

test('an unknown status value gives no row and is named', () => {
  const { row, problem } = machineRow(machine(), readings({ 'pres1.durum': { value: 'fault-17' } }), { factoryId: 'f1', now: NOW })
  assert.equal(row, undefined)
  assert.match(problem, /fault-17/)
})

test('an empty run start is a reading (no order); an empty or unreadable counter is not', () => {
  assert.equal(machineRow(machine(), readings({ 'pres1.is-baslangici': { value: null } }), { factoryId: 'f1', now: NOW }).row.productionStart, null)
  assert.match(machineRow(machine(), readings({ 'pres1.sayac': { value: null } }), { factoryId: 'f1', now: NOW }).problem, /cycleCount/)
  assert.match(machineRow(machine(), readings({ 'pres1.sayac': { value: 'abc' } }), { factoryId: 'f1', now: NOW }).problem, /cycleCount/)
})

test('a cycle time read from a tag that comes empty gives no row', () => {
  const m = machine(); m.fields.cycleTime = { tag: 'pres1.sayac' }
  assert.match(machineRow(m, readings({ 'pres1.sayac': { value: '' } }), { factoryId: 'f1', now: NOW }).problem, /boş geldi/)
})

test('a source that dropped is never sent on as a running machine, not even on the hour', async () => {
  const { config } = checkConfig(withOno())
  const latest = readings()
  let now = NOW, posts = 0
  const out = createOnoOutput({ ono: config.ono, latest, fetchImpl: async () => { posts++; return { ok: true } }, clock: () => now })
  assert.equal((await out.round()).sent, 1)
  // the source closes: the collector takes its tags' values away (collector.mjs onDrop)
  for (const id of ['pres1.durum', 'pres1.sayac', 'pres1.is-baslangici']) latest.delete(id)
  now = new Date('2026-12-08T11:00:30Z')   // past the hour: the hourly row would go if a value were still held
  assert.deepEqual(await out.round(), { sent: 0, skipped: 0, waiting: 1, errors: 0 })
  now = new Date('2026-12-08T13:00:30Z')
  assert.equal((await out.round()).waiting, 1)
  assert.equal(posts, 1)
  // fresh values: it goes on by itself
  for (const [id, r] of readings()) latest.set(id, r)
  assert.equal((await out.round()).sent, 1)
})

test('epoch seconds and milliseconds are read as times', () => {
  const s = machineRow(machine(), readings({ 'pres1.is-baslangici': { value: 1796713200 } }), { factoryId: 'f1', now: NOW }).row.productionStart
  const ms = machineRow(machine(), readings({ 'pres1.is-baslangici': { value: 1796713200000 } }), { factoryId: 'f1', now: NOW }).row.productionStart
  assert.equal(s, ms)
  assert.equal(s, new Date(1796713200000).toISOString())
})

test('a row goes on a change or a new hour, not otherwise', () => {
  const row = { status: 'Üretimde', cycleCount: 41 }
  const prev = { row, hour: 10 }
  assert.equal(rowChanged(null, row, NOW), true)
  assert.equal(rowChanged(prev, { ...row }, NOW), false)
  assert.equal(rowChanged(prev, { ...row, cycleCount: 42 }, NOW), true)
  assert.equal(rowChanged(prev, { ...row, cycleTime: 13 }, NOW), false)
  assert.equal(rowChanged(prev, { ...row }, new Date('2026-12-08T11:00:05Z')), true)
})

test('a round sends once, skips the unchanged, and retries a row the server refused', async () => {
  const { config } = checkConfig(withOno())
  const latest = readings()
  const calls = []
  let ok = false
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return ok ? { ok: true } : { ok: false, status: 503, text: async () => 'down' } }
  const out = createOnoOutput({ ono: config.ono, latest, fetchImpl, clock: () => NOW })

  assert.deepEqual(await out.round(), { sent: 0, skipped: 0, waiting: 0, errors: 1 })
  ok = true
  assert.deepEqual(await out.round(), { sent: 1, skipped: 0, waiting: 0, errors: 0 })   // the refused row was not counted as sent
  assert.deepEqual(await out.round(), { sent: 0, skipped: 1, waiting: 0, errors: 0 })
  latest.set('pres1.sayac', { value: 42 })
  assert.deepEqual(await out.round(), { sent: 1, skipped: 0, waiting: 0, errors: 0 })

  assert.equal(calls.length, 3)
  assert.equal(calls[0].url, 'https://box.example/collect')   // the trailing slash of the config is dropped
  assert.equal(calls[0].init.headers.Authorization, 'Bearer t')
  assert.equal(JSON.parse(calls[2].init.body).cycleCount, 42)
})

test('a machine with a missing required field is never sent', async () => {
  const c = withOno(); delete c.ono.machines[0].fields.cycleTime
  const { config } = checkConfig(c)
  let called = 0
  const out = createOnoOutput({ ono: config.ono, latest: readings(), fetchImpl: async () => { called++; return { ok: true } } })
  assert.deepEqual(await out.round(), { sent: 0, skipped: 0, waiting: 0, errors: 0 })
  assert.equal(called, 0)
})
