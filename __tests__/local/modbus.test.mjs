// The Modbus TCP source against a Modbus server written by others (the jsmodbus package, a test
// tool only: it does not ship with the collector), on this computer. Needs npm install here.
import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import Modbus from 'jsmodbus'
import { startModbusSource } from '../../src/modbusSource.mjs'
import { readModbusOnce } from '../../src/pageDiscover.mjs'
import { collectorWithPage, freePort, until, wait } from './pageHarness.mjs'

// What the "device" holds: 50 holding registers, 10 input registers, 16 coils, 16 discrete inputs.
function memory() {
  const holding = Buffer.alloc(100), input = Buffer.alloc(20), coils = Buffer.alloc(2), discrete = Buffer.alloc(2)
  holding.writeFloatBE(180.5, 20)          // registers 10–11
  holding.writeUInt32BE(123456, 24)        // registers 12–13
  holding.writeInt16BE(-7, 28)             // register 14
  holding.writeUInt16BE(0b100, 40)         // register 20, bit 2 on
  holding.writeUInt16BE(77, 96)            // register 48
  holding.writeUInt16BE(0x1234, 98)        // register 49, the last one
  input.writeUInt16BE(235, 0)              // input register 0
  coils[0] = 0b00001000                    // coil 3 on
  discrete[0] = 0b00000010                 // discrete input 1 on
  return { holding, input, coils, discrete }
}
async function device(mem, port) {
  const server = new net.Server()
  const sockets = new Set()
  server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => {}) })
  const modbus = new Modbus.server.TCP(server, mem)
  const at = port ?? await freePort()
  await new Promise(r => server.listen(at, '127.0.0.1', r))
  return { port: at, modbus, sockets, stop: async () => { for (const s of sockets) s.destroy(); await new Promise(r => server.close(r)) } }
}
function harness() {
  const h = { readings: [], drops: [], states: [], logs: [], latest: new Map() }
  h.cb = {
    onReading: (id, value) => { h.readings.push({ id, value }); h.latest.set(id, value) },
    onDrop: ids => { h.drops.push([...ids]); for (const id of ids) h.latest.delete(id) },
    onState: st => h.states.push(st),
    log: (ctx, msg) => h.logs.push(`${ctx} ${msg}`),
    say: msg => h.logs.push(msg),
  }
  return h
}
const tag = (id, table, address, more = {}) => ({ id, source: 'm', table, address, ...more })
const TAGS = [
  tag('isi', 'holding', 10, { dataType: 'float32' }),
  tag('sayac', 'holding', 12, { dataType: 'uint32' }),
  tag('fark', 'holding', 14, { dataType: 'int16' }),
  tag('alarm', 'holding', 20, { dataType: 'bit', bit: 2 }),
  tag('seviye', 'input', 0, { scale: 0.1 }),
  tag('kapak', 'coil', 3),
  tag('kapi', 'discrete', 1),
  tag('kapali', 'coil', 4),
]

test('reads all four tables as another Modbus program serves them, and follows a change', { timeout: 60000 }, async () => {
  const mem = memory()
  const dev = await device(mem)
  const h = harness()
  const src = startModbusSource({ source: { id: 'm', type: 'modbus', host: '127.0.0.1', port: dev.port, unitId: 1, pollMs: 100, timeoutMs: 1000 }, tags: TAGS, ...h.cb })
  try {
    await until(() => h.latest.size === TAGS.length, 10000, 'every tag read')
    assert.deepEqual(Object.fromEntries(h.latest), { isi: 180.5, sayac: 123456, fark: -7, alarm: true, seviye: 23.5, kapak: true, kapi: true, kapali: false })
    assert.equal(h.states.at(-1).connected, true)
    assert.equal(h.logs.some(l => l.startsWith('TAG:')), false)
    mem.holding.writeUInt32BE(123457, 24)
    mem.coils[0] = 0
    await until(() => h.latest.get('sayac') === 123457 && h.latest.get('kapak') === false, 10000, 'the changed values')
    assert.equal(h.readings.length, TAGS.length + 2)            // only what changed was said again
    assert.equal(dev.sockets.size, 1)
  } finally { await src.stop(); await dev.stop() }
})

test('the low word first, and a document that counts from 1', { timeout: 60000 }, async () => {
  const mem = memory()
  mem.holding.writeUInt16BE(0x8000, 60); mem.holding.writeUInt16BE(0x4234, 62)       // 45.125 with its halves swapped, registers 30–31
  const dev = await device(mem)
  const h = harness()
  const tags = [tag('swapped', 'holding', 31, { dataType: 'float32', wordOrder: 'little' }), tag('isi', 'holding', 11, { dataType: 'float32' })]
  const src = startModbusSource({ source: { id: 'm', type: 'modbus', host: '127.0.0.1', port: dev.port, addressBase: 1, pollMs: 100, timeoutMs: 1000 }, tags, ...h.cb })
  try {
    await until(() => h.latest.size === 2, 10000, 'both tags')
    assert.deepEqual(Object.fromEntries(h.latest), { swapped: 45.125, isi: 180.5 })
  } finally { await src.stop(); await dev.stop() }
})

test('what the device does not have is named and dropped alone', { timeout: 60000 }, async () => {
  const dev = await device(memory())
  const h = harness()
  // 48 is there; a float at 49 needs register 50, which is not; register 60 and coil 100 are not there at all
  const tags = [tag('son', 'holding', 48), tag('tasan', 'holding', 49, { dataType: 'float32' }), tag('yok', 'holding', 60), tag('bobin', 'coil', 100), tag('isi', 'holding', 10, { dataType: 'float32' })]
  const src = startModbusSource({ source: { id: 'm', type: 'modbus', host: '127.0.0.1', port: dev.port, pollMs: 100, timeoutMs: 1000 }, tags, ...h.cb })
  try {
    await until(() => h.latest.size === 2 && h.logs.filter(l => l.startsWith('TAG:')).length === 3, 10000, 'two good tags and three named ones')
    assert.deepEqual(Object.fromEntries(h.latest), { son: 77, isi: 180.5 })
    // This server answers a read that runs past its end with fewer values than asked, where a
    // real device refuses with a code: an answer that does not fit is never decoded. (The refusal
    // with a code is in ../sources.test.mjs, against the bytes the Modbus document gives.)
    assert.match(h.logs.find(l => l.startsWith('TAG:tasan')), /holding 49–50.*(uyuşmuyor|does not fit)/)
    assert.match(h.logs.find(l => l.startsWith('TAG:yok')), /holding 60.*(uyuşmuyor|does not fit)/)
    assert.match(h.logs.find(l => l.startsWith('TAG:bobin')), /coil 100.*(uyuşmuyor|does not fit)/)
    await wait(500)
    assert.equal(h.logs.filter(l => l.startsWith('TAG:')).length, 3)          // once each
    assert.equal(h.states.at(-1).connected, true)
  } finally { await src.stop(); await dev.stop() }
})

test('the device restarts: its tags leave, and come back with it', { timeout: 60000 }, async () => {
  const mem = memory()
  let dev = await device(mem)
  const port = dev.port
  const h = harness()
  const src = startModbusSource({ source: { id: 'm', type: 'modbus', host: '127.0.0.1', port, pollMs: 100, timeoutMs: 800 }, tags: TAGS, retryMs: 300, ...h.cb })
  try {
    await until(() => h.latest.size === TAGS.length, 10000, 'first readings')
    await dev.stop()
    await until(() => h.latest.size === 0 && h.states.at(-1).connected === false, 10000, 'every tag dropped')
    dev = await device(mem, port)
    await until(() => h.latest.size === TAGS.length && h.states.at(-1).connected === true, 15000, 'readings after the restart')
  } finally { await src.stop(); await dev.stop() }
})

test('one read for the page: a value, a refusal in words, and nobody there', { timeout: 60000 }, async () => {
  const dev = await device(memory())
  const source = { id: 'm', type: 'modbus', host: '127.0.0.1', port: dev.port, timeoutMs: 1000 }
  try {
    assert.deepEqual(await readModbusOnce(source, tag('x', 'holding', 10, { dataType: 'float32' })), { value: 180.5 })
    assert.deepEqual(await readModbusOnce(source, tag('x', 'discrete', 1)), { value: true })
    await assert.rejects(readModbusOnce(source, tag('x', 'holding', 60)), /uyuşmuyor|does not fit/)
    await until(() => dev.sockets.size === 0, 5000, 'every trial connection closed')
  } finally { await dev.stop() }
  await assert.rejects(readModbusOnce(source, tag('x', 'holding', 10)))
})

test('a collector set up from nothing through its page reads a Modbus device and publishes it, once a change', { timeout: 90000 }, async () => {
  const mem = memory()
  const dev = await device(mem)
  const c = await collectorWithPage()
  let reader = null
  try {
    const source = { id: 'sayac', type: 'modbus', host: '127.0.0.1', port: dev.port, unitId: 1, pollMs: 200 }
    const tags = [{ id: 'isi', source: 'sayac', table: 'holding', address: 10, dataType: 'float32' }, { id: 'kapak', source: 'sayac', table: 'coil', address: 3 }]
    // tried before anything is saved
    assert.deepEqual(await c.api('/api/try-read', { source, tag: tags[0] }), { value: 180.5 })
    const draft = (await c.api('/api/config')).config
    Object.assign(draft, { sources: [source], tags, local: c.local })
    const saved = await c.api('/api/apply', { config: draft })
    assert.deepEqual([saved.ok, saved.errors], [true, []], c.out.join(''))

    reader = c.listen()
    await until(() => reader.last('isi') && reader.last('kapak'), 15000, `values from the built-in broker\n${c.out.join('')}`)
    assert.deepEqual([reader.last('isi').value, reader.last('kapak').value], [180.5, true])
    let st = null
    await until(async () => { st = await c.api('/api/state'); return st.status?.tags.every(t => t.has) }, 10000, 'the page to show both values')
    assert.deepEqual([st.phase, st.status.sources[0].type, st.status.sources[0].connected, st.status.sources[0].tags], ['running', 'modbus', true, 2])

    // fifteen rounds of a machine that stands still are not fifteen messages
    const before = reader.got.length
    await wait(3000)
    assert.equal(reader.got.length, before)
    mem.holding.writeFloatBE(181.25, 20)
    await until(() => reader.last('isi').value === 181.25, 10000, 'the changed value')

    // the file holds the source as it was set: a host and a port, nothing made up beside them
    const file = c.file()
    assert.deepEqual(file.sources[0], source)
    assert.deepEqual((await c.api('/api/config')).config.sources[0], source)       // and no secret marker where there is no secret

    // the device goes: the page says so and the broker's kept values are taken away
    await dev.stop()
    await until(() => reader.last('isi').cleared && reader.last('kapak').cleared, 15000, 'the kept values taken away')
    st = await c.api('/api/state')
    assert.equal(st.status.sources[0].connected, false)
    assert.equal(st.status.tags.some(t => t.has), false)
  } finally {
    reader?.end()
    await c.stop()
    await dev.stop().catch(() => {})
  }
})
