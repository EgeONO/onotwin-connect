// The Modbus TCP and S7 sources: the rules of their settings, what the registers hold, and what
// each source does when a device answers, refuses, falls silent and comes back. No package
// needed: the Modbus device here is a few lines over node:net, the S7 library is a stand-in.
// (__tests__/local has both against servers written by others.)
import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkConfig, checkSourceAndTag, TAG_SOURCES } from '../src/config.mjs'
import { buildRequest, takeFrame, readValues, decode, planReads, splitGroup, tagValue, TABLES } from '../src/modbusFrame.mjs'
import { createEmitter } from '../src/pollEmit.mjs'
import { isS7Address, tidyS7Address, plainS7Value } from '../src/s7Address.mjs'
import { startModbusSource } from '../src/modbusSource.mjs'
import { startS7Source } from '../src/s7Source.mjs'
import { startPage } from '../src/pageServer.mjs'
import { machineRow } from '../src/onoRow.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const wait = ms => new Promise(r => setTimeout(r, ms))
async function until(check, ms = 8000, what = 'condition') {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) { if (check()) return; await wait(20) }
  throw new Error(`timed out waiting for ${what}`)
}
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })
const local = { enabled: true }

// ── settings ──
test('a Modbus source and an S7 source are tag sources with a host, not an address', () => {
  assert.deepEqual(TAG_SOURCES.slice(0, 4), ['mqtt', 'opcua', 'modbus', 's7'])
  const r = checkConfig({
    local,
    sources: [{ id: 'sayac', type: 'modbus', host: '192.168.1.40' }, { id: 'plc', type: 's7', host: 'plc-1.fabrika.local', rack: 0, slot: 1, pollMs: 2000 }],
    tags: [
      { id: 'sicaklik', source: 'sayac', table: 'holding', address: 10, dataType: 'float32' },
      { id: 'kapak', source: 'sayac', table: 'coil', address: 3 },
      { id: 'bit', source: 'sayac', table: 'input', address: 0, dataType: 'bit', bit: 15, unitId: 5 },
      { id: 'sayi', source: 'plc', address: 'DB1,DINT8' },
      { id: 'durum', source: 'plc', address: 'M32.2' },
    ],
  })
  assert.deepEqual([r.errors, r.warnings], [[], []])
  assert.deepEqual(r.config.tagSources.map(s => s.type), ['modbus', 's7'])
})

test('what is wrong in a Modbus or S7 setting is said by name', () => {
  const errs = (sources, tags) => checkConfig({ local, sources, tags }).errors.join('\n')
  const mb = { id: 'm', type: 'modbus', host: '10.0.0.9' }, s7 = { id: 'p', type: 's7', host: '10.0.0.8' }
  const tag = { id: 't', source: 'm', table: 'holding', address: 0 }
  assert.match(errs([{ ...mb, host: '' }], [tag]), /sources\[0\]\.host/)
  assert.match(errs([{ ...mb, host: 'mqtt://10.0.0.9' }], [tag]), /sources\[0\]\.host/)
  assert.match(errs([{ ...mb, url: 'tcp://10.0.0.9:502' }], [tag]), /sources\[0\]\.url/)
  assert.match(errs([{ ...mb, port: 70000 }], [tag]), /sources\[0\]\.port/)
  assert.match(errs([{ ...mb, pollMs: 50 }], [tag]), /sources\[0\]\.pollMs/)
  assert.match(errs([{ ...mb, unitId: 256 }], [tag]), /sources\[0\]\.unitId/)
  assert.match(errs([{ ...mb, wordOrder: 'middle' }], [tag]), /sources\[0\]\.wordOrder/)
  assert.match(errs([{ ...mb, addressBase: 2 }], [tag]), /sources\[0\]\.addressBase/)
  assert.match(errs([{ ...s7, slot: 40 }], [{ id: 't', source: 'p', address: 'MW0' }]), /sources\[0\]\.slot/)
  assert.match(errs([{ ...s7, rack: -1 }], [{ id: 't', source: 'p', address: 'MW0' }]), /sources\[0\]\.rack/)

  assert.match(errs([mb], [{ ...tag, table: 'registers' }]), /tags\[0\]\.table/)
  assert.match(errs([mb], [{ id: 't', source: 'm', table: 'holding' }]), /tags\[0\]\.address/)
  assert.match(errs([mb], [{ ...tag, address: '10' }]), /tags\[0\]\.address/)
  assert.match(errs([mb], [{ ...tag, address: 65535, dataType: 'float32' }]), /tags\[0\]\.address/)   // its second register is past the table
  assert.match(errs([mb], [{ ...tag, address: 0, dataType: 'float' }]), /tags\[0\]\.dataType/)
  assert.match(errs([mb], [{ ...tag, bit: 3 }]), /tags\[0\]\.bit/)                       // a bit of what is not read as bits
  assert.match(errs([mb], [{ ...tag, dataType: 'bit', bit: 16 }]), /tags\[0\]\.bit/)
  assert.match(errs([mb], [{ ...tag, scale: 0 }]), /tags\[0\]\.scale/)
  assert.match(errs([mb], [{ ...tag, table: 'coil', dataType: 'uint16' }]), /tags\[0\]\.dataType/)
  assert.match(errs([mb], [{ ...tag, topic: 'a/b' }]), /tags\[0\]\.topic/)
  assert.match(errs([mb], [{ ...tag, field: 'x' }]), /tags\[0\]\.field/)
  assert.match(errs([mb], [{ ...tag, unitId: 300 }]), /tags\[0\]\.unitId/)
  // a document that counts from 1 has no address 0
  assert.match(errs([{ ...mb, addressBase: 1 }], [tag]), /tags\[0\]\.address/)
  assert.equal(errs([{ ...mb, addressBase: 1 }], [{ ...tag, address: 65536 }]), '')

  assert.match(errs([s7], [{ id: 't', source: 'p', address: 'db1,int0' }]), /tags\[0\]\.address/)
  assert.match(errs([s7], [{ id: 't', source: 'p', address: 12 }]), /tags\[0\]\.address/)
  assert.match(errs([s7], [{ id: 't', source: 'p', address: 'DB1,INT0', dataType: 'int16' }]), /tags\[0\]\.dataType/)
  assert.match(errs([s7], [{ id: 't', source: 'p', address: 'DB1,INT0', nodeId: 'ns=2;s=x' }]), /tags\[0\]\.nodeId/)
  assert.match(checkConfig({ local, sources: [{ id: 'x', type: 'profinet', host: '1.2.3.4' }], tags: [] }).errors.join('\n'), /"modbus", "s7"/)
})

test('an address written with its table number (40001) is warned about, not guessed', () => {
  const r = checkConfig({ local, sources: [{ id: 'm', type: 'modbus', host: '10.0.0.9' }], tags: [{ id: 't', source: 'm', table: 'holding', address: 40010 }, { id: 'c', source: 'm', table: 'coil', address: 40010 }] })
  assert.deepEqual(r.errors, [])
  assert.equal(r.warnings.length, 1)
  assert.match(r.warnings[0], /40010/)
  assert.match(r.warnings[0], /\b9\b/)
})

test('one source and one tag are checked for a trial read as they would be in a file', () => {
  assert.deepEqual(checkSourceAndTag({ type: 'modbus', host: '10.0.0.9' }, { table: 'holding', address: 4, dataType: 'int32' }), [])
  assert.deepEqual(checkSourceAndTag({ id: '', type: 's7', host: '10.0.0.8' }, { id: '', address: 'DB2,REAL0' }), [])
  const wrong = checkSourceAndTag({ type: 's7', host: '' }, { address: 'DB2 REAL0' })
  assert.equal(wrong.length, 2)
  assert.ok(wrong.every(w => !/sources\[|tags\[/.test(w)))
})

// ── Modbus: frames and registers ──
test('a read request and its answer are the bytes the Modbus document gives', () => {
  // the document's own examples (read holding registers 108–110 of device 17; read coils 20–56)
  assert.equal(buildRequest(1, 17, 3, 107, 3).toString('hex'), '0001000000061103006b0003')
  const answer = Buffer.from('000100000009110306022b00000064', 'hex')
  const got = takeFrame(answer)
  assert.deepEqual([got.frame.tid, got.frame.unitId, got.frame.fn, got.frame.exception, got.rest.length], [1, 17, 3, null, 0])
  assert.deepEqual(readValues(got.frame, 3, 3), [555, 0, 100])
  const coils = takeFrame(Buffer.from('000200000008110105cd6bb20e1b', 'hex'))
  assert.deepEqual(readValues(coils.frame, 1, 37).slice(0, 8), [true, false, true, true, false, false, true, true])   // 0xCD, lowest bit first
  // a refusal: the function with its top bit set, then the code
  assert.equal(takeFrame(Buffer.from('000300000003118302', 'hex')).frame.exception, 2)
})

test('an answer that is not all there waits; one that is not Modbus is refused; two in one packet are both read', () => {
  const whole = Buffer.from('000100000009110306022b00000064', 'hex')
  assert.equal(takeFrame(whole.subarray(0, 5)), null)
  assert.equal(takeFrame(whole.subarray(0, 12)), null)
  assert.deepEqual(takeFrame(Buffer.from('485454502f312e3120323030', 'hex')), { bad: true })     // "HTTP/1.1 200"
  const two = takeFrame(Buffer.concat([whole, whole]))
  assert.equal(two.rest.length, whole.length)
  assert.throws(() => readValues(takeFrame(whole).frame, 3, 2), /bytes/)          // three registers came for two asked
  assert.throws(() => readValues(takeFrame(whole).frame, 4, 3), /function/)
})

test('the collector has no write request: only the four read functions are ever built', () => {
  for (const fn of [5, 6, 15, 16, 22, 23]) assert.throws(() => buildRequest(1, 1, fn, 0, 1), /not a read function/)
  assert.deepEqual(Object.values(TABLES).map(t => t.fn).sort(), [1, 2, 3, 4])
  const text = f => readFileSync(join(here, '..', 'src', f), 'utf8')
  for (const f of ['s7Source.mjs', 'pageDiscover.mjs', 'modbusSource.mjs']) assert.equal(/writeItems|writeUInt8\((5|6|15|16)\b/.test(text(f)), false, f)
})

test('what the registers hold: whole numbers, floats, both word orders, a bit, a scale', () => {
  assert.equal(decode([0xffff], 'uint16'), 65535)
  assert.equal(decode([0xffff], 'int16'), -1)
  assert.equal(decode([0x0001, 0x0000], 'uint32'), 65536)
  assert.equal(decode([0x0000, 0x0001], 'uint32', { wordOrder: 'little' }), 65536)
  assert.equal(decode([0xffff, 0xfffe], 'int32'), -2)
  assert.equal(decode([0x4234, 0x8000], 'float32'), 45.125)
  assert.equal(decode([0x8000, 0x4234], 'float32', { wordOrder: 'little' }), 45.125)
  assert.equal(decode([0x41b4, 0xcccd], 'float32'), 22.6)                        // not 22.600000381469727
  assert.equal(decode([0x4046, 0x9000, 0x0000, 0x0000], 'float64'), 45.125)
  assert.equal(decode([0x0000, 0x0000, 0x9000, 0x4046], 'float64', { wordOrder: 'little' }), 45.125)
  assert.equal(decode([0, 0, 1, 0], 'uint64'), 65536)
  assert.equal(decode([0xffff, 0xffff, 0xffff, 0xfffe], 'int64'), -2)
  assert.equal(decode([0b1000], 'bit', { bit: 3 }), true)
  assert.equal(decode([0b1000], 'bit', { bit: 2 }), false)
  assert.equal(decode([235], 'uint16', { scale: 0.1 }), 23.5)
  assert.equal(decode([0x7fc0, 0x0000], 'float32'), null)                         // not a number: no reading
  assert.throws(() => decode([1], 'float32'), /registers/)
})

test('tags side by side are read together; a register nobody asked for is never read', () => {
  const t = (id, table, address, dataType, unitId) => ({ id, table, address, ...(dataType ? { dataType } : {}), ...(unitId !== undefined ? { unitId } : {}) })
  const plan = planReads([t('b', 'holding', 12, 'uint32'), t('a', 'holding', 10, 'float32'), t('far', 'holding', 20), t('c', 'coil', 3), t('d', 'coil', 4), t('other', 'holding', 10, undefined, 5), t('twice', 'holding', 11)], 1)
  const shape = plan.map(g => [g.unitId, g.table, g.address, g.count, g.tags.map(x => x.id).join(',')])
  assert.deepEqual(shape, [
    [1, 'holding', 10, 4, 'a,twice,b'],     // 10–13 in one request; 14–19 are not touched
    [1, 'holding', 20, 1, 'far'],
    [1, 'coil', 3, 2, 'c,d'],
    [5, 'holding', 10, 1, 'other'],
  ])
  // never more in one request than a device may be asked for
  const many = planReads(Array.from({ length: 200 }, (_, i) => t(`r${i}`, 'holding', i)), 1)
  assert.deepEqual(many.map(g => g.count), [125, 75])
  // a group the device refused is asked again a tag at a time
  assert.deepEqual(splitGroup(plan[0]).map(g => [g.address, g.count, g.tags[0].id]), [[10, 2, 'a'], [11, 1, 'twice'], [12, 2, 'b']])
  assert.equal(tagValue(plan[0], [0x4234, 0x8000, 0, 41], plan[0].tags[2]), 41)
  assert.equal(tagValue(plan[2], [true, false], plan[2].tags[1]), false)
})

test('a value read on a clock is handed on when it changes, and once in a while when it does not', () => {
  const got = []
  const e = createEmitter((id, value, at) => got.push([id, value, at]), 30000)
  const t0 = Date.parse('2026-12-19T08:00:00Z')
  assert.equal(e.emit('a', 5, t0), true)
  assert.equal(e.emit('a', 5, t0 + 1000), false)
  assert.equal(e.emit('a', 6, t0 + 2000), true)
  assert.equal(e.emit('a', 6, t0 + 31000), false)
  assert.equal(e.emit('a', 6, t0 + 32000), true)               // 30 s after it was last handed on
  e.forget(['a'])
  assert.equal(e.emit('a', 6, t0 + 33000), true)               // after a drop the same value is news
  assert.deepEqual(got.map(g => g[1]), [5, 6, 6, 6])
  assert.equal(got[0][2], '2026-12-19T08:00:00.000Z')
})

// ── S7: addresses and values ──
test('an S7 address is one value, in capitals, in a form the controller is asked in', () => {
  for (const ok of ['DB1,INT0', 'DB1,X14.0', 'DB10,S20.30', 'DB1,STRING20.30', 'DB3,REAL4', 'DB3,R4', 'DB3,LREAL8', 'DB1,DINT8', 'DB1,DI8', 'DB1,WORD2', 'DB1,BYTE1', 'DB1,B1', 'DB1,C2', 'DB1,DWORD4', 'DB1,DTL0', 'DB65535,INT0',
    'M32.2', 'I0.1', 'E0.1', 'Q4.7', 'A4.7', 'MW10', 'MB3', 'MD4', 'MR4', 'MLR8', 'MI6', 'MDI8', 'MC2', 'IW0', 'EW0', 'QB1', 'AB1']) assert.equal(isS7Address(ok), true, ok)
  for (const bad of ['', 'db1,int0', ' DB1,INT0', 'DB1,INT0 ', 'DB1.DBW0', 'DB1,INT', 'DB0,INT0', 'DB70000,INT0', 'DB1,X14', 'DB1,X14.8', 'DB1,INT0.5', 'DB1,REAL4.3', 'DB1,S20', 'DB1,S20.300', 'M32', 'M32.9', 'MW10.2', 'T5', 'C3', 'X1', 'DB1,FLOAT0', 'DB1;INT0',
    'DB1,D4', 'DB1,DW4',                                   // not names the library takes for a double word in a block
    'PIW30', 'PQW4', 'PEB0', 'PAW2',                       // peripheral addresses: not proven, left out
    null, 12, undefined]) assert.equal(isS7Address(bad), false, String(bad))
  assert.equal(tidyS7Address(' db1, int0 '), 'DB1,INT0')
})

test('an S7 value is a plain one; what the library marks bad is not a reading', () => {
  assert.equal(plainS7Value(41), 41)
  assert.equal(plainS7Value(false), false)
  assert.equal(plainS7Value('PRES-1\0\0'), 'PRES-1')
  assert.equal(plainS7Value(new Date('2026-12-19T08:00:00Z')), '2026-12-19T08:00:00.000Z')
  for (const not of ['BAD 255', 'BAD 0', undefined, null, NaN, Infinity, [1, 2], new Date(NaN), {}]) assert.equal(plainS7Value(not), undefined)
  assert.equal(plainS7Value('BAD WEATHER'), 'BAD WEATHER')          // text a machine may really hold
})

// ── a Modbus device over node:net ──
// tables: { fn: { address: value } }. An address that is not in a table is refused (code 2), as a
// device with gaps in its map does.
async function modbusDevice(tables, { port, delayMs = 0 } = {}) {
  const d = { tables, silent: false, refuseAll: 0, requests: [], overlapped: false, opened: 0, sockets: new Set(), port: port ?? await freePort() }
  const reply = (tid, unit, fn, addr, count) => {
    const table = d.tables[fn]
    let pdu
    if (d.refuseAll) pdu = Buffer.from([fn | 0x80, d.refuseAll])
    else if (!table || Array.from({ length: count }, (_, i) => addr + i).some(a => table[a] === undefined)) pdu = Buffer.from([fn | 0x80, 2])
    else if (fn <= 2) { const bytes = Buffer.alloc(Math.ceil(count / 8)); for (let i = 0; i < count; i++) if (table[addr + i]) bytes[i >> 3] |= 1 << (i & 7); pdu = Buffer.concat([Buffer.from([fn, bytes.length]), bytes]) }
    else { const bytes = Buffer.alloc(count * 2); for (let i = 0; i < count; i++) bytes.writeUInt16BE(table[addr + i], i * 2); pdu = Buffer.concat([Buffer.from([fn, bytes.length]), bytes]) }
    const head = Buffer.alloc(7); head.writeUInt16BE(tid, 0); head.writeUInt16BE(pdu.length + 1, 4); head[6] = unit
    return Buffer.concat([head, pdu])
  }
  const server = net.createServer(socket => {
    d.sockets.add(socket)
    d.opened++
    socket.on('close', () => d.sockets.delete(socket))
    socket.on('error', () => {})
    let buf = Buffer.alloc(0), busy = false
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 12) {
        const req = buf.subarray(0, 12); buf = buf.subarray(12)
        const tid = req.readUInt16BE(0), unit = req[6], fn = req[7], addr = req.readUInt16BE(8), count = req.readUInt16BE(10)
        if (busy) d.overlapped = true
        d.requests.push({ unit, fn, addr, count })
        if (d.silent) continue
        busy = true
        const answer = () => { busy = false; if (!socket.destroyed) socket.write(reply(tid, unit, fn, addr, count)) }
        if (delayMs) setTimeout(answer, delayMs); else answer()
      }
    })
  })
  await new Promise(r => server.listen(d.port, '127.0.0.1', r))
  d.stop = async () => { for (const s of d.sockets) s.destroy(); await new Promise(r => server.close(r)) }
  return d
}
function harness() {
  const h = { readings: [], drops: [], states: [], logs: [], latest: new Map() }
  h.cb = {
    onReading: (id, value, at) => { h.readings.push({ id, value, at }); h.latest.set(id, value) },
    onDrop: ids => { h.drops.push([...ids]); for (const id of ids) h.latest.delete(id) },
    onState: st => h.states.push(st),
    log: (ctx, msg) => h.logs.push(`${ctx} ${msg}`),
    say: msg => h.logs.push(msg),
  }
  h.connected = () => h.states.at(-1)?.connected === true
  return h
}
const TAGS = [
  { id: 'sicaklik', source: 'm', table: 'holding', address: 10, dataType: 'float32' },
  { id: 'sayac', source: 'm', table: 'holding', address: 12, dataType: 'uint32' },
  { id: 'alarm', source: 'm', table: 'holding', address: 20, dataType: 'bit', bit: 3 },
  { id: 'kapak', source: 'm', table: 'coil', address: 3 },
  { id: 'seviye', source: 'm', table: 'input', address: 0, dataType: 'int16', scale: 0.1 },
]
const TABLES_NOW = () => ({ 3: { 10: 0x4234, 11: 0x8000, 12: 0, 13: 41, 20: 0b1000 }, 1: { 3: 1 }, 4: { 0: 0xffce } })   // 0xffce = -50

test('a Modbus source reads its tags, one request at a time, and says a value again only when it changes', async () => {
  const dev = await modbusDevice(TABLES_NOW(), { delayMs: 15 })
  const h = harness()
  const src = startModbusSource({ source: { id: 'm', type: 'modbus', host: '127.0.0.1', port: dev.port, unitId: 17, pollMs: 60, timeoutMs: 500 }, tags: TAGS, ...h.cb })
  try {
    await until(() => h.latest.size === 5, 5000, 'five readings')
    assert.deepEqual(Object.fromEntries(h.latest), { sicaklik: 45.125, sayac: 41, alarm: true, kapak: true, seviye: -5 })
    assert.ok(h.connected())
    // a round is four requests: 10–13 together, 20 alone, the coil, the input register
    assert.deepEqual(dev.requests.slice(0, 4), [{ unit: 17, fn: 3, addr: 10, count: 4 }, { unit: 17, fn: 3, addr: 20, count: 1 }, { unit: 17, fn: 1, addr: 3, count: 1 }, { unit: 17, fn: 4, addr: 0, count: 1 }])
    const rounds = dev.requests.length
    await until(() => dev.requests.length >= rounds + 12, 5000, 'three more rounds')
    assert.equal(h.readings.length, 5)                       // nothing changed, nothing said
    dev.tables[3][13] = 42
    await until(() => h.latest.get('sayac') === 42, 5000, 'the changed counter')
    assert.equal(h.readings.length, 6)
    assert.equal(dev.overlapped, false)
    assert.equal(dev.sockets.size, 1)
    assert.match(h.readings[0].at, /^\d{4}-\d\d-\d\dT/)
  } finally { await src.stop(); await dev.stop() }
})

test('an address the device does not have is named and dropped alone; the tags beside it keep coming', async () => {
  const dev = await modbusDevice({ 3: { 0: 7, 2: 9 } })
  const h = harness()
  const tags = [0, 1, 2].map(a => ({ id: `r${a}`, source: 'm', table: 'holding', address: a }))
  const src = startModbusSource({ source: { id: 'm', type: 'modbus', host: '127.0.0.1', port: dev.port, pollMs: 50, timeoutMs: 500 }, tags, ...h.cb })
  try {
    await until(() => h.latest.size === 2, 5000, 'the two good registers')
    assert.deepEqual(Object.fromEntries(h.latest), { r0: 7, r2: 9 })
    // asked together once, refused, and from then on one by one
    assert.deepEqual(dev.requests.slice(0, 4).map(r => [r.addr, r.count]), [[0, 3], [0, 1], [1, 1], [2, 1]])
    dev.tables[3][0] = 8
    await until(() => h.latest.get('r0') === 8, 5000, 'r0 after the refusal')
    assert.equal(dev.requests.slice(4).some(r => r.count !== 1), false)
    assert.ok(h.drops.some(d => d.length === 1 && d[0] === 'r1'))
    assert.equal(h.latest.has('r1'), false)
    assert.equal(h.logs.filter(l => l.startsWith('TAG:r1')).length, 1)        // said once, not every round
    assert.match(h.logs.find(l => l.startsWith('TAG:r1')), /holding 1\b.*2/)
    assert.ok(h.connected())                                                  // the device itself is fine
    // the register appears (a module was plugged in): the tag is read again and that is said
    dev.tables[3][1] = 5
    await until(() => h.latest.get('r1') === 5, 5000, 'r1 once the device has it')
    assert.ok(h.logs.some(l => /r1: (Yeniden okunuyor|Being read again)/.test(l)))
  } finally { await src.stop(); await dev.stop() }
})

test('a device that goes away takes its values with it; when it is back the same values are news again', async () => {
  let dev = await modbusDevice(TABLES_NOW())
  const port = dev.port
  const h = harness()
  const src = startModbusSource({ source: { id: 'm', type: 'modbus', host: '127.0.0.1', port, unitId: 17, pollMs: 50, timeoutMs: 400 }, tags: TAGS, retryMs: 150, ...h.cb })
  try {
    await until(() => h.latest.size === 5, 5000, 'first readings')
    await dev.stop()
    await until(() => h.latest.size === 0 && !h.connected(), 5000, 'every tag dropped')
    assert.ok(h.drops.some(d => d.length === 5))
    assert.ok(h.states.at(-1).error)
    const said = h.logs.filter(l => l.startsWith('SRC:m')).length
    await wait(500)                                             // several failed tries: one line, not one a try
    assert.ok(h.logs.filter(l => l.startsWith('SRC:m')).length <= said + 1)
    assert.equal(h.latest.size, 0)
    dev = await modbusDevice(TABLES_NOW(), { port })
    await until(() => h.latest.size === 5 && h.connected(), 8000, 'readings after the device came back')
    assert.equal(h.latest.get('sicaklik'), 45.125)
  } finally { await src.stop(); await dev.stop() }
})

test('a device that accepts the connection and never answers is not a machine standing still', async () => {
  const dev = await modbusDevice(TABLES_NOW())
  const h = harness()
  const src = startModbusSource({ source: { id: 'm', type: 'modbus', host: '127.0.0.1', port: dev.port, pollMs: 50, timeoutMs: 120 }, tags: TAGS, retryMs: 100, ...h.cb })
  try {
    await until(() => h.latest.size === 5, 5000, 'first readings')
    dev.silent = true
    await until(() => h.latest.size === 0 && !h.connected(), 8000, 'every tag dropped after the silence')
    assert.match(h.states.at(-1).error, /yanıt vermiyor|not answering/)
    dev.silent = false
    await until(() => h.latest.size === 5 && h.connected(), 8000, 'readings after it answers again')
  } finally { await src.stop(); await dev.stop() }
})

test('stop ends the connection and the clock, with a device there or not; nothing is read after it', async () => {
  const dev = await modbusDevice(TABLES_NOW())
  const h = harness()
  const src = startModbusSource({ source: { id: 'm', type: 'modbus', host: '127.0.0.1', port: dev.port, pollMs: 40, timeoutMs: 300 }, tags: TAGS, ...h.cb })
  await until(() => h.latest.size === 5, 5000, 'first readings')
  await src.stop()
  await until(() => dev.sockets.size === 0, 3000, 'the connection to close')
  const asked = dev.requests.length
  await wait(200)
  assert.equal(dev.requests.length, asked)
  await dev.stop()
  // nothing listening at all
  const h2 = harness()
  const gone = startModbusSource({ source: { id: 'm', type: 'modbus', host: '127.0.0.1', port: await freePort(), timeoutMs: 300 }, tags: TAGS, retryMs: 60000, ...h2.cb })
  await until(() => h2.states.length > 0, 5000, 'the failed connection')
  const t0 = Date.now()
  await gone.stop()
  assert.ok(Date.now() - t0 < 1000, 'stop does not wait for the next try')
})

test('a document that counts from 1, a unit number on a tag, and the low word first', async () => {
  const dev = await modbusDevice({ 3: { 0: 0x8000, 1: 0x4234, 5: 3 } })
  const h = harness()
  const tags = [{ id: 'f', source: 'm', table: 'holding', address: 1, dataType: 'float32' }, { id: 'u', source: 'm', table: 'holding', address: 6, unitId: 9 }]
  const src = startModbusSource({ source: { id: 'm', type: 'modbus', host: '127.0.0.1', port: dev.port, addressBase: 1, wordOrder: 'little', unitId: 2, pollMs: 50, timeoutMs: 400 }, tags, ...h.cb })
  try {
    await until(() => h.latest.size === 2, 5000, 'both readings')
    assert.deepEqual(Object.fromEntries(h.latest), { f: 45.125, u: 3 })
    assert.deepEqual(dev.requests.slice(0, 2), [{ unit: 2, fn: 3, addr: 0, count: 2 }, { unit: 9, fn: 3, addr: 5, count: 1 }])
  } finally { await src.stop(); await dev.stop() }
})

test('a device that answers and refuses everything is not "connected", and says so once, not once a round', async () => {
  // the unit number is wrong, or the gateway has no such device: the port opens, every read is refused
  const dev = await modbusDevice(TABLES_NOW())
  dev.refuseAll = 11                                            // "gateway target did not respond"
  const h = harness()
  const src = startModbusSource({ source: { id: 'm', type: 'modbus', host: '127.0.0.1', port: dev.port, pollMs: 40, timeoutMs: 300 }, tags: TAGS, retryMs: 60, ...h.cb })
  try {
    await until(() => dev.requests.length >= 30, 8000, 'many refused rounds')
    assert.equal(h.states.some(s => s.connected), false)
    assert.equal(h.logs.filter(l => l.startsWith('SRC:m')).length, 1)
    assert.match(h.logs.find(l => l.startsWith('SRC:m')), /hiçbir etiket okunamıyor|no tag can be read/)
    assert.equal(h.logs.some(l => /Bağlandı|Connected/.test(l)), false)
    assert.equal(h.logs.filter(l => l.startsWith('TAG:')).length, TAGS.length)       // each tag once
    assert.equal(dev.opened, 1)                                  // it answers: the connection is kept
    // a refusal that is not about an address never breaks a group into single reads
    assert.equal(dev.requests.some(r => r.fn === 3 && r.addr === 10 && r.count !== 4), false)
    assert.equal(h.latest.size, 0)
    dev.refuseAll = 0
    await until(() => h.latest.size === TAGS.length && h.connected(), 8000, 'readings once it stops refusing')
    assert.equal(h.logs.filter(l => /m: (Bağlandı|Connected)/.test(l)).length, 1)
  } finally { await src.stop(); await dev.stop() }
})

test('a silent device is said once however long it stays silent, and a group split for one address is whole again after a reconnect', async () => {
  const dev = await modbusDevice({ 3: { 0: 7, 2: 9 } })
  const h = harness()
  const tags = [0, 1, 2].map(a => ({ id: `r${a}`, source: 'm', table: 'holding', address: a }))
  const src = startModbusSource({ source: { id: 'm', type: 'modbus', host: '127.0.0.1', port: dev.port, pollMs: 40, timeoutMs: 80 }, tags, retryMs: 40, ...h.cb })
  try {
    await until(() => h.latest.size === 2, 5000, 'the two good registers')
    dev.silent = true
    await until(() => dev.opened >= 6, 10000, 'five reconnects to a device that says nothing')
    assert.equal(h.logs.filter(l => l.startsWith('SRC:m')).length, 1)
    assert.equal(h.logs.filter(l => /m: (Bağlandı|Connected)/.test(l)).length, 1)     // the first time only
    assert.equal(h.connected(), false)
    dev.tables[3][1] = 5                                         // meanwhile the missing register appeared
    const from = dev.requests.length
    dev.silent = false
    await until(() => h.latest.size === 3 && h.connected(), 8000, 'all three once it answers')
    assert.ok(dev.requests.slice(from).some(r => r.addr === 0 && r.count === 3))       // asked whole again
    assert.equal(h.logs.filter(l => /m: (Bağlandı|Connected)/.test(l)).length, 2)
  } finally { await src.stop(); await dev.stop() }
})

test('Modbus tags make a machine row: a coil through the status map, a counter, a run start in epoch seconds', async () => {
  const start = Date.UTC(2026, 11, 8, 3, 0, 0) / 1000
  const dev = await modbusDevice({ 1: { 3: 0 }, 3: { 12: 0, 13: 41, 30: start >>> 16, 31: start & 0xffff } })
  const { config, errors } = checkConfig({
    sources: [{ id: 'm', type: 'modbus', host: '127.0.0.1', port: dev.port }],
    tags: [{ id: 'calisiyor', source: 'm', table: 'coil', address: 3 }, { id: 'sayac', source: 'm', table: 'holding', address: 12, dataType: 'uint32' }, { id: 'basladi', source: 'm', table: 'holding', address: 30, dataType: 'uint32' }],
    local: { enabled: false },
    ono: { enabled: true, url: 'https://box.example', token: 't', factoryId: 'f1', machines: [{ id: 'PRES1', fields: { status: { tag: 'calisiyor', map: { true: 'Üretimde', false: 'Duruşta' } }, cycleCount: { tag: 'sayac' }, cycleTime: { value: 12 }, productionStart: { tag: 'basladi' } } }] },
  })
  assert.deepEqual(errors, [])
  const latest = new Map()
  const src = startModbusSource({ source: { ...config.tagSources[0], pollMs: 40, timeoutMs: 300 }, tags: config.tags, onReading: (id, value, at) => latest.set(id, { value, at }) })
  try {
    await until(() => latest.size === 3, 5000, 'three readings')
    const { row } = machineRow(config.ono.machines[0], latest, { factoryId: 'f1', now: new Date('2026-12-08T10:15:00Z') })
    assert.deepEqual([row.status, row.cycleCount, row.cycleTime, row.productionStart], ['Duruşta', 41, 12, '2026-12-08T03:00:00.000Z'])
    dev.tables[1][3] = 1
    await until(() => latest.get('calisiyor').value === true, 5000, 'the coil on')
    assert.equal(machineRow(config.ono.machines[0], latest, { factoryId: 'f1', now: new Date() }).row.status, 'Üretimde')
  } finally { await src.stop(); await dev.stop() }
})

// ── the S7 source over a stand-in library ──
// script.values(conn) → what one read answers: { address: value }, or 'hang' for no answer at all.
function fakeS7(script) {
  const made = []
  class Lib {
    constructor(opts) { this.opts = opts; this.items = []; this.dropped = false; this.reads = 0; made.push(this) }
    initiateConnection(o, cb) { this.conn = o; setTimeout(() => cb(script.connectError?.(made.length)), 5) }
    addItems(a) { this.items.push(...[].concat(a)) }
    readAllItems(cb) {
      this.reads++
      const v = script.values(this)
      if (v === 'hang') return
      setTimeout(() => cb(Object.values(v).some(x => typeof x === 'string' && /^BAD/.test(x)), v), 5)
    }
    dropConnection(cb) { this.dropped = true; setTimeout(cb, 1) }
    writeItems() { script.wrote = true }
  }
  return { Lib, made }
}
const S7_TAGS = [{ id: 'sayi', source: 'p', address: 'DB1,INT0' }, { id: 'isi', source: 'p', address: 'DB1,REAL2' }, { id: 'calisiyor', source: 'p', address: 'DB1,X6.0' }, { id: 'ad', source: 'p', address: 'DB1,S12.10' }]
const S7_SOURCE = { id: 'p', type: 's7', host: '10.0.0.8', rack: 0, slot: 2, pollMs: 40, timeoutMs: 200 }

test('an S7 source reads its addresses quietly, with the rack and slot it was given, and never writes', async () => {
  const plc = { 'DB1,INT0': 41, 'DB1,REAL2': 180.5, 'DB1,X6.0': true, 'DB1,S12.10': 'PRES-1\0\0\0\0' }
  const script = { values: () => ({ ...plc }) }
  const { Lib, made } = fakeS7(script)
  const h = harness()
  const src = startS7Source({ source: S7_SOURCE, tags: [...S7_TAGS, { id: 'sayi2', source: 'p', address: 'DB1,INT0' }], Lib, ...h.cb })
  try {
    await until(() => h.latest.size === 5, 5000, 'five readings')
    assert.deepEqual(Object.fromEntries(h.latest), { sayi: 41, isi: 180.5, calisiyor: true, ad: 'PRES-1', sayi2: 41 })
    assert.deepEqual(made[0].conn, { host: '10.0.0.8', port: 102, rack: 0, slot: 2, timeout: 200 })
    assert.equal(made[0].opts.silent, true)                       // the library prints nothing of its own
    assert.deepEqual(made[0].items, ['DB1,INT0', 'DB1,REAL2', 'DB1,X6.0', 'DB1,S12.10'])   // an address two tags share is asked once
    const reads = made[0].reads
    await until(() => made[0].reads >= reads + 3, 5000, 'three more rounds')
    assert.equal(h.readings.length, 5)
    plc['DB1,INT0'] = 42
    await until(() => h.latest.get('sayi') === 42 && h.latest.get('sayi2') === 42, 5000, 'the changed value')
    assert.equal(made.length, 1)
    assert.equal(script.wrote, undefined)
  } finally { await src.stop() }
  assert.equal(made[0].dropped, true)
})

test('an address the controller cannot read is dropped alone; when nothing can be read the connection is made again', async () => {
  const plc = { 'DB1,INT0': 41, 'DB1,REAL2': 'BAD 255', 'DB1,X6.0': true, 'DB1,S12.10': 'A' }
  const script = { values: () => ({ ...plc }) }
  const { Lib, made } = fakeS7(script)
  const h = harness()
  const src = startS7Source({ source: S7_SOURCE, tags: S7_TAGS, Lib, retryMs: 80, ...h.cb })
  try {
    await until(() => h.latest.size === 3, 5000, 'the three good readings')
    assert.equal(h.latest.has('isi'), false)
    assert.ok(h.connected())
    await wait(200)
    assert.equal(h.logs.filter(l => l.startsWith('TAG:isi')).length, 1)
    assert.match(h.logs.find(l => l.startsWith('TAG:isi')), /DB1,REAL2.*BAD 255/)
    plc['DB1,REAL2'] = 22.5
    await until(() => h.latest.get('isi') === 22.5, 5000, 'the address once it reads')
    assert.ok(h.logs.some(l => /isi: (Yeniden okunuyor|Being read again)/.test(l)))
    // the controller goes to STOP, or the cable is out: every address is bad
    for (const k of Object.keys(plc)) plc[k] = 'BAD 255'
    await until(() => h.latest.size === 0 && !h.connected(), 5000, 'every tag dropped')
    await until(() => made.length >= 2, 5000, 'a new connection')
    assert.equal(made[0].dropped, true)
    Object.assign(plc, { 'DB1,INT0': 41, 'DB1,REAL2': 22.5, 'DB1,X6.0': true, 'DB1,S12.10': 'A' })
    await until(() => h.latest.size === 4 && h.connected(), 5000, 'readings after it came back')
  } finally { await src.stop() }
})

test('a controller that cannot be reached, or stops answering, is tried again from nothing', async () => {
  let hang = false
  const script = { connectError: n => (n <= 2 ? new Error('connect ECONNREFUSED 10.0.0.8:102') : undefined), values: () => (hang ? 'hang' : { 'DB1,INT0': 41, 'DB1,REAL2': 1.5, 'DB1,X6.0': false, 'DB1,S12.10': '' }) }
  const { Lib, made } = fakeS7(script)
  const h = harness()
  const src = startS7Source({ source: { ...S7_SOURCE, timeoutMs: 100 }, tags: S7_TAGS, Lib, retryMs: 60, ...h.cb })
  try {
    await until(() => h.latest.size === 4, 8000, 'readings on the third try')
    assert.equal(made.length, 3)
    assert.equal(h.latest.get('ad'), '')                           // an empty text is a reading
    assert.match(h.states.find(s => s.error)?.error, /ECONNREFUSED/)
    hang = true
    await until(() => h.latest.size === 0 && !h.connected(), 8000, 'the drop after no answer')
    hang = false
    await until(() => h.latest.size === 4 && made.length >= 4, 8000, 'readings on a new connection')
  } finally { await src.stop() }
})

test('a controller that takes the connection and refuses every address is not "connected", and says so once', async () => {
  // reading from outside is not allowed on the controller: it connects, and every address is bad
  const plc = { 'DB1,INT0': 'BAD 255', 'DB1,REAL2': 'BAD 255', 'DB1,X6.0': 'BAD 255', 'DB1,S12.10': 'BAD 255' }
  const { Lib, made } = fakeS7({ values: () => ({ ...plc }) })
  const h = harness()
  const src = startS7Source({ source: S7_SOURCE, tags: S7_TAGS, Lib, retryMs: 30, ...h.cb })
  try {
    await until(() => made.length >= 6, 8000, 'five tries after the first')
    assert.equal(h.states.some(s => s.connected), false)
    assert.equal(h.logs.filter(l => l.startsWith('SRC:p')).length, 1)
    assert.match(h.logs.find(l => l.startsWith('SRC:p')), /dışarıdan okuma iznini|reading from outside is allowed/)
    assert.equal(h.logs.some(l => /Bağlandı|Connected/.test(l)), false)
    assert.equal(h.logs.filter(l => l.startsWith('TAG:')).length, S7_TAGS.length)     // each address once
    assert.equal(h.latest.size, 0)
    assert.ok(made.slice(0, -1).every(c => c.dropped))                             // no connection left behind
    Object.assign(plc, { 'DB1,INT0': 41, 'DB1,REAL2': 1.5, 'DB1,X6.0': true, 'DB1,S12.10': 'A' })
    await until(() => h.latest.size === 4 && h.connected(), 5000, 'readings once reading is allowed')
    assert.equal(h.logs.filter(l => /p: (Bağlandı|Connected)/.test(l)).length, 1)
  } finally { await src.stop() }
})

test('a fault inside the S7 library ends one connection and not the collector; each address is then read on its own', async () => {
  // As the library does it: the answer is handled in its own network handler, and for some
  // answers (an address the controller refuses, beside others in one request) it throws there.
  const plc = { 'DB1,INT0': 41, 'DB1,REAL2': 180.5, 'DB1,X6.0': true, 'DB1,S12.10': 'BAD 255' }
  const made = []
  class Lib {
    constructor() { this.items = []; this.asked = []; made.push(this) }
    initiateConnection(o, cb) { setTimeout(() => cb(), 2) }
    addItems(a) { this.items.push(...[].concat(a)) }
    removeItems() { this.items = [] }
    readAllItems(cb) { this.cb = cb; this.asked.push(this.items.length); this.timer = setTimeout(() => this.onResponse(), 2) }
    onResponse() {
      const v = Object.fromEntries(this.items.map(a => [a, plc[a]]))
      if (this.items.length > 1 && Object.values(v).some(x => /^BAD/.test(String(x)))) throw new RangeError('The value of "offset" is out of range')
      this.cb(false, v)
    }
    later() { this.woke = true }
    dropConnection(cb) { this.dropped = true; setTimeout(cb, 1) }
  }
  const h = harness()
  const src = startS7Source({ source: S7_SOURCE, tags: S7_TAGS, Lib, retryMs: 30, ...h.cb })
  try {
    await until(() => h.latest.size === 3 && h.connected(), 5000, 'the three good addresses, read one at a time')
    assert.deepEqual([h.latest.get('sayi'), h.latest.get('isi'), h.latest.get('calisiyor')], [41, 180.5, true])
    assert.deepEqual(made[0].asked, [4])                              // together first
    assert.equal(made[0].dropped, true)                               // that connection is closed
    assert.ok(made[1].asked.every(n => n === 1))                      // then one address a request
    const src1 = h.logs.filter(l => l.startsWith('SRC:p'))
    assert.equal(src1.length, 1)
    assert.match(src1[0], /her adres ayrı bir istekle|each address is read in a request of its own/)
    assert.match(h.logs.find(l => l.startsWith('TAG:ad')), /DB1,S12\.10/)
    assert.equal(h.latest.has('ad'), false)
    await wait(200)
    assert.equal(made.length, 2)                                      // and it stays on that connection
    // a timer the library left behind on the closed connection does nothing any more
    made[0].later()
    assert.equal(made[0].woke, undefined)
  } finally { await src.stop() }
})

// ── the trial read on the page ──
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

test('the page reads one Modbus address once, with what was typed, and lets go', async () => {
  const dev = await modbusDevice(TABLES_NOW())
  const controller = { sourceForDiscovery: source => ({ source, errors: [] }), language: () => ({ chosen: false }) }
  const page = await startPage({ controller, port: 0, staticDir: join(here, '..', 'page') })
  const source = { id: 'yeni', type: 'modbus', host: '127.0.0.1', port: dev.port, timeoutMs: 500 }
  const tryRead = (s, tag) => post(page.port, page.token, '/api/try-read', { source: s, tag }).then(r => r.json)
  try {
    assert.deepEqual(await tryRead(source, { id: 'x', source: 'yeni', table: 'holding', address: 10, dataType: 'float32' }), { value: 45.125 })
    assert.deepEqual(await tryRead(source, { table: 'coil', address: 3 }), { value: true })
    assert.deepEqual(await tryRead({ ...source, addressBase: 1 }, { table: 'holding', address: 14 }), { value: 41 })
    await until(() => dev.sockets.size === 0, 3000, 'the trial connections to close')
    assert.equal(dev.requests.length, 3)                                       // one request a click
    // an address the device does not have, in the device's own words
    assert.match((await tryRead(source, { table: 'holding', address: 99 })).error, /2/)
    // what the settings check would refuse is not sent at all
    const asked = dev.requests.length
    assert.match((await tryRead(source, { table: 'holding', address: -1 })).error, /^0 ile 65535|^A whole number between 0 and 65535/)
    assert.match((await tryRead({ ...source, host: '127.0.0.1/admin' }, { table: 'holding', address: 1 })).error, /host/)
    assert.ok((await tryRead({ id: 'q', type: 'mqtt', url: 'mqtt://127.0.0.1:1' }, { topic: 'a' })).error)
    assert.equal(dev.requests.length, asked)
    // nobody there: one try, an answer in words, quickly
    const t0 = Date.now()
    assert.ok((await tryRead({ ...source, port: await freePort() }, { table: 'holding', address: 1 })).error)
    assert.ok(Date.now() - t0 < 3000)
    // without the page's token there is no read
    assert.equal((await post(page.port, 'wrong', '/api/try-read', { source, tag: { table: 'coil', address: 3 } })).status, 401)
  } finally { await page.stop(); await dev.stop() }
})

test('the page offers the new sources in both languages and tries, never browses, them', () => {
  const app = readFileSync(join(here, '..', 'page', 'app.js'), 'utf8')
  assert.match(app, /modbus: 'Modbus TCP', s7: 'S7'/)
  assert.match(app, /const BROWSABLE = \['mqtt', 'opcua'\]/)
  assert.match(app, /'\/api\/try-read'/)
  assert.match(app, /L\('Dene', 'Try'\)/)
  // a tag moved to a source of another kind keeps nothing of the old kind
  assert.match(app, /after: v => \{ fitTag\(t, typeOf\(v\)\) \}/)
})
