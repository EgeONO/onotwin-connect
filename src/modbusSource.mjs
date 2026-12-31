// A Modbus TCP source: connects to a device (or a gateway in front of serial devices), reads the
// tags' coils and registers on a clock and hands each value on. It only reads: the four read
// requests are all it ever sends.
//
// One connection, one request at a time, and a round never overlaps the one before. A value is
// handed on when it changes and once in a while otherwise (pollEmit). When the device stops
// answering, or refuses a tag's address, those tags leave the outputs (onDrop) until a value
// comes again, so a device that fell silent never looks like a machine that stands still.
//
// The source is "connected" once a round has read a value, not when the port opened: a gateway
// that accepts the connection for a device that is not there, or a wrong unit number, is not a
// source being read. Its problem is said once, however many rounds it lasts.
import { L } from './lang.mjs'
import { connect } from 'node:net'
import { TABLES, EXCEPTIONS, buildRequest, takeFrame, readValues, planReads, splitGroup, tagValue } from './modbusFrame.mjs'
import { createEmitter } from './pollEmit.mjs'

const RETRY_MS = 5000
export const MODBUS_DEFAULTS = { port: 502, unitId: 1, pollMs: 1000, timeoutMs: 3000, wordOrder: 'big', addressBase: 0 }

/** The tags with the address the device is asked for: a document that counts from 1 is one ahead. */
export const onTheWire = (tags, addressBase = 0) => tags.map(t => ({ ...t, address: t.address - (addressBase === 1 ? 1 : 0) }))

/** What a refusal means: the device's code, and its name as the Modbus document writes it. */
const refusal = code => L(`cihaz isteği reddetti, kod ${code}${EXCEPTIONS[code] ? ` "${EXCEPTIONS[code]}"` : ''}`, `the device refused the request, code ${code}${EXCEPTIONS[code] ? ` "${EXCEPTIONS[code]}"` : ''}`)
/** A refusal that is about the addresses asked for: asked again a tag at a time, to find which one. */
const ABOUT_THE_ADDRESS = new Set([2, 3])

/**
 * One connection to a device and the single request it carries at a time.
 * read(group) resolves with the group's values, or rejects with an error whose kind is
 * 'refused' (the device said no: err.code), 'misfit' (an answer that does not fit what was asked),
 * 'timeout' (no answer in time) or 'closed'.
 */
export function openModbus({ host, port, timeoutMs, onClose }) {
  const socket = connect({ host, port })
  socket.setNoDelay(true)
  let buffer = Buffer.alloc(0), pending = null, tid = 0, closed = false

  const fail = (kind, message) => Object.assign(new Error(message), { kind })
  function settle(err, value) {
    const p = pending
    if (!p) return
    pending = null
    clearTimeout(p.timer)
    if (err) p.reject(err); else p.resolve(value)
  }
  function close(reason) {
    if (closed) return
    closed = true
    settle(fail('closed', reason))
    socket.destroy()
    onClose?.(reason)
  }
  socket.on('data', chunk => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
    for (;;) {
      const got = takeFrame(buffer)
      if (!got) return
      if (got.bad) return close(L('gelen yanıt Modbus değil', 'the answer is not Modbus'))
      buffer = got.rest
      // an answer that came after its request was given up on is not this request's
      if (!pending || got.frame.tid !== pending.tid) continue
      const { frame } = got
      if (frame.exception !== null) { settle(Object.assign(fail('refused', refusal(frame.exception)), { code: frame.exception })); continue }
      // an answer shorter or longer than what was asked is never read as if it fitted
      try { settle(null, readValues(frame, pending.fn, pending.count)) } catch (e) {
        settle(fail('misfit', e.expected === undefined
          ? L('cihazın yanıtı istenenle uyuşmuyor', 'the answer of the device does not fit the request')
          : L(`cihazın yanıtı istenenle uyuşmuyor, ${e.got} bayt geldi ve ${e.expected} bekleniyordu`, `the answer of the device does not fit the request, ${e.got} bytes came and ${e.expected} were expected`)))
      }
    }
  })
  socket.on('error', e => close(e.message))
  socket.on('close', () => close(L('bağlantı kapandı', 'connection closed')))

  return {
    ready: new Promise((resolve, reject) => {
      const timer = setTimeout(() => { reject(fail('closed', L(`${timeoutMs} ms içinde bağlanılamadı`, `could not connect in ${timeoutMs} ms`))); close('connect timeout') }, timeoutMs)
      socket.once('connect', () => { clearTimeout(timer); resolve() })
      socket.once('error', e => { clearTimeout(timer); reject(fail('closed', e.message)) })
    }),
    read(group) {
      if (closed) return Promise.reject(fail('closed', L('bağlantı kapalı', 'connection is closed')))
      if (pending) return Promise.reject(new Error('one request at a time'))
      const fn = TABLES[group.table].fn
      tid = (tid % 0xffff) + 1
      return new Promise((resolve, reject) => {
        pending = { tid, fn, count: group.count, resolve, reject, timer: setTimeout(() => settle(fail('timeout', L(`${timeoutMs} ms içinde yanıt gelmedi`, `no answer in ${timeoutMs} ms`))), timeoutMs) }
        socket.write(buildRequest(tid, group.unitId, fn, group.address, group.count))
      })
    },
    close: () => close('stopped'),
    get closed() { return closed },
  }
}

export function startModbusSource({
  source, tags, onReading, onDrop = () => {}, onState = () => {}, log = () => {}, say = () => {},
  retryMs = RETRY_MS, refreshMs = 30000,
}) {
  const cfg = { ...MODBUS_DEFAULTS, ...Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v !== null && v !== '')) }
  const ids = tags.map(t => t.id)
  const emitter = createEmitter(onReading, refreshMs)
  const said = new Map()           // tag id or '' (the source) → last problem, each said once
  // made again at every connection: a group that had to be read a tag at a time is tried whole again
  let plan = []
  let up = false                   // a round has read a value on this connection
  let stopping = false, link = null, timer = null, wake = null, running = null

  // a wait that stop() can end: nothing is left pending behind a stopped source
  const sleep = ms => new Promise(resolve => { wake = resolve; timer = setTimeout(resolve, ms) })

  function drop(tagIds) { emitter.forget(tagIds); onDrop(tagIds) }
  function note(key, problem) {
    if (!key && problem) onState({ connected: false, error: problem })
    if (said.get(key) === problem) return
    if (problem) { said.set(key, problem); log(key ? `TAG:${key}` : `SRC:${source.id}`, problem) }
    else if (said.delete(key) && key) say(L(`${key}: Yeniden okunuyor`, `${key}: Being read again`))
  }
  // as the settings write it, not as it goes on the wire
  const where = g => `${g.table} ${g.address + cfg.addressBase}${g.count > 1 ? `–${g.address + cfg.addressBase + g.count - 1}` : ''}`

  /**
   * One request and what becomes of its tags. Returns { result: 'ok' | 'refused' | 'misfit' |
   * 'timeout' | 'split', good: tags that gave a value }; throws when the connection is gone.
   */
  async function readGroup(group) {
    let values
    try {
      values = await link.read(group)
    } catch (e) {
      if (e.kind === 'closed' || !e.kind) throw e
      // Only a refusal about the addresses is worth asking again tag by tag. A device that is
      // busy or failing refuses everything: its tags wait for the next round as they are.
      if (group.tags.length > 1 && (e.kind === 'misfit' || (e.kind === 'refused' && ABOUT_THE_ADDRESS.has(e.code)))) return { result: 'split', good: 0 }
      for (const tag of group.tags) note(tag.id, L(`${where(group)} okunamadı (${e.message})`, `${where(group)} could not be read (${e.message})`))
      drop(group.tags.map(t => t.id))
      return { result: e.kind, good: 0 }
    }
    let good = 0
    for (const tag of group.tags) {
      const value = tagValue(group, values, tag, cfg.wordOrder)
      if (value === null || value === undefined) { note(tag.id, L(`${where(group)} okundu ama değer bir sayı değil`, `${where(group)} was read but the value is not a number`)); drop([tag.id]); continue }
      note(tag.id, null)
      emitter.emit(tag.id, value)
      good++
    }
    return { result: 'ok', good }
  }

  async function round() {
    let asked = 0, timeouts = 0, good = 0
    const tally = r => { asked++; good += r.good; if (r.result === 'timeout') timeouts++; return r.result }
    for (let i = 0; i < plan.length; i++) {
      if (stopping) return
      const result = tally(await readGroup(plan[i]))
      if (result === 'split') {
        // The device refused the tags read together. From now on each is read alone, so the one
        // address it does not have is named and the others keep coming.
        const singles = splitGroup(plan[i])
        plan.splice(i, 1, ...singles)
        asked--                              // the refused whole is not a request of its own in the count
        for (const single of singles) {
          if (stopping) return
          tally(await readGroup(single))
        }
        i += singles.length - 1
      }
    }
    // nothing answered at all: the connection is open but the device is not there
    if (asked && timeouts === asked) throw Object.assign(new Error(L('cihaz yanıt vermiyor', 'the device is not answering')), { kind: 'closed' })
    if (good) {
      if (!up) {
        up = true
        said.delete('')
        onState({ connected: true, error: null })
        say(L(`${source.id}: Bağlandı (${tags.length} etiket, turda ${plan.length} istek)`, `${source.id}: Connected (tags: ${tags.length}, requests a round: ${plan.length})`))
      }
    } else if (tags.length) {
      // it answers, and refuses everything: the unit number, the table or the addresses are wrong
      up = false
      note('', L('cihaz yanıt veriyor ama hiçbir etiket okunamıyor; birim numarasını ve adresleri denetleyin', 'the device answers but no tag can be read; check the unit number and the addresses'))
    }
  }

  async function run() {
    if (stopping) return
    try {
      link = openModbus({ host: cfg.host, port: cfg.port, timeoutMs: cfg.timeoutMs })
      await link.ready
      if (stopping) return
      plan = planReads(onTheWire(tags, cfg.addressBase), cfg.unitId)
      while (!stopping) {
        const t0 = Date.now()
        await round()
        if (stopping) return
        await sleep(Math.max(50, cfg.pollMs - (Date.now() - t0)))
      }
    } catch (e) {
      if (stopping) return
      up = false
      note('', L(`${e.message}; yeniden denenecek`, `${e.message}; will retry`))
      drop(ids)
      link?.close()
      link = null
      await sleep(retryMs)
      if (!stopping) running = run()
    }
  }

  running = run()

  return {
    stop: async () => {
      stopping = true
      clearTimeout(timer)
      wake?.()
      link?.close()
      await Promise.resolve(running).catch(() => {})
    },
  }
}
