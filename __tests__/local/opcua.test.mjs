// The OPC UA source against a simulated server on this computer (needs npm install here; the
// first run makes certificates and can take a while).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { OPCUAServer, Variant, DataType, StatusCodes, OPCUACertificateManager, VariantArrayType } from 'node-opcua'
import { startOpcuaSource } from '../../src/opcuaSource.mjs'

const wait = ms => new Promise(r => setTimeout(r, ms))
async function until(check, ms = 20000, what = 'condition') {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) { if (check()) return; await wait(100) }
  throw new Error(`timed out waiting for ${what}`)
}
const freePort = () => new Promise(resolve => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })

const dir = mkdtempSync(join(tmpdir(), 'onotwin-opcua-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))

// What the "machine" holds; the server's variables read from here.
const plant = { count: 41, status: true, temp: 180.5, started: new Date('2026-12-08T03:00:00Z'), big: [0, 5000000000 % 2 ** 32], tempBad: false }

async function startServer(port, opts = {}) {
  const serverCertificateManager = new OPCUACertificateManager({ rootFolder: join(dir, 'server-pki'), automaticallyAcceptUnknownCertificate: true })
  const server = new OPCUAServer({ port, hostname: '127.0.0.1', serverCertificateManager, ...opts })
  await server.initialize()
  const ns = server.engine.addressSpace.getOwnNamespace()
  const device = ns.addObject({ organizedBy: server.engine.addressSpace.rootFolder.objects, browseName: 'Pres1' })
  const add = (name, dataType, get) => ns.addVariable({
    componentOf: device, browseName: name, nodeId: `s=Pres1.${name}`, dataType, minimumSamplingInterval: 100,
    value: { get },
  })
  add('Count', 'Int32', () => new Variant({ dataType: DataType.Int32, value: plant.count }))
  add('Running', 'Boolean', () => new Variant({ dataType: DataType.Boolean, value: plant.status }))
  add('Temp', 'Double', () => (plant.tempBad ? StatusCodes.BadSensorFailure : new Variant({ dataType: DataType.Double, value: plant.temp })))
  add('Started', 'DateTime', () => new Variant({ dataType: DataType.DateTime, value: plant.started }))
  add('Total', 'Int64', () => new Variant({ dataType: DataType.Int64, arrayType: VariantArrayType.Scalar, value: [1, 705032704] }))   // 5 000 000 000
  await server.start()
  const shutdown = server.shutdown.bind(server)
  server.shutdown = async ms => { await shutdown(ms); await serverCertificateManager.dispose().catch(() => {}) }
  return server
}

const TAGS = [
  { id: 'sayac', nodeId: 'ns=1;s=Pres1.Count' },
  { id: 'calisiyor', nodeId: 'ns=1;s=Pres1.Running' },
  { id: 'sicaklik', nodeId: 'ns=1;s=Pres1.Temp' },
  { id: 'baslangic', nodeId: 'ns=1;s=Pres1.Started' },
  { id: 'toplam', nodeId: 'ns=1;s=Pres1.Total' },
  { id: 'yok', nodeId: 'ns=1;s=Pres1.Nope' },
]

function collect() {
  const latest = new Map(), drops = [], errors = [], says = []
  return {
    latest, drops, errors, says,
    onReading: (id, value) => latest.set(id, value),
    onDrop: ids => { drops.push(ids); for (const id of ids) latest.delete(id) },
    log: (ctx, msg) => errors.push(`${ctx} ${msg}`),
    say: msg => says.push(msg),
  }
}

test('reads plain values, drops a bad one alone, and comes back after the server restarts with nothing changed', { timeout: 180000 }, async () => {
  const port = await freePort()
  const c = collect()
  // the collector starts before the server exists
  const src = startOpcuaSource({ source: { id: 'plc1', url: `opc.tcp://127.0.0.1:${port}`, samplingMs: 200 }, tags: TAGS, dataDir: dir, retryMs: 500, ...c })
  let server = null
  try {
    await wait(1500)
    assert.equal(c.latest.size, 0)
    server = await startServer(port)

    await until(() => c.latest.size === 5, 60000, 'the first values')
    assert.equal(c.latest.get('sayac'), 41)
    assert.equal(c.latest.get('calisiyor'), true)
    assert.equal(c.latest.get('sicaklik'), 180.5)
    assert.equal(c.latest.get('baslangic'), '2026-12-08T03:00:00.000Z')   // a date is ISO text
    assert.equal(c.latest.get('toplam'), 5000000000)                      // a 64-bit integer is a number
    await until(() => c.errors.some(e => /TAG:yok/.test(e)), 5000, 'the unknown node to be named')

    // a change arrives
    plant.count = 42
    await until(() => c.latest.get('sayac') === 42, 5000, 'the changed counter')

    // the empty OPC UA date is "no order", not an unreadable value
    plant.started = new Date(Date.UTC(1601, 0, 1))
    await until(() => c.latest.get('baslangic') === null, 5000, 'the empty date')

    // one value goes bad: that tag alone leaves, the rest keep reading
    plant.tempBad = true
    await until(() => !c.latest.has('sicaklik'), 5000, 'the bad value to drop')
    assert.equal(c.latest.get('sayac'), 42)
    assert.ok(c.errors.some(e => /TAG:sicaklik.*BadSensorFailure/.test(e)))
    plant.tempBad = false
    await until(() => c.latest.get('sicaklik') === 180.5, 5000, 'the value to come back')

    // the server goes away: every tag is dropped
    await server.shutdown(0); server = null
    await until(() => c.latest.size === 0, 30000, 'the drop after the server stopped')

    // it comes back and nothing changes: the values must still return
    server = await startServer(port)
    await until(() => c.latest.get('sayac') === 42 && c.latest.get('calisiyor') === true && c.latest.get('toplam') === 5000000000, 60000, 'the values after the restart')
  } finally {
    await src.stop()
    if (server) await server.shutdown(0)
  }
})

test('an idle machine is not a dead subscription; a server down for longer than the quiet window comes back', { timeout: 180000 }, async () => {
  const port = await freePort()
  const c = collect()
  let server = await startServer(port)
  // quiet window = 3 × the granted keep-alive period (200 ms × 10) = 6 s
  const src = startOpcuaSource({ source: { id: 'plc3', url: `opc.tcp://127.0.0.1:${port}`, samplingMs: 200 }, tags: TAGS.slice(0, 5), dataDir: dir, retryMs: 500, quietMinMs: 0, ...c })
  try {
    await until(() => c.latest.size === 5, 60000, 'the first values')
    const dropsBefore = c.drops.length
    await wait(9000)   // nothing changes for longer than the window
    assert.equal(c.drops.length, dropsBefore, 'an idle source was dropped')
    assert.equal(c.latest.size, 5)

    await server.shutdown(0); server = null
    await until(() => c.latest.size === 0, 30000, 'the drop after the server stopped')
    await wait(9000)   // down for longer than the window: the source rebuilds while still reconnecting
    server = await startServer(port)
    await until(() => c.latest.size === 5, 60000, 'the values after a long outage')
    assert.equal(c.latest.get('sayac'), plant.count)
  } finally {
    await src.stop()
    if (server) await server.shutdown(0)
  }
})

test('stop returns when no server ever came up', { timeout: 60000 }, async () => {
  const port = await freePort()
  const c = collect()
  const src = startOpcuaSource({ source: { id: 'plc4', url: `opc.tcp://127.0.0.1:${port}` }, tags: TAGS.slice(0, 1), dataDir: dir, retryMs: 500, ...c })
  await wait(3000)
  const t0 = Date.now()
  await src.stop()
  assert.ok(Date.now() - t0 < 10000, 'stop took too long')
  assert.equal(c.latest.size, 0)
})

test('reads over a signed and encrypted channel with a user name', { timeout: 180000 }, async () => {
  const port = await freePort()
  const c = collect()
  let signIns = 0
  const server = await startServer(port, {
    userManager: { isValidUser: (user, password) => { signIns++; return user === 'okuyucu' && password === 'gizli-test' } },
    allowAnonymous: false,
  })
  const source = { id: 'plc2', url: `opc.tcp://127.0.0.1:${port}`, samplingMs: 200, securityMode: 'SignAndEncrypt', securityPolicy: 'Basic256Sha256', username: 'okuyucu', password: 'gizli-test' }
  const src = startOpcuaSource({ source, tags: TAGS.slice(0, 2), dataDir: dir, retryMs: 500, ...c })
  try {
    await until(() => c.latest.size === 2, 60000, 'values over the secure channel')
    assert.equal(c.latest.get('sayac'), plant.count)
  } finally {
    await src.stop()
  }
  // a wrong password reads nothing, says so once, and is not tried again every few seconds
  const d = collect()
  signIns = 0
  const bad = startOpcuaSource({ source: { ...source, password: 'yanlis' }, tags: TAGS.slice(0, 2), dataDir: dir, retryMs: 500, ...d })
  try {
    await until(() => d.errors.some(e => /SRC:plc2.*kabul etmedi.*5 dakika/.test(e)), 30000, 'the refused sign-in to be said')
    await wait(5000)   // ten ordinary retry periods
    assert.equal(signIns, 1, 'the refused sign-in was retried')
    assert.equal(d.errors.filter(e => /SRC:plc2/.test(e)).length, 1)
    assert.equal(d.latest.size, 0)
  } finally {
    await bad.stop()
    await server.shutdown(0)
  }
})
