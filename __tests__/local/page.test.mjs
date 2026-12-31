// The page against real things on this computer (needs npm install here): a look at an MQTT
// broker and at a simulated OPC UA server, and a collector set up from nothing through its page.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { Aedes } from 'aedes'
import mqtt from 'mqtt'
import { OPCUAServer, Variant, DataType, OPCUACertificateManager } from 'node-opcua'
import { listenMqtt, browseOpcua } from '../../src/pageDiscover.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const wait = ms => new Promise(r => setTimeout(r, ms))
const freePort = () => new Promise(resolve => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })
const dir = mkdtempSync(join(tmpdir(), 'onotwin-page-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))

async function plantBroker() {
  const port = await freePort()
  const broker = await Aedes.createBroker({})
  const server = createServer(broker.handle)
  await new Promise(r => server.listen(port, '127.0.0.1', r))
  const pub = (topic, value) => broker.publish({ topic, payload: Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)), qos: 0, retain: true }, () => {})
  return { port, pub, stop: async () => { await new Promise(r => broker.close(r)); await new Promise(r => server.close(r)) } }
}

test('a look at an MQTT source: the topics it carries and the fields inside them, then it lets go', async () => {
  const b = await plantBroker()
  try {
    b.pub('fabrika/pres1/durum', { status: 'running', count: 12, spindle: { speed: 1450 } })
    b.pub('fabrika/firin1/sicaklik', '182.5')
    const t0 = Date.now()
    const found = await listenMqtt({ id: 'hat', type: 'mqtt', url: `mqtt://127.0.0.1:${b.port}` }, { seconds: 2 })
    assert.ok(Date.now() - t0 < 5000)
    assert.deepEqual(found.topics.map(t => t.topic), ['fabrika/firin1/sicaklik', 'fabrika/pres1/durum'])
    assert.equal(found.topics[0].sample, '182.5')
    assert.deepEqual(found.topics[1].fields, [{ field: 'status', value: 'running' }, { field: 'count', value: 12 }, { field: 'spindle.speed', value: 1450 }])
  } finally { await b.stop() }
})

test('a look at a broker that is not there fails once, quickly', async () => {
  const port = await freePort()
  const t0 = Date.now()
  await assert.rejects(listenMqtt({ id: 'hat', type: 'mqtt', url: `mqtt://127.0.0.1:${port}` }, { seconds: 2 }))
  assert.ok(Date.now() - t0 < 9000)
})

test('a look at an OPC UA server: its objects, then the variables under one, with their values', async () => {
  const port = await freePort()
  const server = new OPCUAServer({ port, hostname: '127.0.0.1', serverCertificateManager: new OPCUACertificateManager({ rootFolder: join(dir, 'server-pki'), automaticallyAcceptUnknownCertificate: true }) })
  await server.initialize()
  const ns = server.engine.addressSpace.getOwnNamespace()
  const device = ns.addObject({ organizedBy: server.engine.addressSpace.rootFolder.objects, browseName: 'Pres2' })
  ns.addVariable({ componentOf: device, browseName: 'Sayac', nodeId: 's=Pres2.Sayac', dataType: 'Int32', value: { get: () => new Variant({ dataType: DataType.Int32, value: 88 }) } })
  ns.addVariable({ componentOf: device, browseName: 'Calisiyor', nodeId: 's=Pres2.Calisiyor', dataType: 'Boolean', value: { get: () => new Variant({ dataType: DataType.Boolean, value: true }) } })
  await server.start()
  const source = { id: 'plc', type: 'opcua', url: `opc.tcp://127.0.0.1:${port}` }
  try {
    const top = await browseOpcua(source, { dataDir: dir })
    const pres = top.nodes.find(n => n.name === 'Pres2')
    assert.ok(pres, `Pres2 among ${top.nodes.map(n => n.name).join(', ')}`)
    assert.equal(pres.kind, 'Object')
    const inside = await browseOpcua(source, { nodeId: pres.nodeId, dataDir: dir })
    const byName = Object.fromEntries(inside.nodes.map(n => [n.name, n]))
    assert.deepEqual([byName.Sayac.kind, byName.Sayac.value, byName.Sayac.dataType], ['Variable', '88', 'Int32'])
    assert.equal(byName.Calisiyor.value, 'true')
    assert.match(byName.Sayac.nodeId, /^ns=\d+;s=Pres2\.Sayac$/)      // the form a tag's nodeId takes
    // every look closed its session
    await wait(300)
    assert.equal(server.currentSessionCount, 0)
  } finally { await server.shutdown() }
  // gone: one attempt, then an error in plain words
  const t0 = Date.now()
  await assert.rejects(browseOpcua(source, { dataDir: dir }))
  assert.ok(Date.now() - t0 < 20000)
})

test('a collector set up from nothing through its page reads, publishes and keeps what it was told', async () => {
  const b = await plantBroker()
  const pagePort = await freePort(), localPort = await freePort()
  const work = mkdtempSync(join(tmpdir(), 'onotwin-setup-'))
  const cfgPath = join(work, 'config.json')
  // only where the page should listen: not yet a setup
  writeFileSync(cfgPath, JSON.stringify({ ui: { port: pagePort } }))
  const out = []
  const child = spawn(process.execPath, [join(here, '..', '..', 'collector.mjs'), cfgPath], { env: { ...process.env, NODE_NO_WARNINGS: '1' } })
  child.stdout.on('data', d => out.push(String(d)))
  child.stderr.on('data', d => out.push(String(d)))
  const base = `http://127.0.0.1:${pagePort}`
  let reader = null
  try {
    let html = null
    for (let i = 0; i < 100 && !html; i++) { html = await fetch(base).then(r => r.text()).catch(() => null); if (!html) await wait(100) }
    assert.ok(html, `the page came up\n${out.join('')}`)
    const token = /name="collector-token" content="([^"]+)"/.exec(html)[1]
    const api = (path, body) => fetch(base + path, body === undefined ? { headers: { 'X-Collector-Token': token } } : { method: 'POST', headers: { 'X-Collector-Token': token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json())

    assert.equal((await api('/api/state')).phase, 'invalid')           // nothing to read yet
    b.pub('fabrika/pres1/durum', { status: 'running', count: 12 })
    const source = { id: 'hat', type: 'mqtt', url: `mqtt://127.0.0.1:${b.port}` }
    const found = await api('/api/discover/mqtt', { source, seconds: 2 })
    assert.equal(found.topics[0].topic, 'fabrika/pres1/durum')

    const draft = (await api('/api/config')).config
    Object.assign(draft, {
      sources: [source],
      tags: [{ id: 'pres1.sayac', source: 'hat', topic: 'fabrika/pres1/durum', field: 'count' }],
      local: { enabled: true, host: '127.0.0.1', port: localPort, prefix: 'onotwin' },
    })
    const saved = await api('/api/apply', { config: draft })
    assert.deepEqual([saved.ok, saved.errors], [true, []])

    // the value comes out of the built-in broker
    reader = mqtt.connect(`mqtt://127.0.0.1:${localPort}`, { reconnectPeriod: 500 })
    const got = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no value from the built-in broker\n${out.join('')}`)), 15000)
      reader.on('connect', () => reader.subscribe('onotwin/pres1.sayac'))
      reader.on('message', (topic, body) => { if (body.length) { clearTimeout(timer); resolve(JSON.parse(body.toString())) } })
    })
    assert.equal(got.value, 12)

    let st = null
    for (let i = 0; i < 50; i++) { st = await api('/api/state'); if (st.status?.tags[0]?.has) break; await wait(100) }
    assert.equal(st.phase, 'running')
    assert.deepEqual([st.status.sources[0].connected, st.status.tags[0].value], [true, 12])
    assert.ok(st.log.some(l => /Yeni ayarlar uygulandı/.test(l.msg)))

    // the file holds what was set, and still says where the page listens
    const file = JSON.parse(readFileSync(cfgPath, 'utf8'))
    assert.deepEqual([file.ui.port, file.sources[0].url, file.local.port], [pagePort, source.url, localPort])

    // a second change: the broker moves to another port without a restart of the program
    const next = await freePort()
    const draft2 = (await api('/api/config')).config
    draft2.local.port = next
    assert.equal((await api('/api/apply', { config: draft2 })).ok, true)
    assert.equal((await api('/api/state')).status.local.port, next)
  } finally {
    reader?.end(true)
    child.kill()
    await new Promise(r => child.once('exit', r))
    await b.stop()
    rmSync(work, { recursive: true, force: true })
  }
})
