// An output that opens a port on this computer (the built-in MQTT server, the HTTP API), kept apart
// from the rest: when its port is taken it is down alone, the reading and the other outputs go on,
// and it is tried again until it opens.
// No dependencies.
import { L } from './lang.mjs'

export const RETRY_MS = 10000
const stamp = () => new Date().toISOString()

/**
 * Tries once before it returns, so what the page shows right after a start is already true.
 * @param {object} o
 * @param {string} o.ctx      the log's word for it
 * @param {string} o.name     as a person reads it
 * @param {() => Promise<{ stop: () => Promise<void> }>} o.start   rejects when it cannot open
 * @param {(it: object) => void} [o.onOpen]   each time it opens
 * @returns {Promise<{ now: () => object | null, status: () => { open: boolean, error: string | null, since: string }, stop: () => Promise<void> }>}
 */
export async function keepOutput({ ctx, name, start, onOpen = () => {}, log = () => {}, say = () => {}, retryMs = RETRY_MS }) {
  let it = null, error = null, since = stamp(), said = null
  let timer = null, attempt = null, stopped = false

  async function tryOnce() {
    let opened
    try { opened = await start() } catch (e) {
      if (!error) since = stamp()
      error = e.message
      // the same reason is written once, not at every try
      const reason = e.code ?? e.message
      if (reason !== said) { said = reason; log(ctx, L(`${e.message}. Okuma ve öbür çıkışlar sürüyor; yeniden denenecek`, `${e.message}. Reading and the other outputs go on; it will be tried again`)) }
      if (!stopped) timer = setTimeout(() => { attempt = tryOnce() }, retryMs)
      return
    }
    // stopped while it was opening: the port must not stay behind
    if (stopped) { await opened.stop().catch(() => {}); return }
    it = opened
    error = null
    since = stamp()
    if (said) say(L(`${name}: Açıldı`, `${name}: Open`))
    said = null
    onOpen(it)
  }
  await tryOnce()

  return {
    now: () => it,
    status: () => ({ open: !!it, error, since }),
    stop: async () => {
      stopped = true
      clearTimeout(timer)
      await attempt
      await it?.stop().catch(() => {})
      it = null
    },
  }
}
