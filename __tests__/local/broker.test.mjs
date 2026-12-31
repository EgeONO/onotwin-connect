// The built-in broker and an MQTT source, really opened on this computer (needs npm install here).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { Aedes } from 'aedes'
import mqtt from 'mqtt'
import { startLocalBroker } from '../../src/localBroker.mjs'
import { startMqttSource } from '../../src/mqttSource.mjs'

const wait = ms => new Promise(r => setTimeout(r, ms))
const local = (o = {}) => ({ host: '127.0.0.1', port: 0, prefix: 'onotwin', username: null, password: null, ...o })

function connect(port, opts = {}) {
  return new Promise((resolve, reject) => {
    const c = mqtt.connect(`mqtt://127.0.0.1:${port}`, { reconnectPeriod: 0, connectTimeout: 3000, ...opts })
    c.once('connect', () => resolve(c))
    c.once('error', e => { c.end(true); reject(e) })
  })
}

test('a tag is one retained topic a late client still reads; clients cannot publish', async () => {
  const b = await startLocalBroker({ local: local() })
  try {
    b.publish('pres1.sayac', 41, '2026-12-08T10:15:00.000Z')
    const c = await connect(b.port)
    const got = new Promise(resolve => c.on('message', (topic, body) => resolve({ topic, body: JSON.parse(body.toString()) })))
    c.subscribe('onotwin/pres1.sayac')
    assert.deepEqual(await got, { topic: 'onotwin/pres1.sayac', body: { value: 41, at: '2026-12-08T10:15:00.000Z' } })

    // a client's own publish never reaches a subscriber
    const seen = []
    const reader = await connect(b.port)
    reader.on('message', (topic, body) => seen.push(body.toString()))
    await new Promise(r => reader.subscribe('onotwin/sahte', r))
    c.publish('onotwin/sahte', '{"value":999}')
    await wait(300)
    assert.deepEqual(seen, [])
    c.end(true); reader.end(true)
  } finally { await b.stop() }
})

test('a client\'s last will cannot write a tag topic', async () => {
  const b = await startLocalBroker({ local: local() })
  try {
    const seen = []
    const reader = await connect(b.port)
    reader.on('message', (topic, body) => seen.push(body.toString()))
    await new Promise(r => reader.subscribe('onotwin/#', r))
    const c = await connect(b.port, { will: { topic: 'onotwin/pres1.sayac', payload: '{"value":999}', qos: 0, retain: true } })
    c.stream.destroy()   // dropped without a goodbye: the broker would publish the will
    await wait(500)
    const late = await connect(b.port)
    late.on('message', (topic, body) => seen.push(body.toString()))
    await new Promise(r => late.subscribe('onotwin/#', r))
    await wait(300)
    assert.deepEqual(seen, [])
    reader.end(true); late.end(true)
  } finally { await b.stop() }
})

test('a cleared tag is gone for a client that connects later', async () => {
  const b = await startLocalBroker({ local: local() })
  try {
    b.publish('pres1.sayac', 41, '2026-12-08T10:15:00.000Z')
    b.publish('firin1.sicaklik', 180, '2026-12-08T10:15:00.000Z')
    b.clear('pres1.sayac')
    const c = await connect(b.port)
    const topics = []
    c.on('message', topic => topics.push(topic))
    await new Promise(r => c.subscribe('onotwin/#', r))
    await wait(300)
    assert.deepEqual(topics, ['onotwin/firin1.sicaklik'])
    c.end(true)
  } finally { await b.stop() }
})

test('with a password set, a wrong one is refused', async () => {
  const b = await startLocalBroker({ local: local({ username: 'u', password: 'p' }) })
  try {
    await assert.rejects(connect(b.port, { username: 'u', password: 'x' }))
    await assert.rejects(connect(b.port))
    const c = await connect(b.port, { username: 'u', password: 'p' })
    c.end(true)
  } finally { await b.stop() }
})

test('a port in use is said plainly', async () => {
  const a = await startLocalBroker({ local: local() })
  try {
    await assert.rejects(startLocalBroker({ local: local({ port: a.port }) }), /başka bir program tarafından kullanılıyor/)
  } finally { await a.stop() }
})

test('a source reads its tags from a plant broker: JSON fields, bare numbers, a missing field', async () => {
  const plant = await Aedes.createBroker()
  const server = createServer(plant.handle)
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const readings = [], errors = [], dropped = []
  const src = startMqttSource({
    onDrop: ids => dropped.push(ids),
    source: { id: 'hat1', url: `mqtt://127.0.0.1:${server.address().port}` },
    tags: [
      { id: 'durum', topic: 'f/pres1', field: 'status' },
      { id: 'hiz', topic: 'f/pres1', field: 'spindle.speed' },
      { id: 'sicaklik', topic: 'f/firin' },
      { id: 'yok', topic: 'f/pres1', field: 'nope' },
    ],
    onReading: (id, value) => readings.push([id, value]),
    log: (ctx, msg) => errors.push(`${ctx} ${msg}`),
  })
  try {
    await wait(500)
    plant.publish({ topic: 'f/pres1', payload: Buffer.from('{"status":"running","spindle":{"speed":1180}}'), qos: 0 }, () => {})
    plant.publish({ topic: 'f/firin', payload: Buffer.from('23,4'), qos: 0 }, () => {})
    plant.publish({ topic: 'f/baska', payload: Buffer.from('1'), qos: 0 }, () => {})
    await wait(300)
    assert.deepEqual(readings.sort(), [['durum', 'running'], ['hiz', 1180], ['sicaklik', 23.4]])
    assert.equal(errors.length, 1)
    assert.match(errors[0], /TAG:yok.*nope/)
    // the plant broker goes away: every tag of the source is handed back as dropped
    assert.deepEqual(dropped, [])
    await new Promise(r => plant.close(r))
    await new Promise(r => server.close(r))
    await wait(500)
    assert.deepEqual(dropped[0], ['durum', 'hiz', 'sicaklik', 'yok'])
  } finally {
    await src.stop()
    if (server.listening) { await new Promise(r => plant.close(r)); await new Promise(r => server.close(r)) }
  }
})
