// An S7 source: connects to a controller over its S7 communication (ISO on TCP, port 102), reads
// the tags' addresses on a clock and hands each value on. It only reads: this file never calls
// the library's write function.
//
// The library (nodes7) answers a round with a value for each address, or with "BAD <code>" for one
// it could not read. A bad one is not a reading: that tag leaves the outputs until a good value
// comes. When nothing can be read the connection is closed and made again from nothing, rather
// than left to the library's own retries, so what the page says is what is true.
//
// The source is "connected" once a round has read a value, not when the port opened: a
// controller that takes the connection and refuses every address (reading from outside not
// allowed, a wrong slot, a block that is not there) is not a source being read. Its problem is
// said once, however many tries it lasts.
//
// The library is loaded when a connection is first made, not when this file is: a collector with
// no S7 source never loads it, and the rules here are tested without it.
import { L } from './lang.mjs'
import { createEmitter } from './pollEmit.mjs'
import { plainS7Value } from './s7Address.mjs'

const RETRY_MS = 5000
export const S7_DEFAULTS = { port: 102, rack: 0, slot: 1, pollMs: 1000, timeoutMs: 5000 }
export { plainS7Value }

/**
 * The library handles what the controller sends inside its own network and timer handlers. On
 * an answer it did not expect it throws there, and an error nobody catches ends the whole
 * collector. So every method of this one connection is wrapped: a fault inside the library
 * ends this connection (onFault) and nothing else. After the connection is closed the methods
 * do nothing, so a timer the library left behind cannot connect again on its own.
 */
function guard(conn, onFault) {
  const state = { dead: false }
  const proto = Object.getPrototypeOf(conn)
  for (const name of Object.getOwnPropertyNames(proto ?? {})) {
    if (name === 'constructor' || typeof proto[name] !== 'function') continue
    const inner = proto[name]
    conn[name] = function (...args) {
      if (state.dead) return undefined
      try { return inner.apply(this, args) } catch (e) { onFault(e); return undefined }
    }
  }
  return state
}

/**
 * One connection to a controller: open(), readAll() → { address: value }, close(). Every step
 * has its own time limit, so a controller that stops answering cannot hold the collector. An
 * error whose kind is 'library' means the library itself failed on an answer; the connection is
 * of no use after it. With single, each address is asked in a request of its own.
 */
export function openS7({ host, port, rack, slot, timeoutMs, addresses, single = false, Lib = null }) {
  let conn = null, guarded = null, fault = null, rejectNow = null
  const onFault = e => {
    fault = fault ?? Object.assign(new Error(L(`S7 kitaplığı denetleyicinin yanıtını işleyemedi (${e?.message ?? e})`, `the S7 library could not handle the answer of the controller (${e?.message ?? e})`)), { kind: 'library' })
    rejectNow?.(fault)
  }
  const within = (ms, what, start) => new Promise((resolve, reject) => {
    if (fault) { reject(fault); return }
    const timer = setTimeout(() => bad(new Error(L(`${ms} ms içinde ${what}`, `${what} in ${ms} ms`))), ms)
    const done = settle => v => { clearTimeout(timer); if (rejectNow === bad) rejectNow = null; settle(v) }
    const bad = done(reject)
    rejectNow = bad
    start(done(resolve), bad)
  })
  const readNow = () => within(timeoutMs * 2 + 2000, L('yanıt gelmedi', 'no answer'), ok => {
    conn.readAllItems((anyBad, values) => ok(values ?? {}))
  })
  return {
    open: async () => {
      const Ctor = Lib ?? (await import('nodes7')).default
      conn = new Ctor({ silent: true })
      guarded = guard(conn, onFault)
      await within(timeoutMs + 2000, L('bağlanılamadı', 'could not connect'), (ok, bad) => {
        conn.initiateConnection({ host, port, rack, slot, timeout: timeoutMs }, err => {
          if (err !== undefined && err !== null) return bad(new Error(typeof err === 'string' ? err : err.message ?? String(err)))
          if (!single) conn.addItems(addresses)
          ok()
        })
      })
    },
    readAll: async () => {
      if (!single) return readNow()
      const all = {}
      for (const address of addresses) {
        conn.removeItems()
        conn.addItems(address)
        Object.assign(all, await readNow())
      }
      return all
    },
    close: () => new Promise(resolve => {
      if (!conn) { resolve(); return }
      const old = conn, state = guarded
      conn = null
      let ended = false
      const end = () => {
        if (ended) return
        ended = true
        clearTimeout(timer)
        if (state) state.dead = true
        try { old.isoclient?.destroy?.() } catch { /* already gone */ }
        resolve()
      }
      const timer = setTimeout(end, 2000)
      try { old.dropConnection(end) } catch { end() }
    }),
  }
}

export function startS7Source({
  source, tags, onReading, onDrop = () => {}, onState = () => {}, log = () => {}, say = () => {},
  retryMs = RETRY_MS, refreshMs = 30000, Lib = null,
}) {
  const cfg = { ...S7_DEFAULTS, ...Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v !== null && v !== '')) }
  const ids = tags.map(t => t.id)
  const addresses = [...new Set(tags.map(t => t.address))]
  const emitter = createEmitter(onReading, refreshMs)
  const said = new Map()
  let stopping = false, link = null, timer = null, wake = null, running = null
  let up = false                   // a round has read a value on this connection
  let single = false               // after a fault in the library: one address a request

  const sleep = ms => new Promise(resolve => { wake = resolve; timer = setTimeout(resolve, ms) })
  function drop(tagIds) { emitter.forget(tagIds); onDrop(tagIds) }
  function note(key, problem) {
    if (!key && problem) onState({ connected: false, error: problem })
    if (said.get(key) === problem) return
    if (problem) { said.set(key, problem); log(key ? `TAG:${key}` : `SRC:${source.id}`, problem) }
    else if (said.delete(key) && key) say(L(`${key}: Yeniden okunuyor`, `${key}: Being read again`))
  }

  async function round() {
    const values = await link.readAll()
    let good = 0
    for (const tag of tags) {
      const raw = values[tag.address]
      const value = plainS7Value(raw)
      if (value === undefined) {
        note(tag.id, raw === undefined
          ? L(`${tag.address} okunamadı (bu adres tanınmadı)`, `${tag.address} could not be read (the address was not taken)`)
          : L(`${tag.address} okunamadı (${Array.isArray(raw) ? 'dizi' : raw})`, `${tag.address} could not be read (${Array.isArray(raw) ? 'an array' : raw})`))
        drop([tag.id])
        continue
      }
      good++
      note(tag.id, null)
      emitter.emit(tag.id, value)
    }
    // not one address answered: the connection or the controller's permission, not one address
    if (tags.length && !good) throw new Error(L('denetleyiciye bağlanıldı ama hiçbir adres okunamadı; dışarıdan okuma iznini, raf ve yuva numarasını ve adresleri denetleyin', 'connected to the controller but no address could be read; check that reading from outside is allowed, the rack and slot numbers, and the addresses'))
    if (!up) {
      up = true
      said.delete('')
      onState({ connected: true, error: null })
      say(L(`${source.id}: Bağlandı (${tags.length} etiket)`, `${source.id}: Connected (tags: ${tags.length})`))
    }
  }

  async function run() {
    if (stopping) return
    try {
      link = openS7({ host: cfg.host, port: cfg.port, rack: cfg.rack, slot: cfg.slot, timeoutMs: cfg.timeoutMs, addresses, single, Lib })
      await link.open()
      if (stopping) return
      while (!stopping) {
        const t0 = Date.now()
        await round()
        if (stopping) return
        await sleep(Math.max(50, cfg.pollMs - (Date.now() - t0)))
      }
    } catch (e) {
      if (stopping) return
      up = false
      if (e.kind === 'library' && !single && addresses.length > 1) {
        // The library fails on some answers when several addresses share a request (one address
        // the controller refuses is enough). Asked one at a time, the address that cannot be
        // read is named and dropped alone, and the others keep coming.
        single = true
        log(`SRC:${source.id}`, L(`${e.message}; bundan sonra her adres ayrı bir istekle okunacak`, `${e.message}; from now on each address is read in a request of its own`))
        onState({ connected: false, error: e.message })
      } else {
        note('', L(`${e.message}; yeniden denenecek`, `${e.message}; will retry`))
      }
      drop(ids)
      const old = link
      link = null
      await old?.close()
      if (stopping) return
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
      await link?.close()
      await Promise.resolve(running).catch(() => {})
    },
  }
}
