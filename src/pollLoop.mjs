// The loop of a source that is asked on a clock (HTTP, a file, a database): open, read a round,
// wait, read again; when a round fails whole, close, wait and open again. What each source type
// brings is how to open and how to read one round. The rules are the same for all of them:
//  - a round never overlaps the one before;
//  - a tag that cannot be read leaves both outputs and is said once, and once more when it is back;
//  - the source is "connected" only after a round has read a value;
//  - a value that does not change is handed on once in a while, not every round (pollEmit.mjs).
// No package.
import { L } from './lang.mjs'
import { createEmitter } from './pollEmit.mjs'

export const RETRY_MS = 5000

/** The settings of a source over its defaults: what is not written, or written empty, is the default. */
export const withDefaults = (defaults, source) => ({ ...defaults, ...Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v !== null && v !== '')) })

/**
 * @param {object} o
 * @param {object} o.source                 the source's settings (its id is used in the log)
 * @param {object[]} o.tags
 * @param {number} o.pollMs
 * @param {() => Promise<any>} [o.open]     a connection, for the sources that keep one
 * @param {(link: any) => Promise<void>} [o.close]
 * @param {() => void} [o.abort]            cuts a request in flight short, when the source stops
 * @param {(link: any, io: { good: Function, bad: Function, stopping: () => boolean }) => Promise<string | void>} o.read
 *        One round. io.good(tag, value, readAtMs?) hands a value on; io.bad(tag, problem) drops
 *        the tag and says why. A thrown error ends the connection: every tag drops and the
 *        source opens again after retryMs. With no value read, what it returns is the source's
 *        problem (else a general one is said). io.slow(ms) makes the next round wait at least
 *        that long; an error thrown with retryAfterMs waits that long before opening again.
 * @returns {{ stop: () => Promise<void> }}
 */
export function startPollLoop({
  source, tags, pollMs, open = async () => null, close = async () => {}, abort = () => {}, read,
  onReading, onDrop = () => {}, onState = () => {}, log = () => {}, say = () => {},
  retryMs = RETRY_MS, refreshMs = 30000,
}) {
  const ids = tags.map(t => t.id)
  const emitter = createEmitter(onReading, refreshMs)
  const said = new Map()           // '' (the source) or a tag id → the problem last said
  let stopping = false, link = null, timer = null, wake = null, running = null
  let up = false                   // a round has read a value since the last failure
  let good = 0, slow = 0
  const shut = async l => { try { await close(l) } catch { /* already gone */ } }

  const sleep = ms => new Promise(resolve => { wake = resolve; timer = setTimeout(resolve, ms) })
  function drop(tagIds) { emitter.forget(tagIds); onDrop(tagIds) }
  function note(key, problem) {
    if (!key && problem) onState({ connected: false, error: problem })
    if (said.get(key) === problem) return
    if (problem) { said.set(key, problem); log(key ? `TAG:${key}` : `SRC:${source.id}`, problem) }
    else if (said.delete(key) && key) say(L(`${key}: Yeniden okunuyor`, `${key}: Being read again`))
  }
  const io = {
    good(tag, value, readAtMs) { good++; note(tag.id, null); emitter.emit(tag.id, value, Date.now(), readAtMs) },
    bad(tag, problem) { note(tag.id, problem); drop([tag.id]) },
    // the source refused who is asking: the next round waits at least this long
    slow(ms) { slow = Math.max(slow, ms) },
    stopping: () => stopping,
  }

  async function run() {
    if (stopping) return
    try {
      const opened = await open()
      // stopped while it was opening: what opened must not stay open
      if (stopping) { await shut(opened); return }
      link = opened
      while (!stopping) {
        const t0 = Date.now()
        good = 0
        slow = 0
        const problem = await read(link, io)
        if (stopping) return
        if (good) {
          if (!up) {
            up = true
            said.delete('')
            onState({ connected: true, error: null })
            say(L(`${source.id}: Bağlandı (${tags.length} etiket)`, `${source.id}: Connected (tags: ${tags.length})`))
          }
        } else if (tags.length) {
          up = false
          note('', problem || L('kaynak yanıt veriyor ama hiçbir etiket okunamıyor', 'the source answers but no tag can be read'))
        }
        // with nothing read there is no hurry to ask again
        await sleep(Math.max(50, slow, (good || !tags.length ? pollMs : Math.max(pollMs, retryMs)) - (Date.now() - t0)))
      }
    } catch (e) {
      if (stopping) return
      up = false
      note('', L(`${e.message}; yeniden denenecek`, `${e.message}; will retry`))
      drop(ids)
      const old = link
      link = null
      await shut(old)
      if (stopping) return
      await sleep(e.retryAfterMs ?? retryMs)
      if (!stopping) running = run()
    }
  }

  running = run()

  return {
    stop: async () => {
      stopping = true
      clearTimeout(timer)
      wake?.()
      // a request in flight is cut short, so stopping does not wait out a time limit
      try { abort() } catch { /* nothing in flight */ }
      const old = link
      link = null
      if (old) await shut(old)
      await Promise.resolve(running).catch(() => {})
    },
  }
}
