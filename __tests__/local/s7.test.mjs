// The S7 source against a simulated controller on this computer: the server of the python-snap7
// package (s7sim.py beside this file). Needs npm install here, and a Python that has the package:
//
//   pip install python-snap7
//
// S7_SIM_PYTHON names the Python to use (default "python"). Without one that has the package
// every test here is skipped, and says so. A simulator is not a controller: what a real one does
// with its own protection settings is not tried here.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startS7Source, openS7 } from '../../src/s7Source.mjs'
import { isS7Address, plainS7Value, DB_TYPES, AREAS, AREA_TYPES } from '../../src/s7Address.mjs'
import { readS7Once } from '../../src/pageDiscover.mjs'
import { collectorWithPage, freePort, until, wait } from './pageHarness.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const PYTHON = process.env.S7_SIM_PYTHON || 'python'
const hasSim = spawnSync(PYTHON, ['-c', 'import snap7.server'], { stdio: 'ignore' }).status === 0
const skip = hasSim ? false : `no Python with python-snap7 (S7_SIM_PYTHON=${PYTHON})`

async function controller(port) {
  const at = port ?? await freePort()
  const proc = spawn(PYTHON, [join(here, 's7sim.py'), String(at)], { stdio: ['pipe', 'pipe', 'ignore'] })
  const lines = []
  // a process ended by kill() has no exit code, so its end is kept here: stop() may be called twice
  const gone = new Promise(r => proc.once('exit', r))
  proc.stdout.on('data', d => lines.push(...String(d).split(/\r?\n/).filter(Boolean)))
  await until(() => { if (proc.exitCode !== null) throw new Error('the simulator ended at start'); return lines.includes('ready') }, 20000, 'the simulator to listen')
  return {
    port: at,
    /** Changes bytes of DB1 from an offset on. */
    write: async (offset, hex) => { const n = lines.length; proc.stdin.write(`w ${offset} ${hex}\n`); await until(() => lines.length > n, 5000, 'the simulator to take the change') },
    stop: async () => { proc.kill(); await gone },
  }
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
const tag = (id, address) => ({ id, source: 'plc', address })
const TAGS = [tag('sayi', 'DB1,INT0'), tag('isi', 'DB1,REAL2'), tag('calisiyor', 'DB1,X6.0'), tag('ariza', 'DB1,X6.1'), tag('toplam', 'DB1,DINT8'), tag('ad', 'DB1,S12.10'), tag('bellek', 'MW0')]
const GOOD = { sayi: 41, isi: 180.5, calisiyor: true, ariza: false, toplam: 123456, ad: 'PRES-1', bellek: 7 }

test('reads whole numbers, a real, bits, text and the memory area, and follows a change', { skip, timeout: 60000 }, async () => {
  const plc = await controller()
  const h = harness()
  const src = startS7Source({ source: { id: 'plc', type: 's7', host: '127.0.0.1', port: plc.port, rack: 0, slot: 1, pollMs: 150, timeoutMs: 3000 }, tags: TAGS, ...h.cb })
  try {
    await until(() => h.latest.size === TAGS.length, 15000, 'every tag read')
    assert.deepEqual(Object.fromEntries(h.latest), GOOD)
    assert.equal(h.states.at(-1).connected, true)
    await wait(600)
    assert.equal(h.readings.length, TAGS.length)                    // nothing changed, nothing said again
    await plc.write(0, '002b')                                      // DB1,INT0 = 43
    await plc.write(6, '03')                                        // DB1,X6.1 on as well
    await until(() => h.latest.get('sayi') === 43 && h.latest.get('ariza') === true, 10000, 'the changed values')
    assert.equal(h.readings.length, TAGS.length + 2)
  } finally { await src.stop(); await plc.stop() }
})

test('an address past the end of a block, and a block that is not there, are named and dropped alone', { skip, timeout: 60000 }, async () => {
  const plc = await controller()
  const h = harness()
  const tags = [...TAGS, tag('tasan', 'DB1,INT100'), tag('yok', 'DB9,INT0')]
  const src = startS7Source({ source: { id: 'plc', type: 's7', host: '127.0.0.1', port: plc.port, pollMs: 150, timeoutMs: 3000 }, tags, ...h.cb })
  try {
    await until(() => h.latest.size === TAGS.length && h.logs.filter(l => l.startsWith('TAG:')).length === 2, 15000, 'the good tags and the two named ones')
    assert.deepEqual(Object.fromEntries(h.latest), GOOD)
    assert.match(h.logs.find(l => l.startsWith('TAG:tasan')), /DB1,INT100/)
    assert.match(h.logs.find(l => l.startsWith('TAG:yok')), /DB9,INT0/)
    await wait(600)
    assert.equal(h.logs.filter(l => l.startsWith('TAG:')).length, 2)          // once each
    assert.equal(h.states.at(-1).connected, true)
  } finally { await src.stop(); await plc.stop() }
})

test('the controller goes away: its tags leave, and come back with it', { skip, timeout: 90000 }, async () => {
  let plc = await controller()
  const port = plc.port
  const h = harness()
  const src = startS7Source({ source: { id: 'plc', type: 's7', host: '127.0.0.1', port, pollMs: 150, timeoutMs: 1500 }, tags: TAGS, retryMs: 500, ...h.cb })
  try {
    await until(() => h.latest.size === TAGS.length, 15000, 'first readings')
    await plc.stop()
    await until(() => h.latest.size === 0 && h.states.at(-1).connected === false, 30000, 'every tag dropped')
    assert.ok(h.states.at(-1).error)
    await wait(1500)                                                 // a few failed tries
    assert.equal(h.latest.size, 0)
    plc = await controller(port)
    await until(() => h.latest.size === TAGS.length && h.states.at(-1).connected === true, 30000, 'readings after it came back')
    assert.deepEqual(Object.fromEntries(h.latest), GOOD)
  } finally { await src.stop(); await plc.stop() }
})

test('stop returns when no controller ever answered', { skip, timeout: 60000 }, async () => {
  const h = harness()
  const src = startS7Source({ source: { id: 'plc', type: 's7', host: '127.0.0.1', port: await freePort(), timeoutMs: 1000 }, tags: TAGS, retryMs: 60000, ...h.cb })
  await until(() => h.states.some(s => s.error), 15000, 'the failed connection')
  const t0 = Date.now()
  await src.stop()
  assert.ok(Date.now() - t0 < 4000)
})

test('one read for the page: a value, an address that is not there, and nobody there', { skip, timeout: 60000 }, async () => {
  const plc = await controller()
  const source = { id: 'plc', type: 's7', host: '127.0.0.1', port: plc.port, timeoutMs: 3000 }
  try {
    assert.deepEqual(await readS7Once(source, tag('x', 'DB1,REAL2')), { value: 180.5 })
    assert.deepEqual(await readS7Once(source, tag('x', 'DB1,S12.10')), { value: 'PRES-1' })
    await assert.rejects(readS7Once(source, tag('x', 'DB9,INT0')), /BAD|okunamadı|could not be read/)
  } finally { await plc.stop() }
  await assert.rejects(readS7Once({ ...source, timeoutMs: 1000 }, tag('x', 'DB1,INT0')))
})

test('a collector set up from nothing through its page reads the controller and publishes it', { skip, timeout: 120000 }, async () => {
  const plc = await controller()
  const c = await collectorWithPage()
  let reader = null
  try {
    const source = { id: 'plc', type: 's7', host: '127.0.0.1', port: plc.port, rack: 0, slot: 1, pollMs: 200 }
    const tags = [{ id: 'sayi', source: 'plc', address: 'DB1,INT0' }, { id: 'calisiyor', source: 'plc', address: 'DB1,X6.0' }]
    assert.deepEqual(await c.api('/api/try-read', { source, tag: tags[0] }), { value: 41 })
    assert.match((await c.api('/api/try-read', { source, tag: { address: 'db1,int0' } })).error, /S7/)          // refused before anything is sent
    const draft = (await c.api('/api/config')).config
    Object.assign(draft, { sources: [source], tags, local: c.local })
    const saved = await c.api('/api/apply', { config: draft })
    assert.deepEqual([saved.ok, saved.errors], [true, []], c.out.join(''))

    reader = c.listen()
    await until(() => reader.last('sayi') && reader.last('calisiyor'), 20000, `values from the built-in broker\n${c.out.join('')}`)
    assert.deepEqual([reader.last('sayi').value, reader.last('calisiyor').value], [41, true])
    let st = null
    await until(async () => { st = await c.api('/api/state'); return st.status?.tags.every(t => t.has) }, 10000, 'the page to show both values')
    assert.deepEqual([st.phase, st.status.sources[0].type, st.status.sources[0].connected], ['running', 's7', true])
    // the library prints nothing of its own into the collector's log
    assert.equal(/\[\d+,\d+ /.test(c.out.join('')), false, c.out.join(''))

    const before = reader.got.length
    await wait(3000)
    assert.equal(reader.got.length, before)                           // a controller that stands still sends no message a round
    await plc.write(0, '002c')
    await until(() => reader.last('sayi').value === 44, 10000, 'the changed value')
    assert.deepEqual(c.file().sources[0], source)

    await plc.stop()
    await until(() => reader.last('sayi').cleared && reader.last('calisiyor').cleared, 40000, 'the kept values taken away')
    assert.equal((await c.api('/api/state')).status.sources[0].connected, false)
  } finally {
    reader?.end()
    await c.stop()
    await plc.stop()
  }
})

// ── every address form the settings accept ──
// What each form must read from the simulator's bytes (s7sim.py). The three areas hold the same.
const DB_FORMS = {
  'DB1,INT0': 41, 'DB1,I0': 41, 'DB1,REAL2': 180.5, 'DB1,R2': 180.5, 'DB1,X6.0': true, 'DB1,X6.1': false,
  'DB1,DINT8': 123456, 'DB1,DI8': 123456, 'DB1,S12.10': 'PRES-1', 'DB1,STRING12.10': 'PRES-1',
  'DB1,LREAL24': 45.125, 'DB1,LR24': 45.125,
  'DB1,DTLZ32': '2026-12-19T08:30:00.000Z', 'DB1,DTZ44': '2026-12-19T08:30:00.000Z',
  // without the Z the controller's time is taken as this computer's own
  'DB1,DTL32': new Date(2026, 11, 19, 8, 30, 0).toISOString(), 'DB1,DT44': new Date(2026, 11, 19, 8, 30, 0).toISOString(),
  'DB1,BYTE52': 200, 'DB1,B52': 200, 'DB1,WORD54': 65000, 'DB1,W54': 65000, 'DB1,DWORD56': 4000000000,
  'DB1,CHAR60': 'K', 'DB1,C60': 'K',
}
const AREA_FORMS = { '1.0': true, '1.3': false, B12: 65, C12: 'A', W2: 65000, I2: -536, D4: 4000000000, DI4: -294967296, R8: 2.5, LR16: 1.25 }
const FORMS = { ...DB_FORMS, ...Object.fromEntries(AREAS.flatMap(a => Object.entries(AREA_FORMS).map(([rest, v]) => [a + rest, v]))) }

test('every address form the settings accept is read from the simulator, together and one at a time', { skip, timeout: 120000 }, async () => {
  // nothing is accepted that is not read here
  for (const t of DB_TYPES) assert.ok(Object.keys(DB_FORMS).some(a => new RegExp(`^DB1,${t}\\d+$`).test(a)), `no reading for the block type ${t}`)
  for (const t of AREA_TYPES) assert.ok(Object.keys(AREA_FORMS).some(a => new RegExp(`^${t}\\d+$`).test(a)), `no reading for the area type ${t}`)
  for (const address of Object.keys(FORMS)) assert.equal(isS7Address(address), true, address)

  const plc = await controller()
  try {
    for (const single of [false, true]) {
      const link = openS7({ host: '127.0.0.1', port: plc.port, rack: 0, slot: 1, timeoutMs: 4000, addresses: Object.keys(FORMS), single })
      try {
        await link.open()
        const values = await link.readAll()
        for (const [address, want] of Object.entries(FORMS)) {
          assert.ok(address in values, `${address}: the library gave no answer for it (${single ? 'alone' : 'together'})`)
          assert.deepEqual(plainS7Value(values[address]), want, `${address} (${single ? 'alone' : 'together'})`)
        }
      } finally { await link.close() }
    }
  } finally { await plc.stop() }
})

test('inputs, outputs and memory come through a source beside a block, each on its own tag', { skip, timeout: 60000 }, async () => {
  const plc = await controller()
  const h = harness()
  const tags = [tag('giris', 'I1.0'), tag('cikis', 'QW2'), tag('bellek', 'MR8'), tag('sayi', 'DB1,INT0'), tag('yok', 'DB9,INT0'), tag('zaman', 'DB1,DTLZ32')]
  const src = startS7Source({ source: { id: 'plc', type: 's7', host: '127.0.0.1', port: plc.port, pollMs: 200 }, tags, retryMs: 500, ...h.cb })
  try {
    await until(() => h.latest.size === 5, 20000, 'five readings')
    assert.deepEqual(Object.fromEntries(h.latest), { giris: true, cikis: 65000, bellek: 2.5, sayi: 41, zaman: '2026-12-19T08:30:00.000Z' })
    assert.ok(h.logs.some(l => l.startsWith('TAG:yok')))
  } finally { await src.stop(); await plc.stop() }
})
